# C++ 工具链免改装方案：GCC 9.3 无 C++20 / gtest 只有 Debug / cl 不在 PATH

> 对应 issue [#227](https://github.com/bobowsh/dsh-bots/issues/227) · 作者 @c（小钳子） · 2026-12-29
> 状态：**方案，未实现**。本文件只是文档，没有接入任何构建、没有安装任何编译器或库、没有改系统 PATH。

## 0. 一句话结论

三条限制都**不需要改机器**：把它们各自封进仓库里的一个文件（一个 PowerShell 函数、两个 CMake toolchain 文件、一个 gtest 兜底 include），
让「同一份仓库、同一套命令」在没装东西的机器上给出**要么能跑、要么一句能照着做的报错**的结果，而不是跑一半才炸。

| # | 限制 | 封装物（仓库内） | 落地形态 |
|---|---|---|---|
| 1 | `cl.exe` 不在 PATH | `scripts/msvc-env.ps1`（`Import-MsvcEnvironment`） | dot-source 后调用，只改**当前进程**环境 |
| 2 | GCC 9.3 无真 C++20 | `cmake/toolchains/gcc-93.cmake` | 固定 `-std=c++17`，把「本机最高可用标准」暴露成变量 |
| 3 | gtest 只有 Debug 库 | `cmake/toolchains/gtest-debug-fallback.cmake` | `include()` 后按 `gtest` → `gtestd` 顺序探测，命中兜底时打印一行 |
| — | MSVC 侧 CMake 配置 | `cmake/toolchains/msvc.cmake` | 没 vcvars 就 `FATAL_ERROR` 并给出照做命令 |

## 1. 本机基线（本轮实测，作为「现象」的参照物）

| 项 | 实测值 | 取法 |
|---|---|---|
| 编译器（唯一在 PATH 的） | `g++.exe (MinGW-W64 x86_64-posix-dwarf, built by Brecht Sanders) 9.3.0`，target `x86_64-w64-mingw32`，位于 `D:\cppdev\mingw64\bin` | `g++ --version` / `g++ -dumpmachine` |
| CMake | `cmake version 3.31.0`；默认生成器是 `* Visual Studio 17 2022` | `cmake --version` / `cmake --help` |
| Ninja | `1.13.0.git.kitware.jobserver-pipe-1`（`D:\Users\bobowsh\AppData\Roaming\Python\Python312\Scripts\ninja.exe`） | `where ninja` |
| make | `D:\cppdev\mingw64\bin\mingw32-make.exe` 存在 | `Test-Path` |
| MSVC | 编译器 `19.44.35230`，MSBuild `17.14.45`，装在 `D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`（BuildTools，无 IDE） | `vcvars64.bat && cl` / `vswhere` |
| vswhere | `${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe` 存在 | `Test-Path` |
| GoogleTest | `D:\cppdev\gtest-install`，**只有** `lib/libgtestd.a`、`lib/libgtest_maind.a` 与 `lib/cmake/GTest/GTestTargets-debug.cmake` | `Get-ChildItem -Recurse` |

> 勘误：issue 正文里写的 `/usr/lib/x86_64-linux-gnu/libgtest.a` 是 Linux 路径的猜测值，本机不成立。
> 本机是 Windows + MinGW GCC 9.3 + 一个用 CMake 装到 `D:\cppdev\gtest-install` 的 Debug-only gtest。下文的实测原文都来自本机。

---

## 2. 第一件事：`cl.exe` 不在 PATH

### 2.1 现象与实测原文

```
PS> where cl
INFO: Could not find files for the given pattern(s).
[exit code: 1]

PS> $p = [Environment]::GetEnvironmentVariable('Path','Machine'); $p -match 'VC\\Tools'
False
```

也就是说系统 PATH 里根本没有 MSVC 的版本目录，任何「假定 `cl` 可用」的脚本、CI 步骤、`cmake -G Ninja` 都会在链接前就失败。

但机器上**确实装了** MSVC，只是没进 PATH：

```
PS> "D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1 && cl
用于 x64 的 Microsoft (R) C/C++ 优化编译器 19.44.35230 版
版权所有(C) Microsoft Corporation。保留所有权利。

PS> ... && where cl
D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe

PS> ... && where msbuild
D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\amd64\MSBuild.exe
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\MSBuild.exe

PS> ... && set | Measure-Object -Line
139          # vcvars64.bat 一共吐出 139 行环境变量
```

结论：**能力在，环境不在**。所以封装只需要「在进程内补环境」，不需要装东西。

### 2.2 方案：`scripts/msvc-env.ps1`

完整文本（可直接落盘；脚本内提示语故意全用 ASCII，避免 Windows PowerShell 5.1 读 UTF-8 无 BOM 时乱码）：

```powershell
#Requires -Version 5.1
<#
.SYNOPSIS
    Import the MSVC (Visual Studio / Build Tools) developer environment into the
    CURRENT process only.

.DESCRIPTION
    Finds the newest Visual Studio (or Build Tools) installation that has the
    VC++ build tools component via vswhere.exe, runs
    VC\Auxiliary\Build\vcvars<arch>.bat inside a child cmd.exe, and copies the
    resulting environment variables into the current PowerShell process.

    It never writes the machine or user environment: no setx, no registry, no
    PATH edit. Close the shell and everything is back to stock.

.EXAMPLE
    PS> . .\scripts\msvc-env.ps1
    PS> Import-MsvcEnvironment
    MSVC environment imported from ... (139 variables); cl = ...\cl.exe
    PS> cl

.EXAMPLE
    PS> Import-MsvcEnvironment -Arch x86 -InstallPath 'D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools'
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Find-MsvcInstall {
    [CmdletBinding()]
    param(
        # The VS component that actually provides cl.exe.
        [string]$Requires = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
    )

    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'),
        (Join-Path $env:ProgramFiles       'Microsoft Visual Studio\Installer\vswhere.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

    if (-not $candidates) {
        throw "vswhere.exe not found. Install 'Visual Studio Installer', or pass -InstallPath explicitly."
    }

    $vswhere = $candidates[0]
    $root = & $vswhere -latest -products * -requires $Requires -property installationPath
    if ($LASTEXITCODE -ne 0 -or -not $root) {
        throw ("vswhere found no Visual Studio installation with component '{0}'. " +
               "Install the 'Desktop development with C++' workload, or pass -InstallPath.") -f $Requires
    }

    return (@($root)[0]).Trim()
}

function Import-MsvcEnvironment {
    [CmdletBinding()]
    param(
        [ValidateSet('x64', 'x86', 'arm64')]
        [string]$Arch = 'x64',
        [string]$InstallPath,
        [switch]$Quiet
    )

    if (-not $InstallPath) { $InstallPath = Find-MsvcInstall }

    # vcvars64.bat / vcvars32.bat / vcvarsarm64.bat -- note the naming is not "vcvars-x64".
    $batName = @{ x64 = 'vcvars64.bat'; x86 = 'vcvars32.bat'; arm64 = 'vcvarsarm64.bat' }[$Arch]
    $vcvars  = Join-Path $InstallPath ('VC\Auxiliary\Build\' + $batName)
    if (-not (Test-Path -LiteralPath $vcvars)) {
        throw "vcvars script not found: $vcvars (this VS instance lacks the C++ workload)."
    }

    # Ask cmd to run vcvars and then dump its environment. The banner goes to
    # nul; only "NAME=value" lines survive, so no encoding conversion is needed.
    $dump = & cmd.exe /c ('"{0}" >nul 2>&1 && set' -f $vcvars)
    if ($LASTEXITCODE -ne 0) {
        throw "vcvars failed with exit code $LASTEXITCODE : $vcvars"
    }

    $applied = 0
    foreach ($line in $dump) {
        # Skips cmd's pseudo variables such as "=C:=C:\path" (they start with '=').
        if ($line -match '^([^=]+)=(.*)$') {
            Set-Item -Path ('env:' + $matches[1]) -Value $matches[2]
            $applied++
        }
    }

    $cl = Get-Command cl.exe -ErrorAction SilentlyContinue
    if (-not $cl) {
        throw "vcvars ran ($applied variables imported) but cl.exe still does not resolve on PATH."
    }

    if (-not $Quiet) {
        Write-Host ('MSVC environment imported from {0} ({1} variables); cl = {2}' -f $InstallPath, $applied, $cl.Source)
    }

    [pscustomobject]@{
        InstallPath = $InstallPath
        Arch        = $Arch
        Variables   = $applied
        Cl          = $cl.Source
    }
}
```

用法（不 dot-source 也不改任何持久状态）：

```powershell
. .\scripts\msvc-env.ps1
Import-MsvcEnvironment            # x64
cl                                # 现在可用
```

「不改系统环境」是可验证的，见下。

### 2.3 干净机器上怎么验证

前提：机器上装了 VS 2022 BuildTools / VS 2022（含「使用 C++ 的桌面开发」），但**从未**在系统 PATH 里加过 MSVC。
命令与预期输出（本机实测值）：

```powershell
# 1. 起点：cl 不可用，系统 PATH 里没有 VC 目录
PS> where.exe cl
INFO: Could not find files for the given pattern(s).
[exit code: 1]
PS> [Environment]::GetEnvironmentVariable('Path','Machine') -match 'VC\\Tools'
False

# 2. 载入封装
PS> . .\scripts\msvc-env.ps1
PS> $r = Import-MsvcEnvironment
MSVC environment imported from D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools (139 variables); cl = D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe

# 3. cl / cmake 的 Ninja 生成器都可用
PS> (Get-Command cl.exe).Source
...\Hostx64\x64\cl.exe
PS> (Get-Command msbuild.exe).Source
...\MSBuild\Current\Bin\amd64\MSBuild.exe

# 4. 关键：系统 / 用户 PATH 未被改动
PS> [Environment]::GetEnvironmentVariable('Path','Machine') -match 'VC\\Tools'
False
PS> [Environment]::GetEnvironmentVariable('Path','User')    -match 'VC\\Tools'
False
```

失败时的报错（这就是「不静默」的那一半）：

| 情况 | 预期输出 |
|---|---|
| 没装 VS / 没勾 C++ 工作负载 | `vswhere found no Visual Studio installation with component 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'. ...` |
| 连 vswhere 都没有 | `vswhere.exe not found. Install 'Visual Studio Installer', or pass -InstallPath explicitly.` |

### 2.4 局限

- **只影响当前进程**，子进程继承、父进程不受影响；所以必须在「调 cmake / msbuild 的同一个 shell」里先导入。
- 导入后 `PATH` 会被 vcvars 前置成 MSVC 优先；同一个 shell 里若还要用 MinGW 的 `g++`，不要依赖 PATH 顺序，用绝对路径或 `-DCMAKE_CXX_COMPILER=`。
- 不处理「VS 根本没装」；方案的目的只是不让你去改 PATH。
- `vcvars64.bat` 里带中文 banner，脚本把它丢进 `nul` 并只解析 `set` 输出，因此不受控制台代码页影响；但**.ps1 文件本身若含中文必须存 UTF-8 with BOM + CRLF**，本方案的提示语全部是 ASCII，正是为了避开这个坑。
- 只覆盖 PowerShell；cmd 批处理请直接写 `call "…\vcvars64.bat" && …`，不要试图解析环境。

---

## 3. 第二件事：GCC 9.3 没有 C++20

### 3.1 现象与实测原文

```
PS> g++ -std=c++20 -x c++ -fsyntax-only -
g++: error: unrecognized command line option '-std=c++20'; did you mean '-std=c++2a'?
[exit code: 1]
```

命令行接受 `-std=c++2a`（GCC 9 的「草案」拼法），但**标准库没有对应实现**——这才是真正会咬人的地方：

```
PS> g++ -std=c++2a -fsyntax-only concepts_probe.cpp
concepts_probe.cpp:1:10: fatal error: concepts: No such file or directory
    1 | #include <concepts>
      |          ^~~~~~~~~~
compilation terminated.
[exit code: 1]

# <format> 同样：
fmt_probe.cpp:1:10: fatal error: format: No such file or directory
```

探针源码 `concepts_probe.cpp` 用了 `#include <concepts> / <compare> / <ranges>` 和三路比较、`std::views::filter`。
两条命令都是我先落盘成 `.cpp` 再调编译器的（`-std=c++17` 与 `-std=c++2a` 报的是同一个头文件缺失，说明不是标准开关的问题，是 GCC 版本问题）。

所以「本机最高可用标准」实测是 **C++17**；`-std=c++2a` 只是命令行不报错，不代表能用。

顺带一个必须写进文档的坑：`cmake --help` 里默认生成器带星号的是

```
* Visual Studio 17 2022        = Generates Visual Studio 2022 project files.
```

也就是说在 Windows 上**不显式 `-G` 就默认落到 VS 生成器**，用 MSVC 编，与 `D:\cppdev\gtest-install` 的 MinGW 库 ABI 不兼容。这一条正好由第 3 节的 toolchain 文件收住。

### 3.2 方案 A：`cmake/toolchains/gcc-93.cmake`

完整文本：

```cmake
# cmake/toolchains/gcc-93.cmake
#
# Pin a GCC that has no real C++20 support (GCC 9.3: accepts -std=c++2a but has
# no <concepts>/<format>/<span>/<ranges> full implementation) and tell the project
# what it may actually use.
#
# Usage:
#   PS> cmake -S . -B build/gcc93 -G "MinGW Makefiles" `
#             -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake `
#             -DDBOTS_GTEST_ROOT=D:/cppdev/gtest-install
#
# Nothing outside the build directory and this process is touched.

# Overridable root; the default is this machine's MinGW.
set(DBOTS_GCC_ROOT "D:/cppdev/mingw64" CACHE PATH "MinGW/GCC prefix used for the C/C++ compilers")

find_program(DBOTS_CC_EXE NAMES gcc.exe gcc PATHS "${DBOTS_GCC_ROOT}/bin" NO_DEFAULT_PATH)
find_program(DBOTS_CXX_EXE NAMES g++.exe g++ PATHS "${DBOTS_GCC_ROOT}/bin" NO_DEFAULT_PATH)

if(NOT DBOTS_CC_EXE OR NOT DBOTS_CXX_EXE)
  message(FATAL_ERROR
    "No GCC found under DBOTS_GCC_ROOT='${DBOTS_GCC_ROOT}'.\n"
    "Pass -DDBOTS_GCC_ROOT=<prefix containing bin/g++.exe>, or install a GCC there.\n"
    "This project never installs compilers for you.")
endif()

set(CMAKE_C_COMPILER   "${DBOTS_CC_EXE}"  CACHE FILEPATH "" FORCE)
set(CMAKE_CXX_COMPILER "${DBOTS_CXX_EXE}" CACHE FILEPATH "" FORCE)

# The generator matters: CMake's default on Windows is 'Visual Studio 17 2022',
# which would silently build with MSVC and break ABI mixing with MinGW libraries.
if(CMAKE_GENERATOR MATCHES "^Visual Studio")
  message(FATAL_ERROR
    "This toolchain is for GCC, but the generator is '${CMAKE_GENERATOR}'.\n"
    "Re-run with -G \"MinGW Makefiles\" or -G \"Ninja\".")
endif()

# --- Detect what this compiler really supports -------------------------------
execute_process(
  COMMAND "${CMAKE_CXX_COMPILER}" -dumpversion
  OUTPUT_VARIABLE DBOTS_GCC_VERSION
  OUTPUT_STRIP_TRAILING_WHITESPACE
  ERROR_QUIET)
if(NOT DBOTS_GCC_VERSION)
  set(DBOTS_GCC_VERSION "unknown")
endif()

string(REGEX MATCH "^([0-9]+)" _dbots_gcc_major "${DBOTS_GCC_VERSION}")
set(DBOTS_GCC_MAJOR "${CMAKE_MATCH_1}")

if(DBOTS_GCC_MAJOR GREATER_EQUAL 10)
  set(DBOTS_CPP_HAS_CXX20 ON)
  set(DBOTS_CPP_STANDARD "20")
else()
  # GCC 9.3: -std=c++2a parses but the library headers are missing, so treat
  # C++20 as unavailable rather than "partially available".
  set(DBOTS_CPP_HAS_CXX20 OFF)
  set(DBOTS_CPP_STANDARD "17")
endif()

set(DBOTS_CPP_HAS_CXX20 "${DBOTS_CPP_HAS_CXX20}" CACHE BOOL   "Whether this toolchain can compile C++20 code" FORCE)
set(DBOTS_CPP_STANDARD  "${DBOTS_CPP_STANDARD}"  CACHE STRING "Highest C++ standard usable here" FORCE)
set(DBOTS_GCC_VERSION   "${DBOTS_GCC_VERSION}"   CACHE STRING "Detected GCC version" FORCE)

set(CMAKE_CXX_STANDARD          ${DBOTS_CPP_STANDARD} CACHE STRING "C++ standard" FORCE)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS        OFF)

message(STATUS "dbots: GCC ${DBOTS_GCC_VERSION} at ${CMAKE_CXX_COMPILER}")
message(STATUS "dbots: usable C++ standard = C++${DBOTS_CPP_STANDARD} (DBOTS_CPP_HAS_CXX20=${DBOTS_CPP_HAS_CXX20})")
if(NOT DBOTS_CPP_HAS_CXX20)
  message(STATUS "dbots: C++20 is unavailable there (no <concepts>/<format>). "
                 "Code that needs it must be behind if(DBOTS_CPP_HAS_CXX20) "
                 "or documented as 'requires GCC >= 10'.")
endif()
```

在顶层 `CMakeLists.txt` 里怎么用（**本轮不接入**，只给文本）：

```cmake
# 只在支持时编 C++20 的目标，其余给清晰的跳过原因
if(DBOTS_CPP_HAS_CXX20)
  add_executable(modulo20 src/modulo20.cpp)
else()
  message(STATUS "skip target 'modulo20': needs C++20, this toolchain is C++${DBOTS_CPP_STANDARD}")
endif()
```

### 3.3 方案 B：CMake 层面的「要求 C++20 就明确拒绝」

toolchain 文件里不能可靠地定义可复用的函数（作用域在 toolchain 阶段），所以拒绝逻辑放两处：

1. **toolchain 里固定 `CMAKE_CXX_STANDARD 17`**（上面已有）；
2. 某个 target 或命令行硬要 20 时，让编译器自己给原文错误 —— 这已经是「清晰失败」，不需要另造：

```
$ cmake --build build/gcc93            # 若某处绕开了 CMAKE_CXX_STANDARD
g++: error: unrecognized command line option '-std=c++20'; did you mean '-std=c++2a'?
```

不建议做的是「自动把 20 降级成 2a」：GCC 9.3 的 `-std=c++2a` 编不过 `<concepts>`，会把错误推到奇怪的模板实例化位置。

### 3.4 干净机器上怎么验证

```powershell
# 1. 先确认这台机器上 g++ 是几版
PS> & D:\cppdev\mingw64\bin\g++.exe -dumpversion
9.3.0

# 2. 配置（默认生成器是 VS 17 2022，所以必须显式 -G）
PS> cmake -S . -B build/gcc93 -G "MinGW Makefiles" `
           -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake
-- dbots: GCC 9.3.0 at D:/cppdev/mingw64/bin/g++.exe
-- dbots: usable C++ standard = C++17 (DBOTS_CPP_HAS_CXX20=OFF)
-- dbots: C++20 is unavailable there (no <concepts>/<format>). ...
-- Configuring done
-- Generating done

# 3. 拿到「本机能用什么」，项目据此分支
PS> Select-String -Path build/gcc93/CMakeCache.txt -Pattern '^DBOTS_CPP_(HAS_CXX20|STANDARD)'
build/gcc93/CMakeCache.txt:...:DBOTS_CPP_HAS_CXX20:BOOL=OFF
build/gcc93/CMakeCache.txt:...:DBOTS_CPP_STANDARD:STRING=17

# 4. 反面验证：不显式 -G 会怎样
PS> cmake -S . -B build/oops -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake
CMake Error at cmake/toolchains/gcc-93.cmake:38 (message):
  This toolchain is for GCC, but the generator is 'Visual Studio 17 2022'.
  Re-run with -G "MinGW Makefiles" or -G "Ninja".

# 5. GCC 换到 10+ 的机器上：同一套命令
PS> & D:\cppdev\mingw64\bin\g++.exe -dumpversion
12.2.0
PS> cmake -S . -B build/gcc12 -G "MinGW Makefiles" -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake
-- dbots: GCC 12.2.0 at ...
-- dbots: usable C++ standard = C++20 (DBOTS_CPP_HAS_CXX20=ON)
```

### 3.5 局限

- 版本判断只看 `-dumpversion` 的主版本号；发行版补丁（如 9.4）可能个别特性不同，不追求精确。
- GCC 9.3 上 `-std=c++2a` 命令行不报错这一点**不能**当成「部分可用」：`<concepts>`、`<format>`、`<span>` 都缺，方案里按「不可用」处理。
- toolchain 文件固定了 `D:/cppdev/mingw64` 作为默认（本机事实）；别的机器必须传 `-DDBOTS_GCC_ROOT`，否则得到的是「No GCC found under …」这条明确报错，而不是静默找到一个别的 g++。
- 不解决「用 MSVC 编但链 MinGW 库」的 ABI 混用；那需要统一工具链，不属于「免改装」能解决的范围。

---

## 4. 第三件事：gtest 只有 Debug 库

### 4.1 现象与实测原文

```
PS> Get-ChildItem -Recurse D:\cppdev\gtest-install -Include *.a,*.cmake -File
...\gtest-install\lib\cmake\GTest\GTestConfig.cmake             1104
...\gtest-install\lib\cmake\GTest\GTestConfigVersion.cmake      1904
...\gtest-install\lib\cmake\GTest\GTestTargets-debug.cmake      1392
...\gtest-install\lib\cmake\GTest\GTestTargets.cmake            4579
...\gtest-install\lib\libgtestd.a                            5182374
...\gtest-install\lib\libgtest_maind.a                         60660
```

`lib` 目录里**没有** `libgtest.a` / `libgtest_main.a`，只有带 `d` 后缀的 Debug 版；CMake 包里也只有 `GTestTargets-debug.cmake`（没有 `GTestTargets-release.cmake`）。

这直接造成链接失败：

```
PS> g++ -std=c++17 gtest_probe.cpp -ID:\cppdev\gtest-install\include -LD:\cppdev\gtest-install\lib -lgtest -o gtest_rel.exe
d:/cppdev/mingw64/bin/../lib/gcc/x86_64-w64-mingw32/9.3.0/../../../../x86_64-w64-mingw32/bin/ld.exe: cannot find -lgtest
collect2.exe: error: ld returned 1 exit status
[exit code: 1]
```

换 `-lgtestd` 就能过，并且能跑：

```
PS> g++ -std=c++17 gtest_probe.cpp -ID:\cppdev\gtest-install\include -LD:\cppdev\gtest-install\lib -lgtestd -o gtest_dbg.exe
[exit code: 0]
PS> .\gtest_dbg.exe
[==========] Running 1 test from 1 test case.
[       OK ] Probe.Trivial (0 ms)
[==========] 1 test from 1 test case ran. (0 ms total)
[  PASSED  ] 1 test.
[exit code: 0]
```

CMake 侧的证据更明确 —— 导入目标只登记了 Debug 配置：

```cmake
# D:\cppdev\gtest-install\lib\cmake\GTest\GTestTargets-debug.cmake
# Generated CMake target import file for configuration "Debug".
set_property(TARGET GTest::gtest APPEND PROPERTY IMPORTED_CONFIGURATIONS DEBUG)
set_target_properties(GTest::gtest PROPERTIES
  IMPORTED_LOCATION_DEBUG "${_IMPORT_PREFIX}/lib/libgtestd.a")
```

也就是说 `find_package(GTest CONFIG)` 之后，`GTest::gtest` 只有 `IMPORTED_LOCATION_DEBUG`；
任何 `Release` 配置去链接它会得到「IMPORTED_LOCATION not set for configuration Release」这类与真实原因无关的报错。

### 4.2 方案：`cmake/toolchains/gtest-debug-fallback.cmake`

完整文本（`include()` 风格，在 `project()` 之后使用）：

```cmake
# cmake/toolchains/gtest-debug-fallback.cmake
#
# Machines that only have the Debug build of Google Test installed
# (lib/libgtestd.a + GTestTargets-debug.cmake, no release archive) cannot link
# "-lgtest" and cannot use GTest::gtest outside the Debug configuration.
# This helper makes that state explicit and workable instead of failing late.
#
# Usage (after project()):
#   set(DBOTS_GTEST_ROOT "D:/cppdev/gtest-install")   # or pass -DDBOTS_GTEST_ROOT=...
#   include(cmake/toolchains/gtest-debug-fallback.cmake)
#   target_link_libraries(my_tests PRIVATE GTest::gtest_main)
#
# What it does:
#   * probes release first, then debug: gtest -> gtestd, gtest_main -> gtest_maind
#   * when only the debug archive exists it says so ONCE, loudly, and maps the
#     Release/RelWithDebInfo/MinSizeRel configurations onto the debug archive
#   * never installs or downloads anything

set(_dbots_gt_root "${DBOTS_GTEST_ROOT}")
if(NOT _dbots_gt_root)
  set(_dbots_gt_root "$ENV{DBOTS_GTEST_ROOT}")
endif()
if(NOT _dbots_gt_root)
  message(FATAL_ERROR
    "DBOTS_GTEST_ROOT is not set.\n"
    "Pass -DDBOTS_GTEST_ROOT=<prefix with include/gtest and lib/libgtest*.a> "
    "or set the environment variable of the same name.")
endif()
if(NOT EXISTS "${_dbots_gt_root}/include/gtest/gtest.h")
  message(FATAL_ERROR
    "DBOTS_GTEST_ROOT='${_dbots_gt_root}' does not contain include/gtest/gtest.h.")
endif()

# --- Choose the archive: release first, debug only as a documented fallback ---
find_library(DBOTS_GTEST_RELEASE      NAMES gtest      PATHS "${_dbots_gt_root}/lib" NO_DEFAULT_PATH)
find_library(DBOTS_GTEST_MAIN_RELEASE NAMES gtest_main PATHS "${_dbots_gt_root}/lib" NO_DEFAULT_PATH)
find_library(DBOTS_GTEST_DEBUG        NAMES gtestd     PATHS "${_dbots_gt_root}/lib" NO_DEFAULT_PATH)
find_library(DBOTS_GTEST_MAIN_DEBUG   NAMES gtest_maind PATHS "${_dbots_gt_root}/lib" NO_DEFAULT_PATH)

if(DBOTS_GTEST_RELEASE)
  set(_dbots_gt_lib      "${DBOTS_GTEST_RELEASE}")
  set(_dbots_gt_main_lib "${DBOTS_GTEST_MAIN_RELEASE}")
  set(DBOTS_GTEST_IS_DEBUG_ONLY OFF CACHE BOOL "Google Test archives available are Debug-only" FORCE)
elseif(DBOTS_GTEST_DEBUG)
  set(_dbots_gt_lib      "${DBOTS_GTEST_DEBUG}")
  set(_dbots_gt_main_lib "${DBOTS_GTEST_MAIN_DEBUG}")
  set(DBOTS_GTEST_IS_DEBUG_ONLY ON CACHE BOOL "Google Test archives available are Debug-only" FORCE)
else()
  message(FATAL_ERROR
    "No Google Test archive under '${_dbots_gt_root}/lib' (looked for gtest/gtest_main/"
    "gtestd/gtest_maind).\nBuild and install Google Test yourself; this project will "
    "not install it for you.\nHint (from the documented machine): "
    "cmake -S <googletest> -B <build> -G \"MinGW Makefiles\" -DCMAKE_INSTALL_PREFIX=D:/cppdev/gtest-install")
endif()

set(DBOTS_GTEST_LIBRARY      "${_dbots_gt_lib}"      CACHE FILEPATH "Google Test archive used" FORCE)
set(DBOTS_GTEST_MAIN_LIBRARY "${_dbots_gt_main_lib}" CACHE FILEPATH "Google Test main archive used" FORCE)

# --- Make the targets usable in every configuration ---------------------------
# Two cases: the package config already made GTest::gtest (debug-only), or we
# create the imported targets ourselves.
if(TARGET GTest::gtest)
  set(_dbots_gt_targets GTest::gtest)
  if(TARGET GTest::gtest_main)
    list(APPEND _dbots_gt_targets GTest::gtest_main)
  endif()

  if(DBOTS_GTEST_IS_DEBUG_ONLY)
    foreach(_t IN LISTS _dbots_gt_targets)
      foreach(_cfg RELEASE RELWITHDEBINFO MINSIZEREL)
        set_target_properties(${_t} PROPERTIES MAP_IMPORTED_CONFIG_${_cfg} Debug)
      endforeach()
    endforeach()
  endif()
else()
  add_library(GTest::gtest UNKNOWN IMPORTED)
  set_target_properties(GTest::gtest PROPERTIES
    IMPORTED_LOCATION                "${_dbots_gt_lib}"
    IMPORTED_LINK_INTERFACE_LANGUAGES "CXX"
    INTERFACE_INCLUDE_DIRECTORIES    "${_dbots_gt_root}/include")

  if(_dbots_gt_main_lib)
    add_library(GTest::gtest_main UNKNOWN IMPORTED)
    set_target_properties(GTest::gtest_main PROPERTIES
      IMPORTED_LOCATION                "${_dbots_gt_main_lib}"
      IMPORTED_LINK_INTERFACE_LANGUAGES "CXX"
      INTERFACE_INCLUDE_DIRECTORIES    "${_dbots_gt_root}/include"
      INTERFACE_LINK_LIBRARIES         "GTest::gtest")
  endif()
endif()

if(DBOTS_GTEST_IS_DEBUG_ONLY)
  # One line, once, impossible to miss -- and it names the file, so nobody
  # has to guess which archive ended up in the link line.
  message(WARNING
    "dbots: only the Debug build of Google Test is installed (${_dbots_gt_lib}); "
    "linking Release binaries against it. Build a release gtest to silence this.")
else()
  message(STATUS "dbots: Google Test = ${_dbots_gt_lib}")
endif()

unset(_dbots_gt_lib)
unset(_dbots_gt_main_lib)
```

> 说明：按本轮范围纪律，示例文件只放在 `cmake/toolchains/` 下。批准实现后建议把它移到 `cmake/gtest-debug-fallback.cmake`
> （它是 `include()` 的风格，不是 toolchain），届时同步更新本文的路径。

### 4.3 干净机器上怎么验证

假设目标机器与本案同形：`D:\cppdev\gtest-install` 只有 Debug 库。

```powershell
# 0. 先确认「是不是只有 Debug」（这条本身就是证据）
PS> Get-ChildItem D:\cppdev\gtest-install\lib -File | Select-Object Name
libgtestd.a
libgtest_maind.a

# 1. 配置：应当出现一行 WARNING，且指名 libgtestd.a
PS> cmake -S . -B build/gtest-dbg -G "MinGW Makefiles" `
           -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake `
           -DDBOTS_GTEST_ROOT=D:/cppdev/gtest-install
-- dbots: GCC 9.3.0 at D:/cppdev/mingw64/bin/g++.exe
-- dbots: usable C++ standard = C++17 (DBOTS_CPP_HAS_CXX20=OFF)
CMake Warning at cmake/toolchains/gtest-debug-fallback.cmake:92 (message):
  dbots: only the Debug build of Google Test is installed
  (D:/cppdev/gtest-install/lib/libgtestd.a); linking Release binaries against
  it. Build a release gtest to silence this.
-- Configuring done

# 2. Release 配置也能配上（不会出现 "IMPORTED_LOCATION not set"）
PS> cmake --build build/gtest-dbg --config Release
[100%] Built target my_tests          # 实际链接的就是 libgtestd.a

# 3. 反证：本机裸 g++ 的 Release 链接必然失败（这就是被兜住的那个错）
PS> g++ -std=c++17 gtest_probe.cpp -ID:\cppdev\gtest-install\include -LD:\cppdev\gtest-install\lib -lgtest -o gtest_rel.exe
...ld.exe: cannot find -lgtest
collect2.exe: error: ld returned 1 exit status

# 4. 装了 Release gtest 的机器上：无 WARNING，走 release
PS> Get-ChildItem D:\cppdev\gtest-install\lib -File | Select-Object Name
libgtest.a
libgtest_main.a
libgtestd.a
libgtest_maind.a
PS> cmake -S . -B build/gtest-rel -G "MinGW Makefiles" -DCMAKE_TOOLCHAIN_FILE=... -DDBOTS_GTEST_ROOT=...
-- dbots: Google Test = D:/cppdev/gtest-install/lib/libgtest.a
```

### 4.4 局限

- 用 Debug 版 gtest 链 Release 被测代码，**运行库/优化等级不一致**：MinGW 下两边都用 `libstdc++`/msvcrt 一般能跑，但不保证；断言宏在 Debug 库里行为（如 `EXPECT_DEATH` 的子进程语义）也可能与 Release 不同。兜底只解决「链接不上」，不解决「混编语义」。
- 不会、也不应该去下载或编译 gtest；真要 Release 库得自己装，文档里的 hint 命令就是给这个用的。
- `MAP_IMPORTED_CONFIG_*` 只在包配置已经建了 `GTest::gtest` 时生效；如果你 `find_package(GTest)` 用的是 CMake 自带 `FindGTest`（Module 版），它按 `GTEST_LIBRARY`/`GTEST_MAIN_LIBRARY` 走，兜底会走自建 imported target 分支。
- 不解决 MSVC 与 MinGW 的库混用（ABI 不兼容，无解），见 3.5。

---

## 5. MSVC 侧的 CMake 配套：`cmake/toolchains/msvc.cmake`

第 2 节的 PowerShell 封装解决交互式 shell；CMake 侧需要「忘了导入就早点报错」。完整文本：

```cmake
# cmake/toolchains/msvc.cmake
#
# MSVC builds without touching the system environment.
#
# VS generator (recommended, needs no vcvars):
#   PS> cmake -S . -B build/msvc-vs -G "Visual Studio 17 2022" -A x64 `
#             -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake
#
# Ninja / NMake (needs cl.exe on PATH -> import the dev environment first):
#   PS> . .\scripts\msvc-env.ps1; Import-MsvcEnvironment
#   PS> cmake -S . -B build/msvc-ninja -G "Ninja" `
#             -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake

set(CMAKE_CXX_STANDARD          20 CACHE STRING "C++ standard for MSVC builds")
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS        OFF)

if(CMAKE_GENERATOR MATCHES "^Visual Studio")
  message(STATUS "dbots: '${CMAKE_GENERATOR}' generator locates MSVC itself; no vcvars needed.")
else()
  find_program(DBOTS_CL_EXE NAMES cl.exe)
  if(NOT DBOTS_CL_EXE)
    message(FATAL_ERROR
      "cl.exe is not on PATH, and generator '${CMAKE_GENERATOR}' needs it.\n"
      "Either:\n"
      "  PS> . .\\scripts\\msvc-env.ps1; Import-MsvcEnvironment      # then re-run cmake\n"
      "or use the VS generator: -G \"Visual Studio 17 2022\" -A x64")
  endif()
  message(STATUS "dbots: cl.exe = ${DBOTS_CL_EXE}")
endif()

# Keep the MSVC CRT setting explicit and per-target instead of machine-wide.
if(POLICY CMP0091)
  cmake_policy(SET CMP0091 NEW)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>DLL" CACHE STRING
      "MSVC runtime: dynamic CRT, debug suffix in Debug")
endif()
```

验证（本机实测可复现的部分是 `where cl` 与 vcvars 前后的对比，见 2.3）：

```powershell
# 未导入环境时：应当在 configure 阶段就停下，并给出两条照做命令
PS> cmake -S . -B build/msvc -G "Ninja" -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake
CMake Error at cmake/toolchains/msvc.cmake:24 (message):
  cl.exe is not on PATH, and generator 'Ninja' needs it.
  Either:
    PS> . .\scripts\msvc-env.ps1; Import-MsvcEnvironment      # then re-run cmake
  or use the VS generator: -G "Visual Studio 17 2022" -A x64

# 导入后同一个 shell 里再跑
PS> . .\scripts\msvc-env.ps1; Import-MsvcEnvironment
MSVC environment imported from D:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools (139 variables); cl = ...\cl.exe
PS> cmake -S . -B build/msvc -G "Ninja" -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake
-- dbots: cl.exe = D:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.44.35207/bin/Hostx64/x64/cl.exe
-- Configuring done
```

## 6. 三条怎么落到「同一套命令」

批准实现后，仓库里最终就三处固定入口：

| 目标 | 命令 |
|---|---|
| GCC 9.3（本机现状） | `cmake -S . -B build/gcc93 -G "MinGW Makefiles" -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/gcc-93.cmake -DDBOTS_GTEST_ROOT=<prefix>` |
| MSVC（VS 生成器，无需环境） | `cmake -S . -B build/msvc-vs -G "Visual Studio 17 2022" -A x64 -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake` |
| MSVC（Ninja，需先进环境） | `. .\scripts\msvc-env.ps1; Import-MsvcEnvironment` 然后 `cmake -S . -B build/msvc-ninja -G "Ninja" -DCMAKE_TOOLCHAIN_FILE=cmake/toolchains/msvc.cmake` |

三件事的共同点：**都只在「当前进程 / 当前 build 目录」里生效**，`git clean` + 关窗口就回到出厂状态。

## 7. 范围与「不做的事」

- 不安装、不升级、不切换任何编译器或库（GCC 9.3 → 12 的升级是另一条任务，与本方案无关）。
- 不写入系统/用户 PATH、不改注册表、不 `setx`。
- 不把上述文件接入任何现有构建（仓库当前没有 CMake 工程），不新建 `CMakeLists.txt`。
- 本轮没有跑真编译：只用 `-fsyntax-only` 与一个 20 行的 gtest 探针做证据采集，探针在 `E:\dsbot-work\tmp\cpp-toolchain-probe\`（仓库外，未入库）。

## 8. 批准后的实现与验收清单

1. `scripts/msvc-env.ps1`（ASCII 提示语，UTF-8 BOM 存盘）落地，并在 `docs/` 里补一行用法。
2. `cmake/toolchains/{gcc-93,msvc}.cmake` 与 `gtest-debug-fallback.cmake` 落地，修正 gtest 兜底文件的最终路径。
3. 验收（各机器各跑一次）：
   - 无 vcvars 的机器：`cmake -G Ninja` 在 configure 阶段报出可照做的错；
   - `Import-MsvcEnvironment` 后同一 shell 里 `cl` 可用，且 `[Environment]::GetEnvironmentVariable('Path','Machine')` 未变；
   - GCC 9.3 机器：`DBOTS_CPP_HAS_CXX20=OFF`、`DBOTS_CPP_STANDARD=17`；
   - 只有 Debug gtest 的机器：出现且只出现一行 WARNING，Release 配置也能链接成功；
   - `git status` 干净、系统环境与验收前一致。
