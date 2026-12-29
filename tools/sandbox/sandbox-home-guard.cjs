'use strict';
/**
 * sandbox-home-guard.cjs  (DBOTS-147 #1)
 *
 * A write interceptor for node processes started inside a test sandbox.
 * new-sandbox.ps1 loads it through NODE_OPTIONS=--require, so every node process the test starts
 * (node --test, a fixture script, the app under test when it is node-driven) inherits it.
 *
 * A write whose resolved path is the real user home or below one of the deny roots throws
 * `SANDBOX_GUARD` instead of writing. Reads are never touched, so nothing else changes behaviour.
 *
 * Env:
 *   SANDBOX_GUARD_DENY   ';'-separated absolute roots (default: the real user home)
 *   SANDBOX_GUARD_MODE   'block' (default) or 'audit' (log and allow)
 *   SANDBOX_GUARD_LOG    file to append one line per denied/audited write
 *
 * Limits (stated, not hidden):
 *   - only node processes that inherit NODE_OPTIONS are covered. PowerShell/.NET, cmd, a native
 *     exe or an Electron main process started outside this env are NOT intercepted.
 *   - a child process started with a cleared NODE_OPTIONS, or `env: {}` in spawn, escapes it;
 *     the after-the-fact snapshot of assert-no-home-writes.ps1 is the second layer for that.
 *   - paths that only reach the home through a hard link / junction are seen after resolution
 *     only if the runtime resolves them; a bare junction path that resolves outside is not caught.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_DENY = 'D:\\Users\\bobowsh';
const denyRoots = String(process.env.SANDBOX_GUARD_DENY || DEFAULT_DENY)
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    try { return path.resolve(s).replace(/[\\/]+$/, '').toLowerCase(); } catch { return ''; }
  })
  .filter(Boolean);
const mode = String(process.env.SANDBOX_GUARD_MODE || 'block').toLowerCase() === 'audit' ? 'audit' : 'block';
const logFile = process.env.SANDBOX_GUARD_LOG || '';

const hits = [];

function toPath(p) {
  if (p === null || p === undefined) return '';
  if (typeof p === 'string') return p;
  if (Buffer.isBuffer(p)) return p.toString();
  if (p instanceof URL) return p.pathname;
  return String(p);
}

function resolveFor(p) {
  const raw = toPath(p);
  if (!raw) return '';
  try { return path.resolve(raw); } catch { return ''; }
}

function matchedRoot(p) {
  const resolved = resolveFor(p);
  if (!resolved) return null;
  const low = resolved.toLowerCase();
  for (const root of denyRoots) {
    if (low === root || low.startsWith(root + path.sep) || low.startsWith(root + '/')) return root;
  }
  return null;
}

function log(entry) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
  } catch {
    /* the log is best effort: never fail a test because the log is not writable */
  }
}

function deny(op, target, root) {
  const resolved = resolveFor(target) || toPath(target);
  const entry = { at: new Date().toISOString(), pid: process.pid, op, path: resolved, root, mode };
  hits.push(entry);
  log(entry);
  if (mode === 'audit') return;
  const err = new Error(
    'SANDBOX_GUARD: ' + op + ' refused: ' + resolved + ' is inside the real user home / forbidden root ' + root +
    '. Write inside the sandbox ($env:SANDBOX_ROOT) instead.'
  );
  err.code = 'SANDBOX_GUARD';
  err.path = resolved;
  throw err;
}

/** true when a write to p would be refused (pure function, used by the self-test) */
function wouldBlock(p) {
  return matchedRoot(p) !== null;
}

/** wrap a function whose argument at `index` (or `indices`) is a write target */
function wrapTarget(fn, op, indices) {
  return function guarded() {
    const args = arguments;
    for (const i of indices) {
      const root = matchedRoot(args[i]);
      if (root) {
        deny(op, args[i], root);
        return fn.apply(this, args);
      }
    }
    return fn.apply(this, args);
  };
}

function hasWriteFlag(flags) {
  if (typeof flags === 'number') {
    // O_WRONLY=1 O_RDWR=2 O_CREAT=64 (win: 0x100) O_APPEND=1024 O_TRUNC=512
    const O_WRONLY = 1, O_RDWR = 2, O_APPEND = 1024, O_CREAT = 64, O_TRUNC = 512;
    if (flags === 0 || flags === fs.constants.O_RDONLY) return false;
    return (flags & (O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC)) !== 0;
  }
  const f = String(flags || 'r');
  return /[wa+]/.test(f);
}

function patchOpen(fn, op) {
  return function guardedOpen(p, flags) {
    if (hasWriteFlag(flags)) {
      const root = matchedRoot(p);
      if (root) { deny(op, p, root); return fn.apply(this, arguments); }
    }
    return fn.apply(this, arguments);
  };
}

function patchSync(name, indices, op) {
  const original = fs[name];
  if (typeof original !== 'function') return;
  fs[name] = wrapTarget(original, op || name, indices);
}

// --- callback API ---------------------------------------------------------
patchOpenTargets(fs);
function patchOpenTargets(target) {
  if (typeof target.open === 'function') target.open = patchOpen(target.open, 'open');
  if (typeof target.openSync === 'function') target.openSync = patchOpen(target.openSync, 'openSync');
  for (const [name, indices] of [
    ['writeFile', [0]], ['writeFileSync', [0]],
    ['appendFile', [0]], ['appendFileSync', [0]],
    ['mkdir', [0]], ['mkdirSync', [0]],
    ['rm', [0]], ['rmSync', [0]],
    ['rmdir', [0]], ['rmdirSync', [0]],
    ['unlink', [0]], ['unlinkSync', [0]],
    ['truncate', [0]], ['truncateSync', [0]],
    ['copyFile', [1]], ['copyFileSync', [1]],
    ['cp', [1]], ['cpSync', [1]],
    ['rename', [1]], ['renameSync', [1]],
    ['symlink', [1]], ['symlinkSync', [1]],
    ['link', [1]], ['linkSync', [1]],
    ['chmod', [0]], ['chmodSync', [0]],
    ['utimes', [0]], ['utimesSync', [0]],
    ['mkdtemp', [0]], ['mkdtempSync', [0]],
  ]) {
    const fn = target[name];
    if (typeof fn === 'function') target[name] = wrapTarget(fn, name, indices);
  }
  if (typeof target.createWriteStream === 'function') {
    const orig = target.createWriteStream;
    target.createWriteStream = function (p) {
      const root = matchedRoot(p);
      if (root) { deny('createWriteStream', p, root); return orig.apply(this, arguments); }
      return orig.apply(this, arguments);
    };
  }
  if (target && typeof target === 'object' && target.promises) patchOpenTargets(target.promises);
  if (target && target.constants) { /* constants stay as they are */ }
}

// fs.promises is a getter on some versions: make sure the patched object is what callers get
try {
  const promises = fs.promises;
  if (promises) patchOpenTargets(promises);
} catch { /* ignore */ }

globalThis.__SANDBOX_GUARD__ = { deny: denyRoots, mode, hits, wouldBlock, logFile };

module.exports = { wouldBlock, denyRoots, mode, hits };
