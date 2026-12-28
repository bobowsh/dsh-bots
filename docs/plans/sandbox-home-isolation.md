# 沙箱挡不住真实主目录：写保护方案（DBOTS-147②，只定方案，未写代码）

> 一句话：`new-sandbox.ps1` 只把环境变量指到沙箱，**`$HOME` 和 Windows Known Folder API 仍然返回真实主目录 `D:\Users\bobowsh`**。这是唯一会**损坏用户数据**的一类卡点（DBOTS-138 之前真发生过 profile / `.env` / `.credentials.yaml` 被覆盖进主目录）。现在靠的是「脚本里禁用 `$home`」这条**规矩**，缺**自动拦截**。

## 1. 今天实测的原文（A 级证据）

PowerShell 5.1，先按 `env.ps1` 把环境指到沙箱，再读回：

```
PSVersion        : 5.1.22621.4391
$env:USERPROFILE : E:\dsbot-work\sandbox\txx1fk6t1\userprofile
$HOME            : d:\Users\bobowsh
[GetFolderPath(UserProfile)]          : d:\Users\bobowsh
[GetFolderPath(ApplicationData)]      : d:\Users\bobowsh\AppData\Roaming
[GetFolderPath(LocalApplicationData)] : d:\Users\bobowsh\AppData\Local
[GetFolderPath(MyDocuments)]          : d:\Users\bobowsh\Documents
[GetTempPath()]   : E:\dsbot-work\sandbox\txx1fk6t1\temp\
SHGetFolderPath(CSIDL_PROFILE): d:\Users\bobowsh
```

结论：**只有 `GetTempPath()` 跟着 `TEMP` 走**。`$HOME`、`Environment.GetFolderPath`、`SHGetFolderPath` 全部无视环境变量。

> 复现提示：`GetTempPath()` 只在**新进程**里跟随 `TEMP`。在同一个已打开的 PowerShell 窗口里改 `TEMP`，.NET 仍返回缓存值 —— 所以复现必须新开进程（`. env.ps1` 之后用 `powershell -NoProfile -Command "..."` 另起一个），否则在自己窗口里读不到上面那张表。

## 2. 为什么环境变量天生挡不住

| 读法 | 数据来源 | 认 `TEMP`/`USERPROFILE` 吗 |
| --- | --- | --- |
| `$env:APPDATA` 等 | 进程环境块 | 认 |
| `[IO.Path]::GetTempPath()` | 环境变量 `TMP`/`TEMP` | 认 |
| `$HOME`（PowerShell 变量） | 进程启动时由 Shell 初始化，之后**不再跟随** | 不认 |
| `[Environment]::GetFolderPath(...)` | Win32 `SHGetFolderPath` → Known Folder | 不认 |
| 各语言运行时的 `~` / `Path.home()` | 同上或注册表 | 不认 |

所以要的是**能证明「主目录没被写」或「写不进去」的机制**，不是再多设几个环境变量。

## 3. 候选方案与漏检面

| 方案 | 真的能阻止写入？ | 成本 | 漏检面 | 落地风险 |
| --- | --- | --- | --- | --- |
| **A. 前置硬断言**：`env.ps1` 应用后立刻读 `GetFolderPath(UserProfile)` / `SHGetFolderPath`，若仍等于真实主目录就打印红框并要求调用方显式确认（或直接失败） | 否（只报警） | 0.5 人时 | 「不知道自己在写主目录」的代码照写不误；报警一多就被无视 | 低 |
| **B. 收尾全盘 diff**：递归快照主目录（路径/大小/mtime，深度可限），与基线比对 | 否（事后发现） | 3–6 人时（体积、耗时、噪音都要处理） | 默认口径（只记路径+大小+mtime）连「同尺寸内容改写」和「深层目录写入」都看不见，只能证明**顶层结构没变**；要把这两类也纳入必须记 sha256（`-HashTopLevel` / `-Deep` 已有这一档）。另：写了又删看不见；DSH/浏览器自己也在写，噪音大 | 低，但「天天有差异」会让人直接放弃看 |
| **C. 静态拦截（lint）**：脚本里出现 `$home` / `$HOME` / `~` / `[Environment]::GetFolderPath` / `SHGetFolderPath` 即判失败，测试入口统一先过这一关 | 否（但堵住已发生事故的形状） | 1–2 人时 | 看不到被测程序（node / DSH / 被测 Electron）内部的写入 | 低 |
| **D. 低完整性级别进程（Low IL）**：测试进程以 Low 完整性启动，主目录是 Medium，写入直接被 ACCESS_DENIED | **是（真正的强制）** | 1–2 人天（token 操作 + 沙箱目录要加 Low IL 可写 ACE） | 走服务/UAC 提升的子进程；某些程序在 Low IL 下启动即失败 | 中高：DSH 自身、Electron、Playwright 在 Low IL 下未验证 |
| **E. 独立 Windows 账户跑测试**：Known Folder 变成该账户的 profile，天然隔离 | **是** | ≈1 人天 + 每次要维护账户 | 小 | 高：bot 会话没有交互登录，要存凭据 —— 违反「不存密码」 |

## 4. 建议（等拍板）

**先落 A + C（1 天内、零风险），把 B 的窄版补上，D 单独立项评估。**

- **A** 放进 `env.ps1` 与 `new-sandbox.ps1` 的输出末尾：固定打印一段「本沙箱**不**能改变 Known Folder，脚本里只能用 `env.ps1` 给的绝对路径」并读回判定；等于把记忆里的规矩变成每次可见的提示。（以下「报警一多就被无视」是**推断**，不是实测；实测过的只有：A 类只报警、不阻止写入。）
- **C** 新增 `check-no-home-paths.ps1`：扫描指定的 `.ps1/.mjs/.cmd`，命中 `$home`、`$HOME`、`~` 拼接、`GetFolderPath`、`SHGetFolderPath` 就 exit 1。`selftest-sandbox.ps1` 里加正例/反例（反例就用 DBOTS-138 事故原形 `$target = "$home\profile-copy"`）。
- **B 窄版**：**不要再自造一套口径**，直接按 #211 已落地的三档覆盖面用：默认（三个敏感文件的 size + mtime + sha256 前 8）、`-HashTopLevel`（主目录顶层文件哈希）、`-Deep` / `-DeepInclude` / `-DeepExclude`（全树，按名排除 `.cache`/`.rustup`/`.dsh`/`AppData`/`node_modules` 等）。实测口径（2026-12-29，用 #211 的脚本 `-Mode once` 只读跑）：`-Deep` 覆盖约 **6.5 万目录 / 37 万文件**，一次 **45–50 s**（随主目录增长会变）；默认 60 s 预算余量不大，建议显式传 `-DeepTimeBudgetSec 120`。规模不够时脚本会以 exit 2 报「deep 未完成」，不要当成「干净」。
- **D** 作为中期目标：先在隔离副本上验证 DSH + Electron 能否在 Low IL 下跑起来，能跑再谈。

## 5. 需要用户拍板的三点

1. 先做 **A+C** 就够，还是**同时**要 B 的窄版（多 2–3 人时）？
2. D（Low IL）要不要立项验证？（要 1–2 人天，且可能因为 DSH/Electron 不支持而作废）
3. A 命中时是**硬失败**（直接不让跑测试）还是**红框警告**（允许继续，但报告里必须贴那段红框）？

## 6. 现状（别误会成已经落地）

- 本文件**只是方案**。在 **main 上** A / B / C / D / E 都还没有落地；已经落在 **#211 / #216** 那条线上的东西要分开看，别重复劳动：
  - **B 已经实现**：`tools/sandbox/assert-no-home-writes.ps1` 就是本文的 B（同一套基线快照 + 收尾比对，默认三敏感文件 size+mtime+sha256 前 8、`-HashTopLevel` 顶层哈希、`-Deep` 全树、exit 0/1/2/3 与「覆盖不到的范围要说明」）。要补 B 请先看它，不要从零再写一套。
  - **第六种机制（A–E 之外，且是强制型）**：`tools/sandbox/sandbox-home-guard.cjs` 用 `NODE_OPTIONS=--require` 在 node 进程内拦写入（命中即抛），`proto-acl-guard.ps1` 是 ACL「拒绝写」的小原型。这两样**超出了用户对 ② 「先出方案」的授权**，要不要保留/拆出等 ② 拍板。
  - **C 仍未实现**：仓库 main 与 #211/#216 的文件清单里都没有 `check-no-home-paths.ps1`，别因为别的 PR 合了就当 C 已经有。
- 沙箱脚本**以 #211 分支的 `tools/sandbox/` 为准**（该 PR 合入后即仓库路径；main 上目前还没有这个目录），本机执行副本 `E:\dsbot-work\tools\` 靠 `sync-deployed.ps1` 覆盖（当前执行副本落后于 #211：只有 5 个文件，`assert` 只到 `-HashTopLevel`、无 `-Deep` 系列，还是旧版）。
