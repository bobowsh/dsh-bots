// Guards scripts/git-remote-ssh.mjs: the clone must be pinned to GitHub's SSH-over-443
// channel, because plain https://github.com:443 times out on this network (issue #223).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, '..', 'scripts', 'git-remote-ssh.mjs')
const node = process.execPath

const git = (cwd, argv) => spawnSync('git', argv, { cwd, encoding: 'utf8' })
const run = (cwd, argv) => spawnSync(node, [script, ...argv], { cwd, encoding: 'utf8' })

const makeRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-git-remote-'))
  const init = git(dir, ['init', '-q'])
  assert.equal(init.status, 0, init.stderr)
  return dir
}

test('git remote: an https or plain-ssh remote is reported and fixed into the SSH 443 channel', () => {
  const dir = makeRepo()
  try {
    assert.equal(git(dir, ['remote', 'add', 'origin', 'https://github.com/bobowsh/dsh-bots.git']).status, 0)
    assert.equal(git(dir, ['remote', 'add', 'upstream', 'git@github.com:kadaliao/dsh-bots.git']).status, 0)

    const before = run(dir, ['--check'])
    assert.equal(before.status, 1, before.stdout + before.stderr)
    assert.match(before.stdout, /CHANGE origin: https:\/\/github\.com\/bobowsh\/dsh-bots\.git/)
    assert.match(before.stdout, /->\s+ssh:\/\/git@ssh\.github\.com:443\/bobowsh\/dsh-bots\.git/)
    // the scp-like form keeps its owner/repo when rewritten
    assert.match(before.stdout, /->\s+ssh:\/\/git@ssh\.github\.com:443\/kadaliao\/dsh-bots\.git/)
    assert.match(before.stdout, /CHANGE core\.sshCommand/)

    const fixed = run(dir, ['--fix'])
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr)

    const after = run(dir, ['--check'])
    assert.equal(after.status, 0, after.stdout + after.stderr)
    assert.match(after.stdout, /^OK:/m)

    assert.equal(
      git(dir, ['config', '--get', 'remote.origin.url']).stdout.trim(),
      'ssh://git@ssh.github.com:443/bobowsh/dsh-bots.git'
    )
    assert.match(git(dir, ['config', '--get', 'core.sshCommand']).stdout, /StrictHostKeyChecking=accept-new/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('git remote: a remote this clone does not have is skipped, not invented', () => {
  const dir = makeRepo()
  try {
    assert.equal(git(dir, ['remote', 'add', 'origin', 'ssh://git@ssh.github.com:443/bobowsh/dsh-bots.git']).status, 0)
    assert.equal(git(dir, ['config', 'core.sshCommand', 'ssh -o StrictHostKeyChecking=accept-new']).status, 0)
    const r = run(dir, ['--check'])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /upstream/)
    assert.doesNotMatch(r.stdout, /github:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
