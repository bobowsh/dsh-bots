/**
 * Git worktree isolation for tasks (Bots 0.27): when one project runs several tasks in parallel,
 * each task works in a worktree of its own instead of all of them sharing the project's folder and
 * tripping over each other's edits.
 *
 * One task = one worktree at `<repo>/.worktrees/<ticketId>`, on a branch that names the work it does:
 * a conventional prefix (`feat/`, `fix/`, `refactor/`, `docs/`, `chore/`), the issue number when there is
 * one, and a slug of the title — `fix/38-needs-badge-count`. The folder keeps the ticket id (it is the
 * key the board records); only the branch reads like the work. The branch is cut from the repository's
 * `origin/main` (or `main`, then `HEAD`, when there is none) and recorded as `base` — so the baseline is
 * the trunk even when the project folder is left on a feature branch. Its reads, writes, tests and
 * commits stay inside it. A project folder that is not a git repository is not isolated: its tasks run
 * in the folder itself and the task page says so.
 *
 * A branch name is only ever added: one that already exists (of another task with the same title, on
 * `origin`, or an older `task/<ticketId>` branch) is never renamed or overwritten — a new task gets a
 * `-2`/`-3` suffix instead. A branch this task already used is kept as it is, unless another worktree
 * holds it or the worktree list cannot be read: then this task gets its own suffixed name instead of
 * taking that branch away.
 *
 * The module is deliberately synchronous and takes a `run(cwd, args)` git runner so it can be tested
 * against real throwaway repositories. Every call returns a plain value; a git failure never throws
 * out of {@link ensureTaskWorktree} (the task then simply falls back to the project folder).
 *
 * @module @kadaliao/dsh-bots/lib/worktree
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmdirSync, statSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** Folder under the repository that holds the task worktrees. */
export const WORKTREES_DIR = '.worktrees';

/** Longest task branch name, prefix, number and slug together (git allows far more; people read this). */
export const MAX_BRANCH_LEN = 50;

/** What an issue label or type says, as one of feat/fix/refactor/docs/chore. */
const KIND_ALIASES = new Map([
  ['feat', 'feat'], ['feature', 'feat'], ['enhancement', 'feat'], ['add', 'feat'], ['story', 'feat'],
  ['fix', 'fix'], ['bug', 'fix'], ['bugfix', 'fix'], ['defect', 'fix'], ['hotfix', 'fix'],
  ['refactor', 'refactor'], ['refactoring', 'refactor'], ['cleanup', 'refactor'], ['tech-debt', 'refactor'],
  ['docs', 'docs'], ['doc', 'docs'], ['documentation', 'docs'], ['research', 'docs'], ['spike', 'docs'],
  ['chore', 'chore'], ['build', 'chore'], ['ci', 'chore'], ['config', 'chore'], ['misc', 'chore'], ['deps', 'chore'],
]);

/**
 * Title keywords, most specific first: the first kind that matches names the branch. Explicit issue
 * labels (passed as `kind`) win over these; `feat` is the fallback when neither says anything. Words
 * that are ambiguous in a feature title ("失败", "异常") are left out on purpose: "新增失败重试机制"
 * is a feature, not a bug fix.
 */
const PREFIX_RULES = [
  ['fix', /修复|修正|修(?![改正])|\bbugs?\b|\bdefects?\b|\bfix(?:e[sd])?\b|hotfix|错误|故障|报错|崩溃/i],
  ['docs', /文档|说明|readme|docs?\b|documentation|调研|research|注释|指南|手册/i],
  ['refactor', /重构|清理|整理|重命名|简化|拆分|迁移|抽离|refactor/i],
  ['chore', /配置|构建|依赖|升级|版本|发布|部署|脚本|流水线|杂项|chore|\bci\b|\bbuild\b|\bdeps\b|dependencies|tooling|workflow/i],
  ['feat', /新增|增加|添加|支持|实现|开发|功能|加上|feat/i],
];

/**
 * Chinese words a title may use, as the English word that names the same thing. A title is Chinese
 * far more often than not, and a branch full of Chinese or its raw pinyin is not what "readable" means;
 * words outside this list are dropped, and {@link branchNameFor} falls back to the ticket id when
 * nothing is left. Longer entries are tried first, so `语义化` beats `语义`.
 */
const CJK_WORDS = {
  工作区: 'worktree', 分支: 'branch', 仓库: 'repo', 提交: 'commit', 合并: 'merge', 基线: 'baseline',
  任务: 'task', 需求: 'need', 卡片: 'card', 看板: 'board', 项目: 'project', 面板: 'panel',
  页面: 'page', 界面: 'ui', 视图: 'view', 按钮: 'button', 输入: 'input', 输出: 'output', 会话: 'session',
  模型: 'model', 记忆: 'memory', 技能: 'skill', 团队: 'team', 成员: 'member', 权限: 'permission',
  插件: 'plugin', 客户端: 'client', 服务: 'service', 后端: 'backend', 前端: 'frontend',
  移动端: 'mobile', 桌面: 'desktop', 流程: 'flow', 步骤: 'step', 事件: 'event', 原因: 'reason',
  结果: 'result', 字段: 'field', 数据源: 'source', 顺序: 'order', 位置: 'position', 数量: 'count',
  行为: 'behavior', 规则: 'rule', 关注: 'watch', 等待: 'wait', 超时: 'timeout', 重试: 'retry',
  心跳: 'heartbeat', 代理: 'agent', 调度: 'dispatch', 隔离: 'isolate', 并行: 'parallel',
  冲突: 'conflict', 工作量: 'effort', 修复: 'fix', 支持: 'support', 实现: 'implement',
  新增: 'add', 增加: 'add', 添加: 'add', 修改: 'change', 更新: 'update', 升级: 'upgrade',
  删除: 'delete', 取消: 'cancel', 开始: 'start', 结束: 'end', 停止: 'stop', 完成: 'done',
  显示: 'show', 隐藏: 'hide', 加载: 'load', 保存: 'save', 搜索: 'search', 过滤: 'filter',
  排序: 'sort', 计数: 'count', 统计: 'stats', 选择: 'select', 配置: 'config', 设置: 'settings',
  安装: 'install', 打包: 'package', 启动: 'start', 重启: 'restart', 运行: 'run', 调试: 'debug',
  测试: 'test', 审查: 'review', 评审: 'review', 验证: 'verify', 导入: 'import', 导出: 'export',
  备份: 'backup', 同步: 'sync', 缓存: 'cache', 预览: 'preview', 复制: 'copy', 粘贴: 'paste',
  重命名: 'rename', 迁移: 'migrate', 拆分: 'split', 整理: 'tidy', 清理: 'cleanup',
  简化: 'simplify', 重构: 'refactor', 优化: 'improve', 完善: 'improve', 管理: 'manage',
  名称: 'name', 标题: 'title', 内容: 'content', 文本: 'text', 消息: 'message', 通知: 'notice',
  提醒: 'reminder', 时间: 'time', 日期: 'date', 状态: 'status', 错误: 'error', 异常: 'exception',
  失败: 'failure', 问题: 'issue', 反馈: 'feedback', 图标: 'icon', 图片: 'image', 文件: 'file',
  文件夹: 'folder', 目录: 'dir', 路径: 'path', 地址: 'address', 颜色: 'color', 主题: 'theme',
  字体: 'font', 背景: 'background', 布局: 'layout', 样式: 'style', 组件: 'component',
  模板: 'template', 列表: 'list', 表格: 'table', 导航: 'nav', 侧栏: 'sidebar', 磁贴: 'tile',
  徽章: 'badge', 标签: 'label', 分组: 'group', 分类: 'category', 链接: 'link', 关联: 'link',
  跳转: 'jump', 数据: 'data', 接口: 'api', 请求: 'request', 响应: 'response', 网络: 'network',
  端口: 'port', 环境: 'env', 工具: 'tool', 日志: 'log', 记录: 'record', 版本: 'version',
  发布: 'release', 语言: 'language', 多语言: 'i18n', 中文: 'zh', 英文: 'en', 用户: 'user',
  账号: 'account', 密码: 'password', 密钥: 'key', 令牌: 'token', 登录: 'login', 授权: 'auth',
  安全: 'security', 性能: 'performance', 速度: 'speed', 语义化: 'semantic', 语义: 'semantic',
  可读: 'readable', 随机: 'random', 自动: 'auto', 手动: 'manual', 默认: 'default',
  下拉: 'dropdown', 弹窗: 'dialog', 菜单: 'menu', 截图: 'screenshot', 上传: 'upload',
  下载: 'download', 进程: 'process', 窗口: 'window', 命令行: 'cli', 快捷键: 'shortcut',
  依赖: 'deps', 构建: 'build', 脚本: 'script', 流水线: 'pipeline', 杂项: 'misc', 部署: 'deploy',
  指南: 'guide', 手册: 'handbook', 故障: 'fault', 报错: 'error', 崩溃: 'crash', 回归: 'regression',
  筛选: 'filter', 命名: 'name', 方案: 'plan',
  开发: 'dev', 功能: 'feature', 说明: 'doc', 文档: 'docs', 调研: 'research', 注释: 'comment',
  项目经理: 'pm', 审查者: 'reviewer', 测试者: 'tester',
};

/** Longest Chinese word first, so a longer word is never shadowed by a shorter one inside it. */
const CJK_KEYS = Object.keys(CJK_WORDS).sort((a, b) => b.length - a.length);

/** Chinese characters (CJK Unified Ideographs and their compatibility block). */
const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;

/** A task verb in front repeats what the prefix already says ("开发 #48：…", "修复 …"). */
const LEADING_VERB_RE = /^\s*(?:开发|实现|新增|增加|添加|支持|修复|修正|修改|调整|优化|重构|改造|完善|梳理|处理|完成|加上|加|修|改)\s*[:：\-—、,，]?\s*/u;

/** English words that add nothing to a branch name (articles, connectives, generic verbs). */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'and', 'or', 'for', 'in', 'on', 'at', 'by', 'from', 'as', 'is', 'are',
  'be', 'it', 'this', 'that', 'with', 'into', 'via', 'new', 'closes', 'close', 'fixes', 'fix', 'feat',
  'chore', 'docs', 'refactor', 'add', 'adds', 'update', 'updates', 'make', 'makes', 'use', 'uses', 'via',
]);

/** The conventional prefix a branch of this work starts with (`feat`, `fix`, …), never anything else. */
export function branchPrefixFor({ title = '', kind = '' } = {}) {
  const fromKind = KIND_ALIASES.get(String(kind ?? '').trim().toLowerCase());
  if (fromKind) return fromKind;
  const text = String(title ?? '');
  for (const [prefix, re] of PREFIX_RULES) if (re.test(text)) return prefix;
  return 'feat';
}

/** The English words a Chinese run contributes, longest match first; unknown characters are dropped. */
function cjkWordsOf(run) {
  const words = [];
  let i = 0;
  while (i < run.length) {
    const key = CJK_KEYS.find((k) => run.startsWith(k, i));
    if (key) {
      words.push(CJK_WORDS[key]);
      i += key.length;
    } else {
      i += 1;
    }
  }
  return words;
}

/**
 * The title as a branch slug: lowercase kebab-case, Chinese turned into English words (see
 * {@link CJK_WORDS}), an issue marker (`#48`) left out because the branch carries it, and a leading
 * task verb left out because the prefix says it. Never empty words, never a space or punctuation.
 */
export function slugForTitle(title) {
  let s = String(title ?? '').toLowerCase();
  s = s.replace(/#\s*\d+/g, ' ');
  s = s.replace(LEADING_VERB_RE, ' ');
  s = s.replace(CJK_RUN_RE, (run) => ` ${cjkWordsOf(run).join(' ')} `);
  const words = s
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w, i, all) => w !== '' && !STOP_WORDS.has(w) && !/^\d+$/.test(w) && (i === 0 || w !== all[i - 1]));
  return words.join('-');
}

/** `slug` cut to at most `room` characters, at a word boundary where one is close enough. */
function clipSlug(slug, room) {
  if (!slug || room <= 0) return '';
  if (slug.length <= room) return slug;
  let cut = slug.slice(0, room);
  const dash = cut.lastIndexOf('-');
  if (dash > 0) cut = cut.slice(0, dash);
  return cut.replace(/-+$/, '');
}

/** `base` unchanged, or the first `-2`, `-3`, … suffix whose name is not in `taken` (never overwrites). */
function uniqueBranchName(base, taken, max) {
  const used = new Set((Array.isArray(taken) ? taken : [])
    .map((n) => String(n ?? '').trim().replace(/^refs\/heads\//, ''))
    .filter(Boolean));
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const room = max - suffix.length;
    const stem = base.length <= room ? base : base.slice(0, Math.max(0, room)).replace(/-+$/, '');
    const name = `${stem}${suffix}`;
    if (!used.has(name)) return name;
  }
  return `${base.slice(0, Math.max(0, max - 6))}-${Date.now().toString(36).slice(-4)}`;
}

/**
 * The branch a new task worktree gets: `<prefix>/<issue-number>-<title slug>`, or
 * `<prefix>/<title slug>` when the task names no issue. The prefix comes from `kind` (an issue label or
 * type) when given, else from the title's words, else `feat`; the slug comes from the title (English
 * kept, Chinese turned into English, `#48` and a leading verb left out) and is cut so the whole name
 * fits {@link MAX_BRANCH_LEN}. A name already in `taken` gets a `-2`/`-3` suffix: an existing branch is
 * never renamed or reused by another task. A task with no title at all keeps the older
 * `task/<ticketId>` form, which is all there is to describe it by.
 * @param {object} p
 * @param {string} [p.title]         the task's title
 * @param {number|string} [p.issueNumber] the issue it serves (its number), when there is one
 * @param {string} [p.kind]          the issue's label or type, when the caller has one
 * @param {string} [p.ticketId]      the ticket id (the fallback name, and the legacy form)
 * @param {string[]} [p.taken]       branch names already in the repository (local or on origin)
 * @param {number} [p.max]           a name limit; one too small for the prefix and number is raised to
 *                                   the prefix and number plus two characters, never honoured below that
 * @returns {string}
 */
export function branchNameFor({ title = '', issueNumber = 0, kind = '', ticketId = '', taken = [], max = MAX_BRANCH_LEN } = {}) {
  const requested = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : MAX_BRANCH_LEN;
  const text = String(title ?? '').trim();
  if (!text) {
    const legacy = `task/${ticketId}`;
    return uniqueBranchName(legacy, taken, Math.max(requested, legacy.length + 2));
  }
  const prefix = branchPrefixFor({ title: text, kind });
  const fromTitle = Number(/(?:^|[^\w])#(\d{1,5})\b/.exec(text)?.[1] ?? 0);
  const issue = Number.isInteger(Number(issueNumber)) && Number(issueNumber) > 0 ? Number(issueNumber) : fromTitle;
  // `#00048` and `#48` are the same issue: the branch says 48.
  const number = Number.isInteger(issue) && issue > 0 ? String(issue) : '';
  const head = `${prefix}/${number ? `${number}-` : ''}`;
  const limit = Math.max(requested, head.length + 2);
  const room = limit - head.length;
  const slug = clipSlug(slugForTitle(text), room) || clipSlug(String(ticketId ?? ''), room) || 'task';
  return uniqueBranchName(`${head}${slug}`, taken, limit);
}

/**
 * Every branch the repository has, local or tracked on `origin` (short names), for
 * {@link branchNameFor}'s `taken`. A name that is already on origin would make the local branch
 * unpushable, so it counts as taken: a fresh task gets its `-2` instead.
 */
function takenBranches(repoRoot, run) {
  const r = run(repoRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/', 'refs/remotes/origin/']);
  if (!r.ok) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'origin' && s !== 'origin/HEAD')
    .map((s) => (s.startsWith('origin/') ? s.slice('origin/'.length) : s));
}

/** True when `branch` exists and no worktree has it checked out: this task may continue on it. */
function branchReusable(repoRoot, branch, run) {
  if (!branch) return false;
  const exists = run(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!exists.ok || !exists.stdout.trim()) return false;
  const list = run(repoRoot, ['worktree', 'list', '--porcelain']);
  // Unable to prove it is free: never take a branch another worktree may hold.
  if (!list.ok) return false;
  return !list.stdout.split(/\r?\n\r?\n/).some((block) => block.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
}

/** Run `git <args>` in `cwd`; `{ ok, stdout, stderr, code }`, never throws. */
export function defaultRun(cwd, args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      timeout: 60_000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: '', code: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? ''),
      code: typeof error?.status === 'number' ? error.status : 1,
    };
  }
}

/** The root of the repository `dir` belongs to, or '' when it is no git working tree. */
export function repoRootOf(dir, run = defaultRun) {
  if (!dir || !isDir(dir)) return '';
  const r = run(dir, ['rev-parse', '--show-toplevel']);
  if (!r.ok) return '';
  return r.stdout.trim();
}

/** True when `dir` is (inside) a git working tree. */
export function isGitRepo(dir, run = defaultRun) {
  return repoRootOf(dir, run) !== '';
}

/** The branch a working tree has checked out (short name), or its short SHA when detached. */
export function branchOf(dir, run = defaultRun) {
  const b = run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (b.ok && b.stdout.trim() && b.stdout.trim() !== 'HEAD') return b.stdout.trim();
  const s = run(dir, ['rev-parse', '--short', 'HEAD']);
  return s.ok ? s.stdout.trim() : '';
}

/** True when `dir` is a git worktree whose `.git` file points elsewhere (not the main checkout). */
export function isWorktree(dir, run = defaultRun) {
  if (!dir || !isDir(dir)) return false;
  const inside = run(dir, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return false;
  // A worktree's `.git` is a file naming the common dir; the main checkout's is a folder.
  try {
    return statSync(join(dir, '.git')).isFile();
  } catch {
    return false;
  }
}

/** The commit the repo currently has checked out: `{ ref, sha, kind }` with a short SHA, or null. */
function headBase(repoRoot, run) {
  const ref = run(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const sha = run(repoRoot, ['rev-parse', '--short=12', 'HEAD']);
  if (!sha.ok || !sha.stdout.trim()) return null;
  const name = ref.ok && ref.stdout.trim() && ref.stdout.trim() !== 'HEAD' ? ref.stdout.trim() : sha.stdout.trim();
  return { ref: name, sha: sha.stdout.trim(), kind: 'head' };
}

/**
 * The commit a new task worktree is cut from (Bots 0.28): the repository's `origin/main` when it has
 * one (fetched first, best effort, so the baseline is the latest trunk and not a stale ref), else a
 * local `main`, else whatever the folder currently has checked out. Cutting from the trunk explicitly
 * means a task gets the right baseline even when the project folder is left on a feature branch.
 * `kind` says which it was: `origin-main`, `main`, or `head` — recorded as-is on the ticket.
 * @returns {{ref: string, sha: string, kind: string}|null}
 */
export function resolveBase(repoRoot, run = defaultRun) {
  const remotes = run(repoRoot, ['remote']);
  if (remotes.ok && remotes.stdout.split(/\s+/).includes('origin')) run(repoRoot, ['fetch', '--quiet', '--no-tags', 'origin']);
  for (const [ref, kind] of [['origin/main', 'origin-main'], ['main', 'main']]) {
    const rev = run(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!rev.ok || !rev.stdout.trim()) continue;
    const short = run(repoRoot, ['rev-parse', '--short=12', `${ref}^{commit}`]);
    return { ref, sha: short.ok && short.stdout.trim() ? short.stdout.trim() : rev.stdout.trim().slice(0, 12), kind };
  }
  return headBase(repoRoot, run);
}

/** Make sure `.worktrees/` is ignored in this clone, without touching a tracked .gitignore. */
function ignoreWorktreesDir(repoRoot, run) {
  const common = run(repoRoot, ['rev-parse', '--git-common-dir']);
  if (!common.ok) return;
  let dir = common.stdout.trim();
  if (!dir) return;
  if (!isAbsolute(dir)) dir = join(repoRoot, dir);
  const file = join(dir, 'info', 'exclude');
  try {
    const has = existsSync(file) && readFileSync(file, 'utf8').split(/\r?\n/).includes(`${WORKTREES_DIR}/`);
    if (!has) {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${WORKTREES_DIR}/\n`);
    }
  } catch {
    // A clone we may not write to still works; its status just shows the folder.
  }
}

/**
 * Make sure a task has its isolated worktree, creating it on first use and reusing it after.
 * @param {object} opts
 * @param {string} opts.projectDir  the project's folder configured on the board
 * @param {string} opts.ticketId    the ticket id (the worktree folder's name, and the legacy branch form)
 * @param {string} [opts.title]     the task's title, which names its branch
 * @param {number|string} [opts.issueNumber] the issue the task serves, for the branch's number
 * @param {string} [opts.kind]      the issue's label or type, when the caller has one
 * @param {object} [opts.existing]  a previously recorded worktree `{ path, branch, repoRoot, base }`
 * @param {Function} [opts.run]
 * @returns {{isolated: boolean, path?: string, branch?: string, repoRoot?: string, base?: object, reused?: boolean, created?: boolean, reason?: string, error?: string}}
 */
export function ensureTaskWorktree({ projectDir, ticketId, title = '', issueNumber = 0, kind = '', existing = null, run = defaultRun } = {}) {
  if (!projectDir || !isDir(projectDir)) return { isolated: false, reason: 'no-folder' };
  const repoRoot = repoRootOf(projectDir, run);
  if (!repoRoot) return { isolated: false, reason: 'not-a-git-repo' };
  // The folder is keyed by the ticket; the branch names the work (and the old task/<id> form when there
  // is no title to describe it by).
  const path = join(repoRoot, WORKTREES_DIR, ticketId);
  const legacyBranch = `task/${ticketId}`;
  // A record is only about this repository: the same path in another clone is another task's worktree,
  // and checking its branch out here would put that work into this task.
  const sameRepo = !existing?.repoRoot || samePath(existing.repoRoot, repoRoot);

  // Reuse a recorded worktree that is still there, in this repository. `rev-parse --show-toplevel`
  // inside a worktree returns that worktree itself, so compare the common git dir instead: a worktree
  // of this repo points at the same common dir as its main checkout.
  if (existing?.path && isWorktree(existing.path, run) && samePath(gitCommonDir(existing.path, run), gitCommonDir(repoRoot, run))) {
    return { isolated: true, path: existing.path, branch: branchOf(existing.path, run) || existing.branch || legacyBranch, repoRoot, base: existing.base ?? null, reused: true };
  }
  // Reuse a leftover worktree that sits at the standard place.
  if (isWorktree(path, run)) {
    return { isolated: true, path, branch: branchOf(path, run) || thatBranch(sameRepo ? existing : null, legacyBranch), repoRoot, base: existing?.base ?? null, reused: true };
  }

  ignoreWorktreesDir(repoRoot, run);
  // Cut from the trunk (origin/main → main → HEAD), not from whatever branch the folder is left on.
  const base = resolveBase(repoRoot, run);
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    // The one place that can throw (permissions, a full disk, a lock): degrade instead of failing the task.
    return { isolated: false, reason: 'create-failed', error: String(error?.message ?? error) };
  }
  // Something that is not a worktree sits where this one goes (a run that died before git finished).
  // An empty folder is ours to clear; anything else is not, and the task falls back — creating a
  // branch for a worktree git will not make would leave a branch nothing uses behind.
  if (existsSync(path) && !isWorktree(path, run)) {
    try {
      rmdirSync(path);
    } catch {
      return { isolated: false, reason: 'create-failed', error: `a folder that is not a worktree is in the way: ${path}` };
    }
  }
  // A branch this same task already used (its worktree was removed, or it is an older task/<id> branch)
  // is carried on, never renamed: its commits are this task's work.
  for (const own of [...new Set((sameRepo ? [existing?.branch, legacyBranch] : [legacyBranch]).filter((b) => typeof b === 'string' && b))]) {
    if (!branchReusable(repoRoot, own, run)) continue;
    const r = run(repoRoot, ['worktree', 'add', path, own]);
    if (r.ok) return { isolated: true, path, branch: own, repoRoot, base: existing?.base ?? base, created: true };
  }
  // A new branch, named after the work; an existing branch (another task's, or a leftover) is never
  // taken over — the suffix keeps this task's own name instead.
  const taken = takenBranches(repoRoot, run);
  let branch = branchNameFor({ title, issueNumber, kind, ticketId, taken });
  let r;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    r = run(repoRoot, ['worktree', 'add', '-b', branch, path, base?.ref || 'HEAD']);
    if (r.ok) break;
    const said = `${r.stderr}\n${r.stdout}`;
    // Only a name another task took is worth another name. git says "already exists" for a folder in
    // the way too, after it has made the branch: retrying then would add a branch nothing uses.
    if (!/a branch named .* already exists/i.test(said)) break;
    taken.push(branch);
    branch = branchNameFor({ title, issueNumber, kind, ticketId, taken });
  }
  if (!r.ok) return { isolated: false, reason: 'create-failed', error: r.stderr.trim() || r.stdout.trim() };
  return { isolated: true, path, branch, repoRoot, base, created: true };
}

/** The common git dir of a checkout (a worktree shares it with the main checkout), resolved absolute. */
function gitCommonDir(dir, run) {
  const r = run(dir, ['rev-parse', '--git-common-dir']);
  if (!r.ok || !r.stdout.trim()) return '';
  const raw = r.stdout.trim();
  return isAbsolute(raw) ? raw : join(dir, raw);
}

/** The same path, compared the way a filesystem does (case and separators do not matter). */
function samePath(a, b) {
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

/** The branch a leftover worktree may be on: the recorded one, else the legacy `task/<id>`. */
function thatBranch(existing, legacyBranch) {
  return typeof existing?.branch === 'string' && existing.branch ? existing.branch : legacyBranch;
}

/**
 * The ref `ahead` is counted from: the commit the ticket recorded at creation, else the trunk —
 * `origin/main`, then a local `main` — for an older record that carries no base (or one this clone
 * cannot resolve any more). Returns `''` when none of them resolves here (a record without a base and
 * a repository without a trunk): "cannot tell" must never be read as "nothing ahead" (#51).
 * @returns {string}
 */
export function aheadBaseOf(path, base = null, run = defaultRun) {
  const candidates = [...(base?.sha ? [base.sha] : []), 'origin/main', 'main'];
  for (const ref of candidates) {
    const rev = run(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (rev.ok && rev.stdout.trim()) return ref;
  }
  return '';
}

/**
 * A worktree's live status: its branch, whether it has uncommitted changes, and how many commits it
 * is ahead of the base it was cut from. `ahead` is `null` when that cannot be measured — no recorded
 * base and no trunk to fall back on, a repository `git` cannot read — and callers must treat it as
 * unknown, not as zero.
 * @param {object} opts
 * @param {string} opts.path
 * @param {object} [opts.base] `{ ref, sha }` recorded at creation
 * @param {Function} [opts.run]
 * @returns {{isolated: true, path: string, branch: string, dirty: boolean, ahead: (number|null), base: object|null}|null}
 */
export function worktreeStatus({ path, base = null, run = defaultRun } = {}) {
  if (!path || !isWorktree(path, run)) return null;
  const branch = branchOf(path, run);
  const st = run(path, ['status', '--porcelain']);
  const dirty = st.ok ? st.stdout.trim() !== '' : false;
  // The base the ticket recorded, else the trunk: an old or partial record still gets a real count.
  let ahead = null;
  const from = aheadBaseOf(path, base, run);
  if (from) {
    const c = run(path, ['rev-list', '--count', `${from}..HEAD`]);
    const n = c.ok ? c.stdout.trim() : '';
    if (/^\d+$/.test(n)) ahead = Number(n);
  }
  return { isolated: true, path, branch, dirty, ahead, base };
}

/**
 * Remove a task's worktree once its work is merged (nothing uncommitted, nothing ahead of base).
 * Keeps it when it holds unique work, so a half-finished task loses nothing. When how far ahead it is
 * cannot be told, it is kept too (`unknown`): a worktree folder costs a little disk, while deleting
 * committed work nobody has merged cannot be undone (#51).
 * @returns {{removed: boolean, reason?: string, error?: string}}
 */
export function cleanupTaskWorktree({ repoRoot, path, base = null, run = defaultRun } = {}) {
  if (!repoRoot || !path) return { removed: false, reason: 'none' };
  if (!isWorktree(path, run)) return { removed: false, reason: 'gone' };
  const st = worktreeStatus({ path, base, run });
  if (!st) return { removed: false, reason: 'gone' };
  if (st.dirty) return { removed: false, reason: 'dirty' };
  // How many commits it holds beyond its base is unknown here: never guess, keep the worktree.
  if (st.ahead === null) return { removed: false, reason: 'unknown' };
  // Nothing ahead of the base, or its commits are already merged into the base branch: safe to drop.
  if (st.ahead > 0) {
    const merged = base?.ref ? run(path, ['merge-base', '--is-ancestor', 'HEAD', base.ref]).ok : false;
    if (!merged) return { removed: false, reason: 'unmerged' };
  }
  const r = run(repoRoot, ['worktree', 'remove', path]);
  if (!r.ok) return { removed: false, reason: 'remove-failed', error: r.stderr.trim() || r.stdout.trim() };
  run(repoRoot, ['worktree', 'prune']);
  return { removed: true };
}

/** Small cache of live statuses so a polling task page does not run git on every tick. */
const statusCache = new Map();
const STATUS_TTL_MS = 1500;

/**
 * The branch name to show for a worktree: the live one, unless it is a detached HEAD (a short commit id),
 * where the branch recorded when the worktree was made is the branch the task works on.
 */
function branchNameOf(live, recorded) {
  const name = String(live ?? '').trim();
  const detached = /^[0-9a-f]{7,40}(\s*\(detached\))?$/i.test(name);
  const was = String(recorded ?? '').trim();
  return detached && was ? was : name;
}

/**
 * The worktree block a task page shows, from the ticket's recorded worktree (live, from real git),
 * or `null` when the task recorded none (e.g. a projectless task, or one made without starting).
 * @param {object|null} record the ticket's `worktree` field
 * @param {number} [ttlMs]
 * @param {Function} [run]
 */
export function worktreeViewOf(record, ttlMs = STATUS_TTL_MS, run = defaultRun) {
  if (!record || typeof record !== 'object') return null;
  if (record.isolated === false) {
    return { isolated: false, path: record.path ?? '', reason: record.reason ?? '' };
  }
  if (record.removedAt) {
    return { isolated: true, path: record.path ?? '', branch: record.branch ?? '', base: record.base ?? null, dirty: false, ahead: 0, removed: true };
  }
  const path = record.path ?? '';
  if (!path) return null;
  const cached = statusCache.get(path);
  const now = Date.now();
  if (cached && now - cached.at < ttlMs) {
    return { ...cached.value, branch: branchNameOf(cached.value.branch, record.branch), base: record.base ?? cached.value.base ?? null };
  }
  const live = worktreeStatus({ path, base: record.base ?? null, run });
  if (!live) {
    // The worktree is gone (cleaned or removed by hand): say so, keep what was recorded.
    return { isolated: true, path, branch: record.branch ?? '', base: record.base ?? null, dirty: false, ahead: null, missing: true };
  }
  const value = { ...live, base: record.base ?? live.base ?? null };
  statusCache.set(path, { at: now, value });
  return { ...value, branch: branchNameOf(value.branch, record.branch) };
}

/** Clear the status cache (tests, or after cleanup). */
export function clearWorktreeStatusCache() {
  statusCache.clear();
}

/** A merge, rebase, cherry-pick or bisect under way in the main checkout: switching would disturb it. */
function operationInProgress(gitDir) {
  return ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'BISECT_LOG']
    .some((name) => existsSync(join(gitDir, name)));
}

/**
 * Return a project's main checkout to `main` and fast-forward it to `origin/main`, safely (Bots 0.28):
 * only the main working tree (never a task worktree), only a clean tree with no merge/rebase under way,
 * only when `main` is not checked out by another worktree, and only a pure fast-forward (never a merge,
 * never a hard reset, never a force). Otherwise it refuses and says why, changing nothing, so a person's
 * working copy is never disturbed. A task worktree cut from `origin/main` keeps the right baseline even
 * when this is skipped — this is hygiene for the folder people look at, not what correctness relies on.
 * `reason`: no-folder | not-a-git-worktree | is-a-worktree | detached | no-main | dirty |
 * status-failed | operation-in-progress | main-in-use | not-fast-forward | switch-failed |
 * already-main | done.
 * @returns {{ok: boolean, switched: boolean, advanced: boolean, reason: string, from?: string, before?: string, after?: string, error?: string}}
 */
export function ensureProjectOnMain({ repoRoot, mainBranch = 'main', fetch = true, run = defaultRun } = {}) {
  const no = (reason, extra = {}) => ({ ok: false, switched: false, advanced: false, reason, ...extra });
  if (!repoRoot || !isDir(repoRoot)) return no('no-folder');
  const inside = run(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return no('not-a-git-worktree');
  if (isWorktree(repoRoot, run)) return no('is-a-worktree');
  // A detached HEAD (the person looking at a tag or a commit) has no branch to return, so leave it be.
  const sym = run(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!sym.ok || !sym.stdout.trim()) return no('detached');
  const from = sym.stdout.trim();
  const mainRev = run(repoRoot, ['rev-parse', '--verify', '--quiet', `${mainBranch}^{commit}`]);
  if (!mainRev.ok || !mainRev.stdout.trim()) return no('no-main', { from });
  const st = run(repoRoot, ['status', '--porcelain']);
  if (!st.ok) return no('status-failed', { from });
  if (st.stdout.trim() !== '') return no('dirty', { from });
  const gd = run(repoRoot, ['rev-parse', '--git-dir']);
  const gitDirRaw = gd.ok && gd.stdout.trim() ? gd.stdout.trim() : '';
  const gitDir = gitDirRaw ? (isAbsolute(gitDirRaw) ? gitDirRaw : join(repoRoot, gitDirRaw)) : join(repoRoot, '.git');
  if (operationInProgress(gitDir)) return no('operation-in-progress', { from });
  // `main` must not be checked out by another worktree: git would refuse, and moving it is never right.
  // If the list cannot be read we cannot prove it is safe, so refuse rather than risk moving main.
  const list = run(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return no('worktree-list-failed', { from });
  {
    const norm = (x) => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const self = norm(repoRoot);
    for (const b of list.stdout.split(/\r?\n\r?\n/)) {
      const bm = /^worktree\s+(.+)$/m.exec(b);
      const br = /^branch\s+(.+)$/m.exec(b);
      if (!bm || !br) continue;
      if (norm(bm[1].trim()) === self) continue;
      if (br[1].trim() === `refs/heads/${mainBranch}`) return no('main-in-use', { from });
    }
  }
  const headBefore = run(repoRoot, ['rev-parse', '--short=12', 'HEAD']);
  const before = headBefore.ok ? headBefore.stdout.trim() : '';
  // Refresh origin/main (best effort), then only fast-forward main to it — never merge or force.
  let remoteRef = '';
  const remotes = run(repoRoot, ['remote']);
  if (fetch && remotes.ok && remotes.stdout.split(/\s+/).includes('origin')) {
    run(repoRoot, ['fetch', '--quiet', '--no-tags', 'origin']);
    const or = run(repoRoot, ['rev-parse', '--verify', '--quiet', `origin/${mainBranch}^{commit}`]);
    if (or.ok && or.stdout.trim()) remoteRef = `origin/${mainBranch}`;
  }
  const alreadyMain = from === mainBranch;
  // Refuse (change nothing) unless the local main is an ancestor of origin/main — a pure fast-forward.
  if (remoteRef) {
    const ancestor = run(repoRoot, ['merge-base', '--is-ancestor', `${mainBranch}^{commit}`, remoteRef]);
    if (!ancestor.ok) return no('not-fast-forward', { from, before });
  }
  let switched = false;
  if (!alreadyMain) {
    let r = run(repoRoot, ['switch', mainBranch]);
    if (!r.ok) r = run(repoRoot, ['checkout', mainBranch]);
    if (!r.ok) return no('switch-failed', { from, error: (r.stderr || r.stdout).trim() });
    switched = true;
  }
  let advanced = false;
  if (remoteRef) {
    const m = run(repoRoot, ['merge', '--ff-only', remoteRef]);
    if (!m.ok) return no('not-fast-forward', { from, switched, before, error: (m.stderr || m.stdout).trim() });
    advanced = true;
  }
  const headAfter = run(repoRoot, ['rev-parse', '--short=12', 'HEAD']);
  const after = headAfter.ok ? headAfter.stdout.trim() : '';
  if (alreadyMain && !advanced) return { ok: true, switched: false, advanced: false, reason: 'already-main', from, before, after };
  return { ok: true, switched, advanced, reason: 'done', from, before, after };
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
