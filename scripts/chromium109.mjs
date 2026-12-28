// Chromium 109 gate for this plugin's client bundle.
//
// Why: the Win7 shells (LinkBots-win7 / LinkBots-Elec-win7, WebView2 Fixed Version 109) are Chromium
// 109. A CSS declaration that uses color-mix() is dropped whole — bot avatars turn into transparent
// circles and every tint() background disappears. The source client.js builds its colours with
// color-mix(), so a deploy must patch them into the same colours computed in JS, and it must prove
// the patch took before anything is copied into an install (DBOTS-149-3).
//
// The repo keeps client.js exactly as upstream ships it (its own tests read that text), so the gate
// has two jobs and they are deliberately different:
//   --check  judges the file as it is on disk: a live color-mix() is a failure, with line numbers.
//            That is the guard a person runs after an upstream sync.
//   --fix/--patch  writes the JS-computed colours into the file (idempotent), then re-checks it.
//            A rule that no longer matches the bundle is an error, never a silent skip.
// Deploy (scripts/deploy-local.mjs) does not run the CLI: it calls checkClient(), which patches in
// memory and asserts the result, so the bytes it copies are the patched ones and a broken table
// stops the deploy before the first write.
//
// Usage:
//   node scripts/chromium109.mjs [--check] [<repo dir | client.js>]       read-only; exit 1 while a live color-mix() remains
//   node scripts/chromium109.mjs --fix|--patch [<repo dir | client.js>]   rewrite them into JS-computed colours (idempotent)
//   node scripts/chromium109.mjs --json [...]                            machine-readable result
//
// Exit codes: 0 pass, 1 fail (with the reason), 2 usage (target cannot be read).
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Every colour expression Chromium 109 would drop, and the JS-computed replacement.
 * `from` is matched literally and must exist exactly once — a rule that no longer matches means the
 * source changed under us, and a silent patch would ship a half-patched bundle.
 */
export const RULES = [
  {
    label: 'tint helper',
    from: "    const tint = (color, pct) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;",
    to: `    // Chromium 109 (WebView2 Fixed 109) has no color-mix(): a declaration using it is dropped
    // whole, which made bot avatars transparent and tints invisible. Mix the colours in JS instead.
    const parseColor = (value) => {
      const s = String(value == null ? '' : value).trim();
      let m = /^#([0-9a-f]{3})$/i.exec(s);
      if (m) return [parseInt(m[1][0] + m[1][0], 16), parseInt(m[1][1] + m[1][1], 16), parseInt(m[1][2] + m[1][2], 16), 1];
      m = /^#([0-9a-f]{6})$/i.exec(s);
      if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16), 1];
      m = /^rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)$/i.exec(s);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      return null;
    };
    // color-mix(in srgb, color pct%, other): color keeps pct, other fills the rest.
    const mixColor = (color, pct, other) => {
      const a = parseColor(color);
      const b = parseColor(other);
      if (!a || !b) return color;
      const t = Math.max(0, Math.min(100, Number(pct))) / 100;
      const ch = (i) => Math.round(a[i] * t + b[i] * (1 - t));
      return 'rgb(' + ch(0) + ', ' + ch(1) + ', ' + ch(2) + ')';
    };
    // color-mix(in srgb, color pct%, transparent); CSS variables cannot be parsed here, so they
    // fall back to a neutral grey tint of the same alpha.
    const tint = (color, pct) => {
      const t = Math.max(0, Math.min(100, Number(pct))) / 100;
      const c = parseColor(color);
      if (!c) return 'rgba(127, 127, 127, ' + (Math.round(t * 1000) / 1000) + ')';
      return 'rgba(' + Math.round(c[0]) + ', ' + Math.round(c[1]) + ', ' + Math.round(c[2]) + ', ' + (Math.round(t * c[3] * 1000) / 1000) + ')';
    };`,
  },
  {
    label: 'faint text',
    from: "faint: 'color-mix(in srgb, var(--dsw-alias-label-primary-dimmed, var(--dsw-alias-label-primary)) 82%, transparent)',",
    to: "faint: 'var(--dsw-alias-label-primary-dimmed, var(--dsw-alias-label-primary))',",
  },
  {
    label: 'bot avatar gradient',
    from: 'background: `linear-gradient(150deg, color-mix(in srgb, ${color} 82%, #fff) 0%, ${color} 48%, color-mix(in srgb, ${color} 80%, #000) 100%)`,',
    to: "background: `linear-gradient(150deg, ${mixColor(color, 82, '#fff')} 0%, ${color} 48%, ${mixColor(color, 80, '#000')} 100%)`,",
  },
  {
    label: 'pending avatar gradient',
    from: 'background: `radial-gradient(circle, color-mix(in srgb, ${color} 75%, #000), color-mix(in srgb, ${color} 55%, #000))`',
    to: "background: `radial-gradient(circle, ${mixColor(color, 75, '#000')}, ${mixColor(color, 55, '#000')})`",
  },
  {
    label: 'small avatar gradient',
    from: 'background: `linear-gradient(150deg, color-mix(in srgb, ${color} 80%, #fff) 0%, ${color} 50%, color-mix(in srgb, ${color} 82%, #000) 100%)`,',
    to: "background: `linear-gradient(150deg, ${mixColor(color, 80, '#fff')} 0%, ${color} 50%, ${mixColor(color, 82, '#000')} 100%)`,",
  },
  {
    label: 'upgrade-note tint',
    from: "tint: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 8%, var(--dsw-alias-bg-layer-1, #fff))',",
    to: "tint: 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08))',",
  },
  {
    label: 'ink badge background',
    from: 'background: `color-mix(in srgb, ${ink} 12%, transparent)`,',
    to: 'background: tint(ink, 12),',
  },
];

/** The marker the patch leaves behind; its absence means the bundle is unpatched. */
export const PATCH_MARKER = 'const mixColor =';

/** A comment line may mention color-mix() on purpose; only code counts. */
function isCommentLine(line) {
  return /^\s*(\/\/|\*|\/\*)/.test(line);
}

/** Lines that still call color-mix() in code. */
export function liveColorMix(text) {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => /color-mix\s*\(/.test(line) && !isCommentLine(line));
}

/** The same hits with 1-based line numbers and how many calls each line holds. */
export function liveHits(text) {
  const hits = [];
  String(text)
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (!/color-mix\s*\(/.test(line) || isCommentLine(line)) return;
      hits.push({ line: index + 1, count: (line.match(/color-mix\s*\(/g) || []).length, text: line.trim().slice(0, 130) });
    });
  return hits;
}

/** Every pattern the patch needs, so drift shows up before a deploy instead of half way through it. */
export function missingRules(text) {
  return RULES.filter((rule) => !String(text).includes(rule.from)).map((rule) => rule.label);
}

/**
 * Patch a client bundle in memory.
 * Returns { text, alreadyPatched, liveBefore, liveAfter, missing }.
 */
export function patchClient(text) {
  const source = String(text);
  const liveBefore = liveColorMix(source).length;
  if (source.includes(PATCH_MARKER)) {
    return { text: source, alreadyPatched: true, liveBefore, liveAfter: liveColorMix(source).length, missing: [] };
  }
  const missing = missingRules(source);
  if (missing.length) {
    return { text: source, alreadyPatched: false, liveBefore, liveAfter: liveBefore, missing };
  }
  let out = source;
  for (const rule of RULES) {
    const at = out.indexOf(rule.from);
    out = out.slice(0, at) + rule.to + out.slice(at + rule.from.length);
  }
  if (!out.includes(PATCH_MARKER)) {
    return { text: out, alreadyPatched: false, liveBefore, liveAfter: liveColorMix(out).length, missing: ['PATCH_MARKER'] };
  }
  return { text: out, alreadyPatched: false, liveBefore, liveAfter: liveColorMix(out).length, missing: [] };
}

/** Resolve "<repo dir>" or "<client.js>" to the client bundle path. */
export function clientPath(target) {
  const p = target;
  try {
    if (statSync(p).isDirectory()) return join(p, 'client.js');
  } catch { /* fall through: it is a file path */ }
  return p;
}

/**
 * The gate every deploy runs first. Throws on failure with a reason a person can act on.
 * Patches in memory: the caller writes the returned text, never the file it read.
 * Returns { file, liveBefore, liveAfter, alreadyPatched, text }.
 */
export function checkClient(target) {
  const file = clientPath(target);
  const text = readFileSync(file, 'utf8');
  const result = patchClient(text);
  if (result.missing.length) {
    throw new Error(`${file}: patch rules no longer match (${result.missing.join(', ')})`);
  }
  if (result.liveAfter > 0) {
    throw new Error(`${file}: ${result.liveAfter} live color-mix() line(s) survive the patch — Chromium 109 drops them`);
  }
  return { file, liveBefore: result.liveBefore, liveAfter: result.liveAfter, alreadyPatched: result.alreadyPatched, text: result.text };
}

function printHits(file, hits) {
  for (const hit of hits) console.log(`  ${file}:${hit.line}: ${hit.text}`);
}

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const write = args.includes('--fix') || args.includes('--patch');
  const target = args.find((a) => !a.startsWith('--')) ?? '.';
  const file = clientPath(target);

  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    const message = `cannot read ${file}: ${String(e?.message ?? e)}`;
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    else console.error(`chromium109: FAIL — ${message}`);
    return 2;
  }

  const hits = liveHits(text);
  const declarations = hits.reduce((n, hit) => n + hit.count, 0);
  const hasHelpers = text.includes(PATCH_MARKER);

  if (!write) {
    if (declarations === 0 && hasHelpers) {
      if (json) console.log(JSON.stringify({ ok: true, mode: 'check', file, declarations, lines: 0, helpers: true }));
      else console.log(`OK: no live color-mix() in ${file}; the mixColor()/tint() helpers are present`);
      return 0;
    }
    const reason = declarations === 0
      ? 'no live color-mix(), but the mixColor()/tint() helpers are missing as well'
      : `${declarations} live color-mix() declaration(s) on ${hits.length} line(s) of ${file}; Chromium 109 drops them silently`;
    if (json) console.log(JSON.stringify({ ok: false, mode: 'check', file, declarations, lines: hits.length, helpers: hasHelpers, hits }));
    else {
      console.log(`FAIL: ${reason}`);
      printHits(file, hits);
      console.log('  fix: node scripts/chromium109.mjs --patch');
    }
    return 1;
  }

  const result = patchClient(text);
  if (result.missing.length) {
    const message = `${file}: patch rules no longer match (${result.missing.join(', ')}) — pattern not found; the table is pinned to the client.js shape, extend it for the new expression`;
    if (json) console.log(JSON.stringify({ ok: false, mode: 'patch', file, written: false, missing: result.missing }));
    else console.error(`chromium109: FAIL — ${message}`);
    return 1;
  }
  if (result.alreadyPatched) {
    if (result.liveAfter > 0) {
      if (json) console.log(JSON.stringify({ ok: false, mode: 'patch', file, written: false, liveColorMix: result.liveAfter }));
      else {
        console.error(`chromium109: FAIL — ${file}: already carries the helpers, yet ${result.liveAfter} live color-mix() line(s) remain; a live color-mix() is still present after patching`);
        printHits(file, hits);
      }
      return 1;
    }
    if (json) console.log(JSON.stringify({ ok: true, mode: 'patch', file, written: false, alreadyPatched: true }));
    else console.log(`already patched: ${file}`);
    return 0;
  }
  if (result.liveAfter > 0) {
    if (json) console.log(JSON.stringify({ ok: false, mode: 'patch', file, written: false, liveColorMix: result.liveAfter }));
    else {
      console.error(`chromium109: FAIL — ${file}: a live color-mix() is still present after patching (${result.liveAfter} line(s)); extend the replacement table for the new expression`);
      printHits(file, liveHits(result.text));
    }
    return 1;
  }
  writeFileSync(file, result.text, 'utf8');
  if (json) {
    console.log(JSON.stringify({ ok: true, mode: 'patch', file, written: true, liveColorMixBefore: result.liveBefore, bytes: Buffer.byteLength(result.text, 'utf8') }));
  } else {
    console.log(`patched: ${file}`);
    console.log(`  live color-mix() lines: ${result.liveBefore} -> ${result.liveAfter}`);
  }
  return 0;
}

// Run the CLI only when this file is what node started (not when a test or deploy imports it).
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv));
}
