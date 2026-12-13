import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import {
  branchNameFor,
  branchPrefixFor,
  cleanupTaskWorktree,
  clearWorktreeStatusCache,
  ensureProjectOnMain,
  ensureTaskWorktree,
  isGitRepo,
  isWorktree,
  MAX_BRANCH_LEN,
  repoRootOf,
  slugForTitle,
  worktreeStatus,
  worktreeViewOf,
} from '../lib/worktree.mjs';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A throwaway repository with one commit on its default branch. */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'bots-wt-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  // Keep the default branch predictable whatever the machine's init.defaultBranch is.
  git(dir, ['checkout', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), '# hello\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

const shortHead = (dir) => git(dir, ['rev-parse', '--short=12', 'HEAD']).trim();
const norm = (p) => p.replace(/\//g, '\\').toLowerCase();

test('a project folder that is a git repo gets one worktree per task, keyed by the ticket id', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const base = shortHead(repo);
    const a = ensureTaskWorktree({ projectDir: repo, ticketId: 't11111111' });
    assert.equal(a.isolated, true);
    assert.equal(a.created, true);
    assert.equal(a.branch, 'task/t11111111');
    assert.ok(existsSync(a.path), 'the worktree folder exists');
    assert.equal(norm(a.path), norm(join(repo, '.worktrees', 't11111111')));
    // It really is a separate git worktree at <repo>/.worktrees/<id>.
    assert.equal(isWorktree(a.path), true);
    assert.equal(git(a.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'task/t11111111');
    // Covers the base it was cut from, recorded as the local main (no origin here).
    assert.equal(a.base.sha, base);
    assert.equal(a.base.ref, 'main');
    assert.equal(a.base.kind, 'main');

    // A second, parallel task of the same project gets a worktree of its own.
    const b = ensureTaskWorktree({ projectDir: repo, ticketId: 't22222222' });
    assert.equal(b.isolated, true);
    assert.notEqual(b.path, a.path);
    assert.notEqual(b.branch, a.branch);
    assert.ok(existsSync(b.path));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('an existing worktree is reused, not created twice', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const first = ensureTaskWorktree({ projectDir: repo, ticketId: 't33333333' });
    const again = ensureTaskWorktree({ projectDir: repo, ticketId: 't33333333', existing: { path: first.path, branch: first.branch, repoRoot: first.repoRoot, base: first.base } });
    assert.equal(again.isolated, true);
    assert.equal(again.reused, true);
    assert.equal(again.path, first.path);
    assert.equal(again.branch, first.branch);
    // Its own commit stays ahead of the base it records.
    assert.equal(again.base.sha, first.base.sha);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('status reads real git: dirty flag and commits ahead of the base', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 't44444444' });
    // Fresh worktree: clean, nothing ahead.
    let st = worktreeStatus({ path: wt.path, base: wt.base });
    assert.equal(st.isolated, true);
    assert.equal(st.dirty, false);
    assert.equal(st.ahead, 0);
    // An uncommitted edit shows as dirty.
    writeFileSync(join(wt.path, 'README.md'), '# changed\n');
    st = worktreeStatus({ path: wt.path, base: wt.base });
    assert.equal(st.dirty, true);
    // A commit shows as ahead of the base, still clean.
    git(wt.path, ['add', '.']);
    git(wt.path, ['commit', '-q', '-m', 'work']);
    st = worktreeStatus({ path: wt.path, base: wt.base });
    assert.equal(st.dirty, false);
    assert.equal(st.ahead, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('cleanup removes a merged, clean worktree and keeps one with unique work', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();

  // Clean and not ahead: removed.
  const done = ensureTaskWorktree({ projectDir: repo, ticketId: 't55555555' });
  const removed = cleanupTaskWorktree({ repoRoot: done.repoRoot, path: done.path, base: done.base });
  assert.equal(removed.removed, true);
  assert.equal(isWorktree(done.path), false);

  // Uncommitted change: kept.
  const dirty = ensureTaskWorktree({ projectDir: repo, ticketId: 't66666666' });
  writeFileSync(join(dirty.path, 'WIP.md'), 'work in progress\n');
  const kept1 = cleanupTaskWorktree({ repoRoot: dirty.repoRoot, path: dirty.path, base: dirty.base });
  assert.equal(kept1.removed, false);
  assert.equal(kept1.reason, 'dirty');
  assert.ok(existsSync(dirty.path));

  // An unmerged commit: kept, so nothing is lost.
  const ahead = ensureTaskWorktree({ projectDir: repo, ticketId: 't77777777' });
  writeFileSync(join(ahead.path, 'README.md'), '# ahead\n');
  git(ahead.path, ['add', '.']);
  git(ahead.path, ['commit', '-q', '-m', 'unique']);
  const kept2 = cleanupTaskWorktree({ repoRoot: ahead.repoRoot, path: ahead.path, base: ahead.base });
  assert.equal(kept2.removed, false);
  assert.equal(kept2.reason, 'unmerged');
  assert.ok(existsSync(ahead.path));

  // Once that branch is merged into the base branch, cleanup removes it (merged, nothing lost).
  git(repo, ['merge', '--no-ff', '-q', 'task/t77777777', '-m', 'merge ahead']);
  const afterMerge = cleanupTaskWorktree({ repoRoot: ahead.repoRoot, path: ahead.path, base: ahead.base });
  assert.equal(afterMerge.removed, true);
  assert.equal(isWorktree(ahead.path), false);

  rmSync(repo, { recursive: true, force: true });
});

test('ahead is counted from the recorded base, else origin/main, then main (#51)', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // Two commits on main; the worktree is cut from the second.
    writeFileSync(join(repo, 'second.txt'), 'second\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'second']);
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000004' });
    writeFileSync(join(wt.path, 'work.txt'), 'work\n');
    git(wt.path, ['add', '.']);
    git(wt.path, ['commit', '-q', '-m', 'work']);
    // An origin/main one commit behind the worktree's base, so which ref was counted is visible.
    git(repo, ['update-ref', 'refs/remotes/origin/main', `${shortHead(repo)}~1`]);

    assert.equal(worktreeStatus({ path: wt.path, base: wt.base }).ahead, 1, 'the recorded base wins');
    assert.equal(worktreeStatus({ path: wt.path, base: null }).ahead, 2, 'origin/main is the fallback');
    assert.equal(worktreeStatus({ path: wt.path, base: { ref: 'gone', sha: 'deadbeefdead' } }).ahead, 2, 'an unresolvable base falls back instead of guessing');
    git(repo, ['update-ref', '-d', 'refs/remotes/origin/main']);
    assert.equal(worktreeStatus({ path: wt.path, base: null }).ahead, 1, 'then the local main');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a worktree whose record lost its base keeps its unmerged commits (#51: "unknown" is not "nothing to lose")', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000001' });
    for (const name of ['one', 'two', 'three']) {
      writeFileSync(join(wt.path, `${name}.txt`), `${name}\n`);
      git(wt.path, ['add', '.']);
      git(wt.path, ['commit', '-q', '-m', name]);
    }
    // The record carries no base (an older ticket, or one written before the base was kept): the count
    // comes from the trunk, and the unmerged commits keep the worktree.
    const kept = cleanupTaskWorktree({ repoRoot: repo, path: wt.path, base: null });
    assert.equal(kept.removed, false);
    assert.equal(kept.reason, 'unmerged');
    assert.equal(isWorktree(wt.path), true, 'committed work is not deleted');
    assert.equal(git(repo, ['rev-list', '--count', `main..${wt.branch}`]).trim(), '3', 'the three commits are still there');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('with neither a base nor a trunk to count from, cleanup keeps the worktree and says unknown', () => {
  clearWorktreeStatusCache();
  const repo = mkdtempSync(join(tmpdir(), 'bots-wt-'));
  try {
    // A repository whose only branch is not `main`, and no `origin` at all: nothing resolves as a base.
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    writeFileSync(join(repo, 'README.md'), '# x\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000006' });
    writeFileSync(join(wt.path, 'work.txt'), 'work\n');
    git(wt.path, ['add', '.']);
    git(wt.path, ['commit', '-q', '-m', 'work']);

    const st = worktreeStatus({ path: wt.path, base: null });
    assert.equal(st.ahead, null, 'cannot tell how far ahead it is');
    const kept = cleanupTaskWorktree({ repoRoot: repo, path: wt.path, base: null });
    assert.equal(kept.removed, false);
    assert.equal(kept.reason, 'unknown');
    assert.equal(isWorktree(wt.path), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a clean worktree, and one whose commits are merged, are still cleaned when the base is unknown', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // Nothing in it at all: safe to drop even with no recorded base.
    const clean = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000002' });
    const gone = cleanupTaskWorktree({ repoRoot: repo, path: clean.path, base: null });
    assert.equal(gone.removed, true);
    assert.equal(isWorktree(clean.path), false);

    // Committed work that is already in main: nothing is lost by dropping it.
    const merged = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000003' });
    writeFileSync(join(merged.path, 'm.txt'), 'm\n');
    git(merged.path, ['add', '.']);
    git(merged.path, ['commit', '-q', '-m', 'merged work']);
    git(repo, ['merge', '--no-ff', '-q', merged.branch, '-m', 'merge it']);
    const after = cleanupTaskWorktree({ repoRoot: repo, path: merged.path, base: null });
    assert.equal(after.removed, true);
    assert.equal(isWorktree(merged.path), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a cleaned worktree is rebuilt for a task taken up again, on its branch and with its commits', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const first = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000005' });
    writeFileSync(join(first.path, 'kept.txt'), 'kept\n');
    git(first.path, ['add', '.']);
    git(first.path, ['commit', '-q', '-m', 'work']);
    // Its commits are merged, so cleanup drops the worktree but keeps the branch.
    git(repo, ['merge', '--no-ff', '-q', first.branch, '-m', 'merge work']);
    const cleaned = cleanupTaskWorktree({ repoRoot: repo, path: first.path, base: first.base });
    assert.equal(cleaned.removed, true);
    assert.equal(isWorktree(first.path), false);

    // The ticket is taken up again with its old record (path gone, marked removed): the folder is made
    // again, and the branch that survived the cleanup brings its commits back.
    const record = { isolated: true, path: first.path, branch: first.branch, repoRoot: first.repoRoot, base: first.base, removedAt: Date.now() };
    const again = ensureTaskWorktree({ projectDir: repo, ticketId: 'tEE000005', existing: record });
    assert.equal(again.isolated, true);
    assert.equal(again.created, true, 'the folder is made again, not reused');
    assert.equal(again.path, first.path);
    assert.equal(again.branch, first.branch, 'the branch (and its commits) survive the cleanup');
    assert.equal(isWorktree(again.path), true);
    assert.equal(existsSync(join(again.path, 'kept.txt')), true, 'the committed work is back in the folder');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a folder that is not a git repository degrades gracefully: not isolated, no error', () => {
  clearWorktreeStatusCache();
  const plain = mkdtempSync(join(tmpdir(), 'bots-plain-'));
  try {
    assert.equal(isGitRepo(plain), false);
    assert.equal(repoRootOf(plain), '');
    const r = ensureTaskWorktree({ projectDir: plain, ticketId: 't88888888' });
    assert.equal(r.isolated, false);
    assert.equal(r.reason, 'not-a-git-repo');
    // A missing folder degrades too.
    const gone = ensureTaskWorktree({ projectDir: join(plain, 'nope'), ticketId: 't99999999' });
    assert.equal(gone.isolated, false);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('the page view comes from the recorded worktree and live git, or says it is not isolated', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tAAAAAAAA' });
    const record = { isolated: true, path: wt.path, branch: wt.branch, repoRoot: wt.repoRoot, base: wt.base };
    const view = worktreeViewOf(record, 0);
    assert.equal(view.isolated, true);
    assert.equal(view.path, wt.path);
    assert.equal(view.branch, wt.branch);
    assert.equal(view.dirty, false);
    assert.equal(view.ahead, 0);
    assert.deepEqual(view.base, wt.base);

    // A not-isolated record carries its reason.
    const ni = worktreeViewOf({ isolated: false, path: repo, reason: 'not-a-git-repo' }, 0);
    assert.equal(ni.isolated, false);
    assert.equal(ni.reason, 'not-a-git-repo');

    // A cleaned worktree is reported as removed.
    const gone = worktreeViewOf({ isolated: true, path: wt.path, branch: wt.branch, base: wt.base, removedAt: 1 }, 0);
    assert.equal(gone.removed, true);

    // No record (a projectless or never-started task): nothing to show.
    assert.equal(worktreeViewOf(null), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a worktree left on a detached HEAD reports the branch it was made for, not the commit id', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tCCCCCCCC' });
    // The person checked out a commit in the task's worktree: git now reports a short SHA for HEAD.
    git(wt.path, ['checkout', '-q', '--detach']);
    clearWorktreeStatusCache();
    const view = worktreeViewOf({ isolated: true, path: wt.path, branch: wt.branch, repoRoot: wt.repoRoot, base: wt.base }, 0);
    assert.equal(view.branch, wt.branch, 'the branch the task works on, not the detached commit');
    assert.match(view.branch, /^task\//);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a worktree that cannot be created degrades instead of throwing (never blocks the task)', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // Block the `.worktrees` folder with a file, so creating the worktree's parent folder fails.
    writeFileSync(join(repo, '.worktrees'), 'not a folder\n');
    let out;
    assert.doesNotThrow(() => {
      out = ensureTaskWorktree({ projectDir: repo, ticketId: 'tBBBBBBBB' });
    }, 'ensureTaskWorktree must never throw');
    assert.equal(out.isolated, false);
    assert.equal(out.reason, 'create-failed');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a new task worktree is cut from origin/main, not whatever branch the project folder is left on', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // Publish main as origin/main, then move the folder onto a feature branch with a commit of its own.
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const mainSha = shortHead(repo);
    git(repo, ['checkout', '-q', '-b', 'feat/old']);
    writeFileSync(join(repo, 'FEATURE.md'), 'feature only\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'feature work']);
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/old');

    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tCCCCCCCC' });
    assert.equal(wt.isolated, true);
    // The baseline is the trunk, and it is labelled as such on the ticket.
    assert.equal(wt.base.ref, 'origin/main');
    assert.equal(wt.base.kind, 'origin-main');
    assert.equal(wt.base.sha, mainSha);
    // The worktree starts at main: it carries neither the feature branch's commit nor its file.
    assert.equal(shortHead(wt.path), mainSha);
    assert.equal(existsSync(join(wt.path, 'FEATURE.md')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the project folder is returned to main only when safe; a dirty or busy one is left alone', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // Already on main, nothing to fast-forward to (no origin here): nothing to do.
    const same = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(same.switched, false);
    assert.equal(same.reason, 'already-main');

    // A clean feature branch: switched back to main.
    git(repo, ['checkout', '-q', '-b', 'feat/x']);
    const clean = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(clean.switched, true);
    assert.equal(clean.from, 'feat/x');
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main');

    // Uncommitted changes: refused with a reason, and the folder stays on its branch.
    git(repo, ['checkout', '-q', 'feat/x']);
    writeFileSync(join(repo, 'WIP.md'), 'wip\n');
    const dirty = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(dirty.switched, false);
    assert.equal(dirty.reason, 'dirty');
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/x');
    rmSync(join(repo, 'WIP.md'));

    // A merge under way: refused, never disturbing an operation in progress.
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${shortHead(repo)}\n`);
    const busy = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(busy.switched, false);
    assert.equal(busy.reason, 'operation-in-progress');
    rmSync(join(repo, '.git', 'MERGE_HEAD'));

    // A detached HEAD (the person looking at a tag or a commit) is left as it is, not switched away.
    git(repo, ['checkout', '-q', '--detach']);
    const detached = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(detached.switched, false);
    assert.equal(detached.reason, 'detached');
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'HEAD');

    // A folder that is no git repository: nothing to switch.
    const plain = mkdtempSync(join(tmpdir(), 'bots-plain-'));
    assert.equal(ensureProjectOnMain({ repoRoot: plain }).reason, 'not-a-git-worktree');
    rmSync(plain, { recursive: true, force: true });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('with neither origin/main nor a local main the baseline falls back to HEAD, and says so', () => {
  clearWorktreeStatusCache();
  const repo = mkdtempSync(join(tmpdir(), 'bots-wt-'));
  try {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    // A default branch that is not `main`, and no `origin` remote at all.
    git(repo, ['checkout', '-q', '-b', 'trunk']);
    writeFileSync(join(repo, 'README.md'), '# x\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    const head = shortHead(repo);

    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 'tDDDDDDDD' });
    assert.equal(wt.isolated, true);
    assert.equal(wt.base.kind, 'head');
    assert.equal(wt.base.ref, 'trunk');
    assert.equal(wt.base.sha, head);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('returning the folder to main fast-forwards it to origin/main (ff-only)', () => {
  clearWorktreeStatusCache();
  const work = mkdtempSync(join(tmpdir(), 'bots-ff-'));
  try {
    // A bare "remote" with one commit on main, and a project clone that has origin.
    const remote = join(work, 'remote.git');
    git(work, ['init', '--bare', '-q', remote]);
    const seed = join(work, 'seed');
    mkdirSync(seed);
    git(seed, ['init', '-q']);
    git(seed, ['config', 'user.email', 'test@example.com']);
    git(seed, ['config', 'user.name', 'Test']);
    git(seed, ['checkout', '-q', '-b', 'main']);
    writeFileSync(join(seed, 'a.txt'), 'a\n');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'one']);
    git(seed, ['remote', 'add', 'origin', remote]);
    git(seed, ['push', '-q', '-u', 'origin', 'main']);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']); // a clone then checks out main
    const repo = join(work, 'project');
    git(work, ['clone', '-q', remote, repo]);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);

    // Advance origin/main by a commit pushed from the seed.
    writeFileSync(join(seed, 'b.txt'), 'b\n');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'two']);
    git(seed, ['push', '-q', 'origin', 'main']);
    const remoteHead = git(seed, ['rev-parse', '--short=12', 'HEAD']).trim();

    const r = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.advanced, true);
    assert.equal(git(repo, ['rev-parse', '--short=12', 'HEAD']).trim(), remoteHead, 'fast-forwarded to origin/main');

    // A main that diverged from origin/main is refused (not a fast-forward) and left untouched.
    writeFileSync(join(repo, 'local.txt'), 'l\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'local work']);
    const localHead = git(repo, ['rev-parse', '--short=12', 'HEAD']).trim();
    writeFileSync(join(seed, 'c.txt'), 'c\n');
    git(seed, ['add', '.']);
    git(seed, ['commit', '-q', '-m', 'three']);
    git(seed, ['push', '-q', 'origin', 'main']);
    const diverged = ensureProjectOnMain({ repoRoot: repo });
    assert.equal(diverged.ok, false);
    assert.equal(diverged.reason, 'not-fast-forward');
    assert.equal(git(repo, ['rev-parse', '--short=12', 'HEAD']).trim(), localHead, 'nothing changed on refusal');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('the folder is not moved when main is checked out by another worktree', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  const wtPath = join(dirname(repo), `bots-mainwt-${Date.now()}`);
  try {
    git(repo, ['checkout', '-q', '-b', 'feat/z']); // main is free in the project folder
    git(repo, ['worktree', 'add', '-q', wtPath, 'main']); // another worktree holds main
    const r = ensureProjectOnMain({ repoRoot: repo, fetch: false });
    assert.equal(r.switched, false);
    assert.equal(r.reason, 'main-in-use');
  } finally {
    try { git(repo, ['worktree', 'remove', '--force', wtPath]); } catch { /* ignore */ }
    rmSync(wtPath, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// --- branch names (issue #48): a branch says what the task does, not which random id it carries -----

test('a branch prefix names the kind of work: the issue label first, then the title, feat as the fallback', () => {
  // Title words.
  assert.equal(branchPrefixFor({ title: '修复登录失败的 bug' }), 'fix');
  assert.equal(branchPrefixFor({ title: 'Fix the login failure' }), 'fix');
  assert.equal(branchPrefixFor({ title: '新增看板筛选' }), 'feat');
  assert.equal(branchPrefixFor({ title: '左侧面板项目按钮' }), 'feat', 'a title with no keyword at all falls back to feat');
  assert.equal(branchPrefixFor({ title: 'Debug the worktree module' }), 'feat', '"Debug" is not a bug word');
  assert.equal(branchPrefixFor({ title: '重构 worktree 模块' }), 'refactor');
  assert.equal(branchPrefixFor({ title: '整理并简化任务页' }), 'refactor');
  assert.equal(branchPrefixFor({ title: '升级依赖' }), 'chore');
  assert.equal(branchPrefixFor({ title: '写文档说明新流程' }), 'docs');
  assert.equal(branchPrefixFor({ title: '调研分支命名方案' }), 'docs');
  // Nothing says otherwise: feat, never an empty or unknown prefix.
  assert.equal(branchPrefixFor({ title: '把两个插件装进 profile' }), 'feat');
  assert.equal(branchPrefixFor({}), 'feat');
  // An issue label or type wins over the title; one it does not know falls back to the title.
  assert.equal(branchPrefixFor({ title: '修复登录失败', kind: 'docs' }), 'docs');
  assert.equal(branchPrefixFor({ title: 'some work', kind: 'bug' }), 'fix');
  assert.equal(branchPrefixFor({ title: 'some work', kind: 'enhancement' }), 'feat');
  assert.equal(branchPrefixFor({ title: '修复登录失败', kind: 'not-a-kind' }), 'fix');
});

test('a branch slug is readable kebab-case: English kept, Chinese as English words, nothing else', () => {
  assert.equal(slugForTitle('Worktree branch names'), 'worktree-branch-names');
  assert.equal(slugForTitle('Fix: the needs badge  count!'), 'needs-badge-count', "generic verbs and articles ('fix', 'the') leave the words that matter");
  assert.equal(slugForTitle('修复：登录失败'), 'login-failure', 'a Chinese leading verb repeats the prefix too');
  assert.equal(slugForTitle('任务「取消」按钮与「已取消」状态'), 'task-cancel-button-cancel-status');
  assert.equal(slugForTitle('左侧面板「项目」按钮与项目管理'), 'panel-project-button-project-manage');
  assert.equal(slugForTitle('开发 #48：worktree 分支名改用可读的语义名'), 'worktree-branch-readable-semantic', 'the issue number goes to the prefix');
  // Never a space, a Chinese character, punctuation or upper case: a slug git and people both read.
  for (const title of ['Add «看板» 筛选!', 'a/b\\c:d*e?f"g<h>i|j', '  --Hello   World--  ', '修复 登录 失败：v2 (again)']) {
    const slug = slugForTitle(title);
    assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${title} -> ${slug}`);
  }
});

test('a branch name carries its prefix, issue number and title slug, within 50 characters', () => {
  assert.equal(branchNameFor({ title: 'Fix the needs badge count', issueNumber: 38, ticketId: 't0000a001' }), 'fix/38-needs-badge-count');
  assert.equal(branchNameFor({ title: 'Add project view', ticketId: 't0000a002' }), 'feat/project-view');
  // The title itself may name the issue (`#46`): the branch gets its number from there.
  assert.equal(branchNameFor({ title: '开发 #46：项目视图', ticketId: 't0000a003' }), 'feat/46-project-view');
  // An unknown label never becomes a prefix.
  assert.equal(branchNameFor({ title: 'Fix the needs badge count', issueNumber: 38, kind: 'weird', ticketId: 't0000a004' }), 'fix/38-needs-badge-count');
  // A task with no title keeps the older ticket-id form: nothing else describes it.
  assert.equal(branchNameFor({ title: '', ticketId: 't0000a005' }), 'task/t0000a005');
  // An issue number in the title is normalized (`#00048` is issue 48), and unrelated hashes are not
  // issue numbers: `DB-40` and `C#48` carry none.
  assert.equal(branchNameFor({ title: '修复 #00048 登录', ticketId: 't0000a009' }), 'fix/48-login');
  assert.equal(branchNameFor({ title: 'DB-40 项目视图', ticketId: 't0000a007' }), 'feat/db-project-view');
  assert.equal(branchNameFor({ title: 'C#48', ticketId: 't0000a008' }), 'feat/c');
  // A title with nothing usable in it still gives a valid name, built from the ticket id.
  assert.equal(branchNameFor({ title: '💥🔧', ticketId: 't0000a006' }), 'feat/t0000a006');
});

test('a long title is cut to the 50-character limit at a word boundary', () => {
  const name = branchNameFor({ title: 'Add a comprehensive dashboard for the project overview with filters and counts and many more words to read', issueNumber: 41, ticketId: 't0000b001' });
  assert.ok(name.length <= MAX_BRANCH_LEN, `${name} is ${name.length} characters`);
  assert.match(name, /^feat\/41-[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(!name.includes('--') && !name.endsWith('-'), 'no dangling or doubled dashes');
  // A title the shared vocabulary can describe only partly still fits, and is still all lowercase.
  const mixed = branchNameFor({ title: '把左侧面板和项目按钮以及看板卡片全部重新整理一遍并补上自动化测试与文档说明', issueNumber: 7, ticketId: 't0000b002' });
  assert.ok(mixed.length <= MAX_BRANCH_LEN, `${mixed} is ${mixed.length} characters`);
  assert.match(mixed, /^[a-z]+\/[a-z0-9-]+$/);
});

test('a name already taken gets a -2 suffix, then -3, and never takes over the branch', () => {
  const title = 'Fix the needs badge count';
  const one = branchNameFor({ title, issueNumber: 38, taken: ['fix/38-needs-badge-count'] });
  assert.equal(one, 'fix/38-needs-badge-count-2');
  const two = branchNameFor({ title, issueNumber: 38, taken: ['fix/38-needs-badge-count', one] });
  assert.equal(two, 'fix/38-needs-badge-count-3');
  // `refs/heads/` in a listing is the same branch, and a suffixed long name still fits the limit.
  const fromRef = branchNameFor({ title, issueNumber: 38, taken: ['refs/heads/fix/38-needs-badge-count'] });
  assert.equal(fromRef, 'fix/38-needs-badge-count-2');
  const long = branchNameFor({ title: 'Add a comprehensive dashboard for the project overview with filters and counts', issueNumber: 41, ticketId: 't0000c001' });
  const longAgain = branchNameFor({ title: 'Add a comprehensive dashboard for the project overview with filters and counts', issueNumber: 41, ticketId: 't0000c002', taken: [long] });
  assert.ok(longAgain.length <= MAX_BRANCH_LEN, `${longAgain} is ${longAgain.length} characters`);
  assert.ok(longAgain.endsWith('-2'));
});

test('a new task worktree is named after its work; the folder stays the ticket id', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000d001', title: 'Fix the needs badge count', issueNumber: 38 });
    assert.equal(wt.created, true);
    assert.equal(wt.branch, 'fix/38-needs-badge-count');
    assert.equal(norm(wt.path), norm(join(repo, '.worktrees', 't0000d001')));
    assert.equal(git(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'fix/38-needs-badge-count');

    // A parallel task with the same title gets a branch of its own: nothing is overwritten.
    const other = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000d002', title: 'Fix the needs badge count', issueNumber: 38 });
    assert.equal(other.branch, 'fix/38-needs-badge-count-2');
    assert.equal(git(other.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'fix/38-needs-badge-count-2');
    assert.equal(git(repo, ['branch', '--list', 'fix/38-needs-badge-count']).trim() !== '', true, 'the first branch is still there');

    // A task without a title (an older caller) keeps the ticket-id form.
    const legacy = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000d003' });
    assert.equal(legacy.branch, 'task/t0000d003');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a task keeps the branch it already has: an old task/<id> branch is never renamed', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // An older worktree on its task/<id> branch, whose ticket now carries a title: reused as it is.
    const old = 'task/t0000e001';
    git(repo, ['branch', old, 'main']);
    const replay = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000e001', title: 'Add a whole new thing', issueNumber: 99, existing: { branch: old, base: { ref: 'main', sha: shortHead(repo) } } });
    assert.equal(replay.branch, old);
    assert.equal(git(replay.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), old);

    // Its branch survives a removed worktree too: the same task continues on it, never on a new -2.
    const first = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000e002', title: 'Add page info' });
    assert.equal(first.branch, 'feat/page-info');
    git(repo, ['worktree', 'remove', '--force', first.path]);
    const again = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000e002', title: 'Add page info', existing: { branch: first.branch, base: first.base } });
    assert.equal(again.branch, 'feat/page-info');
    assert.equal(git(repo, ['branch', '--list', 'feat/page-info-2']).trim(), '', 'no -2 branch was made for the same task');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a caller may ask for a shorter name, but not one too short to hold its prefix and number', () => {
  // 8 is below what `refactor/12345-` needs, so the prefix and number win and the name stays bounded.
  const short = branchNameFor({ title: 'Refactor the module', issueNumber: 12345, ticketId: 't0000g001', max: 8 });
  assert.ok(short.startsWith('refactor/12345-'), short);
  assert.ok(short.length <= 17, `${short} is ${short.length} characters`);
  // A limit with room to spare is honoured.
  const tight = branchNameFor({ title: 'Add a comprehensive dashboard for the project overview with filters', issueNumber: 41, ticketId: 't0000g002', max: 30 });
  assert.ok(tight.length <= 30, `${tight} is ${tight.length} characters`);
  assert.match(tight, /^feat\/41-[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal(branchNameFor({ title: 'Fix the needs badge count', issueNumber: 38, max: MAX_BRANCH_LEN }), 'fix/38-needs-badge-count');
});

test('a branch already on origin counts as taken, so a later push cannot be refused', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // A teammate pushed this branch already (a fresh clone has it as a remote-tracking ref).
    git(repo, ['update-ref', 'refs/remotes/origin/fix/38-needs-badge-count', 'main']);
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000g003', title: 'Fix the needs badge count', issueNumber: 38 });
    assert.equal(wt.branch, 'fix/38-needs-badge-count-2');
    assert.equal(git(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'fix/38-needs-badge-count-2');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a folder in the worktree place fails cleanly, without leaving branches nothing uses behind', () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  try {
    // A run died after making the folder but before git made a worktree, and left a file in it.
    const stuck = join(repo, '.worktrees', 't0000g004');
    mkdirSync(stuck, { recursive: true });
    writeFileSync(join(stuck, 'keep.txt'), 'not ours to remove\n');
    const out = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000g004', title: 'Fix the needs badge count', issueNumber: 38 });
    assert.equal(out.isolated, false);
    assert.equal(out.reason, 'create-failed');
    // The failed attempts left no branch behind (each retry used to make one), and the folder is intact.
    const branches = git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).split(/\r?\n/).filter(Boolean);
    assert.deepEqual(branches, ['main']);
    assert.ok(existsSync(join(stuck, 'keep.txt')));

    // An empty leftover folder is ours: it is cleared and the worktree made normally.
    mkdirSync(join(repo, '.worktrees', 't0000g005'), { recursive: true });
    const healed = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000g005', title: 'Fix the needs badge count', issueNumber: 38 });
    assert.equal(healed.isolated, true);
    assert.equal(healed.branch, 'fix/38-needs-badge-count');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("another repository's recorded worktree is not taken over", () => {
  clearWorktreeStatusCache();
  const repo = makeRepo();
  const other = makeRepo();
  try {
    const stale = ensureTaskWorktree({ projectDir: other, ticketId: 't0000g006', title: 'Add page info' });
    writeFileSync(join(stale.path, 'other-task.txt'), 'work of another repository\n');
    // Put the very same branch in this repository too: if the cross-repo guard were missing, the
    // recorded branch would be reusable here and wrongly checked out. The task must take its own -2.
    git(repo, ['branch', stale.branch, 'main']);
    // The ticket moved to this repository but still records that worktree: its branch is not this
    // repository's work, so this task gets its own worktree and branch instead of checking it out here.
    const wt = ensureTaskWorktree({ projectDir: repo, ticketId: 't0000g006', title: 'Add page info', existing: { path: stale.path, branch: stale.branch, repoRoot: stale.repoRoot, base: stale.base } });
    assert.equal(wt.branch, 'feat/page-info-2');
    assert.equal(wt.isolated, true);
    assert.equal(norm(wt.path), norm(join(repo, '.worktrees', 't0000g006')));
    assert.equal(existsSync(join(wt.path, 'other-task.txt')), false, "the other repository's work is not carried in");
    // The other repository's worktree is untouched.
    assert.equal(git(stale.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/page-info');
    assert.ok(existsSync(join(stale.path, 'other-task.txt')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});
