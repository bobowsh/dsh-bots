#!/usr/bin/env node
// Pin this clone's git remotes to GitHub's SSH-over-443 entry point.
//
// Why: on this network, https://github.com:443 does not complete a TCP handshake
// ("Failed to connect to github.com port 443 after 21108 ms: Timed out" -> exit 128),
// while api.github.com (gh) and ssh.github.com:443 both work. A raw HTTPS git failure
// looks exactly like "the repository is gone" or "my credentials stopped working", which
// has been misread as such more than once. See docs/git-ssh-443.md.
//
// Usage:
//   node scripts/git-remote-ssh.mjs            # same as --check
//   node scripts/git-remote-ssh.mjs --check    # read-only; exit 1 when something must change
//   node scripts/git-remote-ssh.mjs --fix      # rewrite remote URLs + core.sshCommand
//   node scripts/git-remote-ssh.mjs --ping     # after --fix: time `git ls-remote origin HEAD`
//
// Options: --host <name> (default ssh.github.com) --port <n> (default 443)
import { spawnSync } from 'node:child_process'

const REMOTES = ['origin', 'github', 'upstream']
const args = process.argv.slice(2)
const mode = args.includes('--fix') ? 'fix' : args.includes('--ping') ? 'ping' : 'check'
const opt = (name, fallback) => {
  const at = args.indexOf(name)
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback
}
const host = opt('--host', 'ssh.github.com')
const port = opt('--port', '443')
const SSH_COMMAND = 'ssh -o StrictHostKeyChecking=accept-new'

const git = (argv, inherit = false) => {
  const r = spawnSync('git', argv, { encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' })
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}

const top = git(['rev-parse', '--show-toplevel'])
if (top.code !== 0) {
  console.error('not inside a git work tree:', top.err || top.code)
  process.exit(2)
}

// owner/repo out of any of: https://github.com/o/r(.git), git@github.com:o/r(.git),
// ssh://git@host[:port]/o/r(.git)
const parseSlug = (url) => {
  const text = String(url || '').trim()
  let m = /^ssh:\/\/[^/]+\/(.+?)(?:\.git)?$/.exec(text) || /^https?:\/\/[^/]+\/(.+?)(?:\.git)?$/.exec(text)
  if (!m) m = /^[\w.-]+@[\w.-]+:(.+?)(?:\.git)?$/.exec(text)
  return m ? m[1].replace(/\/+$/, '') : null
}
const target = (slug) => `ssh://git@${host}:${port}/${slug}.git`

const sshCommand = git(['config', '--get', 'core.sshCommand'])
const findings = []
const fixes = []

for (const name of REMOTES) {
  const url = git(['config', '--get', `remote.${name}.url`])
  if (url.code !== 0 || !url.out) continue // remote this clone does not use
  const slug = parseSlug(url.out)
  if (!slug) {
    findings.push(`${name}: cannot read owner/repo out of '${url.out}'`)
    continue
  }
  const want = target(slug)
  if (url.out === want) {
    findings.push(`ok   ${name}: ${url.out}`)
  } else {
    findings.push(`CHANGE ${name}: ${url.out}  ->  ${want}`)
    fixes.push(['remote', 'set-url', name, want])
  }
}

if (!sshCommand.out.includes('StrictHostKeyChecking')) {
  findings.push(`CHANGE core.sshCommand: ${sshCommand.out || '(unset)'}  ->  ${SSH_COMMAND}`)
  fixes.push(['config', 'core.sshCommand', SSH_COMMAND])
} else {
  findings.push(`ok   core.sshCommand: ${sshCommand.out}`)
}

console.log(findings.join('\n'))

if (mode === 'fix') {
  if (fixes.length === 0) {
    console.log('\nnothing to change')
    process.exit(0)
  }
  for (const argv of fixes) {
    const r = git(argv)
    if (r.code !== 0) {
      console.error(`git ${argv.join(' ')} failed:`, r.err || r.code)
      process.exit(1)
    }
  }
  console.log(`\nchanged ${fixes.length} setting(s); run --ping to prove the channel works`)
  process.exit(0)
}

if (mode === 'ping') {
  const started = Date.now()
  const r = git(['ls-remote', 'origin', 'HEAD'])
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  if (r.code !== 0) {
    console.error(`ls-remote origin HEAD failed after ${seconds}s (exit ${r.code}):`, r.err)
    process.exit(1)
  }
  console.log(`ls-remote origin HEAD ok in ${seconds}s (exit 0)\n${r.out}`)
  process.exit(0)
}

const broken = fixes.length > 0
console.log(`\n${broken ? 'FAIL' : 'OK'}: ${broken ? `${fixes.length} setting(s) still on the HTTPS/timeout-prone path; run --fix` : 'remotes use the SSH 443 channel'}`)
process.exit(broken ? 1 : 0)
