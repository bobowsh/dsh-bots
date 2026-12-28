# 全量单测基线红（baseline failures）

这份清单记录 **本机（Windows + 中文 locale）上跑全量单测时本来就红的用例**，目的是让后来的人一眼分清「我改坏了」与「本来就红」。判回归只看**新增**红项，不看总数。

## 怎么跑

```powershell
# 建议在测试沙箱里跑（见 E:\dsbot-work\tools\SANDBOX-USAGE.md）
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>
. E:\dsbot-work\sandbox\<任务ID>\env.ps1
D:\nodejs\node.exe --test --test-reporter=spec test/*.test.mjs
```

## 基线（2026-12-28，base commit `fbecda0`）

| 项 | 值 |
| --- | --- |
| 命令 | `node --test --test-reporter=spec test/*.test.mjs` |
| 结果 | tests 1210 · pass 1183 · **fail 26** · skipped 1 |
| 环境 | **Windows 11 23H2**（`10.0.22631`）· Node **v24.14.1**（`D:\nodejs\node.exe`；PATH 里默认的 node 是 v24.22.3，照抄命令才对得上）· 系统 locale 中文（zh-CN）· 沙箱 `TEMP=E:\dsbot-work\sandbox\<任务ID>\temp` |
| 证据等级 | 本清单由两人在两台沙箱里独立复跑（A 级：命令与输出原文可复核）；「Linux CI 上这些是绿的」属**推断**（未在 Linux 上实跑），只作解释用 |
| 复现性 | 换两个提交（`fbecda0`、`0c8f8c5`）复跑同样 26 条，与分支无关 |

> 只跑单个文件时口径不同：`node --test test/client.test.mjs` = 300 条红 1 条（即下面第 E 类；修复在 PR #196，**未合并前在 main 上仍然是红**）。全量的 26 条里同样包含它。

> **表里的行号按 base commit `fbecda0` 记**。main 会继续前进（截稿时已到 `b78a205`，`test/host.test.mjs` 的同一批用例行号已经偏移，例如原来的 `:1072` 现在在 `:1102`）。核对时请**按用例名检索**，行号只当定位参考。

## 五类红 + 4 条未归类

### A 类 · POSIX 权限位 / 错误码假设（9 条）

产品在 POSIX 上以 `0600` 建文件、并用 `EACCES` 表达「写不进去」；Windows 上 `statSync(...).mode & 0o777` 恒为 `0666`（438），只读属性也不产生 `EACCES`。

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| the team app store | `test/apps.test.mjs:30` → `:43` | `438 !== 384` |
| the local port: mobile.json for the SSH side | `test/mobile.test.mjs:89` → `:101` | `438 !== 384` |
| switched off, mobile.json says so | `test/mobile.test.mjs:152` → `:159` | `438 !== 384` |
| Tailscale: pairing, claiming, revoking | `test/mobile.test.mjs:179` → `:214` | `438 !== 384` |
| needs are created, take tasks … | `test/needs.test.mjs:46` → `:64` | `438 !== 384` |
| projects are created with a suggested key … | `test/projects.test.mjs:38` → `:64` | `438 !== 384` |
| the relay passes a push on to APNs | `test/relay.test.mjs:91` → `:146` | `438 !== 384` |
| 0.25.5: a file sent in a chat app … | `test/routing-host.test.mjs:5041` → `:5060` | `438 !== 384` |
| a second corrupt file keeps the first set aside | `test/tickets.test.mjs:523` → `:544` | `AssertionError: Missing expected exception.` expected `/EACCES/` |

438 = `0o666`，384 = `0o600`。这些断言在 Linux CI 上应当是绿的（**推断，未在 Linux 实跑**）。同一个仓库里 `test/hooks.test.mjs:31` 已经写成 `if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)`，这 9 条只是漏了同样的守卫。

### B 类 · Windows 路径形态（4 条）

同一份数据里 `path` 用 `\`、`name` 用 `/`；路径末尾多一个分隔符；发送给聊天应用的文件名从相对名变成全路径。

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| a bot is not tied to a folder … | `test/files.test.mjs:36` → `:39` | `name: 'E:/dsbot-work/.../secret.txt'` vs `'E:\\dsbot-work\\...\\secret.txt'` |
| a folder is a full path to a folder that exists | `test/projects.test.mjs:26` → `:30` | `'...\\code\\app\\'`（末尾多 `\`）vs `'...\\code\\app'` |
| files: the picker starts in the folder … | `test/routing-host.test.mjs:3361` → `:3396` | 同上，`name` 的分隔符是 `/` |
| files a bot handed over follow its words … | `test/channels.test.mjs:378` → `:411` | `name` 由 `chart.png` 变成绝对路径，并多出一个 `denied.png` |

这一类和 A/D 不同：它可能是**产品**在 Windows 上没有把路径归一化（同一个文件同时以 `/` 与 `\` 两种写法出现），要修的话先判定是改产品还是改断言，别直接加平台守卫糊过去。

### C 类 · 中文 locale 文案（4 条）

测试把英文回复写死；本机 locale 是中文，产品输出中文，于是文案断言全部对不上（**不是**功能坏了）。

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| chat channels: a Telegram app connects, pairs … | `test/host.test.mjs:1028` → `:1072` | 期望 `/^Paired\./`，实际 `配对成功。你在这里发的消息会交给 Atlas（@atlas）。` |
| a turn that fails after Harness's retries … | `test/routing-host.test.mjs:946` → `:960` | 期望 `/^Couldn't reply: …/`，实际 `没能回复：调用模型失败（Connection error.）。稍后再发一次。` |
| a question in a turn that came from a chat … | `test/routing-host.test.mjs:2681` → `:2691` | 期望英文提问模板，实际 `Atlas（@atlas）想问你：…` |
| two questions waiting in one chat … | `test/routing-host.test.mjs:2801` → `:2810` | 期望 `2 questions are waiting for you…`，实际 `现在有 2 个问题在等你…` |

### D 类 · POSIX 专有可执行文件与目录假设（4 条）

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| small parsers: the model list … | `test/cli-agents.test.mjs:156` → `:167` | `'' !== '/usr/bin/claude'` |
| Claude Code continues its own session … | `test/cli-agents.test.mjs:436` → `:447` | `it works in the conversation's folder`: `false !== true` |
| a side request is one question with no tools … | `test/cli-agents.test.mjs:474` → `:480` | `false !== true` |
| local skills: a folder is scanned and linked once … | `test/host.test.mjs:1407` → `:1427` | `'E:\\home\\me\\x' !== '/home/me/x'` |

### E 类 · `legacyDone` 占位符（1 条）

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| task words: every stage, report status and action … | `test/client.test.mjs:6786` → `:6812` | `AssertionError [ERR_ASSERTION]: legacyDone`（actual 含 `{tickets} tasks`） |

守卫要求英文字典里任何一条都不含 `ticket`，而 `legacyDone` 文案的占位符仍叫 `{tickets}`。修法：占位符改 `{tasks}`（`client.js` 的 en/zh 词条与 `summary` 字段同名改），不动守卫。

**状态**：修复在 **PR #196**（`eda8753`）里，**尚未合并**。所以在 main 上跑，这一条仍然是红的；在 #196 的分支上跑，单文件 `client.test.mjs` 是 300/300，全量剩 25 条。本清单其余 25 条与它无关，别混在一起判。

### 未归类（4 条，尚不确定是平台差异还是真缺陷）

| 用例 | 位置 | 现象 |
| --- | --- | --- |
| bot_recall: a task waits for its sub-tasks … | `test/routing-host.test.mjs:2620` → `:2637` | 期望 `['queued', undefined, undefined]`，实际 `['working', 'idle', '2026-12-28T15:55:41.390Z']`（run_state 已提前变成 working） |
| needs: the router names a request once … | `test/routing-host.test.mjs:2958` → `:3008` | 期望 `Add a column for annual plans`，实际 `欧洲那份加上英国`（取到了别处的补充说明） |
| task page: a message to a task for a request … | `test/routing-host.test.mjs:4054` → `:4072` | 期望 `Check Safari too`，实际 `Fix the login bug` |
| a project task runs isolated in a git worktree … | `test/tickets-host.test.mjs:1063` → `:1099` | 期望 `task/tcr5v0hq4`，实际 `feat/38-isolated-task`（拿到的分支名不属于本例） |

这 4 条都表现为「取到了另一个用例的数据」，怀疑是同一进程内的模块级状态未被用例间清理（时序/顺序敏感），**没验证**，不要当成平台差异随手关掉。

> 表里的 task id、时间戳、消息原文（如 `tvso6t9ra`、`2026-12-28T15:55:41.390Z`、`欧洲那份加上英国`）**每次跑都不一样**，别拿它们去 grep；判据是「实际值看起来属于另一个用例」这个形状。

## 判断回归的方式

1. 改前先跑一次全量，把 `fail` 数与本清单逐条比对（顺序敏感的那 4 条尤其要按名字比，不要只比数量）。
2. 改动后同样跑全量，只接受「本清单之外的项」为新增；新增的红必须先解释清楚原因。
3. 单文件口径（如 `node --test test/client.test.mjs`）在 **#196 合入后**应当是 **0 条红**（合并前它会红 1 条，就是 E 类）；除此之外任何红都算回归。**别比总条数**：main 每加一个用例，这个数就变（截稿时单文件是 302 条，而 #196 是基于 `fbecda0` 的 300 条），比之前先确认你在哪个提交上。
