# DSH 能不能在 Windows 7 上跑，有没有 Go 版本

> 调研日期：2026-12-16 · 对应 issue #91 · 结论一句话：**官方 DSH 跑不了 Win7，也没有官方 Go 版本；社区有两个 Go 重写项目，但它们用 Go 1.25/1.26 构建，二进制同样跑不了 Win7。**

## 一、结论

| 问题 | 结论 | 关键卡点 |
|---|---|---|
| DSH 本体（CLI / `dsh web`）能在 Win7 上跑吗 | **不能** | `@deepseek-ai/dsh` 要求 `node >= 24.9.0`；Node 24 官方只支持 Windows 10 / Server 2016 及以上 |
| 桌面版（LinkBots / Electron 壳）能在 Win7 上跑吗 | **不能** | 壳用 Electron 44.7.0；Electron 23 起已不支持 Win7/8/8.1，最后一个支持的是 Electron 22（Chromium 108） |
| 就算后端跑起来，Win7 上的浏览器能用 DSH 的 Web 界面吗 | **不能** | Win7 最高只能装 Chrome 109；DSH 前端 bundle 用了 `Promise.withResolvers`（Chrome 119+）和 `Array.prototype.toSorted`（Chrome 110+） |
| 有官方 Go 版本吗 | **没有** | 官方 `deepseek-ai/deepseek-harness` 只有 TypeScript / Node 实现 |
| 有第三方 Go 重写吗 | **有两个**，见第三节 | 都不是"移植 DSH"，是按 DSH 理念重写；且都用 Go 1.25/1.26，Go 1.21 起已不支持 Win7 |
| 想在 Win7 上用 DSH 生态，有没有现实路径 | **只有"后端放别的机器、Win7 只当瘦客户端"这一条，且需要给前端打兼容补丁** | 见第四节 |

## 二、为什么 DSH 本体跑不了 Win7（证据）

### 1. 运行时要求 Node 24.9+

本机 LinkBots 内嵌的 DSH 运行时是 `0.2.2-rc.5`：

- `D:\LinkBots\app\resources\dsh-runtime\node_modules\@deepseek-ai\dsh\package.json` 第 183–185 行：`"engines": { "node": ">=24.9.0" }`
- 同包 `docs/upgrade-guide/v0.2.1-rc.2/node-24/guide.md`：*"DSH requires Node.js 24.9 or newer and no longer supports Node.js 22."*（上一版支持 Node 22.19+）

也就是说 DSH 自 2026 年首发起，只落在 Node 22 / 24 这两条线上，**不存在面向 Node 12/13 的老版本**可以退回去。

### 2. Node 24 官方不支持 Win7

Node 官方 `BUILDING.md` 的平台表（v24.x 分支）：

| 版本线 | Windows 支持范围 |
|---|---|
| Node 24（当前） | `>= Windows 10 / Server 2016`（Tier 1） |
| Node 18 | `>= Windows 10 / Server 2016`（Tier 1），8.1 仅 Experimental |
| Node 14 | `>= Windows 8.1 / 2012 R2` |
| Node 12 / 13 | `>= Windows 7 / 2008 R2 / 2012 R2` ← **最后支持 Win7 的线** |

Node 从 14 起就不再保证 Win7，24 更是明确以 Win10 为下限（大量 API 在 Win7 上不存在）。DSH 的 `>=24.9.0` 直接把 Win7 排除在外。

### 3. 桌面壳（Electron）更早就断了

- 本机 `D:\LinkBots\app\resources\dsh-runtime\node_modules\electron\package.json` → `44.7.0`
- Electron 官方博客《Farewell, Windows 7/8/8.1》(2022-11-29) 与《Electron 23.0.0》(2023-02-07)：**Electron 22（Chromium 108）是最后一个支持 Win7/8/8.1 的大版本，Electron 23（Chromium 110）起只支持 Win10+**。

DSH 桌面版的 Chromium 内核跟 Electron 走，所以桌面版在 Win7 上连进程都起不来。

### 4. Web 界面：Win7 的浏览器也不够新

Win7 上最后一个 Chrome 稳定版是 **109**：Chrome/Chromium 109 是最后一个支持 Windows 7/8/8.1 的稳定版，从 110 起停止支持（Google 的停服计划，Electron 官方博客在说明自己的弃用决定时引用了这条策略）。DSH 的浏览器端 bundle 里用到了：

| API | 首次可用版本 | 证据（本机文件） |
|---|---|---|
| `Promise.withResolvers()` | Chrome **119** | `dsh-client-ui-conversation/lib/client.js`：`const acceptance = Promise.withResolvers();` |
| `Array.prototype.toSorted()` | Chrome **110** | `dsh-client-ui-model-selection/lib/client.js`：`groups.toSorted((left, right) => ...)` |

（路径前缀均为 `D:\LinkBots\app\resources\dsh-runtime\node_modules\@deepseek-ai\`；同款用法还出现在 `dsh-api-gateway/lib/client.browser.js`、`dsh-client-ui-schedule/lib/client.js`、`dsh-cordis-client-runner/lib/client.js` 等十余处。）

Chrome 109 里这两个方法都是 `undefined`，页面会在首次渲染模型选择器 / 提交消息时直接抛 `TypeError`，不是"降级体验"，而是**功能中断**。

### 5. 原生模块不是主要障碍，但也不利

运行时里的原生模块都是 `win32-x64` 的 NAPI prebuild（`@img/sharp-win32-x64`、`@koromix/koffi-win32-x64`、`node-pty`、`node-addon-require-builtin-win32-x64-msvc` 的 `napi-v9`）。这些二进制本身不挑 Win7，但它们要由 Node 24 加载 —— 卡点仍在 Node，不在模块。

## 三、Go 版本：官方没有，社区有两个重写

官方 `deepseek-ai/deepseek-harness` 仓库语言是 TypeScript，README 只给 `npx @deepseek-ai/dsh web` 和源码构建两条路，**没有任何 Go 实现，也没有移植计划**。

社区里搜到的 Go 项目有两个，性质都是"按 DSH 的插件哲学重写"，不是逐行移植：

### A. `naamfung/dsc`（DSC）

- 定位：*"本項目系使用 Golang 實現的編程代理系統，遵循 DeepSeek Harness 的一切皆插件的設計哲學"*
- 版本：仓库 `VERSION` 为 `v3.0.0`；`go.mod` 声明 `go 1.26.0`
- 架构：go-plugin + gRPC 插件宿主，支持热插拔/热重载；沙箱三档（`read-only` / `workspace-write` / `full-access`）对齐 DSH sandbox mode；事件溯源会话、compaction、PTC（用严格 Lua 代替 DSH 的 TypeScript）、workflow、cron、记忆库等
- 界面：TUI（bubbletea）+ 可选 Web UI 插件
- 许可：Apache-2.0
- 与 DSH 的关系：README 有整节《与 DSH 的对比》，明确是**同构重写**；`history_injection` 的 `-1/0` 语义甚至与 DSH 刻意相反
- 成熟度：GitHub 22 stars，4 forks，无 release（只有 `0.1.9`、`0.2.1` 两个 tag）

### B. `xhd2015/deepseek-harness-go`（dsh-go）

- 定位：*"A Go reimplementation of the DeepSeek Harness backend"*，动机是省内存（1GB 树莓派跑不动 Node 宿主）
- 版本：`go.mod` 声明 `go 1.25.10`
- 做法最巧：**前端不分叉** —— 构建时把真实 DSH 前端跑一遍、抓取页面依赖的全部响应并 embed 进二进制，浏览器跑的还是 DSH 原版 React 客户端，只有后端是新的
- 兼容性：会话按 DSH v4 事件日志布局落盘（zstd 帧 + 校验和 + `session.lock` 写租约），与真 DSH 双向可读
- 已实现：13 个模型工具、会话增删改查/分页/跟随、沙箱三档、图片附件、后台任务
- 明确不做的：subagents、terminal/PTY 工具、queue steering、federation、compaction、定时任务（README 的 "Deliberately out of scope"）
- 成熟度：0 stars，2026-10 创建，个人项目

### 关键结论：Go 版本也救不了 Win7

| 项目 | go.mod 最低 Go | 能否在 Win7 运行 |
|---|---|---|
| DSC | `go 1.26.0` | **不能** |
| dsh-go | `go 1.25.10` | **不能** |

Go 官方在 1.20 release notes 的 Ports 一节写明：*"Go 1.20 is the last release that will run on any release of Windows 7, 8, Server 2008 and Server 2012. Go 1.21 will require at least Windows 10 or Server 2016."*（1.21 release notes 再次确认）

所以用 Go 1.25/1.26 编译出来的 `dsc.exe` / `dsh-go.exe`，在 Win7 上启动即失败（运行时要 Win10 的 API）。而且 dsh-go 复用的是 DSH 原版前端，Win7 浏览器仍然过不了第二节第 4 条那道坎。

## 四、如果一定要在 Win7 上用，现实路径与代价

| 方案 | 做法 | 可行性 | 代价 |
|---|---|---|---|
| **A. 后端异地 + Win7 瘦客户端** | DSH 跑在 Win10+ 机器（或 Linux 服务器）上，Win7 用浏览器访问 | 部分可行 | Win7 浏览器最高 Chrome 109（最后一个支持 Win7 的稳定版），前端用到 119 的 API，**必须给 DSH 前端打 polyfill 补丁**（`Promise.withResolvers`、`toSorted` 等），且每次升级都要重打；实际体验未验证 |
| **B. 退回老版本 DSH + 老 Node** | 找支持 Node 12/13 的 DSH 版本 | **不可行** | DSH 从来没有面向 Node 12/13 的版本（最早只到 Node 22 线），等于从零重写 |
| **C. 用 DSC 的 TUI** | 把 DSC 用 Go 1.20 重新编译，在 Win7 终端里跑 | 理论可行、成本高 | 需要把 `go 1.26` 的代码与依赖降到 1.20 能编译（语言特性、`min/max/clear` 内建、依赖版本），且 DSC 不是 DSH 本体，插件生态不通用；无人验证 |
| **D. 放弃 Win7** | 升级到 Win10/11，或改用 Linux | 推荐 | 无 |

补充：即便走方案 A，Win7 自身已停止安全更新（2020-01 结束支持、ESU 也已到期），把带 API Key 的 Agent 前端挂在这样的系统上，安全风险需要用户自己承担。

## 五、建议

1. **不要为 Win7 做适配**。DSH 官方栈（Node 24 + Electron 44 + Chrome 119+ 前端）三层都要求 Win10+，任何一层单独降级都换不来可用产品。
2. 如果用户环境确实有 Win7 机器，**推荐"服务端集中部署 + 现代浏览器访问"**，而不是在 Win7 上装客户端。
3. 如果目标是"省内存 / 单文件部署"，**dsh-go 是目前最贴近 DSH 的 Go 方案**（复用真前端、会话格式兼容），但它是个人项目、功能有明显缺口（无 subagent / 无定时任务 / 无 compaction），只适合评估，不适合生产。
4. 如果目标是"Windows 上跑一个能用的 Go Agent"，**DSC 功能更全**（TUI + webui + 插件热重载），但要接受它是另一个产品，配置和会话都不与 DSH 通用。

## 六、证据清单

本机（LinkBots 内置 DSH 0.2.2-rc.5）：

- `D:\LinkBots\app\resources\dsh-runtime\runtime.json` → `dsh: 0.2.2-rc.5`
- `D:\LinkBots\app\resources\dsh-runtime\node_modules\@deepseek-ai\dsh\package.json:183-185` → `engines.node: >=24.9.0`
- `...\@deepseek-ai\dsh\docs\upgrade-guide\v0.2.1-rc.2\node-24\guide.md` → DSH 要求 Node 24.9+，上一版支持 Node 22.19+
- `D:\LinkBots\app\resources\dsh-runtime\node_modules\electron\package.json` → `44.7.0`
- `...\@deepseek-ai\dsh-client-ui-conversation\lib\client.js`（`Promise.withResolvers`）
- `...\@deepseek-ai\dsh-client-ui-model-selection\lib\client.js`（`toSorted`）

外部资料：

- Node 平台支持矩阵（v24.x BUILDING.md）：https://github.com/nodejs/node/blob/v24.x/BUILDING.md
- Node 平台支持矩阵（v14.x / v13.x BUILDING.md，用于确认 Win7 的最后支持线）
- Electron《Farewell, Windows 7/8/8.1》：https://www.electronjs.org/blog/windows-7-to-8-1-deprecation-notice
- Electron 23.0.0 发布说明：https://www.electronjs.org/blog/electron-23-0
- Electron 22.0.0 发布说明：https://www.electronjs.org/blog/electron-22-0
- Go 1.20 release notes（Windows 7 最后支持版本）：https://go.dev/doc/go1.20
- Go 1.21 release notes（确认 Win10 下限）：https://go.dev/doc/go1.21
- MDN `Promise.withResolvers()`（Chrome 119）：https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/withResolvers
- MDN `Array.prototype.toSorted()`（Chrome 110）：https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/toSorted
- 官方 DSH 仓库：https://github.com/deepseek-ai/deepseek-harness
- DSC：https://github.com/naamfung/dsc
- dsh-go：https://github.com/xhd2015/deepseek-harness-go

## 七、本次未验证的部分

本机没有 Windows 7 环境，以下都是**依据官方文档与代码事实推导**，不是真机实测：

- 没有真的在 Win7 上启动 Node 24 / Electron 44 看报什么错（结论来自官方支持矩阵，不是实测崩溃点）。
- 没有真的用 Chrome 109 打开 DSH 页面确认崩在哪一步（结论来自 bundle 里确实调用了 Chrome 110/119 才有的 API）。
- 没有把 DSC / dsh-go 降到 Go 1.20 试编译（结论来自 Go 1.20/1.21 release notes 的平台要求）。
- 「Win7 最高 Chrome 109」来自 Chromium 的停服计划（Electron 官方博客引用），本次未能直接抓到 Google 官方公告页，属于二手引用。

如果后续需要真机结论，建议先在一台 Win7 虚拟机上验第二条（Chrome 109 打开 DSH Web UI），成本最低、信息量最大。

