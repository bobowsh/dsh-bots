# 主目录隔离的真实边界与拦截方案（DBOTS-147 #1）

> 结论先行：**环境变量不是隔离**。设了 `USERPROFILE/HOME/APPDATA/TEMP` 以后，只有一部分 API 跟着走；
> `[Environment]::GetFolderPath('UserProfile')` 仍然返回真实主目录 `D:\Users\bobowsh`。
> 因此 `new-sandbox.ps1` 现在**每次启动都探测并用红字报告**，并用 **Node 写拦截**（`NODE_OPTIONS --require`）
> 给 node 驱动的测试加了一道硬闸。没有这道闸的场合，脚本会明确输出「本次测试不可防护，需人工确认」。

## 1. 实测：到底哪些值跟着沙箱走

`new-sandbox.ps1 probe-self-1` 真机输出（子进程探测，因为 .NET 会缓存路径）：

```
--- isolation probe (values seen by a newly started process) ---
  [OK     ] USERPROFILE (env)                      = E:\dsbot-work\sandbox\probe-self-1\userprofile
  [OK     ] $HOME (auto variable)                  = E:\dsbot-work\sandbox\probe-self-1\userprofile
  [OK     ] DSH_HOME (env)                         = E:\dsbot-work\sandbox\probe-self-1\home
  [MISMATCH] GetFolderPath('UserProfile')           = d:\Users\bobowsh
  [MISMATCH] GetFolderPath('ApplicationData')       = E:\...\userprofile\AppData\Roaming
  [MISMATCH] GetFolderPath('LocalApplicationData')  =
  [OK     ] GetTempPath()                          = E:\...\probe-self-1\temp\
  [OK     ] TEMP (env)                             = E:\...\probe-self-1\temp
```

读法：

| 值 | 行为 | 后果 |
| --- | --- | --- |
| `$env:USERPROFILE`、`$env:HOME`、`$env:DSH_HOME`、`$env:TEMP` | 跟随沙箱 | 用环境变量拼路径的代码是安全的 |
| **`$HOME`（PowerShell 自动变量）** | **新进程**里跟随沙箱；**同一进程内**改了 `$env:HOME` 也不变（旧结论仍成立） | 脚本里永不用 `$home`/`~` 拼路径 |
| **`[Environment]::GetFolderPath('UserProfile')`** | **不跟随**，永远 `D:\Users\bobowsh` | 用 Known Folder API 的代码（大量 .NET/Electron/安装器）会写进真实主目录 |
| `GetFolderPath('ApplicationData'/'LocalApplicationData')` | 由 USERPROFILE 推导（落在沙箱内），但 `LocalApplicationData` 可能返回空 | 位置在沙箱内 ≠ 等于我们给的 `APPDATA/LOCALAPPDATA`；空值会让程序回退到默认路径 |
| `[IO.Path]::GetTempPath()` | 跟随 `TEMP`，但**仅新进程**（.NET 缓存） | 同一进程里改 `TEMP` 无效 |

## 2. 三个候选方案，实测后只留两个

| 方案 | 能不能拦住 | 副作用 | 结论 |
| --- | --- | --- | --- |
| **A. 临时给主目录加「拒绝写入」ACL**（`proto-acl-guard.ps1`） | 能：新建文件 / 新建目录 / 追加已有文件全部抛 `UnauthorizedAccessException`，读不受影响 | ① 作用于**整棵主目录**，测试期间用户正在跑的 LinkBots、DSH host、编辑器、终端全部失去写权限；② 恢复不保证逐字节一致（实测 SDDL 回读 `restored: False`，虽然权限已恢复可写）；③ 进程在 `Set-Acl` 与恢复之间崩溃 / Ctrl-C 就把主目录留成只读；④ 需要改 ACL 的权限；⑤ 无法只作用于本次测试进程 | **否决**，仅留原型作证据 |
| **B. Node 写拦截（`sandbox-home-guard.cjs`，`NODE_OPTIONS=--require`）** | 能：`writeFileSync/appendFileSync/mkdirSync/unlinkSync/renameSync/copyFileSync/createWriteStream/openSync(w)/fs.promises.*` 全部抛 `SANDBOX_GUARD`，读不受影响；命中写进 `work\home-writes.log` | 只覆盖继承 `NODE_OPTIONS` 的 node 进程；清空 `NODE_OPTIONS` 的子进程、PowerShell/.NET/Electron 主进程、原生命令行工具不在其内 | **默认启用**（`new-sandbox.ps1` 自动武装） |
| **C. 只探测 + 明确声明「不可防护」** | 拦不住，但**不静默** | 无 | **始终保留**：没有 B 的时候脚本会红字输出 `[UNPROTECTED] ... NOT PROTECTED - needs manual confirmation` |
| D. 进程级 hook（Detours / API 拦截） | 能（若实现） | 需要注入每个子进程、需编译原生 DLL、对 32/64 位分别处理 | 不采用：收益与 B 相同，成本与风险高一个量级 |

A 为什么必须否决——这是「会毁数据」的那一类：主目录 ACL 一旦没恢复，用户所有程序的写操作都会报错，
而且 LinkBots 的会话、DSH 的 profile 都写在这条路径下。

## 3. 现在怎么用（已接进 `new-sandbox.ps1`）

```powershell
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>
# 输出里必须有这三段：
#   --- isolation probe ... ---     看到 MISMATCH 不是脚本坏了，是事实
#   [guard] Node write interception ARMED ...
#   [base ] begin baseline saved for '<ID>' (exit 0)
```

* 关掉拦截：`-NoNodeGuard`（这时会打印 `[UNPROTECTED]`，报告里必须写「人工确认」）。
* 只想审计不想拦：`env.ps1` 之外设 `SANDBOX_GUARD_MODE=audit`，命中会记进 `work\home-writes.log` 但放行。
* **拦截覆盖不到的地方**（报告里要照抄）：PowerShell/.NET 写的文件、`cmd` 与原生 exe、Electron 主进程、
  清空 `NODE_OPTIONS` 或 `spawn(..., {env:{}})` 启动的子进程、经 junction/硬链接绕过去的路径。
  这些只靠事后快照（`assert-no-home-writes.ps1`）兜底。

## 4. 自测（可重复）

```powershell
node tools\sandbox\selftest-home-guard.cjs      # 20 项，含真实主目录写入被拒的实测
powershell -NoProfile -File tools\sandbox\proto-acl-guard.ps1   # ACL 原型，只在沙箱里的假 home 上做
```

`selftest-home-guard.cjs` 的输出（真机）：

```
[PASS] writeFileSync blocked  BLOCKED
...
[PASS] real home write refused  BLOCKED
[PASS] no marker file appeared in the real home
[PASS] read of the real home still works
[OK] home guard self-test passed
```

> 说明：自测里「真实主目录写入被拒」这一条是往 `D:\Users\bobowsh\SANDBOX-GUARD-PROBE-<pid>.txt`
> 写一个探针文件；拦截生效时文件根本不会被创建，脚本照样检查并在万一出现时立刻删除。
> 开发这个用例时曾经的错配（`NODE_OPTIONS` 没带上 `--require`）真的写出过一个探针文件，已当场删除并复验无残留。
