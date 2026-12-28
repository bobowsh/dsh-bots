# 测试沙箱固定目录 + 防呆脚本（DBOTS-138，DBOTS-147③ 加固）

> 一句话：以后所有测试**只准**在 `E:\dsbot-work\sandbox\<任务ID>\` 里跑，跑完删掉，并用守卫脚本证明用户主目录没被动过。

- 仓库里的规范源（版本受控，改动走 PR）：`tools/sandbox/`
- 本机实际执行的副本（所有 bot 调用的路径）：`E:\dsbot-work\tools\`
- 同步方式：改仓库 → 过审查 → 把 `tools/sandbox/*` 覆盖到 `E:\dsbot-work\tools\`（改前先备份旧副本）

## 1. 固定目录约定（写死，不许改）

根目录：`E:\dsbot-work\sandbox\<任务ID>\`（任务 ID 就是 ticket id，例如 `tjndst89g`）

| 目录 | 指向的环境变量 |
| --- | --- |
| `E:\dsbot-work\sandbox\<ID>\home` | `DSH_HOME` |
| `E:\dsbot-work\sandbox\<ID>\userprofile` | `HOME`、`USERPROFILE` |
| `E:\dsbot-work\sandbox\<ID>\appdata\roaming` | `APPDATA` |
| `E:\dsbot-work\sandbox\<ID>\appdata\local` | `LOCALAPPDATA` |
| `E:\dsbot-work\sandbox\<ID>\temp` | `TEMP`、`TMP` |
| `E:\dsbot-work\sandbox\<ID>\work` | 测试脚本的建议工作目录（cwd） |

**禁止**在以下位置建任何临时内容：`E:\` 根目录、`D:\Users\bobowsh`（用户主目录）、`D:\LinkBots` / `D:\LinkBot`（运行实例）、任何已有仓库目录。脚本会硬拒这些路径。

## 2. 三个动作

```powershell
# ① 起沙箱（幂等：已存在就复用，不删数据）+ 顺手拍主目录基线
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>
#   它会在沙箱根目录生成 env.ps1，并在同一个控制台里打印可粘贴的 $env: 设置
#   DBOTS-147③ 起：基线由它自动拍（默认 E:\dsbot-work\sandbox\_guard\<规范化ID>.home-baseline.json）
#                  跳过用 -NoGuard（不推荐）
#   当前进程套用环境（必须在跑测试的同一个 shell 里执行）：
. E:\dsbot-work\sandbox\<任务ID>\env.ps1

# ② 测试后再拍一次并比对（有任何变化 exit 1 并列出差异）
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>

# ③ 收尾（先跑②再删；DBOTS-147③ 起自带删除器，会重试并告诉你删不掉的是哪个）
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID> -Cleanup

# 单拍基线（①已经做了，只有用 -NoGuard 起沙箱或换机器时才需要）
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode begin -TaskId <任务ID>
```

说明：本机**没有安装 pwsh 7**，只有 `powershell.exe`（Windows PowerShell 5.1），上面命令都用 `powershell -NoProfile -File`。守卫的 `-Mode end` 必须能看到基线（默认 `E:\dsbot-work\sandbox\_guard\<规范化任务ID>.home-baseline.json`）。

### 任务 ID 与基线 ID（DBOTS-147③）

- 任务 ID 不再硬卡：`t4tu9jnds (2)`、`t4tu9jnds#2` 这类写法会被规范化成 `t4tu9jnds-2`（空格/括号/`#`/中文 → `-`，连续 `-` 合并，首尾裁剪，首字符不是字母数字时补 `t`）。
- **路径分隔符仍然硬拒**（`..\bobowsh`、`a/b`、`c:` → exit 1）：那是穿越，不规范化。
- 基线按**规范化 ID** 归档，且去掉重跑后缀：`t4tu9jnds-rerun2`、`t4tu9jnds-round3`、`t4tu9jnds-retry1` 都命中 `_guard\t4tu9jnds.home-baseline.json`，多轮复验不用再整链同名。
- 重跑时 `new-sandbox.ps1` 会**重拍**基线（覆盖上一轮），这是想要的：`-Mode end` 比的是本轮开始时的主目录。

## 3. 派单必须带的原话

> **先跑 `new-sandbox.ps1 <任务ID>`（它会顺手拍主目录基线），再在它给出的环境里跑测试（`. <沙箱>\env.ps1`），收尾跑 `assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>` 并把退出码与输出贴进报告，最后跑 `new-sandbox.ps1 <任务ID> -Cleanup` 收尾；禁止在任何情况下写入 `D:\Users\bobowsh`、`E:\` 根或 `D:\LinkBots`。**

## 4. 正例 / 反例

**正例（本单自测实际输出，节选）**

```
[new ] E:\dsbot-work\sandbox\selftest-tjndst89g
...
[OK] baseline saved: E:\dsbot-work\sandbox\_guard\selftest-tjndst89g.home-baseline.json
[guard] baseline filed under 'selftest-tjndst89g' (rerun suffixes share it)
...
[OK] no change in D:\Users\bobowsh since baseline (...)     ← 守卫 exit 0
[clean] removed 'E:\dsbot-work\sandbox\selftest-tjndst89g'
```

**反例（小敏这次事故的形状）**：在 PowerShell 里用 `$home` 拼路径。

```
# 错：$HOME / $home 是 PowerShell 的只读自动变量，永远等于真实主目录，
#     即使已经把 $env:HOME 指到沙箱，它也**不会**跟着变。
$target = "$home\profile-copy"     # => D:\Users\bobowsh\profile-copy  ← 事故现场
Copy-Item .\profiles\* $target -Recurse -Force   # 把 .env / .credentials.yaml 覆盖掉

# 对：只用 new-sandbox.ps1 输出的绝对路径
$sandbox = 'E:\dsbot-work\sandbox\tjndst89g'
Copy-Item .\profiles\* (Join-Path $sandbox 'home') -Recurse -Force
```

自测已实测：设置了 `$env:HOME` 之后，同一进程里 `$HOME` 仍然打印 `d:\Users\bobowsh`；`[Environment]::GetFolderPath('UserProfile')` 与 `SHGetFolderPath(CSIDL_PROFILE)` 同样仍是 `d:\Users\bobowsh`，只有 `[IO.Path]::GetTempPath()` 跟着 `TEMP` 走。所以**脚本里禁止出现 `$home` / `~` / `$env:USERPROFILE` / `GetFolderPath` 当沙箱路径**，只用 `env.ps1` 里的绝对路径变量（建议自己命名 `$Sandbox`）。方案对比见 `docs/plans/sandbox-home-isolation.md`。

## 5. 防呆是两层

| 层 | 脚本 | 拒什么 |
| --- | --- | --- |
| 建目录前 | `new-sandbox.ps1` | 任务 ID 含路径分隔符/穿越；任何目标不 startsWith 沙箱根；任何目标等于/位于 `D:\Users\bobowsh`、`C:\Users`、`D:\LinkBots`、`D:\LinkBot` 下 → **exit 1，一个目录都不建** |
| 测试后 | `assert-no-home-writes.ps1` | 3 个敏感文件（`.env`、`.credentials.yaml`、`.anonymous-user-id`）的 size / mtime / sha256 前 8 位任一变；主目录顶层条目的新增 / 删除 / 类型变化 → **exit 1 并列出每条差异** |

基线口径：顶层条目默认只记 `名字 + 类型`（顶层的 `NTUSER.DAT`、`cache`、`Downloads` 等在大盘长期会话中会自然变动，记 size/mtime 会天天误报）。要更严可加 `-HashTopLevel`（顶层文件额外记 size/mtime/sha256 前 8 位）；已知会抖动的名字用 `-IgnoreNames 'name1','name2'` 排除。**限制**：快照只覆盖主目录顶层与 3 个敏感文件，深层目录里的写入查不出来——那是 `new-sandbox.ps1` 的路径断言负责的部分，两者配合用。

退出码：

| 码 | 含义 |
| --- | --- |
| 0 | 干净（或动作成功） |
| 1 | 发现差异（测试写进了主目录）/ 建目录被拒 / 清理后仍有残留 |
| 2 | 用法或 IO 问题 |
| 3 | **没有基线**（`-Mode end` 找不到基线；已改成打印可操作指引 + 列出既有基线，不再裸退 2） |

## 6. 脚本清单

仓库（规范源，走 PR）：

- `tools/sandbox/new-sandbox.ps1`
- `tools/sandbox/assert-no-home-writes.ps1`
- `tools/sandbox/sandbox-common.ps1`（ID 规范化 / 基线 ID，两个脚本共用）
- `tools/sandbox/selftest-sandbox.ps1`
- `tools/sandbox/SANDBOX-USAGE.md`（本文）

本机执行副本（覆盖到 `E:\dsbot-work\tools\`）：上面 5 个文件的同名副本。

## 7. 自测

```powershell
powershell -NoProfile -File E:\dsbot-work\tools\selftest-sandbox.ps1
# 期望末行：[OK] all self-test checks passed（exit 0）
```

自测覆盖：建目录/幂等重跑、自动拍基线、ID 规范化（`id (2)` → `id-2`）、`-rerunN` 共用同一份基线、禁写路径被拒、守卫识别伪造的主目录写入、缺基线 exit 3 且给出可操作命令、真实主目录 begin→end 干净、`-Cleanup` 删净。
