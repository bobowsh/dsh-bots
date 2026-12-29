#!/usr/bin/env node
// Read-only audit of the task worktrees kept under .worktrees/ (issue #226).
//
// Every bot task works in a git worktree inside this repo (see lib/worktree.mjs), and nothing ever
// cleans them up: 240 directories / ~6.7 GB on this machine. Nobody dares delete them, because a
// wrong delete takes someone else's isolated copy with it. This script only *reports*: what each
// worktree is, how big it is, and whether it is safe to remove. It never deletes anything.
//
// Usage:
//   node scripts/worktree-audit.mjs                 # table on stdout, biggest first
//   node scripts/worktree-audit.mjs --json out.json # machine-readable
//   node scripts/worktree-audit.mjs --markdown out.md
//   node scripts/worktree-audit.mjs --min-mb 10     # hide tiny ones from the table
//   node scripts/worktree-audit.mjs --tickets none --recent-hours 0  # switch the two `safe` gates off
//
// Verdicts:
//   safe        HEAD is already contained in the main branch and the tree is clean -> removing it
//               loses nothing (the branch, if any, still exists in the repo)
//   prunable    git already reports the directory as missing/prunable -> `git worktree prune` clears it
//   review      clean, but its HEAD is not in origin/main and no remote branch points at it
//               (it may be the only copy of that commit)
//   keep        dirty (uncommitted work), locked, or the main worktree -> do not remove
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'

// The audit always describes the clone you run it in: `git worktree list` is shared by every
// worktree, and its first entry is the main worktree, which is where .worktrees/ lives.
let root = process.cwd()
const argv = process.argv.slice(2)
const opt = (name, fallback = null) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback
}
const minMb = Number(opt('--min-mb', '0'))

// Two extra gates in front of `safe`, both learned the hard way (DBOTS-152 / DBOTS-155): a worktree
// whose HEAD is already merged can still be a live task's isolated copy, and deleting it takes the
// other task's working directory with it. So `safe` now also requires that no unfinished task owns
// the directory and that nothing inside it changed recently.
//   --tickets <path>      the bots board (tickets.json); `--tickets none` switches the gate off
//   --recent-hours <n>    how long "recently touched" means; the literal 0 switches the gate off
//
// Fail-closed (DBOTS-155 review): "the board could not be read" is NOT "no task owns it". When the
// board is unreadable the gate did not run, so no directory may be called `safe` in that run - the
// verdict is capped at `review` and the reason says so. Only an explicit `--tickets none` (and the
// literal `--recent-hours 0`) may switch a gate off.
const ticketsPath = (() => {
  const given = opt('--tickets', process.env.DSH_BOARD_TICKETS || 'D:/LinkBots/data/cache/bots/tickets.json')
  return given === 'none' ? null : given
})()

const recentHoursArg = String(opt('--recent-hours', '12')).trim()
let recentHours = 12
let recentMs = 12 * 3600 * 1000
if (recentHoursArg === '0') {
  recentHours = 0
  recentMs = 0 // explicit switch-off
} else {
  const n = Number(recentHoursArg)
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`[FAIL] --recent-hours '${recentHoursArg}' 不是正数；要关掉这道闸请写 0（数字零），要指定时长请写小时数，例如 12`)
    process.exit(2)
  }
  recentHours = n
  recentMs = n * 3600 * 1000
}

const openTaskIds = (() => {
  if (!ticketsPath) return { ids: null, ran: false, note: '已用 --tickets none 关掉「未结束任务」这道闸（显式关闸）' }
  try {
    const board = JSON.parse(readFileSync(ticketsPath, 'utf8'))
    const tickets = Array.isArray(board) ? board : board.tickets
    // a readable board WITHOUT a tickets array does not mean "no task owns anything": fail closed
    // (review observation 2)
    if (!Array.isArray(tickets)) {
      return {
        ids: null,
        ran: false,
        unreadable: true,
        note: `**看板 ${ticketsPath} 里没有 tickets 数组（结构不认识），这道闸未执行 → 本次不判 safe（最高 review）**`,
      }
    }
    const ids = new Set(tickets.filter((t) => !t.ended && !t.archivedAt && t.id).map((t) => t.id))
    return { ids, ran: true, note: `读看板 ${ticketsPath}：未结束任务 ${ids.size} 个` }
  } catch (err) {
    return {
      ids: null,
      ran: false,
      unreadable: true,
      note: `**未找到看板 ${ticketsPath}（${err.code || err.message}），这道闸未执行 → 本次不判 safe（最高 review）**`,
    }
  }
})()

// the board gate did not run and it was not switched off on purpose: nothing may be `safe`
const gatesIncomplete = openTaskIds.unreadable === true

const git = (args, cwd = root) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }
}

const mainBranch = (() => {
  const r = git(['rev-parse', '--verify', '--quiet', 'origin/main'])
  return r.code === 0 ? 'origin/main' : 'main'
})()

const sizeOf = (dir) => {
  let bytes = 0
  let files = 0
  let latest = 0
  const walk = (current, depth) => {
    if (depth > 40) return // a worktree nested in a worktree: stop, it is counted elsewhere
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue // a worktree's .git is a small file, see below
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        try {
          const st = statSync(full)
          bytes += st.size
          if (st.mtimeMs > latest) latest = st.mtimeMs
          files++
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
  walk(dir, 0)
  return { bytes, files, latest }
}

// `git worktree list --porcelain` blocks per worktree, separated by a blank line
const blocks = git(['worktree', 'list', '--porcelain']).out.split(/\r?\n\r?\n/)
const worktrees = []
for (const block of blocks) {
  const lines = block.split(/\r?\n/).filter(Boolean)
  if (lines.length === 0) continue
  const entry = { path: null, head: null, branch: null, locked: false, prunable: false }
  for (const line of lines) {
    const [key, ...rest] = line.split(' ')
    const value = rest.join(' ')
    if (key === 'worktree') entry.path = value
    else if (key === 'HEAD') entry.head = value
    else if (key === 'branch') entry.branch = value.replace('refs/heads/', '')
    else if (key === 'detached') entry.detached = true
    else if (key === 'locked') entry.locked = true
    else if (key === 'prunable') entry.prunable = true
  }
  if (entry.path) worktrees.push(entry)
}
if (worktrees[0] && worktrees[0].path) root = resolve(worktrees[0].path)

const remotes = git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes'])
  .out.split(/\r?\n/)
  .filter(Boolean)
  .map((line) => line.split(' '))

const audit = worktrees.map((entry, index) => {
  const isMain = index === 0 || resolve(entry.path) === root
  let verdict = isMain ? 'keep' : 'review'
  let reason = isMain ? '主工作树（本仓库自己）' : ''
  let dirty = false
  let exists = true
  try {
    exists = statSync(entry.path).isDirectory()
  } catch {
    exists = false
  }

  if (!isMain && entry.locked) {
    verdict = 'keep'
    reason = 'locked：有进程/任务占着'
  } else if (!isMain && (entry.prunable || !exists)) {
    verdict = 'prunable'
    reason = entry.prunable ? 'git 已标记 prunable' : '目录已不存在'
  } else if (!isMain) {
    const sizeNow = exists ? sizeOf(entry.path) : { bytes: 0, files: 0, latest: 0 }
    const status = git(['status', '--porcelain'], entry.path)
    dirty = status.out.length > 0
    const name = basename(entry.path)
    const ownedByOpenTask =
      openTaskIds.ids && [...openTaskIds.ids].some((id) => name === id || name.startsWith(id + '-'))
    const touchedAt = sizeNow.latest || 0
    const recentlyTouched = recentMs > 0 && touchedAt > 0 && Date.now() - touchedAt < recentMs
    entry.size = sizeNow
    if (dirty) {
      verdict = 'keep'
      reason = `有未提交改动（${status.out.split(/\r?\n/).length} 项）`
    } else if (ownedByOpenTask) {
      verdict = 'keep'
      reason = `看板上挂着未结束的任务（${name}），可能正在用`
    } else if (recentlyTouched) {
      verdict = 'keep'
      reason = `最近 ${recentHours} 小时内还有文件改动（${new Date(touchedAt).toISOString()}），可能正在用`
    } else if (entry.head && git(['merge-base', '--is-ancestor', entry.head, mainBranch]).code === 0) {
      verdict = gatesIncomplete ? 'review' : 'safe'
      reason = `HEAD 已在 ${mainBranch} 里${gatesIncomplete ? '，但看板这道闸未执行 → 最高只判 review' : ''}`
    } else {
      const holders = remotes.filter(([sha]) => sha === entry.head).map(([, ref]) => ref)
      if (holders.length > 0) {
        verdict = gatesIncomplete ? 'review' : 'safe'
        reason = `HEAD 在远端分支里（${holders.slice(0, 2).join(', ')}）${gatesIncomplete ? '，但看板这道闸未执行 → 最高只判 review' : ''}`
      } else {
        verdict = 'review'
        reason = 'HEAD 不在 origin/main，也没有远端分支指向它——可能是唯一副本'
      }
    }
  }

  let lastCommit = ''
  if (entry.head) {
    const r = git(['log', '-1', '--format=%cs', entry.head])
    lastCommit = r.code === 0 ? r.out : ''
  }
  const size = entry.size || (exists ? sizeOf(entry.path) : { bytes: 0, files: 0, latest: 0 })
  return {
    path: entry.path,
    relative: relative(root, entry.path).split(sep).join('/'),
    branch: entry.branch || (entry.detached ? '(detached)' : ''),
    head: (entry.head || '').slice(0, 7),
    lastCommit,
    dirty,
    verdict,
    reason,
    mb: Math.round((size.bytes / 1024 / 1024) * 10) / 10,
    files: size.files,
  }
})

// directories inside .worktrees/ that git does not know about any more
const known = new Set(audit.map((a) => resolve(a.path)))
const dir = join(root, '.worktrees')
let orphans = []
try {
  orphans = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !known.has(resolve(join(dir, e.name))))
    .map((e) => {
      const size = sizeOf(join(dir, e.name))
      return {
        path: join(dir, e.name),
        relative: `.worktrees/${e.name}`,
        branch: '',
        head: '',
        lastCommit: '',
        dirty: null,
        verdict: 'review',
        reason: 'git 不认这个目录（worktree 注册项已丢），删前先确认里面没有别人的东西',
        mb: Math.round((size.bytes / 1024 / 1024) * 10) / 10,
        files: size.files,
      }
    })
} catch {
  /* no .worktrees/ here */
}

const all = [...audit, ...orphans].sort((a, b) => b.mb - a.mb)
const total = all.reduce((n, a) => n + a.mb, 0)
const insideWorktreesDir = all.filter((a) => a.relative.startsWith('.worktrees/'))
const insideTotal = insideWorktreesDir.reduce((n, a) => n + a.mb, 0)
const byVerdict = all.reduce((acc, a) => {
  acc[a.verdict] = (acc[a.verdict] || 0) + 1
  return acc
}, {})

const out = {
  generatedAt: new Date().toISOString(),
  root,
  mainBranch,
  mainHead: git(['rev-parse', '--short', mainBranch]).out,
  gates: {
    openTasks: openTaskIds.note,
    openTasksRan: openTaskIds.ran === true,
    openTasksUnreadable: openTaskIds.unreadable === true,
    recentHours: recentMs > 0 ? recentHours : 0,
    recentGateOff: recentMs === 0,
  },
  count: all.length,
  totalMb: Math.round(total),
  taskWorktrees: {
    count: insideWorktreesDir.length,
    totalMb: Math.round(insideTotal),
    byVerdict: insideWorktreesDir.reduce((acc, a) => {
      acc[a.verdict] = (acc[a.verdict] || 0) + 1
      return acc
    }, {}),
  },
  byVerdict,
  worktrees: all,
}

const jsonOut = opt('--json')
if (jsonOut) writeFileSync(resolve(jsonOut), JSON.stringify(out, null, 2) + '\n', 'utf8')

const rows = all.filter((a) => a.mb >= minMb)
const table = [
  '| 大小 | 结论 | 工作树 | 分支 | HEAD | 最后提交 | 理由 |',
  '| ---: | --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    (a) =>
      `| ${a.mb} MB | ${a.verdict} | \`${a.relative}\` | ${a.branch || '—'} | ${a.head || '—'} | ${a.lastCommit || '—'} | ${a.reason} |`
  ),
]
const markdown = [
  `# .worktrees 审计（${out.generatedAt.slice(0, 10)}，main = \`${out.mainHead}\`）`,
  '',
  `任务工作树（\`.worktrees/\` 下）：**${out.taskWorktrees.count} 个、约 ${out.taskWorktrees.totalMb} MB**，` +
    `${Object.entries(out.taskWorktrees.byVerdict)
      .map(([k, v]) => `${k} ${v}`)
      .join(' · ')}。`,
  `含主工作树与 \`tmp/\` 下的注册项一共 ${out.count} 个、约 ${out.totalMb} MB。`,
  '',
  `safe 的两道前置闸：${openTaskIds.note}；最近 ${recentMs > 0 ? recentHours + ' 小时' : '（闸已关）'}内有改动的算「可能正在用」，不判 safe。`,
  ...(gatesIncomplete ? ['', '> **看板这道闸没有执行：本次没有任何工作树被判 `safe`（最高 `review`）。**'] : []),
  '',
  ...table,
].join('\n')

const mdOut = opt('--markdown')
if (mdOut) writeFileSync(resolve(mdOut), markdown + '\n', 'utf8')

for (const line of table) console.log(line)
console.log(
  `\n.worktrees/: ${out.taskWorktrees.count} worktrees · ~${out.taskWorktrees.totalMb} MB · ` +
    Object.entries(out.taskWorktrees.byVerdict).map(([k, v]) => `${k} ${v}`).join(' · ')
)
console.log(
  `gates: ${openTaskIds.note}; recent ${recentMs > 0 ? recentHours + 'h' : 'off（显式关闸）'}` +
    (gatesIncomplete ? '\n**这道看板闸没有执行，本次没有任何工作树被判 safe（最高 review）**' : '')
)
console.log(`all registered: ${out.count} · ~${out.totalMb} MB · ${Object.entries(byVerdict).map(([k, v]) => `${k} ${v}`).join(' · ')}`)
console.log('read-only: nothing was removed')
