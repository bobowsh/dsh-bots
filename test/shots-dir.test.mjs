// DBOTS-149-4: verification screenshots go to a per-task directory, never to the running install.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DEFAULT_ROOT, checkTaskId, shotsDir } from '../scripts/shots-dir.mjs';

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
