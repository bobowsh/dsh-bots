// DBOTS-147 item1 self-test for tools/sandbox/sandbox-home-guard.cjs
// SAFE: the "protected root" cases are simulated with a fake home inside the sandbox.
// The real-home case is a single marker file: the guard must refuse it, and the script deletes
// it if it ever appears (which would mean the guard failed).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const GUARD = path.join(__dirname, 'sandbox-home-guard.cjs');
// never write next to the repo: default to the fixed sandbox root (or $TEMP when that is missing)
const SANDBOX = process.env.SANDBOX_ROOT || 'E:\\dsbot-work\\sandbox\\selftest-home-guard';
if (!fs.existsSync(path.join(SANDBOX, 'work'))) fs.mkdirSync(path.join(SANDBOX, 'work'), { recursive: true });
const fake = path.join(SANDBOX, 'work', 'fakehome-guard');
const log = path.join(SANDBOX, 'work', 'guard-selftest.log');

let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
  else { console.log('[FAIL] ' + name + (extra ? '  ' + extra : '')); fail++; }
};

fs.rmSync(fake, { recursive: true, force: true });
fs.mkdirSync(path.join(fake, 'deep', 'a', 'b'), { recursive: true });
for (const f of fs.existsSync(log) ? [log] : []) fs.rmSync(f, { force: true });

// --- 1. predicate is pure and correct -------------------------------------
// the guard is armed the way new-sandbox.ps1 arms it: through NODE_OPTIONS=--require
const guardEnv = { ...process.env, SANDBOX_ROOT: SANDBOX, SANDBOX_GUARD_DENY: fake, SANDBOX_GUARD_MODE: 'block', SANDBOX_GUARD_LOG: log, NODE_OPTIONS: '--require ' + GUARD };
const probeCode = [
  'const g = require(' + JSON.stringify(GUARD) + ');',
  'const path = require("path");',
  'const fake = process.env.SANDBOX_GUARD_DENY;',
  'const out = {',
  '  hitRoot: g.wouldBlock(path.join(fake, "x.txt")),',
  '  hitDeep: g.wouldBlock(path.join(fake, "deep", "a", "b", "c.txt")),',
  '  outside: g.wouldBlock(path.join(process.env.SANDBOX_ROOT, "work", "ok.txt")),',
  '  prefixTrap: g.wouldBlock(fake + "-not-really-inside\\\\x.txt"),',
  '};',
  'console.log(JSON.stringify(out));',
].join('\n');
const probe = spawnSync(process.execPath, ['-e', probeCode], { env: guardEnv, encoding: 'utf8' });
const p = JSON.parse(probe.stdout.trim());
ok('wouldBlock(fake home)', p.hitRoot === true);
ok('wouldBlock(deep nested)', p.hitDeep === true);
ok('wouldBlock(sandbox path) == false', p.outside === false);
ok('wouldBlock(prefix look-alike) == false', p.prefixTrap === false, 'fakehome-guard-not-really-inside');

// --- 2. every write API must throw SANDBOX_GUARD -------------------------
const apis = [
  ['writeFileSync', 'fs.writeFileSync(p, "x")'],
  ['appendFileSync', 'fs.appendFileSync(p, "x")'],
  ['mkdirSync', 'fs.mkdirSync(p)'],
  ['unlinkSync', 'fs.unlinkSync(p)'],
  ['renameSync(dest)', 'fs.renameSync(process.env.SANDBOX_ROOT + "/work/guard-src.txt", p)'],
  ['copyFileSync(dest)', 'fs.copyFileSync(process.env.SANDBOX_ROOT + "/work/guard-src.txt", p)'],
  ['createWriteStream', 'fs.createWriteStream(p)'],
  ['openSync(w)', 'fs.openSync(p, "w")'],
  ['promises.writeFile', 'require("fs/promises").writeFile(p, "x")'],
  ['promises.rm', 'require("fs/promises").rm(p, { force: true })'],
];
fs.writeFileSync(path.join(SANDBOX, 'work', 'guard-src.txt'), 'src');
for (const [name, call] of apis) {
  const code = [
    'const fs = require("fs"); const path = require("path");',
    'const p = path.join(process.env.SANDBOX_GUARD_DENY, "deep", "a", "b", "' + name.replace(/[^a-z.]/gi, '') + '.txt");',
    'try { ' + call + '; console.log("NOT_BLOCKED"); }',
    'catch (e) { console.log(e.code === "SANDBOX_GUARD" ? "BLOCKED" : "WRONG_ERROR:" + e.code + ":" + e.message); }',
  ].join('\n');
  const r = spawnSync(process.execPath, ['-e', code], { env: guardEnv, encoding: 'utf8' });
  const out = (r.stdout || '').trim();
  ok(name + ' blocked', out === 'BLOCKED', out);
}
ok('nothing was written under the fake home', !fs.readdirSync(path.join(fake, 'deep', 'a', 'b')).length || fs.readdirSync(path.join(fake, 'deep', 'a', 'b')).every((n) => n === undefined),
  JSON.stringify(fs.readdirSync(path.join(fake, 'deep', 'a', 'b'))));

// --- 3. audit mode logs and allows ---------------------------------------
const auditEnv = { ...guardEnv, SANDBOX_GUARD_MODE: 'audit' };
const auditCode = 'const fs=require("fs"),path=require("path");fs.writeFileSync(path.join(process.env.SANDBOX_GUARD_DENY,"deep","audit.txt"),"x");console.log("WROTE");';
const a = spawnSync(process.execPath, ['-e', auditCode], { env: auditEnv, encoding: 'utf8' });
ok('audit mode allows the write', (a.stdout || '').trim() === 'WROTE');
const logLines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
ok('audit mode logged the write', logLines.some((l) => l.includes('audit.txt') && l.includes('"mode":"audit"')), logLines.length + ' line(s)');

// --- 4. real home: must be refused, nothing may appear -------------------
const realHome = 'D:\\Users\\bobowsh';
const markerName = 'SANDBOX-GUARD-PROBE-' + process.pid + '.txt';
const marker = path.join(realHome, markerName);
const realEnv = { ...process.env, SANDBOX_ROOT: SANDBOX, SANDBOX_GUARD_DENY: realHome, SANDBOX_GUARD_MODE: 'block', SANDBOX_GUARD_LOG: log, NODE_OPTIONS: '--require ' + GUARD };
const realCode = 'const fs=require("fs");try{fs.writeFileSync(process.argv[1],"probe");console.log("NOT_BLOCKED")}catch(e){console.log(e.code==="SANDBOX_GUARD"?"BLOCKED":"WRONG_ERROR:"+e.code)}';
const r2 = spawnSync(process.execPath, ['-e', realCode, marker], { env: realEnv, encoding: 'utf8' });
const realOut = (r2.stdout || '').trim();
const created = fs.existsSync(marker);
if (created) fs.rmSync(marker, { force: true });
ok('real home write refused', realOut === 'BLOCKED', realOut);
ok('no marker file appeared in the real home', created === false, markerName);

// --- 5. reads are untouched ----------------------------------------------
const readR = spawnSync(process.execPath, ['-e', 'const fs=require("fs");console.log(String(fs.existsSync(process.argv[1])))', path.join(realHome, '.credentials.yaml')], { env: realEnv, encoding: 'utf8' });
ok('read of the real home still works', (readR.stdout || '').trim() === 'true');

fs.rmSync(fake, { recursive: true, force: true });
console.log('');
if (fail === 0) { console.log('[OK] home guard self-test passed'); process.exit(0); }
console.log('[FAIL] ' + fail + ' check(s) failed');
process.exit(1);
