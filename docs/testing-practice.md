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
