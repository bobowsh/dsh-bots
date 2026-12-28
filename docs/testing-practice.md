# 测试与验收实践（Bot 团队约定）

> 测试跑在哪儿、截图放哪儿、跑完怎么收尾，三件事都写死，不靠记性。
> 沙箱目录与守卫脚本的权威说明在 `E:\dsbot-work\tools\SANDBOX-USAGE.md`（运维组维护），本文只补它没覆盖的部分。

## 1. 截图：默认输出到 `E:\tmp-verify\<任务ID>\shots`

### 踩过的坑（DBOTS-147 第 4 条）

Playwright / 浏览器 MCP 默认把截图写到它自己的 cwd 或下载目录，在本机就是 **`D:\LinkBots\data\workspace`** —— 那是用户运行实例的工作区，属于禁写区。截图落在那儿既污染用户的数据，又会在「守卫」检查里说不清是谁写的。

### 约定

| 项 | 值 |
| --- | --- |
| 验证根目录 | `E:\tmp-verify`（可用 `DSH_VERIFY_ROOT` 改） |
| 本次任务的目录 | `<验证根>\<任务ID>\`（任务 ID 就是 ticket id，例如 `t8cdu50sn`） |
| 截图目录 | `<验证根>\<任务ID>\shots\` |
| 绝对禁止 | `D:\LinkBots\data\workspace`、`D:\LinkBots` 下任何位置、用户主目录 |

### 怎么用

```powershell
# 起跑前先把目录定下来（不存在就建，打印绝对路径）
$shots = node scripts/shots-dir.mjs <任务ID>
# => E:\tmp-verify\<任务ID>\shots
```

- 截图/录像一律传**绝对路径**给 Playwright（`page.screenshot({ path: "$shots\01-list.png" })`），不要给它相对路径或让它走默认下载目录。
- 文件名带序号与场景：`01-task-list.png`、`02-detail-antialias.png`，报告里按序号引用。
- 断言类脚本（`scripts/shots-dir.mjs`）会拒绝 `D:\LinkBots`、`C:\Users\<name>`、`D:\Users\<name>` 作为验证根，并拒绝含路径分隔符的任务 ID；唯一的例外是 OS 临时目录（`TEMP`，单测要能跑），除它以外的 home 下路径一律拒绝。

### 证据

```
$ node scripts/shots-dir.mjs t8cdu50sn
E:\tmp-verify\t8cdu50sn\shots

$ node scripts/shots-dir.mjs ..\evil
shots-dir: FAIL — not a task id: ..\evil (letters, digits, - and _ only)

$ $env:DSH_VERIFY_ROOT='D:\LinkBots\data\workspace'; node scripts/shots-dir.mjs t8cdu50sn
shots-dir: FAIL — refusing a verify root inside the running install or a home folder: D:\LinkBots\data\workspace
```

## 2. 收尾清理：副本目录、截图、浏览器 profile 一并删

### 踩过的坑（DBOTS-147 第 5 条）

一轮验收下来会留下三种东西，谁都不记得删：

1. **隔离副本**：`E:\tmp-verify\<任务ID>\...` 或 `E:\dsbot-work\tmp-verify\<任务ID>\` 下的代码副本、解包出来的安装目录；
2. **截图与录像**：见第 1 节，落在 `<验证根>\<任务ID>\shots`；
3. **浏览器 profile**：Playwright 的 `userDataDir`、离屏 Chromium 的用户数据目录（登录态、缓存，几百 MB）。

残留的代价很实在：下次同名任务重跑会读到上一轮的状态（登录态、草稿、旧缓存），测出来的结论不可信；磁盘也会被慢慢吃掉。

### 分工先说清

**删除逻辑归运维组**（`tools/sandbox/` 的 `new-sandbox.ps1 -Cleanup` 与「关进程 → 重试 → 报残留」的可靠删除流程，见 bobowsh/dsh-bots#207）。本文只规定**测试这一侧必须先做什么、报告里必须写什么**，不另写一套删法。

### 收尾顺序（照这个次序，不要跳）

```powershell
# ① 先关窗口与进程，再删目录：文件仍被占用时删除会失败
#    逐项确认：隔离副本窗口、浏览器、被测程序（如 PowerPoint/资源管理器）、截图工具
Get-Process | Where-Object { $_.MainWindowTitle -match '<本轮窗口标题关键字>' } | Select-Object Id,ProcessName,MainWindowTitle

# ② 跑主目录守卫，留证据（退出码 0 才算干净；缺基线 exit 3 时按它的提示补拍）
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>

# ③ 删除交给运维组的收尾器（清只读 + 重试 + 列出残留），不要自己拼 Remove-Item
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID> -Cleanup

# ④ 收尾器管不到的、本轮自己起的目录，按它打印的残留清单逐个处理：
#    - 验证目录（截图 + 副本）：<验证根>\<任务ID>（默认 E:\tmp-verify\<任务ID>）
#    - 浏览器 profile：这轮单独给过的 userDataDir
#    删之前先确认路径就是上面这两个，不要用变量拼路径
```

- 第 ② 步必须在删除**之前**：守卫比的是主目录，与验证目录无关，但删目录前先留证据，出问题还能回看。
- 浏览器 profile 被占用导致删不掉时，先确认进程真的退出了（不是最小化），再按 bobowsh/dsh-bots#207 的重试流程走；仍删不掉的要在报告里写明残留路径与原因。
- 报告里固定附一行「**已关闭的窗口/进程清单**」，并声明无残留；有残留必须写明原因。

### 派单模板里必须带的三句

> 1. 先跑 `E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>`，在它给出的环境里跑测试（`. <沙箱>\env.ps1`），禁止写入 `D:\Users\bobowsh`、`E:\` 根、`D:\LinkBots`。
> 2. 截图一律落到 `E:\tmp-verify\<任务ID>\shots`（`node scripts/shots-dir.mjs <任务ID>` 拿路径），不得落到运行实例工作区。
> 3. 收尾按本文第 2 节：关窗口/进程 → 守卫 `-Mode end` → `new-sandbox.ps1 <任务ID> -Cleanup` → 清掉本轮验证目录与浏览器 profile；报告附「已关闭的窗口/进程清单」。
