# gh 命令约定：本仓库一律带 `--repo`（DBOTS-147④）

<!-- gh-repo-check: off -->

> 本文件是规范正文，正文里要引用「不带 `--repo` 的错误写法」作为反例，所以 `scripts/check-gh-repo-flag.ps1` 整份跳过它（标记必须单独一行，见 §2 规则）。

> 一句话：**在这台机器上跑 `gh`，每条涉及仓库的命令都必须显式带 `--repo bobowsh/<repo>`**（或用 `-R bobowsh/<repo>`）。不加 `--repo` 时 gh 会去解析「默认仓库」，而本仓库有 3 个 remote，解析结果是**上游** `kadaliao/dsh-bots` —— 查到的 PR / issue 全是上游的，而且**不报错**。

## 1. 为什么会解析错（A 级实测）

`E:\dsbot-work\dsh-bots` 的 remote：

```
origin    ssh://git@ssh.github.com:443/bobowsh/dsh-bots.git      (fork，走 SSH 443)
github    ssh://git@ssh.github.com:443/bobowsh/dsh-bots.git
upstream  ssh://git@ssh.github.com:443/kadaliao/dsh-bots.git     (上游)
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
# 扫整个仓库（默认就是只报不改），发现没有 --repo 的 gh 调用就 exit 1
powershell -NoProfile -File scripts\check-gh-repo-flag.ps1
# 只扫一部分（逗号分隔会被自动拆开；这是最常用的窄口径）：
powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -Path docs,scripts,.github
# 自检（在临时目录里造正例/反例）：
powershell -NoProfile -File scripts\check-gh-repo-flag.ps1 -SelfTest
```

规则：

- 逐个调用判：一行里有两个 `gh` 调用时，`--repo` 只给它所在的那一个作证。
- 需要仓库的子命令必须出现 `--repo <owner>/<repo>`、`--repo=<owner>/<repo>`、`-R <owner>/<repo>` 或 `-R=<owner>/<repo>`（gh 2.88.1 四种都收）。
- 免检子命令：`auth`、`config`、`help`、`version`、`completion`、`extension`、`alias`、`api`、`repo set-default`、`skills`。
- **`gh repo …` 没有 `--repo` 参数**（`gh repo view --repo bobowsh/dsh-bots` 直接 `unknown flag: --repo`，gh 2.88.1 实测）。它认的是**位置参数**：`gh repo view bobowsh/dsh-bots`。检查器把带位置 owner/repo 的 `gh repo` 调用算合规，把裸 `gh repo view`（会回落到默认仓库）判失败。
- **行尾注释不算数**：`gh pr list --state open  # 记得带 --repo bobowsh/dsh-bots` 仍判失败——`#` 后是注释，真实执行就是没带。判之前按文件类型截注释：**ps1/psm1/sh/yml 用 `#`、js/mjs/cjs 用 `//`、markdown 用 `<!--`**；引号里的标记不算注释（`--search "#42" --repo x` 正常通过）。注意 **markdown 里的 `#` 是标题不是注释**，所以 `.md` 里写成行尾 `# 注释` 不会被截断。
- **注释里的命令不算调用**：`# gh pr list --state open`、`<!-- gh pr list -->` 都跳过（先按文件类型切注释再找 `gh`）；但**行尾注释里的 `--repo` 也不给作证**——两条规则同源，别混。
- **整仓扫描要用树内的脚本跑**：把 `scripts/check-gh-repo-flag.ps1` 拷到别处去扫本仓库，会把它自己的 self-test 夹具（故意不带 `--repo` 的字符串）当违规报 exit 1。
- **splat 算数**：`$R = @('--repo','bobowsh/dsh-bots')` 与同一个文件里的 `gh pr list @R` 视为合规。
- `-Path` 写错（如 `scritps`）直接 **exit 2**，不会「什么都没扫却报 OK」。
- 确实不需要 `--repo` 的行，行尾写 `# gh-no-repo-ok: <原因>` 显式豁免（该行所有调用一起豁免，且会打印出来，好事）。
- 整份文件要跳过（例如本文件要引用错误写法当反例），必须**单独一行**写 `<!-- gh-repo-check: off -->` 或 `# gh-repo-check: off`；正文里提到这个标记不会关闭检查。
- **要讲解这个标记本身，请写在行内**（像上面这句），不要单独成行，也不要放进代码块——单独成行就是真的跳过整份文件（markdown 里 `# gh-repo-check: off` 还会被当成标题）。
- 检查器**不扫自己**（它的自检要用不带 `--repo` 的字符串当反例），运行时打印 `[skip-self]` 标明。

### B. 设默认仓库（让「忘了带」也落到 fork）

在本仓库工作副本里执行一次（写进 `.git/config` 的 `[remote "<gh 选中的那个 remote>"] gh-resolved = base`；同一仓库的所有 worktree 共享同一份 `.git/config`，设一次就够）：

```powershell
gh repo set-default bobowsh/dsh-bots
gh repo set-default --view          # 确认：bobowsh/dsh-bots
git config --get-regexp 'gh-resolved'   # 本机实际落在 remote.github.gh-resolved = base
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

注意：`gh repo set-default` 只影响**没有** `--repo` 的调用，是兜底，不是替代。**换机器**（或 `.git/config` 被重建 / 仓库重新 clone）要重设一次，同一台机器的 worktree 不用重设；设不了的时候（裁剪过的仓库、只读副本）就只剩 A。

## 3. 可复制的命令示例

```powershell
# 写全最稳，照抄即可
gh pr list --repo bobowsh/dsh-bots --state open --limit 20 --json number,title,headRefName
gh pr view 196 --repo bobowsh/dsh-bots --json number,headRefOid,mergeable,reviews
gh pr diff 196 --repo bobowsh/dsh-bots
gh pr checks 196 --repo bobowsh/dsh-bots
gh issue list --repo bobowsh/dsh-bots --state open --limit 20 --json number,title
gh issue view 195 --repo bobowsh/dsh-bots
gh api repos/bobowsh/dsh-bots/pulls/196 --jq '.head.sha'

# 要复用的话用数组 splat（注意：不是字符串变量，见下方第 1 条）
$R = @('--repo','bobowsh/dsh-bots')
gh pr list @R --state open --limit 20 --json number,title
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

## 5. 还没做的（别以为合了就自动被守住）

- **没接 CI**：本仓的 Actions 目前对本 fork 的 PR 不触发（`gh pr checks` 一直是空），所以检查器靠人跑 + 派单模板里带一句。哪天 CI 恢复，加一行 `pwsh -NoProfile -File scripts/check-gh-repo-flag.ps1` 即可。
- 检查器只管「写下来的命令」，不管「人脑里想的命令」；交互式敲的命令仍需自觉带 `--repo`。
