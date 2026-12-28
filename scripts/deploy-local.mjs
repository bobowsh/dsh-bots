// Copy a Chromium-109-safe client bundle into one or more installs — gate first, write second.
//
// DBOTS-149-3: the Win7 shells are Chromium 109, which drops every declaration using color-mix().
// The bundle is patched at deploy time, and that patch used to be a step a person had to remember.
// Here the check comes *before* any write: an unpatched or unpatchable bundle stops the deploy with
// exit 1 and not one byte is copied.
//
// Usage:
//   node scripts/deploy-local.mjs --to <install or profile dir> [--to ...] [--apply] [--backup <dir>]
//                                 [--source <repo dir>] [--allow-user-install] [--json]
//
// Default is a dry run: it prints what would be written and where. `--apply` needs `--backup`.
// A target under D:\LinkBots is refused unless `--allow-user-install`, because that is the user's
// running install.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkClient } from './chromium109.mjs';

export const REFUSED_ROOTS = ['D:\\LinkBots', 'D:\\LinkBot'];

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Where client.js lives for a target, and whether that target is the user's running install. */
export function targetOf(dir) {
  const abs = resolve(dir);
  const stat = statSync(abs, { throwIfNoEntry: false });
  const userInstall = REFUSED_ROOTS.some((root) => abs.toLowerCase() === root.toLowerCase() || abs.toLowerCase().startsWith(root.toLowerCase() + '\\'));
  // A path that is not there and does not name a bundle is a mistyped install directory: writing it
  // would create a file beside the install, then read back that file and report a happy deploy.
  // The running install is refused by planDeploy either way, so it is not checked for existence here.
  if (!stat && !userInstall && !abs.toLowerCase().endsWith('.js')) {
    throw new Error(`target directory does not exist: ${abs} (give the install/profile directory, or a full path to the bundle)`);
  }
  const file = stat?.isDirectory() ? join(abs, 'client.js') : abs;
  return { dir: abs, file, userInstall };
}

/**
 * Work out the whole deploy without writing anything.
 * Throws (before any write) when the bundle fails the Chromium 109 gate or a target is refused.
 */
export function planDeploy({ source = '.', targets = [], apply = false, backup = '', allowUserInstall = false }) {
  const checked = checkClient(source);
  if (!targets.length) throw new Error('no --to target given');
  const targetList = targets.map(targetOf);
  for (const t of targetList) {
    if (t.userInstall && !allowUserInstall) {
      throw new Error(`refusing to write into the running install: ${t.dir} (pass --allow-user-install to mean it)`);
    }
  }
  if (apply && !backup) throw new Error('--apply needs --backup <dir> so a bad deploy can be undone');
  return { checked, targets: targetList, apply, backup: backup ? resolve(backup) : '' };
}

/** Run the plan. Nothing is written until the gate above has passed. */
export function runDeploy(plan) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const report = { written: [], backedUp: [], skipped: [], backupDir: plan.backup ? join(plan.backup, `deploy-${stamp}`) : '' };
  if (!plan.apply) {
    report.skipped = plan.targets.map((t) => t.file);
    return report;
  }
  mkdirSync(report.backupDir, { recursive: true });
  for (const t of plan.targets) {
    if (existsSync(t.file)) {
      const bak = join(report.backupDir, t.dir.replace(/[:\\/]+/g, '_'), 'client.js');
      mkdirSync(dirname(bak), { recursive: true });
      copyFileSync(t.file, bak);
      report.backedUp.push(bak);
    }
    mkdirSync(dirname(t.file), { recursive: true });
    writeFileSync(t.file, plan.checked.text, 'utf8');
    if (sha256(t.file) !== createHash('sha256').update(plan.checked.text, 'utf8').digest('hex')) {
      throw new Error(`read back a different bundle than we wrote: ${t.file}`);
    }
    report.written.push(t.file);
  }
  return report;
}

function usage() {
  console.error('usage: node scripts/deploy-local.mjs --to <dir> [--to <dir>] [--apply --backup <dir>] [--source <repo>] [--allow-user-install] [--json]');
  return 2;
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const allowUserInstall = args.includes('--allow-user-install');
  const value = (flag) => {
    const at = args.indexOf(flag);
    return at < 0 ? '' : args[at + 1] ?? '';
  };
  const targets = args.reduce((all, a, i) => (args[i - 1] === '--to' && a ? [...all, a] : all), []);
  const source = value('--source') || '.';
  const backup = value('--backup');
  let plan;
  try {
    plan = planDeploy({ source, targets, apply, backup, allowUserInstall });
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    else console.error(`deploy: FAIL — ${String(e?.message ?? e)}`);
    return 1;
  }
  const report = runDeploy(plan);
  const out = {
    ok: true,
    gate: { file: plan.checked.file, liveColorMixBefore: plan.checked.liveBefore, liveColorMixAfter: plan.checked.liveAfter },
    apply,
    written: report.written,
    backedUp: report.backedUp,
    wouldWrite: report.skipped,
    backupDir: report.backupDir,
  };
  if (json) {
    console.log(JSON.stringify(out));
    return 0;
  }
  console.log(`deploy: gate PASS (${out.gate.file}: live color-mix ${out.gate.liveColorMixBefore} -> ${out.gate.liveColorMixAfter})`);
  if (!apply) {
    console.log('deploy: DRY-RUN, nothing written. Would write:');
    for (const f of out.wouldWrite) console.log('  ' + f);
    console.log('deploy: add --apply --backup <dir> to really write');
    return 0;
  }
  console.log(`deploy: backups in ${out.backupDir}`);
  for (const f of out.written) console.log('  wrote ' + f);
  console.log('deploy: PASS (sha256 read back equal)');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv));
}
