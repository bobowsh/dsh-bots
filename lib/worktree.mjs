/**
 * Git worktree isolation for tasks (Bots 0.27): when one project runs several tasks in parallel,
 * each task works in a worktree of its own instead of all of them sharing the project's folder and
 * tripping over each other's edits.
 *
 * One task = one worktree at `<repo>/.worktrees/<ticketId>` on branch `task/<ticketId>`, cut from the
 * repository's `origin/main` (or `main`, then `HEAD`, when there is none) and recorded as `base` — so
 * the baseline is the trunk even when the project folder is left on a feature branch. Its reads, writes,
 * tests and commits stay inside it. A project folder that is not a git repository is not isolated: its
 * tasks run in the folder itself and the task page says so.
 *
 * The module is deliberately synchronous and takes a `run(cwd, args)` git runner so it can be tested
 * against real throwaway repositories. Every call returns a plain value; a git failure never throws
 * out of {@link ensureTaskWorktree} (the task then simply falls back to the project folder).
 *
 * @module @kadaliao/dsh-bots/lib/worktree
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/** Folder under the repository that holds the task worktrees. */
export const WORKTREES_DIR = '.worktrees';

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
 * @param {string} opts.ticketId    the ticket id (used for the branch and folder names)
 * @param {object} [opts.existing]  a previously recorded worktree `{ path, branch, repoRoot, base }`
 * @param {Function} [opts.run]
 * @returns {{isolated: boolean, path?: string, branch?: string, repoRoot?: string, base?: object, reused?: boolean, created?: boolean, reason?: string, error?: string}}
 */
export function ensureTaskWorktree({ projectDir, ticketId, existing = null, run = defaultRun } = {}) {
  if (!projectDir || !isDir(projectDir)) return { isolated: false, reason: 'no-folder' };
  const repoRoot = repoRootOf(projectDir, run);
  if (!repoRoot) return { isolated: false, reason: 'not-a-git-repo' };
  const branch = `task/${ticketId}`;
  const path = join(repoRoot, WORKTREES_DIR, ticketId);

  // Reuse a recorded worktree that is still there.
  if (existing?.path && isWorktree(existing.path, run)) {
    return { isolated: true, path: existing.path, branch: branchOf(existing.path, run) || existing.branch || branch, repoRoot, base: existing.base ?? null, reused: true };
  }
  // Reuse a leftover worktree that sits at the standard place.
  if (isWorktree(path, run)) {
    return { isolated: true, path, branch: branchOf(path, run) || branch, repoRoot, base: existing?.base ?? null, reused: true };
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
  let r = run(repoRoot, ['worktree', 'add', '-b', branch, path, base?.ref || 'HEAD']);
  if (!r.ok && /already exists/i.test(`${r.stderr}\n${r.stdout}`)) {
    // The branch survives a removed worktree: check it out again instead of failing.
    r = run(repoRoot, ['worktree', 'add', path, branch]);
  }
  if (!r.ok) return { isolated: false, reason: 'create-failed', error: r.stderr.trim() || r.stdout.trim() };
  return { isolated: true, path, branch, repoRoot, base, created: true };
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
