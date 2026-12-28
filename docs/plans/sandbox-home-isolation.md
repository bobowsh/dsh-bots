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
| **B. 收尾全盘 diff**：递归快照主目录（路径/大小/mtime，深度可限），与基线比对 | 否（事后发现） | 3–6 人时（体积、耗时、噪音都要处理） | 默认口径（只记路径+大小+mtime）连「同尺寸内容改写」和「深层目录写入」都看不见，只能证明**顶层结构没变**；窄版必须记 sha256 才算数。另：写了又删看不见；DSH/浏览器自己也在写，噪音大 | 低，但「天天有差异」会让人直接放弃看 |
| **C. 静态拦截（lint）**：脚本里出现 `$home` / `$HOME` / `~` / `[Environment]::GetFolderPath` / `SHGetFolderPath` 即判失败，测试入口统一先过这一关 | 否（但堵住已发生事故的形状） | 1–2 人时 | 看不到被测程序（node / DSH / 被测 Electron）内部的写入 | 低 |
| **D. 低完整性级别进程（Low IL）**：测试进程以 Low 完整性启动，主目录是 Medium，写入直接被 ACCESS_DENIED | **是（真正的强制）** | 1–2 人天（token 操作 + 沙箱目录要加 Low IL 可写 ACE） | 走服务/UAC 提升的子进程；某些程序在 Low IL 下启动即失败 | 中高：DSH 自身、Electron、Playwright 在 Low IL 下未验证 |
| **E. 独立 Windows 账户跑测试**：Known Folder 变成该账户的 profile，天然隔离 | **是** | ≈1 人天 + 每次要维护账户 | 小 | 高：bot 会话没有交互登录，要存凭据 —— 违反「不存密码」 |

## 4. 建议（等拍板）

**先落 A + C（1 天内、零风险），把 B 的窄版补上，D 单独立项评估。**

- **A** 放进 `env.ps1` 与 `new-sandbox.ps1` 的输出末尾：固定打印一段「本沙箱**不**能改变 Known Folder，脚本里只能用 `env.ps1` 给的绝对路径」并读回判定；等于把记忆里的规矩变成每次可见的提示。（以下「报警一多就被无视」是**推断**，不是实测；实测过的只有：A 类只报警、不阻止写入。）
- **C** 新增 `check-no-home-paths.ps1`：扫描指定的 `.ps1/.mjs/.cmd`，命中 `$home`、`$HOME`、`~` 拼接、`GetFolderPath`、`SHGetFolderPath` 就 exit 1。`selftest-sandbox.ps1` 里加正例/反例（反例就用 DBOTS-138 事故原形 `$target = "$home\profile-copy"`）。
- **B 窄版**：只快照「主目录顶层 + `.dsh`、`.agents`、`.config` 这类 DSH 会碰的目录（深度 2）」，用 mtime + size，不逐文件 hash；跳过 `AppData\Local\Temp`、浏览器缓存。这样既覆盖历史上真正被覆盖的那几个文件，又不至于天天报差异。
- **D** 作为中期目标：先在隔离副本上验证 DSH + Electron 能否在 Low IL 下跑起来，能跑再谈。

## 5. 需要用户拍板的三点

1. 先做 **A+C** 就够，还是**同时**要 B 的窄版（多 2–3 人时）？
2. D（Low IL）要不要立项验证？（要 1–2 人天，且可能因为 DSH/Electron 不支持而作废）
3. A 命中时是**硬失败**（直接不让跑测试）还是**红框警告**（允许继续，但报告里必须贴那段红框）？

## 6. 现状（别误会成已经落地）

- 本文件**只是方案**。截至提交时，A / B / C / D / E 五个方案在本仓库都**没有实现**；沙箱工具本身的加固在 #211（脚本）/ #216（文档）那条线上，和这里的方案不是同一件事——尤其是 **C（静态拦截 `$home` / `GetFolderPath`）尚未实现**，别因为别的 PR 合了就当 C 已经有。
- 沙箱脚本的规范源在仓库 `tools/sandbox/`，本机执行副本在 `E:\dsbot-work\tools\`（两份须一致，改仓库再覆盖）。
