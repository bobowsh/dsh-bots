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

### 收尾顺序（照这个次序，不要跳）

```powershell
# ① 先关窗口与进程，再删目录：文件仍被占用时删除会失败
#    逐项确认：隔离副本窗口、浏览器、被测程序（如 PowerPoint/资源管理器）、截图工具
Get-Process | Where-Object { $_.MainWindowTitle -match '<本轮窗口标题关键字>' } | Select-Object Id,ProcessName,MainWindowTitle

# ② 跑主目录守卫，留证据（退出码 0 才算干净）
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>

# ③ 删本任务的验证目录（截图 + 副本，一次删干净）
node scripts/shots-dir.mjs <任务ID> --clean
#   => removed: E:\tmp-verify\<任务ID>

# ④ 沙箱目录整个删（含 home / appdata / temp，由运维组的沙箱规范定义）
Remove-Item -LiteralPath 'E:\dsbot-work\sandbox\<任务ID>' -Recurse -Force

# ⑤ 浏览器 profile：若这轮单独给过 userDataDir，一并删
Remove-Item -LiteralPath '<本轮 userDataDir>' -Recurse -Force
```

- `node scripts/shots-dir.mjs <任务ID> --clean` 只删 `<验证根>\<任务ID>` 这一层，且拒绝 `D:\LinkBots`、home 等验证根；删不到就报 `already gone`，不会误删别的东西。
- 第 ② 步必须在第 ③④ 步**之前**：守卫比的是主目录，与验证目录无关，但删目录前先留证据，出问题还能回看。
- 报告里固定附一行「**已关闭的窗口/进程清单**」，并声明无残留；有残留必须写明原因。

### 派单模板里必须带的三句

> 1. 先跑 `E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>`，在它给出的环境里跑测试（`. <沙箱>\env.ps1`），禁止写入 `D:\Users\bobowsh`、`E:\` 根、`D:\LinkBots`。
> 2. 截图一律落到 `E:\tmp-verify\<任务ID>\shots`（`node scripts/shots-dir.mjs <任务ID>` 拿路径），不得落到运行实例工作区。
> 3. 收尾按本文第 2 节：关窗口/进程 → 守卫 `-Mode end` → `shots-dir.mjs <任务ID> --clean` → 删沙箱目录与浏览器 profile；报告附「已关闭的窗口/进程清单」。
