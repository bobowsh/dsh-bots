#!/usr/bin/env node
// Per-file test baseline for this repo.
//
// A clean main is NOT green on this machine (Windows permission bits, locale wording, path format,
// missing external commands...). Without a baseline every `fail > 0` reads as "this change broke
// something", so the rule is: the failing set must be a subset of baseline-failures.md and must not
// grow. This script produces that set, and the diff against a previous run.
//
// Usage:
//   node scripts/test-baseline.mjs                       # run test/*.test.mjs, print a per-file table
//   node scripts/test-baseline.mjs --json out.json       # also write the machine-readable baseline
//   node scripts/test-baseline.mjs --md out.md           # also write the markdown table
//   node scripts/test-baseline.mjs --compare prev.json   # report failures this run adds / fixes
//   node scripts/test-baseline.mjs --files client.test.mjs,routing-host.test.mjs
//
// Exit code: 0 when the run matches the baseline you compared against (or no --compare was given),
// 1 when it adds a failure. A test file that crashes is recorded as a failure of that file, not a
// separate exit code.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const argv = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}

const only = opt('--files')
const files = (only ? only.split(',').map((f) => f.trim()) : readdirSync(join(root, 'test')))
  .filter((f) => f.endsWith('.test.mjs'))
  .map((f) => (f.includes('/') || f.includes('\\') ? f : join('test', f)))

const head = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
const nodeVersion = process.version

const runOne = (relative) => {
  const started = Date.now()
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', relative], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const out = (r.stdout || '') + (r.stderr || '')
  const failures = []
  const lines = out.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^not ok \d+ - (.+)$/.exec(lines[i].trim())
    if (!m) continue
    // the diagnostic block that follows carries the assertion line; keep the first useful one
    let detail = ''
    for (let j = i + 1; j < Math.min(i + 40, lines.length); j++) {
      const d = /^#\s+(AssertionError|Error|TypeError|ReferenceError)(.*)$/.exec(lines[j].trim())
      if (d) {
        detail = (d[1] + d[2]).trim().slice(0, 200)
        break
      }
    }
    failures.push({ name: m[1].trim(), detail })
  }
  const summary = (key) => {
    const m = new RegExp('^# ' + key + ' (\\d+)$', 'm').exec(out)
    return m ? Number(m[1]) : null
  }
  const pass = summary('pass')
  const fail = summary('fail')
  return {
    file: relative.replace(/\\/g, '/'),
    pass: pass == null ? null : pass,
    fail: fail == null ? failures.length : fail,
    tests: pass != null && fail != null ? pass + fail : null,
    failures,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    exit: r.status,
  }
}

const results = files.map((f) => {
  process.stdout.write(`· ${f}\n`)
  return runOne(f)
})

const totals = results.reduce(
  (t, r) => ({
    tests: t.tests + (r.tests || 0),
    pass: t.pass + (r.pass || 0),
    fail: t.fail + (r.fail || 0),
  }),
  { tests: 0, pass: 0, fail: 0 }
)

const baseline = {
  head,
  node: nodeVersion,
  platform: process.platform,
  ranAt: new Date().toISOString(),
  totals,
  files: results,
}

const jsonOut = opt('--json')
if (jsonOut) writeFileSync(resolve(jsonOut), JSON.stringify(baseline, null, 2) + '\n', 'utf8')

const md = []
md.push(`| 文件 | tests | pass | fail | 失败用例 |`)
md.push(`| --- | --- | --- | --- | --- |`)
for (const r of results) {
  const names = r.failures.length ? r.failures.map((f) => f.name).join('<br>') : ''
  md.push(`| \`${r.file}\` | ${r.tests ?? '?'} | ${r.pass ?? '?'} | **${r.fail ?? '?'}** | ${names} |`)
}
md.push(`| **合计** | **${totals.tests}** | **${totals.pass}** | **${totals.fail}** | |`)

const mdOut = opt('--md')
if (mdOut) writeFileSync(resolve(mdOut), md.join('\n') + '\n', 'utf8')

console.log(`\nHEAD ${head} · node ${nodeVersion} · ${files.length} files`)
console.log(`tests ${totals.tests} / pass ${totals.pass} / fail ${totals.fail}`)
for (const r of results) {
  if (r.fail) console.log(`  ${String(r.fail).padStart(2)} fail  ${r.file}  (${r.seconds}s)`)
}

const compareTo = opt('--compare')
if (compareTo) {
  const prev = JSON.parse(readFileSync(resolve(compareTo), 'utf8'))
  const key = (file, name) => `${file}::${name}`
  const prevSet = new Set(prev.files.flatMap((f) => f.failures.map((x) => key(f.file, x.name))))
  const nowSet = new Set(results.flatMap((f) => f.failures.map((x) => key(f.file, x.name))))
  const added = [...nowSet].filter((k) => !prevSet.has(k))
  const fixed = [...prevSet].filter((k) => !nowSet.has(k))
  console.log(`\nvs ${prev.head}: added ${added.length}, fixed ${fixed.length}`)
  added.forEach((k) => console.log(`  + ${k}`))
  fixed.forEach((k) => console.log(`  - ${k}`))
  process.exit(added.length ? 1 : 0)
}

process.exit(0)
