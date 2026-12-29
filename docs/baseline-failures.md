# 全量单测基线红（baseline failures）

这份清单记录 **本机（Windows + 中文 locale）上跑全量单测时本来就红的用例**，目的是让后来的人一眼分清「我改坏了」与「本来就红」。判回归只看**新增**红项，不看总数。

## 怎么跑

仓库里两个入口（`package.json` 的 `scripts`）：

```powershell
npm test                                     # = node --test test/*.test.mjs（全量；每个测试文件一个独立进程，默认并发跑）
npm run test:file -- test/memory.test.mjs    # 单个文件
```

注意这条命令**不是一个进程跑全部用例**：Node 的 test runner 给每个测试文件起一个子进程，且默认并发（`--test-concurrency=1` 才是串行）。跨文件的 `globalThis` / 模块级状态因此**不共享**，但跨文件的时序会互相影响。

`node --test test/` 这个目录形式自 Node 22 起已经不成立（Node 24 会把目录当模块解析，报 `Cannot find module`）；`test/*.test.mjs` 的 glob 由 Node 自己展开，PowerShell / cmd / bash 同一条命令都成立。

在本机隔离沙箱里跑（推荐）：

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

同一台机器上后续提交的复测（两种口径的定义见下一节）：

| commit | 口径 | 结果 |
| --- | --- | --- |
| `b78a205` | `npm test`（全量，TAP 口径：`tests` 含 `skipped`） | tests 1214 · pass 1187 · **fail 26** · skipped 1 |
| `b78a205` | `node scripts/test-baseline.mjs`（逐文件进程，`tests` = pass + fail，不计 `skipped`） | tests 1213 · pass 1186 · **fail 27** |
| `21515b0` | `node scripts/test-baseline.mjs`（逐文件） | tests 1243 · pass 1217 · **fail 26** |

**两列 `tests` 恒差 1 条，那是统计口径，不是跑法**：`scripts/test-baseline.mjs` 的 `tests` 列等于 pass + fail，而 `npm test`（Node 自带 runner，spec 汇总行 / TAP 的 `# tests`）的 `tests` 含 `skipped`（本仓库恒有 1 条 skipped）。同树实测（2026-12-29，`ff9d7e4` 的代码，`npm test` 与脚本各跑一次）：`npm test` = `tests 1244 / pass 1217 / fail 26 / skipped 1`，脚本 = `1243 / 1217 / 26`——差的这 1 条就是 skipped。要比就比「文件 + 用例名」的集合，别比 `tests` 总数；`21515b0` 的 26 条与 `b78a205` 的集合用 `--compare` 比是 `added 0`。

**`fail` 之间可能差 1 条**，那一条才是 flaky：`test/memory.test.mjs` 的 `squad storage round-trips alongside legacy bot, global and project notes with colliding ids` 是**已知 flaky**——`lib/memory.mjs:462-469` 的缓存键是 `mtimeMs * 1e6 + size`（`:465`）：`mtimeMs * 1e6` 约 1.8e18，早已超过 `Number.MAX_SAFE_INTEGER`（2^53），`size` 在浮点加法里被整个吞掉，所以**同一毫秒内的任何改写**（不必等长，更长的文本也一样）键都不变，读到旧值。单跑 `node --test test/memory.test.mjs` 本机复跑 20 次红 3 次；单次采样复现不出很正常，要写红率得多次采样（机理本身由确定性探针证实）。它的红率**随加载/时序变**，因此不是「跟跑法完全无关」：`npm test` 默认并发跑（多个文件子进程同时读写临时目录）与 `--test-concurrency=1` 串行跑的时机分布不同，红不红会跟着变；但同一个文件内的用例始终在同一个进程里，跨文件 `globalThis` 不共享。见 #239，修复在 **PR #240**（两者均未合并，main 上 `lib/memory.mjs:465` 仍是旧判据）。见到这一条单条出现时先当 flaky 处理（重跑或看 #239），别判成回归。

> **表里的行号按 base commit `fbecda0` 记**。main 会继续前进（截稿时已到 `b78a205`，`test/host.test.mjs` 的同一批用例行号已经偏移，例如原来的 `:1072` 现在在 `:1102`）。核对时请**按用例名检索**，行号只当定位参考。

## 2026-12-29 处置结果（DBOTS-153）

用户拍板「26 条一次全做」，逐条核实后的真伪与去处如下——**以本表为准**；下面各节保留 2026-12-28 的初判原文（行号按旧提交记），偏差最大的一段（B 类）已在原位改写成核定结论。

> 表里 9+4+4+4+1+5=27 而不是 26：按 `fbecda0` 那次基线，未归类的第 5 条（`test/memory.test.mjs` 的 flaky）当时是绿的，所以「26 条」只含前 4 条；它是同一份清单里的第 27 项，稳定性见 #239。

| 类 | 原判 | 核实后 | 处置 | 跟踪 |
| --- | --- | --- | --- | --- |
| A · 9 条 | POSIX 权限位假设 | 成立，纯测试缺失平台守卫 | 加 `process.platform !== 'win32'` 守卫（照 `test/hooks.test.mjs:31`） | #248 |
| B · 4 条 | 疑似产品没归一化路径 | **只有 1 条是产品缺陷**：B2（`lib/projects.mjs:96` 只剥正斜杠、`:97` 整盘守卫只认 `/`）。B1/B3/B4 都是**测试自己写错**：产品有意把 `name` 归一成 `/`（`lib/files.mjs:24` 的 `slashed`），测试却用 `join()` 拼期望值 / 用 `'/'` 切文件名 | B2 改产品（`cleanDir` 认两种分隔符 + 整盘按 `parse().root` 判）；B1/B3/B4 改测试 | #249 |
| C · 4 条 | 中文 locale 文案 | 成立，纯测试问题 | 把语言钉死成英文：`routing-host.test.mjs` 走 `boot({ config: { language: 'en' } })`，`host.test.mjs` 没有 per-test `boot`，要在模块级 `apply(h.ctx, {}, { platform: 'darwin' })`（`:114-116`）的**第二参数**上给 `{ language: 'en' }`（`index.js:558` 读 `cfg.language`）；不弱化成「任一语言」 | #250 |
| D · 4 条 | POSIX 专有路径假设 | 只有 3 条是测试假设（D2/D3/D4）。**D1 是产品契约缺陷**：`findBinary()`/`envFor()` 只对「候选文件名后缀」尊重注入的 `platform`，拆 `PATH` 用的仍是宿主 `node:path` 的 `delimiter` | D1 补齐产品（`posix`/`win32` 各取 `join`、`delimiter`），D2/D3/D4 改测试 | #251 |
| E · 1 条 | `legacyDone` 占位符 | 成立 | 修在 PR #196（占位符 `{tickets}` → `{tasks}`） | #195 |
| 未归类 · 5 条 | 怀疑用例间共享状态 | **全部证伪**：U1–U4 都是产品有意变更后测试未跟改（`index.js:4514-4518` 父任务让位、`index.js:2326` 的 `addAsk: !page`、`index.js:2991-2992` 的 branchName）；U5 是同毫秒缓存键 flaky | U1–U4 改测试构造/断言；U5 见 #239 与 PR #240 | #252 |

顺带查实、不在 26 条里的一条 Windows 真缺陷：`lib/delivered.mjs:68` 的 `f.path.endsWith('/'+name)` 在 Windows 上永不成立（bot 用「部分路径」交回本回合 `present` 过的文件会抛错，POSIX 上恰好成立所以基线没红），见 #253。

> 26 条里凡是「产品有意变更、测试没跟改」的（B1/B3/B4、U1–U4），修的是**测试**，不是把产品改回旧行为——判回归时别把它们当产品回归。**反过来不成立**：B2 与 D1 是产品缺陷，必须改产品，别照着这条去改断言把它们糊绿。

## 五类红 + 5 条未归类

下面各节保留 2026-12-28 的**初判原文**（含当时的行号与失败原文），真伪以上一节的处置表为准；B 类那段例外，已原位改写。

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

**处置（2026-12-29，见 #248）**：按上面这条先例补守卫，守卫带一行注释说明「Windows 上 mode 恒 `0o666`、chmod 不产生 EACCES」；`test/tickets.test.mjs` 的 `/EACCES/` 同理，**不许整条 `test()` 跳过**（守卫只包住平台不成立的那一行）。

### B 类 · Windows 路径形态（4 条）

同一份数据里 `path` 用 `\`、`name` 用 `/`；路径末尾多一个分隔符；发送给聊天应用的文件名从相对名变成全路径。

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| a bot is not tied to a folder … | `test/files.test.mjs:36` → `:39` | `name: 'E:/dsbot-work/.../secret.txt'` vs `'E:\\dsbot-work\\...\\secret.txt'` |
| a folder is a full path to a folder that exists | `test/projects.test.mjs:26` → `:30` | `'...\\code\\app\\'`（末尾多 `\`）vs `'...\\code\\app'` |
| files: the picker starts in the folder … | `test/routing-host.test.mjs:3361` → `:3396` | 同上，`name` 的分隔符是 `/` |
| files a bot handed over follow its words … | `test/channels.test.mjs:378` → `:411` | `name` 由 `chart.png` 变成绝对路径，并多出一个 `denied.png` |

**2026-12-29 核正**（见 #249）：这一类初判有一半是错的。

- **B1 / B3 / B4 是测试写错**，不是产品缺陷。产品**有意**把文件 `name` 归一成 `/` 形态（`lib/files.mjs:24` 的 `slashed()`，`:84` 两个分支都过它），跨平台展示才一致；错在测试用 `join()` 拼期望值（B1 `test/files.test.mjs:38`、B3 `test/routing-host.test.mjs:3437-3438` 的 `secret`/`theirs`），以及 B4 的假连接器与测试 helper 用 `'/'` 切文件名（Windows 上 `'d:\…\chart.png'.split('/').pop()` 返回整条路径）。B4 里「多出一个 `denied.png`」**不是拒绝逻辑失效**：错误表按文件名做键，名字被切错就查不到；真连接器的上传拒绝来自 API 响应。
- **只有 B2 是真产品缺陷**：`lib/projects.mjs:96` 的 `normalize(expanded).replace(/(.)\/+$/, '$1')` 只剥正斜杠，所以 `cleanDir('~/code/app/', home)` 在 Windows 上返回 `…\code\app\`（`path.win32.join(home, 'code/app/')` 先得到尾 `\`），尾 `\` 留在 `project.dir`；`:97` 的整盘守卫只认 `/`，实测 `cleanDir('D:\\')` 能通过。已按产品修：先 `parse().root` 兜住盘符根/共享根，再按宿主分隔符剥尾缀。（`~\code\app` 走不到这两行：`/:94/` 只展开 `~/`，`isAbsolute` 直接把它判成「不是全路径」并在 `:95` 抛错。）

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

**2026-12-29 核正**（见 #251）：D2/D3/D4 确实是测试的 posix-ism（`cwd.endsWith('/work')` 一类，同一文件自己就用 `join()` 生成期望值），改测试即可，但**不要用平台守卫把断言吞掉**——它们校验的是「cwd 落在会话目录里」「技能目录被读到」，任何平台都该校验。

**D1 不是测试假设，是产品契约缺陷**：`lib/cli-agents.mjs` 里注入的 `platform` 只被「候选文件名后缀」（`:123`）与「要不要扫 fnm/nvm」（`:121`）尊重，拆 `PATH` 用的却是宿主 `node:path` 的 `delimiter`（`:35`/`:117-119`），`join` 也是宿主形态（`:124`、`:132-137`、`:85-94`）。于是 `platform: 'linux'` + `PATH: '/bin:/usr/bin'` 在 Windows 上被 `split(';')` 成一个目录 → 返回 `''`。**按产品修**（`posix`/`win32` 各取 `join`/`delimiter`），不加平台守卫：守卫会让同一测试块里 fnm/nvm 那几条发现在 Windows 上永远不被验证。`envFor()` 同病（连 `platform` 形参都没有）。

### E 类 · `legacyDone` 占位符（1 条）

| 用例 | 位置 | 原文 |
| --- | --- | --- |
| task words: every stage, report status and action … | `test/client.test.mjs:6786` → `:6812` | `AssertionError [ERR_ASSERTION]: legacyDone`（actual 含 `{tickets} tasks`） |

守卫要求英文字典里任何一条都不含 `ticket`，而 `legacyDone` 文案的占位符仍叫 `{tickets}`。修法：占位符改 `{tasks}`（`client.js` 的 en/zh 词条与 `summary` 字段同名改），不动守卫。

**状态**：修复在 **PR #196**（`eda8753`）里，**尚未合并**。所以在 main 上跑，这一条仍然是红的；在 #196 的分支上跑，单文件 `client.test.mjs` 是 300/300，全量剩 25 条。本清单其余 25 条与它无关，别混在一起判。

### 未归类（5 条：2026-12-29 已全部查实，见下）

| 用例 | 位置 | 现象 |
| --- | --- | --- |
| bot_recall: a task waits for its sub-tasks … | `test/routing-host.test.mjs:2620` → `:2637` | 期望 `['queued', undefined, undefined]`，实际 `['working', 'idle', '2026-12-28T15:55:41.390Z']`（run_state 已提前变成 working） |
| needs: the router names a request once … | `test/routing-host.test.mjs:2958` → `:3008` | 期望 `Add a column for annual plans`，实际 `欧洲那份加上英国`（取到了别处的补充说明） |
| task page: a message to a task for a request … | `test/routing-host.test.mjs:4054` → `:4072` | 期望 `Check Safari too`，实际 `Fix the login bug` |
| a project task runs isolated in a git worktree … | `test/tickets-host.test.mjs:1063` → `:1099` | 期望 `task/tcr5v0hq4`，实际 `feat/38-isolated-task`（拿到的分支名不属于本例） |
| squad storage round-trips alongside legacy bot … | `test/memory.test.mjs` | **已知 flaky，红率随加载/并发变**：同一毫秒内的任何改写（不必等长——`size` 被浮点吞掉）都让 `lib/memory.mjs:465` 的缓存键（`mtimeMs * 1e6 + size`）不变，读到旧值（#239，修复在 PR #240） |

**2026-12-29 已全部查实**（见 #252）：结论与初判相反——**不是**共享状态、**不是**平台差异。

| # | 根因（证实） | 证据 | 处置 |
| --- | --- | --- | --- |
| U1 | 父任务等子任务时让出 worker 名额（DB-10，`index.js:4514-4518`，`713784b`）；测试的场景构造没跟上 | 临时注掉 `index.js:4518` 该用例 1/1 绿、复原 5/5 红（单一成因） | 改构造：先让 @forge 再开一张任务占满第二个名额，断言一条不动 |
| U2 / U3 | 任务页发言只记 supplements，不再追加 asks（`index.js:2326` 的 `addAsk: !page`，`4906a76`） | `taskPageSend`（`:2360-2374`）两分支都 `addAsk:false`；`GET /tickets/:id` 暴露 supplements（`:3027`） | 断言改读 `supplements.at(-1)` |
| U4 | `branchName` 就是 worktree 实际分支（`index.js:2991-2992`），`d6254011`（#48）后是 `feat/38-isolated-task`，与同一用例 `:1088-1089` 的断言互斥 | 整文件跑 34 条 1 红，红在 `:1099` | 断言改读 `t.worktree.branch` |
| U5 | 同毫秒缓存键碰撞（`lib/memory.mjs:465` 的 `mtimeMs * 1e6 + size`） | 见 #239 的确定性探针 | 修在 PR #240 |

「取到了另一个用例的数据」是**误判**：U2 的 `欧洲那份加上英国`、U3 的 `Fix the login bug` 都是**同一用例内更早写下的合法值**；U1 用 `--test-name-pattern` 单跑也红，进程里根本没有别的用例。

> 表里的 task id、时间戳、消息原文（如 `tvso6t9ra`、`2026-12-28T15:55:41.390Z`、`欧洲那份加上英国`）**每次跑都不一样**，别拿它们去 grep；判据是「实际值看起来属于另一个用例」这个形状。

## 逐文件计数（`scripts/test-baseline.mjs`）

```powershell
node scripts/test-baseline.mjs                      # 每个文件一个进程，打印逐文件表
node scripts/test-baseline.mjs --json out.json      # 机器可读基线（给下一轮比对用）
node scripts/test-baseline.mjs --md out.md          # 表格另存
node scripts/test-baseline.mjs --compare prev.json  # 只报「新增 / 已修复」，有新增则退出码 1
node scripts/test-baseline.mjs --files client.test.mjs,routing-host.test.mjs   # 只跑指定文件
```

`--compare` 按「文件 + 用例名」比集合，是判回归的推荐做法。下面是 `b78a205` 上逐文件跑的**一次快照**（每文件独立进程；`skipped` 不计入 `tests`）：

| 文件 | tests | pass | fail | 失败用例（首个断言） |
| --- | ---: | ---: | ---: | --- |
| `test/abilities.test.mjs` | 3 | 3 | **0** |  |
| `test/activity.test.mjs` | 4 | 4 | **0** |  |
| `test/apps.test.mjs` | 10 | 9 | **1** | `the team app store: added once, server names unique, kept for this user only, read by anot` |
| `test/asks.test.mjs` | 4 | 4 | **0** |  |
| `test/board-transfer.test.mjs` | 15 | 15 | **0** |  |
| `test/cards.test.mjs` | 22 | 22 | **0** |  |
| `test/channels.test.mjs` | 32 | 31 | **1** | `files a bot handed over follow its words to a chat app that takes files; one that cannot g` |
| `test/cli-agents.test.mjs` | 19 | 16 | **3** | `small parsers: the model list, a failure in the CLI's own words, the program on disk`<br>`Claude Code continues its own session, starts over when the log was rewritten or its sessi`<br>`a side request is one question with no tools and no session; a failure is said in the CLI'` |
| `test/client.test.mjs` | 302 | 301 | **1** | `task words: every stage, report status and action has English and Chinese` |
| `test/delivered.test.mjs` | 4 | 4 | **0** |  |
| `test/discord.test.mjs` | 22 | 22 | **0** |  |
| `test/discussions.test.mjs` | 9 | 9 | **0** |  |
| `test/embed.test.mjs` | 4 | 4 | **0** |  |
| `test/export-import.test.mjs` | 32 | 32 | **0** |  |
| `test/feishu.test.mjs` | 47 | 47 | **0** |  |
| `test/files.test.mjs` | 8 | 7 | **1** | `a bot is not tied to a folder: any file of this computer is referenced, by its full path` |
| `test/github-auth.test.mjs` | 14 | 14 | **0** |  |
| `test/github.test.mjs` | 12 | 12 | **0** |  |
| `test/hooks.test.mjs` | 9 | 9 | **0** |  |
| `test/host.test.mjs` | 48 | 46 | **2** | `chat channels: a Telegram app connects, pairs, routes messages and sends replies back`<br>`local skills: a folder is scanned and linked once, read live, and name clashes are skipped` |
| `test/images-host.test.mjs` | 10 | 10 | **0** |  |
| `test/legacy-extras.test.mjs` | 6 | 6 | **0** |  |
| `test/legacy-import.test.mjs` | 24 | 24 | **0** |  |
| `test/local-artifacts.test.mjs` | 2 | 2 | **0** |  |
| `test/logos.test.mjs` | 3 | 3 | **0** |  |
| `test/memory.test.mjs` | 27 | 26 | **1** | `squad storage round-trips alongside legacy bot, global and project notes with colliding id` |
| `test/mobile.test.mjs` | 9 | 6 | **3** | `the local port: mobile.json for the SSH side, the token on every request, no browser`<br>`switched off, mobile.json says so (not that Harness is closed); on again, a new token`<br>`Tailscale: pairing, claiming, revoking` |
| `test/needs.test.mjs` | 12 | 11 | **1** | `needs are created, take tasks and the person's words, and persist` |
| `test/persona-optimize.test.mjs` | 19 | 19 | **0** |  |
| `test/pr-approvals.test.mjs` | 4 | 4 | **0** |  |
| `test/projects.test.mjs` | 5 | 3 | **2** | `a folder is a full path to a folder that exists; ~ is the home folder`<br>`projects are created with a suggested key, numbered cards, checked fields, and persist` |
| `test/prompt.test.mjs` | 17 | 17 | **0** |  |
| `test/prs.test.mjs` | 20 | 20 | **0** |  |
| `test/relay.test.mjs` | 6 | 5 | **1** | `the relay passes a push from Bots on to APNs, encrypted, and the phone reads it` |
| `test/routing-host.test.mjs` | 146 | 138 | **8** | `a turn that fails after Harness's retries says so in the panel and the turn's chat; an emp`<br>`bot_recall: a task waits for its sub-tasks while one works or is queued; a queued or ended`<br>`a question in a turn that came from a chat is posted to that chat once, as plain text; a t`<br>`two questions waiting in one chat: a number alone does not say which, an option's words or`<br>`needs: the router names a request once for its parallel tasks; follow-ups and new work joi`<br>`files: the picker starts in the folder a conversation works in and looks anywhere; a messa`<br>`task page: a message to a task for a request is kept in the dispatcher's chat, naming the `<br>`0.25.5: a file sent in a chat app is saved in the shared workspace and referenced: the bot` |
| `test/shared-transfer.test.mjs` | 11 | 11 | **0** |  |
| `test/slack.test.mjs` | 31 | 31 | **0** |  |
| `test/team-migration.test.mjs` | 9 | 9 | **0** |  |
| `test/telegram.test.mjs` | 11 | 11 | **0** |  |
| `test/threads-host.test.mjs` | 17 | 17 | **0** |  |
| `test/threads.test.mjs` | 31 | 31 | **0** |  |
| `test/tickets-host.test.mjs` | 34 | 33 | **1** | `a project task runs isolated in a git worktree; its page shows path, branch, base, dirty a` |
| `test/tickets.test.mjs` | 28 | 27 | **1** | `a second corrupt file keeps the first one set aside; a file that cannot be read is never w` |
| `test/topics-memory.test.mjs` | 27 | 27 | **0** |  |
| `test/unfurl.test.mjs` | 14 | 14 | **0** |  |
| `test/updates.test.mjs` | 27 | 27 | **0** |  |
| `test/watchdog.test.mjs` | 14 | 14 | **0** |  |
| `test/worktree.test.mjs` | 29 | 29 | **0** |  |
| **合计** | **1213** | **1186** | **27** | |

> 这张表是 **`b78a205` 上的一次快照**，不是当前 main 的期望值：`test/memory.test.mjs` 那行（27 / 26 / 1）来自上面那条 flaky 用例——同一个提交重跑既可能出 27 / 26 / 1，也可能出 27 / 27 / 0（本机在 `21515b0` 之后的当前提交上两种都跑到过）；合计里的 1213 / 27 也随 main 新增用例变化（`21515b0` 是 1243 / 26）。核对时以你所在提交的实跑为准，只比集合。

## 判断回归的方式

1. 推荐：改前 `node scripts/test-baseline.mjs --json before.json`，改后 `--compare before.json`，接受标准是 **`added 0`**。
2. 没有存档时：改前先跑一次全量，把 `fail` 数与本清单逐条比对（顺序敏感的那几条尤其要按名字比，不要只比数量）。
3. 改动后同样跑全量，只接受「本清单之外的项」为新增；新增的红必须先解释清楚原因。
4. 单文件口径（如 `node --test test/client.test.mjs`）在 **#196 合入后**应当是 **0 条红**（合并前它会红 1 条，就是 E 类）；除此之外任何红都算回归。**别比总条数**：main 每加一个用例，这个数就变（截稿时单文件是 302 条，而 #196 是基于 `fbecda0` 的 300 条），比之前先确认你在哪个提交上。
