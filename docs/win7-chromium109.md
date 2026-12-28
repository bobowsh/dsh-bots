# Win7 壳线：Chromium 109 没有 `color-mix()`

**结论先行**：面板的 `client.js` 用 CSS `color-mix()`（Chromium 111+）算颜色。Win7 壳线跑在 WebView2 Fixed 109 上，109 会把**整条声明**丢掉，且**不报错**：bot 头像背景消失（透明圆圈 + 白字）、状态点没有边框、所有 `tint()` 背景不见。看起来像「前端把样式写坏了」，实际是特性不支持。

## 现在的口径

| 在哪 | 状态 |
| --- | --- |
| 仓库里的 `client.js` | **保持上游原样**，含 10 处 `color-mix()`（7 行） |
| 部署副本 | 打补丁后 0 处；`D:\LinkBots\data\profiles\linkbot\node_modules\@kadaliao\dsh-bots\client.js` 实测只剩注释里的字样 |

仓库里**不**预打补丁，原因有两个：上游测试会断言 `client.js` 里的源文本（`test/client.test.mjs` 的 `faint: 'color-mix(...)'` 断言、`test/updates.test.mjs` 从 `client.js` 里 eval 代码块），预打补丁会让它们变红；保持上游形状，`git merge upstream/main` 也干净。

**代价是部署时不能忘**——所以补丁脚本进了仓库，并且有断言：补丁表一旦对不上当前 `client.js`，`npm test` 就红。

## 两个命令，两种语义

```powershell
node scripts/chromium109.mjs --check [<repo dir | client.js>]     # 只读：按磁盘现状判定，有活的 color-mix() 就 exit 1 并打印行号
node scripts/chromium109.mjs --fix   [<repo dir | client.js>]     # 就地改写 client.js（幂等，第二次输出 already patched）
node scripts/chromium109.mjs --patch [<repo dir | client.js>]     # --fix 的别名
node scripts/chromium109.mjs --json  [...]                        # 机器可读结果
```

- **`--check` 判的是文件现在的样子**，不是「能不能打补丁」。仓库里的上游原样会 FAIL（10 处 / 7 行），这正是上游同步替换 `client.js` 之后要抓的回归；打完补丁的副本才 PASS。
- **`--fix` / `--patch` 先确认补丁表全部命中再写**：任何一条表达式找不到，报 `pattern not found` 并 exit 1，**一个字节都不写**；打完再扫一遍，仍有活的 `color-mix()` 也不写并 exit 1。
- 退出码：0 通过，1 失败（带原因），2 目标读不到。

## 部署链里的位置

`scripts/deploy-local.mjs` 不调 CLI，而是 `import { checkClient } from './chromium109.mjs'`：**在内存里打补丁 + 断言结果**，通过后才把打过补丁的字节写进目标副本；闸门失败时一个字节都不拷，连备份目录都不建。这样「运维忘了跑脚本」不可能发生——部署本身就跑这道闸（`test/chromium109.test.mjs` 有对应用例）。

## `--patch` 改写的是什么

把 10 处 `color-mix(in srgb, …)` 换成等价的 JS 计算：

- `parseColor()`：认 `#rgb`、`#rrggbb`、`rgb()`、`rgba()`；
- `mixColor(color, pct, other)`：`color-mix(in srgb, color pct%, other)` → `rgb()`；
- `tint(color, pct)`：`color-mix(in srgb, color pct%, transparent)` → `rgba()`。

补丁表按当前 `client.js` 的形状逐条精确匹配，共 7 条规则。

## 漏套会怎样（不会静默）

1. `npm test` 里的 `test/chromium109.test.mjs`（13 条）覆盖：源文件可打补丁、二次打补丁无变化、规则失配按名报错、注释里的 `color-mix()` 不算命中、颜色计算值与 CSS 语义一致、部署先过闸后写、未打补丁的包被拦、`--check`/`--patch` 的 CLI 行为，以及**交叉回归**——部署链 `--fix` 写出的 bundle 必须能被 `--check` 判 OK。
2. `--patch` 遇到不认识的表达式：`pattern not found` → exit 1，不写文件。
3. 部署前 `--check` exit 1 会带行号，直接指到要改的声明。

## 实测（2026-12-29，本机，`21515b0` 的 `client.js`）

```
$ node scripts/chromium109.mjs --check            # 仓库里的上游原样
FAIL: 10 live color-mix() declaration(s) on 7 line(s) of ...\client.js; Chromium 109 drops them silently
  ...\client.js:67:    faint: 'color-mix(in srgb, var(--dsw-alias-label-primary-dimmed, ...
  ...\client.js:85:    const tint = (color, pct) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;
  ...\client.js:1387:  background: `linear-gradient(150deg, color-mix(in srgb, ${color} 82%, #fff) ...
  ...\client.js:9933:  ... background: `radial-gradient(circle, color-mix(in srgb, ${color} 75%, #000)) ...
  ...\client.js:11488: background: `linear-gradient(150deg, color-mix(in srgb, ${color} 80%, #fff) ...
  ...\client.js:19834: tint: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 8%, ...
  ...\client.js:20100: background: `color-mix(in srgb, ${ink} 12%, transparent)`,
  fix: node scripts/chromium109.mjs --patch
EXIT=1

$ node scripts/chromium109.mjs --patch <临时副本>   → patched（1221913 → 1223479 bytes，+1566）
$ node scripts/chromium109.mjs --patch <同一副本>   → already patched
$ node scripts/chromium109.mjs --check <同一副本>   → OK: no live color-mix()；EXIT=0
$ node --check <同一副本>                           → EXIT=0
$ Get-FileHash <同一副本> -Algorithm SHA256         → 23A1C34D…FF50F
```

## 与 #210 / #233 的关系（为什么只有一份脚本）

这两步原本是两个 PR：#210 把补丁前置进部署链（模块版 `checkClient()`，`--check`/`--fix`），#233 提供独立 CLI（`--check`/`--patch`）与本文档。两者合入顺序不能颠倒，否则后合者会抹掉前一份，所以合并成一份：

- **骨架用 #210 的模块版**：`deploy-local.mjs` 要 `import` 它，导出与 `checkClient()` 语义不变；
- **补上 #233 的接口**：`--patch` 别名、`--check` 按磁盘现状判定并带行号、CLI 的 `already patched` / `patched` 输出；
- **两份 7 条替换规则输出逐字节相同**：对 `client.js` 打完后都是 `sha256 23A1C34D…`、1223479 bytes，所以合并没有行为分歧，只有接口与文档的合并。

## 局限（说清楚，别当已验收）

- 运维组在**尚未合并**的 PR #217（DBOTS-208）里实测：本机能跑一份 **Chromium 109.0.5414.0**（工具 `tools/sandbox/with-chromium109.mjs` 随那个 PR 提供，本仓库 `main` 上还没有这个文件，所以本 PR 不依赖它）。那份 109 **支持** `color-mix()`；Win7 壳线线上跑的是 **WebView2 Fixed 109.0.1518.78**，两者同为 109 大版本、小版本不同。因此在本地那份 109 上看不到「声明整条被丢掉」的现象，**不能用它证明这个缺陷已修**。本项的证据仍是「静态扫描 0 处 + `node --check` 通过 + 已在运行的 Win7 安装副本上人眼确认样式正常」；真实 WebView2 Fixed 109 的渲染只能由用户在 Win7 上看。
- 补丁表按当前 `client.js` 的形状逐个精确替换：上游改动这些表达式后 `--patch` **报错而不是猜**，需要按新表达式扩表（`test/chromium109.test.mjs` 会先一步拦下来）。
- CSS 变量参与混色时（`color-mix(in srgb, var(--x) 8%, var(--y))`）无法在 JS 里解析，已改为等价的 token 或中性灰，观感可能与 Chromium 111+ 略有差别。
