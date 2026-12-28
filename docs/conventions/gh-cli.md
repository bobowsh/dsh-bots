# gh 命令约定：本仓库一律带 `--repo`（DBOTS-147④）

<!-- gh-repo-check: off — 本文件是规范正文，正文里要引用「不带 --repo 的错误写法」作为反例，
     所以 scripts/check-gh-repo-flag.ps1 跳过本文件。 -->

> 一句话：**在这台机器上跑 `gh`，每条涉及仓库的命令都必须显式带 `--repo bobowsh/<repo>`**（或用 `-R bobowsh/<repo>`）。不加 `--repo` 时 gh 会去解析「默认仓库」，而本仓库有 3 个 remote，解析结果是**上游** `kadaliao/dsh-bots` —— 查到的 PR / issue 全是上游的，而且**不报错**。

## 1. 为什么会解析错（A 级实测）

`E:\dsbot-work\dsh-bots` 的 remote：

```
origin    https://github.com/bobowsh/dsh-bots.git      (fork)
github    https://github.com/bobowsh/dsh-bots.git
upstream  https://github.com/kadaliao/dsh-bots.git     (上游)
```

在一个只有 3 个 remote、**没有设过默认仓库**的临时仓库里实测（2026-12-28）：

```
$ gh repo view --json nameWithOwner
{"nameWithOwner":"kadaliao/dsh-bots"}          ← 解析到上游

$ gh pr list --state open --limit 3 --json number
106                                            ← 上游的开放 PR，不是我们的
```

最危险的是它**不报错**：返回空列表时特别像「我们的 PR 都已经合并了」，直接导出错误结论（DBOTS-147 清单里的第 4 条就是这么来的）。

## 2. 两种解法，都要用

### A. 机器检查（推荐先跑）

```powershell
# 扫仓库里的文档/脚本/模板，发现没有 --repo 的 gh 调用就 exit 1
powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -Path docs,scripts,.github
# 只报不改：加 -List（默认就是只报）
# 自检（在临时目录里造正例/反例）：
powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -SelfTest
```

规则：

- 认 `gh <子命令>` 开头的行（含 PowerShell 反引号续行）。
- 需要仓库的子命令必须出现 `--repo <owner>/<repo>` 或 `-R <owner>/<repo>`。
- 免检子命令：`auth`、`config`、`help`、`version`、`completion`、`extension`、`alias`、`api`、`repo set-default`、`skills`。
- 确实不需要 `--repo` 的行，行尾写 `# gh-no-repo-ok: <原因>` 显式豁免（会打印出来，好事）。

### B. 设默认仓库（让「忘了带」也落到 fork）

在本仓库工作副本里执行一次（写进 `.git/config` 的 `[remote "origin"] gh-resolved = base`，同一仓库的所有 worktree 共享）：

```powershell
gh repo set-default bobowsh/dsh-bots
gh repo set-default --view          # 确认：bobowsh/dsh-bots
```

实测（同一临时仓库，设完立刻复查）：

```
$ gh repo view --json nameWithOwner
{"nameWithOwner":"bobowsh/dsh-bots"}           ← 对了

$ gh pr list --state open --limit 3 --json number
196
192
190                                            ← 我们自己的 PR
```

注意：`gh repo set-default` 只影响**没有** `--repo` 的调用，是兜底，不是替代。换机器 / 换 worktree 要重设一次；设不了的时候（裁剪过的仓库、只读副本）就只剩 A。

## 3. 可复制的命令示例

```powershell
$R = '--repo bobowsh/dsh-bots'

gh pr list   $R --state open --limit 20 --json number,title,headRefName
gh pr view   196 $R --json number,headRefOid,mergeable,reviews
gh pr diff   196 $R
gh pr checks 196 $R
gh issue list $R --state open --limit 20 --json number,title
gh issue view 195 $R
gh api repos/bobowsh/dsh-bots/pulls/196 --jq '.head.sha'
```

PowerShell 注意（清单里另外两条 + 本次实测的一个新坑）：

- **别把 `--repo x` 塞进一个字符串变量**：`$R = '--repo bobowsh/dsh-bots'; gh pr list $R` 会被当成**一个**参数，gh 2.88.1 直接报 `unknown flag: --repo bobowsh/dsh-bots`（本次建 issue 时当场踩到）。要么写全 `gh pr list --repo bobowsh/dsh-bots`，要么用数组 splat：`$R = @('--repo','bobowsh/dsh-bots'); gh pr list @R`。
- `--jq` 里别写 `\(.id)` 这种插值，会被 PowerShell/gh 拆坏：用 `--json` 输出后交给 `ConvertFrom-Json`，或写不含插值、单引号包裹的简单 jq（见团队记忆 `s/my7g0f8gtnnf`）。
- gh 不在默认 PATH 时先前置：`C:\Program Files\Git\cmd`、`C:\Program Files\GitHub CLI`、`D:\nodejs`。

## 4. 落地位置

| 位置 | 内容 |
| --- | --- |
| 本文件 | 约定与证据 |
| `docs/conventions/templates/dispatch-test.md` | 派单模板（已内置 `--repo` 与沙箱原话） |
| `scripts/check-gh-repo-flag.ps1` | 机器检查 + 自检 |
| 团队记忆（squad） | 「gh 一律带 `--repo bobowsh/<repo>`」已写入，所有 bot 的任务都会读到 |
