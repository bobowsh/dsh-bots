// DBOTS-149-4: verification screenshots go to a per-task directory, never to the running install.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DEFAULT_ROOT, checkTaskId, cleanTask, shotsDir, taskDir } from '../scripts/shots-dir.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(REPO, 'scripts', 'shots-dir.mjs');
const withTempRoot = (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'dbots149-shots-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('DBOTS-149-4: the shots directory is per task, under the verify root, and gets created', () => {
  withTempRoot((root) => {
    const dir = shotsDir('t8cdu50sn', { root });
    assert.equal(dir, join(root, 't8cdu50sn', 'shots'));
    assert.ok(existsSync(dir), 'the directory exists, so a screenshot call cannot land elsewhere by surprise');
  });
});

test('DBOTS-149-4: the default verify root is E:\\tmp-verify, not a place we may not write', () => {
  assert.equal(DEFAULT_ROOT, 'E:\\tmp-verify');
  assert.equal(shotsDir('t8cdu50sn', { root: DEFAULT_ROOT, create: false }), 'E:\\tmp-verify\\t8cdu50sn\\shots');
});

test('DBOTS-149-4: a verify root inside the running install or a home folder is refused', () => {
  for (const root of ['D:\\LinkBots\\data\\workspace', 'D:\\LinkBots', 'C:\\Users\\someone', 'D:\\Users\\bobowsh']) {
    assert.throws(() => shotsDir('t8cdu50sn', { root, create: false }), /refusing a verify root/, root);
  }
});

test('DBOTS-149-4: a task id may not walk out of the directory', () => {
  for (const bad of ['', '  ', '..\\evil', 'a/b', '../x', '.hidden']) {
    assert.throws(() => checkTaskId(bad), /task id/, JSON.stringify(bad));
  }
  assert.equal(checkTaskId(' t8cdu50sn '), 't8cdu50sn');
});

test('DBOTS-149-4: the command prints the absolute path and fails loudly on a bad root', () => {
  withTempRoot((root) => {
    const out = execFileSync(process.execPath, [SCRIPT, 't8cdu50sn'], { encoding: 'utf8', env: { ...process.env, DSH_VERIFY_ROOT: root } });
    assert.equal(out.trim(), join(root, 't8cdu50sn', 'shots'));
    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT, 't8cdu50sn'], { encoding: 'utf8', env: { ...process.env, DSH_VERIFY_ROOT: 'D:\\LinkBots\\data\\workspace' }, stdio: 'pipe' }),
      /refusing a verify root/
    );
  });
});

test('DBOTS-149-5: --clean removes the whole task directory (shots and copies), nothing else', () => {
  withTempRoot((root) => {
    const dir = shotsDir('t8cdu50sn', { root });
    writeFileSync(join(dir, '01-list.png'), 'png', 'utf8');
    const copy = join(taskDir('t8cdu50sn', { root }), 'repo-copy');
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'client.js'), '// copy', 'utf8');
    const neighbour = join(root, 'other-task', 'shots');
    mkdirSync(neighbour, { recursive: true });

    const result = cleanTask('t8cdu50sn', { root });
    assert.equal(result.removed, true);
    assert.equal(existsSync(taskDir('t8cdu50sn', { root })), false, 'the task directory is gone, screenshots and copies with it');
    assert.ok(existsSync(neighbour), 'another task directory is untouched');
    assert.equal(cleanTask('t8cdu50sn', { root }).removed, false, 'cleaning twice is harmless');
  });
});

test('DBOTS-149-5: --clean refuses a verify root or a task id that would reach outside', () => {
  assert.throws(() => cleanTask('t8cdu50sn', { root: 'D:\\LinkBots\\data' }), /refusing a verify root/);
  assert.throws(() => cleanTask('..\\evil', { root: DEFAULT_ROOT }), /task id/);
  withTempRoot((root) => {
    const out = execFileSync(process.execPath, [SCRIPT, 't8cdu50sn', '--clean', '--json'], { encoding: 'utf8', env: { ...process.env, DSH_VERIFY_ROOT: root } });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.removed, false, 'nothing was created, so nothing is removed');
    assert.equal(parsed.dir, join(root, 't8cdu50sn'));
  });
});
