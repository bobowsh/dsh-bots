// Where a verification run keeps its screenshots (DBOTS-149-4).
//
// Playwright and the browser MCP write to their own cwd / downloads folder, which in this setup is
// the running install's workspace (D:\LinkBots\data\workspace) — a place a test must never write to.
// So every verification run names its shots directory up front, and it is per task:
//
//   <verify root>\<task id>\shots      default verify root: E:\tmp-verify
//
// Usage:
//   node scripts/shots-dir.mjs <task id>            create it if needed, print the path
//   node scripts/shots-dir.mjs <task id> --clean    delete <verify root>\<task id> (shots and copies)
//   node scripts/shots-dir.mjs <task id> --json     { ok, task, dir }
//
// The verify root comes from DSH_VERIFY_ROOT, so a sandbox or another machine can point it elsewhere.
// A root inside the running install (D:\LinkBots) or the user's home is refused.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = 'E:\\tmp-verify';
/** Roots a verification must never write into: the running install and a user's home. */
export const REFUSED = [/^d:\\linkbot(s)?(\\|$)/i, /^c:\\users\\[^\\]+(\\|$)/i, /^d:\\users\\[^\\]+(\\|$)/i];

/**
 * The OS temp directory is the one exception: it sits under a home folder on Windows and is where
 * scratch files (and this file's own tests) legitimately live.
 */
function isOsTemp(base) {
  const tmp = resolve(tmpdir()).toLowerCase();
  const lower = base.toLowerCase();
  return lower === tmp || lower.startsWith(tmp + '\\') || lower.startsWith(tmp + '/');
}

/** A task id is used verbatim as a directory name, so it may not contain path separators or dots. */
export function checkTaskId(taskId) {
  const id = String(taskId ?? '').trim();
  if (!id) throw new Error('a task id is required, e.g. t8cdu50sn');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`not a task id: ${id} (letters, digits, - and _ only)`);
  return id;
}

/** Resolve (and create) the shots directory of a task. Returns its absolute path. */
export function shotsDir(taskId, { root = process.env.DSH_VERIFY_ROOT || DEFAULT_ROOT, create = true } = {}) {
  const id = checkTaskId(taskId);
  const base = resolve(root);
  if (!/^[A-Za-z]:\\/.test(base)) throw new Error(`verify root must be an absolute path: ${base}`);
  if (!isOsTemp(base) && REFUSED.some((re) => re.test(base))) throw new Error(`refusing a verify root inside the running install or a home folder: ${base}`);
  const dir = join(base, id, 'shots');
  if (create && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The task's whole verification directory: the shots and the copies a run made live together.
 * This is what `--clean` removes, and it refuses anything that is not exactly <root>\<task id>.
 */
export function taskDir(taskId, { root = process.env.DSH_VERIFY_ROOT || DEFAULT_ROOT } = {}) {
  return join(resolve(root), checkTaskId(taskId));
}

/** Remove a task's verification directory. Returns { dir, removed } (removed=false when absent). */
export function cleanTask(taskId, { root = process.env.DSH_VERIFY_ROOT || DEFAULT_ROOT } = {}) {
  const base = resolve(root);
  if (!/^[A-Za-z]:\\/.test(base)) throw new Error(`verify root must be an absolute path: ${base}`);
  if (!isOsTemp(base) && REFUSED.some((re) => re.test(base))) throw new Error(`refusing a verify root inside the running install or a home folder: ${base}`);
  const dir = join(base, checkTaskId(taskId));
  if (dir !== join(base, taskId.trim())) throw new Error(`refusing to remove something other than the task directory: ${dir}`);
  const removed = existsSync(dir);
  if (removed) rmSync(dir, { recursive: true, force: true });
  return { dir, removed };
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const clean = args.includes('--clean');
  const task = args.find((a) => !a.startsWith('--'));
  try {
    if (clean) {
      const { dir, removed } = cleanTask(task);
      if (json) console.log(JSON.stringify({ ok: true, task, dir, removed }));
      else console.log(`${removed ? 'removed' : 'already gone'}: ${dir}`);
      return 0;
    }
    const dir = shotsDir(task);
    if (json) console.log(JSON.stringify({ ok: true, task, dir }));
    else console.log(dir);
    return 0;
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    else console.error(`shots-dir: FAIL — ${String(e?.message ?? e)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv));
}
