# 开发与提交流程（Bot 团队约定，DBOTS-149-2）

> 本仓库同时挂着 `origin`（bobowsh/dsh-bots，我们的 fork）和 `upstream`（kadaliao/dsh-bots，上游）。
> gh 在没有任何「默认仓库」时按 remote 顺序挑，挑到的是 **upstream**。这不是配置问题，是 gh 的默认行为。

## 1. gh 必须显式锁定本 fork

### 踩过的坑（DBOTS-147 第 1 条）

- `gh pr list --state open` 返回**空**，看起来像「没有未合并的 PR」，实际上 open 的 PR 全在我们的 fork 上。
- `gh pr view 190 --repo` 省略时照上游解析，报 `GraphQL: Could not resolve to a PullRequest with the number of 190`。
- `gh repo view` 报的是 `kadaliao/dsh-bots`。

本机实测（2026-12-28，dsh-bots 工作区）：

```
# 设默认之前
$ gh repo view --json nameWithOwner
{"nameWithOwner":"kadaliao/dsh-bots"}
$ gh pr list --state open | Measure-Object -Line      # 0 条，假的「已合并」

# 设默认之后
$ gh repo set-default bobowsh/dsh-bots
$ gh repo set-default --view
bobowsh/dsh-bots
$ gh repo view --json nameWithOwner
{"nameWithOwner":"bobowsh/dsh-bots"}
$ gh pr list --state open | Measure-Object -Line      # 5 条（真实）
$ git config --local --get remote.github.gh-resolved
base
```

结论：`gh repo set-default` **确实生效**，它把 `remote.<name>.gh-resolved=base` 写进本仓库的 git config，同一仓库的所有 worktree 共用；其他仓库不受影响（各自单独设）。

### 本机一次性配置步骤

```powershell
# 每个参与 gh 操作的仓库各执行一次（worktree 不用重复）
gh repo set-default bobowsh/<repo>
gh repo set-default --view          # 核验打印 bobowsh/<repo>
```

### 约定（写死，不靠默认值）

1. **任何 gh 查询与操作都带 `--repo bobowsh/<repo>`**，即使本机已 set-default；脚本、派单原文、PR 正文里同样带全。
2. 需要读上游数据时，显式写 `--repo kadaliao/dsh-bots`，并把「读上游」写进说明，避免下游把上游结果当成自己的。
3. `gh` 输出为空时不得直接判定「已合并 / 没工作」：先确认解析到哪个仓库（`gh repo view --json nameWithOwner`），再下结论。

### 补充：本机 push 通道

`github.com:443` 直连会超时（`schannel: failed to receive handshake`），`gh` 的 API 调用正常。推分支用 SSH 443：

```powershell
git push ssh://git@ssh.github.com:443/bobowsh/<repo>.git HEAD:refs/heads/<branch>
```

## 2. 提 PR 的固定动作

- 一项改动一个 issue、一个 PR；PR 正文写 `Closes #<issue>`。
- 正文给「改了什么 / 为什么 / 证据」三节；测试证据写**改前改后的失败集合对比**，不只写「已通过」。
- PR 不自行合并：等用户或调度者拍板后再 squash 合并。
- 请 @tester 回归、请 @review 只看 diff 做审查；审查结论要作为正式 review 落在 PR 上。

## 3. 收尾自检清单

跑完一项、报 `done` 之前逐条打勾：

- [ ] 本轮所有 gh 查询/操作都带了 `--repo bobowsh/<repo>`（空结果已用 `gh repo view --json nameWithOwner` 核过解析目标）
- [ ] 改动只在本仓库工作区/worktree 内；`D:\LinkBots` 未被写入或改动
- [ ] 没有强推、没有改历史；分支是新分支
- [ ] 测试证据是最终 HEAD 上跑的，且贴了失败集合对比
- [ ] 测试/验收窗口与进程已关闭（见 `docs/testing-practice.md` 的收尾清理）
- [ ] 没有自行合并、部署或重启
