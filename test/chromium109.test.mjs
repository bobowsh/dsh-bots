// DBOTS-149-3: the Chromium 109 gate and the deploy that runs it first.
//
// The Win7 shells are Chromium 109 and drop every declaration using color-mix(). The bundle is
// patched at deploy time, so the two things that must never drift are: the patch still matches the
// source, and nothing is written into an install before the patch is proven.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { RULES, checkClient, liveColorMix, missingRules, patchClient } from '../scripts/chromium109.mjs';
import { planDeploy, runDeploy, targetOf } from '../scripts/deploy-local.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const withTemp = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dbots149-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('DBOTS-149-3: the shipped client.js is patchable and holds no live color-mix() afterwards', () => {
  const checked = checkClient(REPO);
  assert.ok(checked.liveBefore > 0, 'the source still builds colours with color-mix(), so the patch is needed');
  assert.equal(checked.liveAfter, 0, 'no code line may call color-mix() once patched');
  assert.ok(checked.text.includes('const mixColor ='), 'the patch marker is in the patched bundle');
});

test('DBOTS-149-3: patching twice changes nothing (a deploy may rerun on an already patched bundle)', () => {
  const once = patchClient(readFileSync(join(REPO, 'client.js'), 'utf8'));
  const twice = patchClient(once.text);
  assert.equal(twice.alreadyPatched, true);
  assert.equal(twice.liveAfter, 0);
  assert.equal(twice.text, once.text);
});

test('DBOTS-149-3: a rule that no longer matches is reported by name, never silently skipped', () => {
  const source = readFileSync(join(REPO, 'client.js'), 'utf8');
  const wounded = source.replace(RULES[2].from, 'background: null,');
  const missing = missingRules(wounded);
  assert.deepEqual(missing, [RULES[2].label]);
  withTemp((dir) => {
    const file = join(dir, 'wounded.js');
    writeFileSync(file, wounded, 'utf8');
    assert.throws(() => checkClient(file), new RegExp(RULES[2].label));
  });
});

test('DBOTS-149-3: comment lines that mention color-mix() do not fail the gate', () => {
  const text = ['// color-mix() is what Chromium 109 drops', '  * color-mix(in srgb, a, b)', '/* color-mix(in srgb, a, b) */', "const bad = 'color-mix(in srgb, a, b)'"].join('\n');
  assert.deepEqual(liveColorMix(text), ["const bad = 'color-mix(in srgb, a, b)'"]);
});

test('DBOTS-149-3: the colours the patch computes match what color-mix() meant', () => {
  // Run the helper block the patch inserts, so the test covers the shipped code, not a copy of it.
  const helpers = new Function(`${RULES[0].to}\nreturn { tint, mixColor };`)();
  assert.equal(helpers.mixColor('#000000', 50, '#ffffff'), 'rgb(128, 128, 128)', 'a 50/50 mix of black and white is mid grey');
  assert.equal(helpers.mixColor('#4d6bfe', 100, '#000000'), 'rgb(77, 107, 254)', '100% keeps the colour itself');
  assert.equal(helpers.mixColor('var(--x)', 50, '#fff'), 'var(--x)', 'an unparsable colour is passed through, as CSS would');
  assert.equal(helpers.tint('var(--x)', 12), 'rgba(127, 127, 127, 0.12)', 'a CSS variable falls back to a grey of the same alpha');
  assert.equal(helpers.tint('#4d6bfe', 50), 'rgba(77, 107, 254, 0.5)', 'a hex tint keeps its colour and alpha');
});

test('DBOTS-149-3: the deploy writes only after the gate passes, and proves the bytes it wrote', () => {
  withTemp((dir) => {
    const target = join(dir, 'install', 'client.js');
    mkdirSync(join(dir, 'install'), { recursive: true });
    writeFileSync(target, '// previous bundle\n', 'utf8');
    const plan = planDeploy({ source: REPO, targets: [join(dir, 'install')], apply: true, backup: join(dir, 'bak') });
    const report = runDeploy(plan);
    assert.equal(report.written.length, 1);
    assert.ok(readFileSync(target, 'utf8').includes('const mixColor ='), 'the target holds the patched bundle');
    assert.equal(readFileSync(report.backedUp[0], 'utf8'), '// previous bundle\n', 'the old bundle is kept, byte for byte');
  });
});

test('DBOTS-149-3: an unpatched bundle stops the deploy and leaves the target untouched', () => {
  withTemp((dir) => {
    const source = join(dir, 'client.js');
    writeFileSync(source, `${readFileSync(join(REPO, 'client.js'), 'utf8')}\nconst stray = 'color-mix(in srgb, red 50%, blue)';\n`, 'utf8');
    const target = join(dir, 'install', 'client.js');
    mkdirSync(join(dir, 'install'), { recursive: true });
    writeFileSync(target, '// untouched\n', 'utf8');
    assert.throws(
      () => planDeploy({ source, targets: [join(dir, 'install')], apply: true, backup: join(dir, 'bak') }),
      /live color-mix\(\) line\(s\) survive the patch/
    );
    assert.equal(readFileSync(target, 'utf8'), '// untouched\n', 'the gate runs before the first write');
    assert.equal(existsSync(join(dir, 'bak')), false, 'no backup directory was created either');
  });
});

test('DBOTS-149-3: the deploy refuses the running install unless it is named, and refuses to write without a backup', () => {
  withTemp((dir) => {
    assert.throws(
      () => planDeploy({ source: REPO, targets: ['D:\\LinkBots\\data\\profiles\\linkbot\\x'], apply: true, backup: join(dir, 'bak') }),
      /refusing to write into the running install/
    );
    assert.throws(
      () => planDeploy({ source: REPO, targets: [dir], apply: true }),
      /--apply needs --backup/
    );
  });
});

test('DBOTS-149-3: a mistyped --to that is not there stops the deploy instead of writing beside it', () => {
  withTemp((dir) => {
    const missing = join(dir, 'fresh-install');
    // The old behaviour turned this into `fresh-install` as a *file*, then read that file back and
    // called the deploy a success while the install it named had not changed at all.
    assert.throws(
      () => planDeploy({ source: REPO, targets: [missing], apply: true, backup: join(dir, 'bak') }),
      /target directory does not exist/
    );
    assert.equal(existsSync(missing), false, 'nothing is created for a target that is not there');
    assert.equal(existsSync(join(dir, 'bak')), false, 'and no backup directory either');

    // A path that names the bundle itself is still how you deploy to a file outside an install dir.
    const bundle = join(dir, 'elsewhere', 'client.js');
    assert.equal(targetOf(bundle).file, resolve(bundle), 'a *.js path is taken as the bundle, not as a directory');
  });
});
