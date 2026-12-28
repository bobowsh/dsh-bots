// Chromium 109 gate for this plugin's client bundle.
//
// Why: the Win7 shells (LinkBots-win7 / LinkBots-Elec-win7, WebView2 Fixed Version 109) are Chromium
// 109. A CSS declaration that uses color-mix() is dropped whole — bot avatars turn into transparent
// circles and every tint() background disappears. The source client.js builds its colours with
// color-mix(), so a deploy must patch them into the same colours computed in JS, and it must prove
// the patch took before anything is copied into an install (DBOTS-149-3).
//
// Usage:
//   node scripts/chromium109.mjs [--check] [<repo dir | client.js>]   patch in memory, assert, no write
//   node scripts/chromium109.mjs --fix <repo dir | client.js>         write the patched client.js
//   node scripts/chromium109.mjs --json [...]                         machine-readable result
//
// Exit codes: 0 pass, 1 fail (with the reason), 2 usage.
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

/** Lines that still call color-mix() in code (comments mention it on purpose and are allowed). */
export function liveColorMix(text) {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => /color-mix\(/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line));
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

function main(argv) {
  const args = argv.slice(2);
  const json = args.includes('--json');
  const fix = args.includes('--fix');
  const target = args.find((a) => !a.startsWith('--')) ?? '.';
  try {
    const checked = checkClient(target);
    if (fix && !checked.alreadyPatched) writeFileSync(checked.file, checked.text, 'utf8');
    const report = {
      file: checked.file,
      alreadyPatched: checked.alreadyPatched,
      liveColorMixBefore: checked.liveBefore,
      liveColorMixAfter: checked.liveAfter,
      written: Boolean(fix && !checked.alreadyPatched),
    };
    if (json) console.log(JSON.stringify(report));
    else {
      console.log(`chromium109: ${report.file}`);
      console.log(`  live color-mix() before patch: ${report.liveColorMixBefore}`);
      console.log(`  live color-mix() after patch:  ${report.liveColorMixAfter}`);
      if (report.alreadyPatched) console.log('  bundle already carries the patch');
      if (report.written) console.log('  patched in place');
      console.log('chromium109: PASS');
    }
    return 0;
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) }));
    else console.error(`chromium109: FAIL — ${String(e?.message ?? e)}`);
    return 1;
  }
}

// Run the CLI only when this file is what node started (not when a test imports it).
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv));
}
