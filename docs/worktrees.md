# 任务工作树（`.worktrees/`）的卫生

每个 bot 任务在仓库里有一个 git worktree（`lib/worktree.mjs`）。它们不会被自动清理：本机 2026-12-28 实测 `.worktrees/` 下 **253 个目录、约 7.0 GB**。没人敢删，因为删错就等于毁掉别人正在用的隔离副本；也不能不删，因为磁盘不是无限的。

这个仓库只提供**只读审计**，不替你删。

## 一条命令看清单

```powershell
node scripts/worktree-audit.mjs                 # 表格，最大的在前
node scripts/worktree-audit.mjs --json out.json # 机器可读
node scripts/worktree-audit.mjs --markdown out.md --min-mb 5
node scripts/worktree-audit.mjs --tickets none --recent-hours 0   # 关掉两道前置闸（只做纯 git/size 观察时）
```

它同时看两件事：

- `git worktree list --porcelain` 里注册的（含 `tmp/` 下的历史注册项）；
- `.worktrees/` 里存在、但 git 已经不认的孤儿目录。

## 四档结论

| 结论 | 判据 | 能不能删 |
| --- | --- | --- |
| `safe` | 工作树干净、**不属于看板上未结束的任务**、**最近 12 小时内没有文件改动**，且 HEAD 已在 `origin/main` 里，或 HEAD 在某个远端分支上。**看板读不到时一律不判 safe**（降为 `review`） | 可以，删掉不丢提交（分支还在仓库里） |
| `prunable` | git 已经把它标成 prunable（目录不存在/被删） | `git worktree prune` 清注册项 |
| `review` | 干净，但 HEAD 不在 `origin/main` 也没有远端分支指向它；或目录在但 git 不认 | 先人看一眼，可能是唯一副本 |
| `keep` | 有未提交改动、被 lock、挂在未结束的任务上、最近有改动、或就是主工作树 | 不要删 |

判据都是文件系统与 git 的客观状态，脚本**不执行任何删除**。

关于 `safe` 的两道前置闸（DBOTS-152 清理时用事故换来的）：HEAD 已经合进 `origin/main` **不等于**这棵树没人用——2026-12-29 那次清理里，「可删」档中有 6 棵仍挂在看板未结束的任务上、另有 12 棵 12 小时内还在写盘，删掉就是删别人的工作目录。所以：

- **未结束的任务不算 safe**：脚本默认读 `D:/LinkBots/data/cache/bots/tickets.json`，凡是没有 `ended`/`archivedAt` 的任务，其 id 及其 `<id>-<后缀>` 形式的工作树一律判 `keep`。
  看板读不到（别的机器、别的 profile）时**这一轮不许判 safe**（fail-closed）：打印 `未找到看板 … 这道闸未执行`，并把所有本该 safe 的降为 `review`，本次 `safe` 数一定为 0；可用 `--tickets <path>` 指定，或 `--tickets none` 显式关掉。
- **12 小时内有改动不算 safe**：`--recent-hours <n>` 改窗口；**要关掉只能写数字 `0`**，写成 `0h` / `12h` / `-5` 这类会直接 `exit 2` 报错（避免「以为关了/以为开着」的静默）。

两道闸只影响 `safe`，`prunable` / `review` / `keep` 的判定不变。

## 删除的做法（要删时）

```powershell
git worktree prune                              # 只清注册项，不删文件
git worktree remove .worktrees/<id>             # 干净的工作树
git worktree remove --force .worktrees/<id>     # 仅在已确认无未提交改动时
```

**硬规矩**（团队事故教训）：

1. 只删**本任务 id** 的子目录。
2. 禁止对共享父目录 `E:\dsbot-work\tmp-verify`、`E:\dsbot-work\sandbox`、`E:\dsbot-work\dsh-bots\.worktrees` 本身做递归删除——曾有一次误删父目录，连带毁掉别人的隔离副本和没留证的证据。
3. 删前 `git -C .worktrees/<id> status --porcelain` 为空，才用 `--force` 之上的普通 `remove`。

## 忽略规则

`.worktrees/` 已经写进版本化的 `.gitignore`（#190 合入 `b85ed37f`）：本机 `git check-ignore -v .worktrees/` → `.gitignore:8:.worktrees/`。规则带尾斜杠、只匹配目录，所以查的时候一律连尾斜杠一起写：`.worktrees` 目录不存在时（比如在子目录或另一个 worktree 里跑），不带斜杠不会命中——exit 1、零输出，别读成「没生效」；在仓库根目录存在时带不带都命中，带斜杠才是稳的写法。

它不再只依赖本地的 `.git/info/exclude`——后者在新克隆、换机器或文件被覆盖后就失效，一次 `git add -A` 会把几百棵工作树提交进仓库。`lib/worktree.mjs` 仍会往 `.git/info/exclude` 追加同名条目（本机那份还有一条 `.worktrees/`），现在只是冗余的历史遗留：版本化规则优先，`check-ignore` 报的是 `.gitignore`。

索引里没有已跟踪条目（`git ls-files -- .worktrees` → 0），所以不需要 `git rm -r --cached`；远端历史也没有需要清理的路径（见 PR #190 的核查）。

## 主工作树

主 clone 应当停在 `main` 且干净。收尾自检第一行：

```powershell
git -C E:\dsbot-work\dsh-bots status -sb   # 期望 ## main...origin/main
```

停在某个已删除的 `fix/*` 分支上时，任何「以主 clone 为准」的核对都会读到落后的基线。

**脚本自身也可能不在本地 main 上**：`scripts/worktree-audit.mjs` 是 #236 合进 `origin/main` 的，本地 main 落后时它会「找不到文件」。跑审计之前先 `git -C E:\dsbot-work\dsh-bots fetch origin` 并 `git reset --hard origin/main`（或直接在 `origin/main` 的工作树里跑），否则 `node scripts/worktree-audit.mjs` 直接 ENOENT，别把「脚本不存在」误读成「没有可清的工作树」。
