# 进程卫生：巡检、沙箱宿主 TTL、递归扫描约束（DBOTS-155）

> 起因：这台机器上 node.exe 涨到 500+、`mcp-server-memory` 整链 128 份、`@playwright/mcp` 35 份，
> 后台还有父进程已死但端口仍占着的 DSH 宿主。用户的原话是「下次不要再出这种问题」——
> 所以这里写的是**机制**：带判定与退出码的巡检、带登记表和 TTL 的回收、以及禁止裸全盘递归的封装脚本，
> 不是「大家记得收拾」。一条命令的输出就能当证据，定时任务可以据此报警。
>
> 姊妹文档：[worktrees.md](worktrees.md)（工作树只读审计与清理口径）。

相关脚本（全部可独立运行，PS 5.1 兼容）：

| 脚本 | 作用 |
|---|---|
| `scripts/proc-health.ps1` | 巡检：采集 + 阈值判定 + `-Apply` 只做两件安全动作 |
| `scripts/reap-sandbox-hosts.ps1` | 沙箱宿主 TTL 回收（父进程消失 且 端口无连接 才动） |
| `scripts/safe-scan.ps1` | 唯一允许的大目录递归封装（`-Scope` / `-TimeoutSeconds` / `-MaxItems`） |
| `tools/sandbox/start-sandbox-host.ps1` | 起沙箱宿主：端口检查 + 登记 + 起不来就收尸 |
| `tools/sandbox/new-sandbox.ps1 -Mode end` | 结束回读：pid 真的没了、端口真的释放，否则 exit 1 |
| `tools/sandbox/sandbox-hosts.ps1` | 登记表与被回收判据的唯一实现（上面几个脚本共用） |

---

## 1. 巡检：`scripts/proc-health.ps1`

默认**只读**。采集项：node.exe / cmd.exe 总数、MCP 份数（按整链计，分创建时间档）、DSH 宿主清单、
卡死的一次性 shell、端口归属、页面文件占用。

### 1.1 阈值（超限 exit 1）

| 项目 | 上限 | 判定 |
|---|---|---|
| `mcp-server-memory` 整链份数 | 60 | `>` |
| `@playwright/mcp` 整链份数 | 20 | `>` |
| 孤儿 DSH 宿主（父进程已消失） | 0 | `>` |
| 卡死的一次性 shell | 0 | `>` |
| node.exe 总数 | 200 | `>` |
| 页面文件已用 | 20 GB | `>` |

> MCP 份数为什么按「整链」算：一份 MCP 服务在 Windows 上是 `cmd.exe -> npx.CMD -> node(npx) -> node(server)`
> 四条进程，按进程数算会把 128 份读成 637 份，误判阈值。链 = 命令行命中 `server-memory` / `@playwright/mcp`
> 的那组进程里，最上面那个（父进程不命中的那个）。

### 1.2 用法

```powershell
# 人看
powershell -NoProfile -File scripts\proc-health.ps1
# 机器读 / 定时任务留档
powershell -NoProfile -File scripts\proc-health.ps1 -Json
powershell -NoProfile -File scripts\proc-health.ps1 -Md -OutFile E:\dsbot-work\tmp\health.md
# 演习：列出会动谁，一个都不杀
powershell -NoProfile -File scripts\proc-health.ps1 -Apply -DryRun
# 真动手（只清判定卡死的一次性 shell；MCP 链一份都不动）
powershell -NoProfile -File scripts\proc-health.ps1 -Apply
```

退出码：`0` 全部阈值内 / `1` 有超限 / `2` 用法错误 / `4` **采集失败（结论不完整）**。
任一采集器（进程表、TCP 表、页面文件、宿主登记表）失败都会 `exit 4`，且 4 优先于 1：
「我没看成」绝不能被定时报警读成「健康」。自测可用 `-Fixture <json> -InjectCollectorError <名字>` 复现 4
（该开关只在带 `-Fixture` 时有效，否则 `exit 2`）。

### 1.3 `-Apply` 只做一件事；MCP 链永不由脚本杀

**能做的只有一件**：结束判定为**卡死的一次性 shell**（`powershell` / `pwsh` / `cmd`，累计 CPU ≥ 300 s
且创建时间 ≥ 30 分钟）。孤儿宿主由 §2 的 `reap-sandbox-hosts.ps1` 收拾，不在本脚本的动作里。

永不碰：`LinkBots.exe`、主宿主（监听 8525 的那个）、正在跑的 `node --test`、PTC runtime、
本脚本自身及其父链。

**MCP 链：只报不杀（2026-12-29 起硬性禁止作为清理动作）。** 实测（DBOTS-155 / tzoxrd0rr）：

> 杀掉 147 条 >1 小时的 MCP 整链（148 个进程直接命中、587 个级联退出、0 漏杀）后，
> 宿主在 3 分钟内自动重连，重起 **130 份 memory + 35 份 playwright**；
> node 工作集 **2.3 GB → 34 GB**，可用内存 **18159 MB → 最低 1142 MB**，约 3 分钟才回落到 2.6 GB。

净效果是把「便宜的换出进程」换成「昂贵的热身进程」，比不清理更卡。所以：

- 份数超阈值只是**告警**，提示语固定写「需重启宿主回收，禁止脚本清理」；
- `-Apply` 会把 MCP 链整条列进「kept（未动）」，JSON 里带 `mcpAdvice`；
- 谁把「杀 MCP 链」写进脚本或定时任务，就是违反本约定。

真正需要回收的是**孤儿宿主**（父进程已消失、端口没人连），见 §2；MCP 的根治见 §6。

`-Apply` 结束后脚本会以子进程重跑一遍报告：打印的退出码描述的是**动作之后**的机器状态，不是动作之前。

### 1.4 自测用 `-Fixture`

`-Fixture <json>` 用一份合成的进程表跑判定（数组元素：`pid/ppid/name/cmd/created/cpuSec`），
用于证明「该报的报」：`-Apply` 与 `-Fixture` 同时给会被拒绝（exit 2），防止拿假数据去杀真进程。

```powershell
powershell -NoProfile -File scripts\proc-health.ps1 -Fixture tmp\health-fixture-bad.json   # exit 1
powershell -NoProfile -File scripts\proc-health.ps1 -Fixture tmp\health-fixture-ok.json    # exit 0
```

### 1.5 一键自测（含扫描/回收的退出码）

```powershell
powershell -NoProfile -File tools\sandbox\selftest-hygiene.ps1
```

7 条用例：干净进程表 exit 0、超阈值表 exit 1、`-Apply` + `-Fixture` 被拒 exit 2、
`safe-scan` 正常 exit 0 / `-MaxItems 1` 截断 exit 3 / 盘根被拒 exit 2、回收脚本只读 exit 0。
它在 `E:\dsbot-work\sandbox\_selftest` 下自建夹具，不写别处、不杀进程。

---

## 2. 沙箱宿主 TTL 与回收

### 2.1 登记表 `<SandboxRoot>\_hosts.json`

每条记录：`taskId / pid / port / sandbox / startedAt / registeredAt / parentPid / command / status`。
它放在**沙箱根下、每个任务目录旁边**，清理某个任务目录不会连带删掉账本。

起宿主的正规路径是 `start-sandbox-host.ps1`（自动登记）；已经手工起了宿主就用
`new-sandbox.ps1 <id> -HostPid <pid> -HostPort <port>` 补登记——它会先校验「pid 活着、那个端口确实是它在监听」。

### 2.2 回收判据（唯一口径）

一个宿主**只有同时满足**下面三条才会被回收：

1. 父进程已经消失（没人再拥有它）；
2. 它**所有**监听端口上都没有 ESTABLISHED 连接（没人在跟它说话）；
3. 年龄 ≥ `-MinAgeMinutes`（**默认 120 分钟**）。

第 3 条是 2026-12-29 复审补的：宿主由 `start /b` 拉起，父进程第一秒就消失，所以「父进程还在」根本挡不住
「刚起 3 分钟、页面在重连、此刻恰好 0 个 ESTABLISHED」的活宿主。**定时清扫必须用默认 `-MinAgeMinutes 120`**；
要清刚起的宿主就人工带上 `-MinAgeMinutes 0` 并先看报告。

不满足的一律**保留并列出理由**。杀掉还有客户端的宿主 = 打断别人正在跑的会话，TTL 清扫不做这种判断。
另外：`pid` 被别的进程复用（`startedAt` 与 CreationDate 差 > 2 秒）时判 `stale(reused)`，既不回收也不从账本里抹掉。

```powershell
powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1            # 只报告
powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -Apply      # 回收
powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -TaskId <id> -Apply -Json
```

除了登记表，它还会**按路径发现**宿主（可执行文件/命令行在沙箱根下的 node 进程且确实在监听），
所以登记表之前就漏下的、用沙箱内 node 起的宿主也在覆盖范围内。**已知局限**：用 `D:\LinkBots` 自带的 node
起的真 DSH 宿主，命令行里没有沙箱路径（沙箱只体现在 `DSH_HOME`），发现式扫描看不到它——这种只能靠登记表，
这也是「起宿主必须登记」的原因。回收后要**回读**：pid 没了且端口不再 LISTEN 才算完；没回读成功就 `exit 1`。

### 2.3 结束必须证明：`new-sandbox.ps1 -Mode end`

```powershell
powershell -NoProfile -File tools\sandbox\new-sandbox.ps1 -TaskId <id> -Mode end
```

对登记的每个宿主回读 `pidGone` / `portReleased`，全过 exit 0，否则 exit 1 并指出还活着的 pid 与端口。
`cleanup-sandbox.ps1` 删目录成功后也会做同一道回读：**目录删干净 ≠ 收尾干净**，宿主还活着就 exit 1。

### 2.4 端口约定（写死）

| 端口 | 归属 |
|---|---|
| 8525 | 主宿主（用户当前在用的那个） |
| 7878 | **只归主宿主**（手机口） |
| 8641 / 8650 / 8613 / 8660 / 8671 … | 测试/沙箱宿主自选 |

`start-sandbox-host.ps1` 与 `new-sandbox.ps1 -HostPort` 都会在起宿主前检查 7878：
- 沙箱宿主想用 7878 → 直接拒绝；
- 7878 被**沙箱宿主或非主宿主**占着 → 拒绝启动并点名占用者，先 `reap-sandbox-hosts.ps1` 收拾；
- 7878 被主宿主占着 → 正常，继续。

> 本机实测过一次真实违规：orphan 宿主（pid 3636，父进程已消失）占着 7878，而主宿主是 8525——
> 显示器上没人注意，主宿主却开不了手机口。这正是这条约定要挡的情况。

---

## 3. 递归扫描：只许走 `scripts/safe-scan.ps1`

### 3.1 禁止

- 禁止裸 `Get-ChildItem -Recurse` 扫全盘 / 盘根 / `%TEMP%` / 用户主目录；
- 禁止把这种扫描丢到后台空转（`Start-Job`、`& ... | Out-Null` 后不管、留给下一次）。
  一次全盘 `-Recurse` 在本机实测可以跑几分钟到十几分钟，被杀之后留下的 powershell 就是「卡死的一次性 shell」的来源。

### 3.2 封装脚本

```powershell
powershell -NoProfile -File scripts\safe-scan.ps1 -Scope E:\dsbot-work\sandbox
powershell -NoProfile -File scripts\safe-scan.ps1 -Scope E:\tmp-verify -TimeoutSeconds 30 -Json
powershell -NoProfile -File scripts\safe-scan.ps1 -Scope D:\Users\bobowsh -MaxItems 50000 -Depth 2
```

- `-Scope` 必填，盘根（`C:\`、`E:\`）直接拒绝（exit 2）；
- `-TimeoutSeconds` 默认 120；
- `-MaxItems` 默认 200000 条；
- 到点或到量就**自己停下**并打印 `TRUNCATED - 已截断`，`exit 3`，JSON 里带 `truncated / truncationReason / elapsedSec`。

`exit 0` 才代表「整棵树走完了」；`exit 3` 的结论只能当「看过一部分」，不许当「没有这个文件」。

### 3.3 长跑的一次性查询

前台等待 + 显式超时，永远是这两条之一：

```powershell
# 有封装就走封装
powershell -NoProfile -File scripts\safe-scan.ps1 -Scope <dir> -TimeoutSeconds 60
# 没有封装：前台跑，自己带超时，超时就自己退出并说明「已截断」
$job = Start-Job { ... }   # 仅当必须并行时
Wait-Job $job -Timeout 60 | Out-Null; Receive-Job $job; Remove-Job $job -Force
```

不许出现「起了个 powershell 在后台转，人先走了」——巡检脚本里「卡死的一次性 shell」这一项专门抓这种。

**一条实测的坑（已修）**：子进程会继承调用方的 stdout 句柄，所以「起了宿主就返回」的调用方会一直等管道 EOF。
实测：`powershell -File start-sandbox-host.ps1 *> log` 在旧实现下 20 秒都不返回、日志还是空的——因为宿主
把调用方那个重定向句柄一起继承了。现在的做法：宿主由 ShellExecute（`WScript.Shell.Run`）创建、句柄一点都
不继承；日志由 `cmd` 自己 `>>` 打开；`start /b` 让 cmd 立刻退出，宿主的父进程随即消失（正好符合 TTL 的
「父进程已消失」），pid 从监听端口反查。`tools\sandbox\selftest-hygiene.ps1` 有一条用例专门守这个：
启动脚本退出后日志必须在 6 秒后仍然变大、进程仍然活着。

---

## 4. 定时巡检（接入方式）

每 2 小时跑一次，两条命令、两个退出码，交给调度侧判断：

```powershell
powershell -NoProfile -File scripts\proc-health.ps1 -Md -OutFile E:\dsbot-work\tmp\health-<ts>.md   # exit 0/1/4
powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1 -Apply -MinAgeMinutes 120                  # 只清「孤儿 + 无连接 + 超过 2 小时」的宿主
```

- `proc-health` 报 `exit 1` 时，先看输出里哪一项超限；`exit 4` 时先修采集（这时任何结论都不作数）；
- 定时任务只做**报告**与**孤儿宿主回收**（`reap-sandbox-hosts.ps1 -Apply`，并且**必须带 `-MinAgeMinutes 120`**，默认值就是 120），
  **不在定时任务里跑 `proc-health -Apply`**：
  它的判据里有「累计 CPU + 时长」，长时间前台编译会被误判成卡死，必须有人看一眼再动（见 §7）；
- **不许杀 MCP 链**，也不重启任何宿主；
- 报告留在 `E:\dsbot-work\tmp\health-<ts>.md`，需要时按时间点回溯。

---

## 5. 本机实测快照（2026-12-29 08:44，只读）

```
processes 1152   node.exe 532   cmd.exe 335
[BREACH] mcp-server-memory chains = 132 (limit > 60)   [<1h 131 | 1-3h 1 | 3-6h 0 | >6h 0]
[BREACH] mcp-playwright chains   = 35  (limit > 20)    [<1h 35 | 1-3h 0 | 3-6h 0 | >6h 0]
[BREACH] orphan DSH hosts         = 1  (父进程已死、端口无连接)
[ok    ] stuck one-shot shells    = 0
[BREACH] node.exe total           = 532 (limit > 200)
[ok    ] page file used           = 13 GB (limit > 20 GB)
```

结论：本机当时**已经超限 4 项**，这份工具上线前的默认状态就是「不合规」。8 时 25 分那次快照里
`>6h 53` 的旧链在 8 时 44 分已经全部变成 `<1h`——这正是「杀了就被重起」的直接证据（那份旧链已被 tzoxrd0rr 清过一轮）。

## 6. MCP 份数怎么才能真的降下来（等用户拍板，本单只出方案）

1. **择机重启一次 LinkBots / DSH 宿主**（最干净）：一次性回收全部 MCP 连接与孤儿宿主，无需杀进程；
   代价是当前会话中断、需要重连，按 [restart-mcp-checklist.md](restart-mcp-checklist.md) 记录重启前后的数字。
2. **DSH 侧改成「按需连接」**（根治）：把 `server-memory` / `@playwright/mcp` 从「每个会话挂一套」改成
   「按需连接 + 空闲超时释放」，需要上游或我们改插件；改动面在插件，不在本单。

两条路都不属于「脚本清理」。今天 11:00 准点关机、下次开机也会自然收敛——不必再杀第二轮。

## 7. 已知限制（未验证项照实说）

- `-Apply` **不动 MCP 链**（设计如此，见 §1.3），所以它压不下本机当前的 MCP 份数；那部分是 §6 的事
  （宿主生命周期已做 TTL，会话侧的 MCP 复用未做）。
- 页面文件占用在 17–27 GB 之间波动（同一小时内实测两次差异很大），阈值 20 GB 是**会来回跳**的项，
  报警时应结合 node.exe 总数一起看。
- 「卡死的一次性 shell」判据是 CPU+时长，不看它在算什么；开工时间很长的编译类前台命令会被误报——
  所以 `proc-health -Apply` **只在有人看着的时候用**（先 `-DryRun` 看清单），定时任务里不跑它（见 §4）。
- 定时巡检尚未挂上（等放行），本文写的是接入方式。

---

参见：[docs/worktrees.md](worktrees.md)｜[docs/conventions/process-hygiene.md](conventions/process-hygiene.md)（团队约定简版）
