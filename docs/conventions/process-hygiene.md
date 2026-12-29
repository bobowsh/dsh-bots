# 进程与扫描的行为约定（DBOTS-155）

> 一句话：**别靠自己记得收拾**。动手前看路线，做完看退出码。
> 完整说明与实测数据见 [../process-hygiene.md](../process-hygiene.md)；工作树清理口径见 [../worktrees.md](../worktrees.md)；
> 重启前后核对见 [../restart-mcp-checklist.md](../restart-mcp-checklist.md)。

## 1. 起宿主就必须登记

- 沙箱里起 DSH 宿主 → 用 `tools\sandbox\start-sandbox-host.ps1`（自动登记、端口检查、起不来就收尸）。
- 已经手工起了 → `tools\sandbox\new-sandbox.ps1 <taskId> -HostPid <pid> -HostPort <port>` 补登记。
- 收尾 → `new-sandbox.ps1 <taskId> -Mode end`：**pid 真的没了、端口真的释放**才 exit 0。
- 交付前不许说「测完了」而宿主还在跑。

## 2. 7878 是主宿主的手机口

- 沙箱宿主一律不走 7878。
- 7878 被非主宿主占着 → 先 `scripts\reap-sandbox-hosts.ps1` 收拾，再起自己的宿主；不许硬抢。

## 3. 递归扫描只走封装

- 禁止裸 `Get-ChildItem -Recurse` 扫盘根 / `%TEMP%` / 用户主目录。
- 一律 `scripts\safe-scan.ps1 -Scope <目录> [-TimeoutSeconds 120] [-MaxItems 200000]`。
- 看到 `TRUNCATED - 已截断`（exit 3）时，结论只能说「看过一部分」，不许当「没有」。

## 4. 长跑查询前台等待 + 超时

- 不许留下后台 powershell 空转；要么前台等，要么带 `-TimeoutSeconds` 自己退。
- 起后台任务必须当场收掉（`Wait-Job -Timeout` → `Receive-Job` → `Remove-Job`）。
- 子进程会继承 stdout 句柄：起宿主必须走 `tools\sandbox\start-sandbox-host.ps1`（ShellExecute 创建、不继承任何句柄），
  别自己拼 `Start-Process`/管道，否则调用方的输出重定向会被宿主拖住不返回。

## 5. 巡检与报警口径

- 巡检：`powershell -NoProfile -File scripts\proc-health.ps1`，`exit 1` 就是**超限**，`exit 4` 是**采集失败**（不许当 0）。
- **禁止把「杀 MCP 链」作为清理动作**（2026-12-29 实测：杀 147 条旧链后宿主 3 分钟重起 130+35 份，
  工作集 2.3 GB → 34 GB、可用内存 18159 MB → 1142 MB）。MCP 份数超阈值只报，回收靠重启宿主或按需连接。
- **自动**（定时任务里）只允许清一类：沙箱宿主——父进程已消失 **且** 端口无 ESTABLISHED **且** 年龄 ≥
  `-MinAgeMinutes`（默认 120 分钟）才回收（`reap-sandbox-hosts.ps1 -Apply`）。
- 「判定卡死的一次性 shell（累计 CPU > 300s 且创建 > 30 分钟）」只在**有人看着**时清（`proc-health -Apply`，先 `-DryRun`）：
  长时间前台编译会被误判，定时任务里不跑它。
