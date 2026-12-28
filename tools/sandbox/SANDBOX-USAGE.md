# 测试沙箱使用规范（DBOTS-138 起，DBOTS-147 修订）

> 一句话：所有测试**只准**在 `E:\dsbot-work\sandbox\<任务ID>\` 里跑，跑前自动拍主目录基线，
> 跑后用守卫脚本比对并**按下面的口径写进报告**，最后用 `cleanup-sandbox.ps1` 收尾。

工具源码在仓库 `tools/sandbox/`，本机运行副本在 `E:\dsbot-work\tools\`。
改完源码同步到运行副本：`powershell -NoProfile -File tools\sandbox\sync-deployed.ps1 -Apply`。

## 1. 固定目录约定（写死，不许改）

根目录：`E:\dsbot-work\sandbox\<任务ID>\`

| 目录 | 指向的环境变量 |
| --- | --- |
| `<ID>\home` | `DSH_HOME`、`SANDBOX_HOME` 建议值 |
| `<ID>\userprofile` | `HOME`、`USERPROFILE` |
| `<ID>\appdata\roaming` | `APPDATA` |
| `<ID>\appdata\local` | `LOCALAPPDATA` |
| `<ID>\temp` | `TEMP`、`TMP` |
| `<ID>\work` | 测试脚本的 cwd；守卫日志 `work\home-writes.log` 也在这里 |

**禁止**在 `E:\` 根、`D:\Users\bobowsh`、`D:\LinkBots` / `D:\LinkBot`、任何仓库目录里建临时内容。
`new-sandbox.ps1` 与 `cleanup-sandbox.ps1` 都硬拒这些路径（exit 1 / exit 2，一个目录都不建/不删）。

**`-Root` 只能指到 `E:\dsbot-work\sandbox` 或它下面的目录**（DBOTS-147 复审收口）：
`-Root 'E:\'`、`-Root 'D:\Users'`、`-Root 'E:\dsbot-work\dsh-bots'`（仓库里）一律拒绝，
一个目录都不建/不删。这条同时决定 `cleanup-sandbox.ps1` 能删哪里——能不能删和能不能建用的是同一条规则、
同一个 helper（`tools/sandbox/sandbox-common.ps1`）。

基线放在 **`<Root>\_guard\`**（默认就是 `E:\dsbot-work\sandbox\_guard\`），文件名按**规范化后的**任务 ID：
`<id>.home-baseline.json`：每个实例各存一份，`<id>-rerun2` 与 `<id>` **互不共享**
（`Get-NormalizedTaskId` 只做规范化、不剥 `-rerunN`；用 `-Round 2` 跑的那轮要按 `<id>-rerun2` 收尾）；
`new-sandbox.ps1` 把当前 `-Root`
用 `-BaselineDir` 传给守卫，非默认 `-Root` 也找得到、删得掉。

## 2. 一次完整流程（四个动作）

```powershell
# ① 起沙箱：建目录、拍基线、武装写拦截、打印探测结果（幂等，已存在就复用）
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>
#    多轮复验用这一行，不要换一个新 ID 假装是新任务：
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID> -Round 2   # -> <任务ID>-rerun2

# ② 套用环境（必须在跑测试的同一个 shell 里）
. E:\dsbot-work\sandbox\<任务ID>\env.ps1

# ③ 跑测试……

# ④ 收尾：先比对，再删
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>
powershell -NoProfile -File E:\dsbot-work\tools\cleanup-sandbox.ps1 -TaskId <任务ID>
```

`new-sandbox.ps1` 已经把 ① 里的「拍 begin 基线」自动化了，**不要再手工跑 `-Mode begin`**；
只有 `-NoBaseline` 或基线写失败时输出里才会提示补拍。

## 3. 口径（报告必须照这个写）

### 3.1 退出码

| 退出码 | 含义 | 报告里怎么写 |
| --- | --- | --- |
| `0` | 守卫在**这次比对窗口内**没有发现主目录变化 | 「守卫 exit 0（= 快照窗口内无写入，不等于全程没写）」 |
| `1` | 发现差异，已逐条列出 | 「守卫 exit 1 + 差异清单」（必须贴清单，不许只写「有差异」） |
| `2` | 用法/IO 问题：home root 不存在、路径不收、`-Deep` 超时间预算没走完 | 「守卫未生效（exit 2）→ 本次**不能**判为无写入」 |
| `3` | **没有基线**：这次运行压根没有可比对的证据（`-Mode begin` 没跑过 / ID 或 `-BaselineDir` 不一致） | 「守卫未生效（exit 3，无基线）→ 本次**不能**判为无写入」 |

`exit 3` 不会只丢一个裸错误码：它会打印期望的基线路径、**两条恢复命令**
（`new-sandbox.ps1 <ID>` / `assert-no-home-writes.ps1 -Mode begin -TaskId <ID>`）、
`_guard` 下**既有基线里最新的 5 个**（带 UTC 时间），并在没有以该 ID 开头的基线时明确写
「任务 `<ID>` 从没跑过 `-Mode begin`」。看到 exit 3 就照那两条命令补拍基线再跑测试，
**不许**把「没基线」写成「无写入」。

### 3.2 「exit 0」到底证明了什么

**exit 0 只代表「最后一次 `-Mode end` 与基线之间，被快照覆盖的范围里没有变化」。**

它**不**等于「本次测试没有写过真实主目录」，至少要扣掉这些：

1. 测试开始时还没拍基线（基线是 begin 的时点，写在那之前的看不见）；
2. 写入后又删除或改回原样（名字/大小/mtime 都回到基线）——深层条目没有哈希兜底；
3. **排除清单里的目录**（高频缓存，见 §4.2），写进去不报；
4. 通过 junction / 硬链接绕过的路径，递归时不跟随（见 §4.3）；
5. 写进了主目录**以外**的禁区，例如 `D:\LinkBots`、`E:\` 根——守卫只盯 `HomeRoot`；
6. 超时间预算没走完的子树——这种情况**不会**给出 exit 0，而是 exit 2（见 §4.1）。

所以报告里的标准写法是：

> 守卫 `-Mode end -TaskId <ID>` → **exit 0**，快照覆盖范围内无变化；本次未覆盖范围：`<按 §4 抄>`，
> 另：Node 写拦截已武装（或：未武装，已人工确认测试只用沙箱绝对路径）。

### 3.3 命令里必须带的两句

> 先跑 `new-sandbox.ps1 <任务ID>`，再 `.` 沙箱的 `env.ps1` 在沙箱里跑测试，
> 收尾跑 `assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>` 与 `cleanup-sandbox.ps1 -TaskId <任务ID>`，
> 把两次退出码与输出贴进报告；禁止写入 `D:\Users\bobowsh`、`E:\` 根、`D:\LinkBots`。

## 4. 守卫覆盖什么、不覆盖什么

### 4.1 覆盖

* 3 个敏感文件（`.env`、`.credentials.yaml`、`.anonymous-user-id`）的 size / mtime / sha256 前 8 位；
* 主目录顶层条目的新增 / 删除 / 类型变化；
* `-HashTopLevel`：顶层文件额外记 size/mtime/sha256；
* **`-Deep`（DBOTS-147 新增，#204 / PR #231）**：递归比对每个子目录与文件（只记 `size + mtime ticks`，不哈希）；
  目录时间戳有 ±2s 容忍（NTFS 建条目后 ~1ms 内会补写目录时间），文件的 size/mtime 严格比较；
* `-DeepTimeBudgetSec`：递归的时间预算（默认 60s；`new-sandbox.ps1` 传 300s）。**超预算一律 exit 2**
  （「无法判定」），并列出没走完的子树；截断时**抑制 REMOVED 类差异**（没走到 ≠ 文件消失），ADDED / 变更照常报；
* 基线 schema 升为 `dsh-sandbox-home-guard/2`；`-Deep` 的大条目表单独存成 `<基线>.deep.json` 旁边那个文件，
  `cleanup-sandbox.ps1` 会连它一起删。旧 `/1` 基线带 `-Deep` 跑会明确要求重拍（exit 2）；
* 基线存放目录由 `-BaselineDir` 决定（默认 `<沙箱根>\_guard`，`new-sandbox.ps1` 自动传当前 `-Root`）；
  `-Mode end` 找不到基线是 **exit 3**（不是 exit 2），并给出补拍命令。

### 4.2 排除清单与理由（`-Deep` 默认排除，`-DeepInclude` 可加回）

这些目录在**盘上长期会话**里每几秒都在变，纳进来只会天天空报，把真信号淹掉：

| 目录 | 为什么排除 |
| --- | --- |
| `<home>\.cache` | 各种工具缓存（实测 7,950 个文件 / 22.6 GB），随时写 |
| `<home>\.rustup` | 实测 217,200 个文件，cargo 构建时整树更新 |
| `<home>\.dsh`、`<home>\.dsh*` | 活跃 DSH home（19.6 万文件 / 10.4 GB）+ 各种旧副本（`.dsh-editor`/`.dsh.bak`/`.dsh222`），各自实例在写 |
| `<home>\AppData`、`<home>\cache`、`<home>\npm-cache`、`<home>\.npm`、`<home>\.pnpm*` | 包管理与应用缓存 |
| `<home>\node_modules` | 依赖目录，安装类测试必写 |
| `<home>\.nuget`、`<home>\.cargo`、`<home>\.bun`、`<home>\.unsloth`、`<home>\.lmstudio` | 包/模型缓存（实测 `.nuget` 7,265 文件 457 MB、`.bun` 26,212、`.unsloth` 21,313），构建与下载在写 |
| `<home>\.codebase-cli`、`<home>\.pi`、`<home>\.pi-lens`、`<home>\.codegraph`、`<home>\.qoder*` | 编辑器/agent 的索引与会话缓存（实测 58,680 / 50,510 / 11,107 文件），随用随写 |
| `<home>\.vscode`、`<home>\.git` | 编辑器状态与仓库元数据（任意深度都排除），每次 git 调用都会刷新 |
| 文件：`NTUSER.DAT*`、`ntuser.ini` | 系统落盘节奏，不是测试写的 |

排除清单是**可审计的**：`-DeepExclude` **整体替换**默认清单、`-DeepInclude` 反选（按名或相对路径），
守卫每次运行都会把「本次实际用的清单 + 每条理由」打出来，报告里直接抄。

为什么清单这么长（实测）：只带前 8 项在真机上跑 60s 预算，只走到 `.nuget` 就被截断（exit 2，51 棵子树没走完）；
补齐上表后 300s 预算内可走完整棵树，`new-sandbox.ps1` 端到端（探测 + 基线 + 打印）实测 46 秒。

### 4.3 递归时的三个已知盲点（必须写进报告）

1. **不跟随 junction / 符号链接**（否则会走出沙箱、也走不完）——指向主目录的 junction 里的写入看不见；
   守卫会报跳过的 reparse point 数（本机实测 46–48 个）；
2. 只记 **size + mtime**：同大小同时间戳的内容改写看不见（3 个敏感文件有 sha256 兜底）；
3. 访问被拒 / IO 出错的目录记 `skipped`（输出里给数量与前几条路径），不是「确认没写」（本机实测 3–4 个）。

### 4.4 主目录到底有多大（为什么要预算）

真机实测（`count-tops.cjs`，逐顶层目录统计）：`.rustup` 217,200 文件、`.dsh` 196,549 文件、
`.codebase-cli` 58,680、`.pi` 50,510……**一次全树递归 > 2 分钟**，所以 `-Deep` 默认带排除清单 + 时间预算，
不做「无条件全树哈希」。

## 5. 主目录隔离：环境变量不等于隔离

`new-sandbox.ps1` 每次都会打印子进程探测结果，`GetFolderPath('UserProfile')` 仍会指到
`D:\Users\bobowsh`；默认武装 Node 写拦截（`NODE_OPTIONS=--require sandbox-home-guard.cjs`），
没有拦截时会红字输出 `[UNPROTECTED] ... NOT PROTECTED - needs manual confirmation`。
方案对比与实测见 `ISOLATION.md`。

**脚本里永远不要**用 `$home` / `~` / `$env:USERPROFILE` 拼沙箱路径（`$HOME` 同进程内不跟随环境变量），
只用 `env.ps1` 给出的绝对路径。

## 6. 收尾删不干净怎么办

`cleanup-sandbox.ps1` 的顺序：**先直接删**（不杀进程）→ 失败才找「可执行文件在沙箱里」的进程并停止
（按路径判，不按镜像名，也不会碰只把路径写在命令行里的宿主进程）→ 清属性 + 长路径 `\\?\` 重试 5 次 →
还有残留就报清单，并用 **Restart Manager** 点名是哪个 pid / 什么程序锁着（只报不杀）。

**基线最后删**：只有沙箱目录确认删干净之后才删 `<id>.home-baseline.json`（含 `.deep.json`）。
删不掉、留了残留时基线**保留**，输出里会打 `[KEEP] baseline NOT removed`——证据必须活得比目录久，
否则下次 `-Mode end` 会变成「这个任务从没测过」（exit 3）。

已知删不干净的三种情形：

1. **浏览器 / Electron profile 锁**：测试起的 Chromium 或 `openExternal` 拉起的程序仍在跑；
2. **只读 / 系统属性**：重试循环会清属性，但被别的进程持有句柄时属性清了也删不掉；
3. **超过 MAX_PATH 的深路径**（复制了 node_modules）：长路径分支负责，失败就按报告的最深目录手工删。

脚本 exit 1 = 有残留，报告里必须写「沙箱未删净 + 残留清单」，**不许**写「已清理」。

## 7. 脚本清单

* `tools\sandbox\new-sandbox.ps1` — 建沙箱、拍基线、武装写拦截、探测隔离真相
* `tools\sandbox\assert-no-home-writes.ps1` — 主目录快照/比对（exit 0/1/2/3）
* `tools\sandbox\cleanup-sandbox.ps1` — 收尾删除：关进程→重试→残留与锁报告
* `tools\sandbox\sandbox-common.ps1` — 三个脚本共用的常量与 helper（`-Root` 白名单、TaskId 规范化、基线目录）
* `tools\sandbox\sandbox-home-guard.cjs` — Node 写拦截（`NODE_OPTIONS=--require`）
* `tools\sandbox\selftest-sandbox.ps1`、`tools\sandbox\selftest-home-guard.cjs` — 自测
* `tools\sandbox\proto-acl-guard.ps1` — ACL 方案原型（否决，留证据）
* `tools\sandbox\ISOLATION.md` — 隔离边界与方案比评
* `tools\sandbox\CHROMIUM109.md` — 本机真有 Chromium 109 时怎么跑真实渲染验收
