# Git 远端：github.com:443 直连必超时，走 SSH over 443

**结论先行**：在本机网络上，`https://github.com/...` 的 git 操作**一定会**在约 21 秒后失败。这不是仓库、不是凭据、也不是 PR 编号的问题——是 TCP 握手根本没成功。`api.github.com`（`gh` 走它）和 `ssh.github.com:443` 都正常，所以「`gh` 能查、`git` 查不了」是**预期现象**，别据此判仓库被删或 token 失效。

## 实测（2026-12-28，Windows PowerShell 5.1，git 2.x）

改前（HTTPS 直连）：

```
$ git ls-remote https://github.com/bobowsh/dsh-bots.git HEAD
fatal: unable to access 'https://github.com/bobowsh/dsh-bots.git/': Failed to connect to github.com port 443 after 21108 ms: Timed out
elapsed=21.2s exit=128
```

改后（remote 指向 `ssh://git@ssh.github.com:443/...`）：

```
$ git ls-remote origin HEAD
b78a2052c6ff47c5c5cf998d859e2e335425f6dc	HEAD
elapsed=4.3s exit=0
```

`ssh -T -p 443 git@ssh.github.com` 也会在一秒内回 `Hi <user>! You've successfully authenticated, but GitHub does not provide shell access.`——**这个 exit 1 是正常的**，不代表认证失败。

## 一条命令固化

```powershell
node scripts/git-remote-ssh.mjs --check   # 只读：列出哪些 remote 还在 HTTPS 通道
node scripts/git-remote-ssh.mjs --fix     # 就地改写 origin/github/upstream + core.sshCommand
node scripts/git-remote-ssh.mjs --ping    # 计时 ls-remote origin HEAD，证明通道可用
```

`--fix` 做两件事：

1. `git remote set-url <name> ssh://git@ssh.github.com:443/<owner>/<repo>.git`
   （owner/repo 从原 URL 里解析，所以 fork、上游都各自保留归属）。
2. `git config core.sshCommand "ssh -o StrictHostKeyChecking=accept-new"`
   —— 首次连接自动记住主机指纹，不必人工敲 `yes`。

worktree 共用主 clone 的 `.git/config`，所以在主 clone 里跑一次，所有 worktree 一起生效。

## 可选的兜底：insteadOf

如果某些工具/脚本仍拼 `https://github.com/...`，可以让 git 全局改写（**会影响本机所有仓库**，不是默认动作，按需手工执行）：

```powershell
git config --global url."ssh://git@ssh.github.com:443/".insteadOf "https://github.com/"
```

回退：`git config --global --unset url."ssh://git@ssh.github.com:443/".insteadOf`。

## 怎么区分「网络不通」和「仓库/凭据问题」

| 现象 | 判读 |
| --- | --- |
| `Failed to connect to github.com port 443 after ~21000 ms: Timed out` | 网络通道问题 → 用本文档的 SSH 443 通道 |
| `Permission denied (publickey)` | 凭据问题 → 检查本机 SSH key 是否加到 GitHub |
| `Repository not found` / `404` | 仓库或权限问题（私有仓匿名取 API 也是 404，别据此判「仓库被删」） |
| `gh pr view <n>` 报 `Could not resolve to a PullRequest` | 极可能是 `gh` 解析到了上游 `kadaliao/dsh-bots`；显式带 `--repo bobowsh/dsh-bots` |

## 收尾自检

提交/推送前跑一次 `node scripts/git-remote-ssh.mjs --check`，`OK` 才推。它读的是配置，不联网，秒级返回。
