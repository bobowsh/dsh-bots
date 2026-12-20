## 这次改了什么

「导入 bot / 导出 bot」现在可以选择是否连项目、需求、任务一起带走（closes #143）。

- **导出**：对话框新增「包含项目、需求、任务」开关（默认关闭）。打开后把该 bot 做过的项目、需求卡片和任务连同关联一起打包：卡片属于哪个项目、项目里的编号（`OPC-1`）、卡片算哪些任务；在待办里还没派活的卡片也带上。
- **导入**：选好文件先显示包里带几个项目 / 几张需求卡 / 几个任务，并给一个「导入项目、需求、任务」开关；关掉就只导入 bot 和它的记忆（`board: false`）。
- **冲突不静默**：数据按原编号导入，目标端已存在的编号原样保留、不覆盖，结果里 `board.conflicts` 点名哪几项被跳过，面板用提示条显示出来；重复导入同一个包不会写第二遍。
- **安全**：写盘前把 `projects.json`、`needs.json`、`tickets.json` 分别备份成 `.bak-import-<时间>`；任务里的会话 id、工作区、Thread 键都不跟过来，开放任务导入后是「已停止」，不会在新机器上自己跑起来。

## 主要文件

- `lib/board-transfer.mjs`（新）：`collectBoard` / `applyBoard` / `boardCounts` / `hasBoard`
- `lib/projects.mjs`、`lib/needs.mjs`、`lib/tickets.mjs`：新增 `adopt()`（按原 id 写入并校验冲突），`needs.has()`
- `index.js`：`export?board=1`；`import` 支持 `board: false` 并返回 `board` 结果与备份名
- `client.js`：导出/导入开关、包内容预览、带冲突的结果提示（中英字典）
- `API.md`、`CHANGELOG.md`、`CHANGELOG.en.md` 同步

## 验证

- 新增 `test/board-transfer.test.mjs`（8 个用例）与 `test/export-import.test.mjs` 的 #143 用例（7 个），`test/client.test.mjs` 的 #143 UI 用例（4 个）。
- `node --test --test-isolation=none test/board-transfer.test.mjs test/export-import.test.mjs` → 26/26 通过。
- `node --test --test-isolation=none test/client.test.mjs` → 259 通过、1 失败；失败的是 `need detail: a report's handed-over files ...`，该用例在 origin/main 上同样失败（既有基线问题，与本改动无关）。
- 全量 `test/*.test.mjs` 在 Windows 上有 37 个既有失败（文件权限/EACCES、relay、worktree 等），与基线 `e8fd955` 对比失败集合完全一致，没有新增失败。

## 说明

- 分支已 rebase 到最新 `main`（`a59de3d`，含 #142/#141/#138）。
- 面板改动需要重启 Harness 生效。