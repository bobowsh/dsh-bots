# 重启前后核对清单（MCP 份数与宿主端口）

> 用途：MCP 份数（`server-memory` / `@playwright/mcp`）**只能靠重启宿主或改成按需连接**才能真的降下来，
> 脚本杀链会反效果（实测：杀 147 条 >1 h 的链 → 宿主 3 分钟重起 130+35 份，node 工作集 2.3 GB → 34 GB，
> 可用内存 18159 MB → 最低 1142 MB）。所以重启是正经动作，要留前后对照。
>
> 今天 11:00 会准点关机，下次开机会自然收敛；**开机后按本清单核对一次**，把两组数字记下来即可。
> 背景与阈值见 [process-hygiene.md](process-hygiene.md)。

## 1. 重启前（关机前 5 分钟记录）

```powershell
# 一份完整快照（人看 + 留档）
powershell -NoProfile -File scripts\proc-health.ps1 -Md -OutFile E:\dsbot-work\tmp\pre-restart.md
powershell -NoProfile -File scripts\proc-health.ps1 -Json | Out-File -Encoding utf8 E:\dsbot-work\tmp\pre-restart.json
# 沙箱宿主账本（不要删，重启后还要对）
Get-Content E:\dsbot-work\sandbox\_hosts.json | Out-File -Encoding utf8 E:\dsbot-work\tmp\pre-restart-hosts.json
```

记录这几行（其余细节看上面两个文件）：

| 项目 | 重启前 |
|---|---|
| `mcp-server-memory` 链数 / 进程数 | |
| `@playwright/mcp` 链数 / 进程数 | |
| node.exe 总数 | |
| DSH 宿主（pid:端口，含孤儿） | |
| 端口 8525 / 7878 / 8641 / 8650 / 8613 归属 | |
| 页面文件已用 | |
| `proc-health` 退出码 | |

## 2. 重启后（开机后 10 分钟内）

```powershell
powershell -NoProfile -File scripts\proc-health.ps1 -Md -OutFile E:\dsbot-work\tmp\post-restart.md
powershell -NoProfile -File scripts\proc-health.ps1 -Json | Out-File -Encoding utf8 E:\dsbot-work\tmp\post-restart.json
# 只读看账本里有没有该回收的宿主（不要直接 -Apply，先看清单）
powershell -NoProfile -File scripts\reap-sandbox-hosts.ps1
```

| 项目 | 重启前 | 重启后 | 期望 |
|---|---|---|---|
| `mcp-server-memory` 链数 | | | 只剩当前会话的 1–2 份 |
| `@playwright/mcp` 链数 | | | 归零或 1 份 |
| node.exe 总数 | | | 明显下降（阈值 200） |
| 孤儿宿主数量 | | | 0（有就 `reap-sandbox-hosts.ps1 -Apply`） |
| 端口 7878 归属 | | | 主宿主（8525 同一个 pid 树） |
| `proc-health` 退出码 | | | 0 |

## 3. 判定口径

- 重启后 `proc-health` 仍 `exit 1`：先看哪一项超限；MCP 份数若已经降到个位数而 node.exe 仍 >200，
  说明还有别的泄漏源，另开单查，**不要**用杀链来压数字。
- `reap-sandbox-hosts.ps1` 报出「keep」的宿主：父进程还活着或端口有客户端，属于别人正在用的，
  只报不动，等它的 owner 收尾。
- 核对完把两组数字贴回对应卡片/issue，作为「重启确实回收了」的证据。
