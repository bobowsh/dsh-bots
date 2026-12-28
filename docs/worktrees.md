# 任务工作树（`.worktrees/`）的卫生

每个 bot 任务在仓库里有一个 git worktree（`lib/worktree.mjs`）。它们不会被自动清理：本机 2026-12-28 实测 `.worktrees/` 下 **253 个目录、约 7.0 GB**。没人敢删，因为删错就等于毁掉别人正在用的隔离副本；也不能不删，因为磁盘不是无限的。

这个仓库只提供**只读审计**，不替你删。

## 一条命令看清单

```powershell
node scripts/worktree-audit.mjs                 # 表格，最大的在前
node scripts/worktree-audit.mjs --json out.json # 机器可读
node scripts/worktree-audit.mjs --markdown out.md --min-mb 5
```

它同时看两件事：

- `git worktree list --porcelain` 里注册的（含 `tmp/` 下的历史注册项）；
- `.worktrees/` 里存在、但 git 已经不认的孤儿目录。

## 四档结论

| 结论 | 判据 | 能不能删 |
| --- | --- | --- |
| `safe` | 工作树干净，且 HEAD 已在 `origin/main` 里，或 HEAD 在某个远端分支上 | 可以，删掉不丢提交（分支还在仓库里） |
| `prunable` | git 已经把它标成 prunable（目录不存在/被删） | `git worktree prune` 清注册项 |
| `review` | 干净，但 HEAD 不在 `origin/main` 也没有远端分支指向它；或目录在但 git 不认 | 先人看一眼，可能是唯一副本 |
| `keep` | 有未提交改动、被 lock、或就是主工作树 | 不要删 |

判据都是文件系统与 git 的客观状态，脚本**不执行任何删除**。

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
