# 派单模板 · 测试 / 复现 / 真机验收

> 复制下面整段，替换 `<...>`。这份模板把两条最容易出错的规矩写死在正文里：**gh 一律带 `--repo`**、**测试必须在沙箱里跑并贴守卫退出码**。

---

你是 <@bot>，请做 <一句话目标>。

## 在哪做

- 仓库：`bobowsh/<repo>`（**本机 gh 默认会解析到上游 `kadaliao/dsh-bots`，每条 gh 命令都要带 `--repo bobowsh/<repo>`；不确定就先跑 `gh repo set-default bobowsh/<repo>`**）
- 分支 / PR：<分支名 / PR 号>
- 代码副本：`E:\dsbot-work\<仓库>\.worktrees\<任务ID>`（不要改 `D:\LinkBots`，不要杀进程、不要重启）

## 怎么做（测试沙箱，照抄）

```powershell
# ① 起沙箱（会顺手拍主目录基线）
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID>
# ② 在同一个 shell 里套环境
. E:\dsbot-work\sandbox\<任务ID>\env.ps1
# ③ 跑测试……
# ④ 收尾：守卫比对 + 删除
powershell -NoProfile -File E:\dsbot-work\tools\assert-no-home-writes.ps1 -Mode end -TaskId <任务ID>
powershell -NoProfile -File E:\dsbot-work\tools\new-sandbox.ps1 <任务ID> -Cleanup
```

- 沙箱只改环境变量：`$HOME` / `GetFolderPath()` 仍是真实主目录。**脚本里禁止用 `$home`、`~`、`$env:USERPROFILE`、`GetFolderPath()` 拼沙箱路径**，只用 `env.ps1` 给的绝对路径。
- 禁止写入 `D:\Users\bobowsh`、`E:\` 根、`D:\LinkBots`。

## 要交什么

1. 每条结论都带证据：命令原文 + 输出原文 + 截图/日志路径。
2. 守卫的**退出码**与末两行输出贴进报告（缺基线是 exit 3，不是「没问题」）。
3. 修复建议只写 diff 级别的改动点，不替我改代码。
4. 报告里固定附一行「已关闭的窗口/进程清单」（本轮起的浏览器、被测程序、隔离副本窗口都要关掉，无残留也要写）。

## 纪律

- **不自行合并、不部署、不重启宿主**；要合并等用户/@atlas 拍板。
- 临时目录只用沙箱与 `E:\tmp-verify\<任务ID>`（早期任务用的 `E:\dsbot-work\tmp-verify\<任务ID>` 仍在用；以派单里写的那条为准），不要往 `E:\` 根或仓库里丢垃圾。
