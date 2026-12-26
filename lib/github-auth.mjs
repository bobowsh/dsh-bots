/**
 * Server-side GitHub credentials for a project's pull requests (issue #173, 方案 B).
 *
 * PR review/merge used to borrow the token of an enabled `github-issues` app whose `repos` watched the
 * project's repo. The person decided that coupling is wrong: this feature reuses the GitHub login the
 * server already has, independent of any app in `apps.json`.
 *
 * Sources, in order:
 *   1. `GITHUB_TOKEN` or `GH_TOKEN` in the server environment (github.com only: the project's `repo`
 *      may name another host, and an env token must never be sent there).
 *   2. The `gh` CLI's login for the project's host (`gh auth token --hostname <host>`). LinkBots starts
 *      the DSH host with a PATH that may not include gh, so the executable is also looked for in the
 *      usual install folders (e.g. `C:\Program Files\GitHub CLI\gh.exe`).
 *
 * Tokens stay in this process: they are never logged, returned to the browser or written to disk.
 *
 * @module @kadaliao/dsh-bots/lib/github-auth
 */

import { execFile as execFileCb } from 'node:child_process';
import { existsSync as existsSyncFs } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { apiBaseOf, cleanRepo, repoParts } from './channels/github.mjs';

const DEFAULT_TOKEN_TTL_MS = 5 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** A credential problem with a stable `code` the panel can branch on and an actionable message. */
export class GithubAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubAuthError';
    this.code = code;
  }
}

/** Remove anything that looks like a token from a diagnostic string. */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, '<redacted>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '<redacted>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, '<redacted>');
}

function oneLine(text, max = 240) {
  const s = redactSecrets(String(text ?? '')).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Where `gh` may live on this machine: PATH first, then the standard install folders. The DSH host
 * started by LinkBots may have a limited PATH, while gh itself is installed in Program Files.
 *
 * @param {{env?: object, platform?: string, home?: string}} [opts]
 * @returns {string[]} candidate executable paths, PATH hits first
 */
export function ghCandidates({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const win = platform === 'win32';
  const joinPath = win ? join : posix.join;
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  // Only real executables: execFile cannot run a .cmd/.bat without a shell (spawn EINVAL on Windows).
  const names = win ? ['gh.exe', 'gh'] : ['gh'];
  for (const dir of String(pathValue).split(win ? ';' : ':').map((x) => x.trim().replace(/^"+|"+$/g, '')).filter(Boolean)) {
    for (const name of names) add(joinPath(dir, name));
  }
  if (win) {
    const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean);
    for (const root of roots) add(join(root, 'GitHub CLI', 'gh.exe'));
    const local = env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : '');
    if (local) {
      add(join(local, 'GitHub CLI', 'gh.exe'));
      add(join(local, 'Programs', 'GitHub CLI', 'bin', 'gh.exe'));
      add(join(local, 'Microsoft', 'WinGet', 'Links', 'gh.exe'));
    }
    const user = env.USERPROFILE || home;
    if (user) {
      add(join(user, 'scoop', 'shims', 'gh.exe'));
      add(join(user, 'AppData', 'Local', 'GitHub CLI', 'gh.exe'));
    }
    const programData = env.ProgramData || 'C:\\ProgramData';
    add(join(programData, 'chocolatey', 'bin', 'gh.exe'));
  } else {
    for (const p of ['/usr/local/bin/gh', '/usr/bin/gh', '/opt/homebrew/bin/gh', '/snap/bin/gh']) add(p);
    if (home) add(posix.join(home, '.local', 'bin', 'gh'));
  }
  return out;
}

/**
 * @param {{
 *   env?: object,
 *   platform?: string,
 *   home?: string,
 *   existsSync?: (p: string) => boolean,
 *   execFile?: Function,
 *   now?: () => number,
 *   tokenTtlMs?: number,
 *   failureTtlMs?: number,
 *   timeoutMs?: number,
 * }} [opts]
 */
export function createGithubAuth({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  existsSync = existsSyncFs,
  execFile = execFileCb,
  now = Date.now,
  tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
  failureTtlMs = DEFAULT_FAILURE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  /** @type {Map<string, {at: number, token?: string, error?: GithubAuthError}>} */
  const cache = new Map();

  /** Locate the gh executable without running a shell. */
  function findGh() {
    for (const candidate of ghCandidates({ env, platform, home })) {
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // An unreadable PATH entry is simply not a hit.
      }
    }
    return '';
  }

  function ghMissingError() {
    return new GithubAuthError(
      'gh-missing',
      'GitHub CLI (gh) was not found on this server: install GitHub CLI, or set GITHUB_TOKEN / GH_TOKEN in the server environment and restart the host.',
    );
  }

  function noLoginError(host) {
    const where = host === 'github.com' ? '' : ` --hostname ${host}`;
    return new GithubAuthError(
      'no-token',
      `Not logged in to GitHub for ${host}: run "gh auth login${where}" on the server (the same user the DSH host runs as), or set GITHUB_TOKEN / GH_TOKEN in the server environment.`,
    );
  }

  /** Ask the gh CLI for its token for one host. The token only ever lives in the returned string. */
  function ghToken(host) {
    const gh = findGh();
    if (!gh) return Promise.reject(ghMissingError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const callback = (error, stdout, stderr) => {
        if (error) {
          const detail = oneLine(stderr || stdout || error.message || '');
          if (error.code === 'ENOENT') return finish(reject, ghMissingError());
          if (error.killed || error.code === 'ETIMEDOUT') {
            return finish(reject, new GithubAuthError('gh-failed', `gh auth token for ${host} timed out after ${timeoutMs} ms.`));
          }
          if (/not logged in|auth login|not authenticated|no oauth token|authentication|bad credentials|http 401|http 403|token is invalid/i.test(detail)) {
            return finish(reject, noLoginError(host));
          }
          return finish(reject, new GithubAuthError('gh-failed', `gh auth token for ${host} failed${detail ? `: ${detail}` : ''}. Check that "gh auth login" works for the user running the DSH host.`));
        }
        const out = String(stdout ?? '').trim();
        const token = out.split(/\r?\n/)[0].trim();
        if (!token || /\s/.test(token)) {
          return finish(reject, new GithubAuthError('no-token', `gh auth token for ${host} returned no token: run "gh auth login" on the server or set GITHUB_TOKEN / GH_TOKEN.`));
        }
        finish(resolve, token);
      };
      try {
        execFile(
          gh,
          ['auth', 'token', '--hostname', host],
          {
            env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
            timeout: timeoutMs,
            windowsHide: true,
            encoding: 'utf8',
            maxBuffer: 64 * 1024,
          },
          callback,
        );
      } catch (error) {
        callback(error);
      }
    });
  }

  async function ghTokenCached(host) {
    const hit = cache.get(host);
    if (hit) {
      const ttl = hit.error ? failureTtlMs : tokenTtlMs;
      if (now() - hit.at < ttl) {
        if (hit.error) throw hit.error;
        return hit.token;
      }
    }
    try {
      const token = await ghToken(host);
      cache.set(host, { at: now(), token });
      return token;
    } catch (error) {
      const wrapped = error instanceof GithubAuthError ? error : new GithubAuthError('gh-failed', oneLine(error?.message ?? error));
      cache.set(host, { at: now(), error: wrapped });
      throw wrapped;
    }
  }

  /**
   * The token and API base for a project's repo. `null` when there is no repo. Throws GithubAuthError
   * when no credential is available for the repo's host.
   */
  async function sourceFor(repo) {
    const raw = String(repo ?? '').trim();
    if (!raw) return null;
    // Canonical form as projects store it: github.com loses its host (`acme/site`), an enterprise host stays.
    const name = cleanRepo(raw) || raw;
    const { host } = repoParts(name);
    const hostname = String(host || 'github.com').toLowerCase();
    const apiBase = apiBaseOf(hostname === 'github.com' ? '' : host);
    if (hostname === 'github.com') {
      const envToken = String(env.GITHUB_TOKEN ?? '').trim() || String(env.GH_TOKEN ?? '').trim();
      if (envToken) return { repo: name, token: envToken, apiBase, source: 'env' };
    }
    const token = await ghTokenCached(hostname);
    return { repo: name, token, apiBase, source: 'gh' };
  }

  /**
   * Non-throwing form for routes: `{ ok: true, source }` or `{ ok: false, reason, message }`.
   * `reason` is one of `gh-missing`, `no-token`, `gh-failed` (or `no-repo`).
   */
  async function resolve(repo) {
    const name = String(repo ?? '').trim();
    if (!name) return { ok: false, reason: 'no-repo', message: 'the project has no repository' };
    try {
      return { ok: true, source: await sourceFor(name) };
    } catch (error) {
      const reason = error instanceof GithubAuthError ? error.code : 'gh-failed';
      return { ok: false, reason, message: oneLine(error?.message ?? error, 400) };
    }
  }

  return { sourceFor, resolve, findGh, clear: () => cache.clear() };
}
