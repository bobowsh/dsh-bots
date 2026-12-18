/**
 * Pull requests of a project's GitHub repository, for the Projects panel (issue #69).
 *
 * The plugin has no PR view of its own: the team's `github-issues` app already keeps a token and the
 * repositories it watches. A project that fills in one of those repositories gets its open PRs read
 * from the same GitHub server, with an approval state worked out from the reviews of each PR.
 *
 * Pure pieces (`reviewDecision`, `prRow`) are exported so they can be tested without a network.
 *
 * @module @kadaliao/dsh-bots/lib/prs
 */

import { apiBaseOf, repoParts } from './channels/github.mjs';

/** How long a repo's answer is kept, so the panel's polling does not keep asking GitHub. */
export const PR_TTL_MS = 60_000;
/** At most this many open PRs are listed and reviewed (one reviews call per PR). */
export const MAX_PRS = 40;

const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED']);

/** Issue references a PR body says it closes: `closes #69`, `fixes owner/repo#70`, `resolves #71`. */
const CLOSE_RE = /\b(?:closes?|closed|fix(?:es|ed)?|resolves?|resolved)\b\s*:?\s*((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)/gi;

/**
 * The issues a PR body closes, as refs (`#69`, `owner/repo#70`). A mention of `#n` alone is not enough.
 * @param {string} body
 * @returns {string[]}
 */
export function closedIssueRefs(body) {
  const out = [];
  for (const m of String(body ?? '').matchAll(CLOSE_RE)) {
    const ref = m[1].replace(/\s+/g, '');
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}

/**
 * Whether a need's GitHub issue link and a PR's closed ref point at the same issue. A bare `#n` means
 * "this repo" and matches a qualified link; two different qualified repos never match.
 * @param {string} needRef
 * @param {string} closedRef
 */
export function sameIssue(needRef, closedRef) {
  const a = String(needRef ?? '').trim().toLowerCase();
  const b = String(closedRef ?? '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const numA = /#(\d+)$/.exec(a)?.[1];
  const numB = /#(\d+)$/.exec(b)?.[1];
  if (!numA || numA !== numB) return false;
  return !a.includes('/') || !b.includes('/');
}

/**
 * The approval state of a PR from its reviews: the last review of each person counts; a still-open
 * change request wins, then an approval, else it is waiting (`pending`, the 待审批 bucket).
 *
 * @param {Array<{state?: string, submitted_at?: string, user?: {login?: string}}>} reviews
 * @returns {'approved' | 'changes-requested' | 'pending'}
 */
export function reviewDecision(reviews) {
  const latest = new Map();
  for (const r of Array.isArray(reviews) ? reviews : []) {
    const login = String(r?.user?.login ?? '').toLowerCase();
    const state = String(r?.state ?? '').toUpperCase();
    if (!login || !REVIEW_STATES.has(state)) continue;
    const at = Date.parse(r?.submitted_at ?? '') || 0;
    const prev = latest.get(login);
    if (!prev || at >= prev.at) latest.set(login, { state, at });
  }
  const states = [...latest.values()].map((x) => x.state);
  if (states.includes('CHANGES_REQUESTED')) return 'changes-requested';
  if (states.includes('APPROVED')) return 'approved';
  return 'pending';
}

/** A GitHub PR as the panel lists it. */
export function prRow(pr, decision = 'pending') {
  return {
    number: Number(pr?.number) || 0,
    title: String(pr?.title ?? '').trim(),
    url: String(pr?.html_url ?? ''),
    author: String(pr?.user?.login ?? ''),
    branch: String(pr?.head?.ref ?? ''),
    draft: pr?.draft === true,
    merged: pr?.merged === true,
    review: decision,
    closes: closedIssueRefs(pr?.body),
    createdAt: String(pr?.created_at ?? ''),
    updatedAt: String(pr?.updated_at ?? ''),
    comments: Number(pr?.comments) || 0,
  };
}

/**
 * GitHub's `x-accepted-github-permissions` header (`contents=write`) in words a person can find in
 * the token settings: `Contents: read and write`.
 * @param {string} accepted
 * @returns {string}
 */
export function permissionText(accepted) {
  return String(accepted ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [name, level] = p.split('=').map((x) => x.trim());
      if (!name) return '';
      const label = `${name.charAt(0).toUpperCase()}${name.slice(1).replace(/_/g, ' ')}`;
      if (!level) return label;
      return `${label}: ${level === 'write' ? 'read and write' : level}`;
    })
    .filter(Boolean)
    .join(', ');
}

/**
 * @param {{fetchImpl?: Function, now?: Function, ttlMs?: number, max?: number}} [opts]
 */
export function createPrSource({ fetchImpl, now = Date.now, ttlMs = PR_TTL_MS, max = MAX_PRS } = {}) {
  const fetcher = fetchImpl ?? globalThis.fetch;
  const cache = new Map();

  /**
   * What a failed GitHub answer says: its status, GitHub's own `message` when there is one (a bare
   * "GitHub 403" hides "Resource not accessible by personal access token"), and, when GitHub names the
   * permission the token lacks (`x-accepted-github-permissions`, on a 403), that permission too.
   */
  async function failure(res) {
    let detail = '';
    try {
      const body = await res.json();
      if (body && typeof body.message === 'string' && body.message.trim()) detail = body.message.trim();
    } catch {
      // No JSON body (a proxy page, an empty answer): the status is all there is to say.
    }
    const accepted = typeof res.headers?.get === 'function' ? res.headers.get('x-accepted-github-permissions') : '';
    const text = permissionText(accepted);
    const needs = text ? ` — the GitHub token needs ${text} (Repository permissions in the fine-grained token)` : '';
    return new Error(`GitHub ${res.status}${detail ? `: ${detail}` : ''}${needs}`);
  }

  async function call(base, token, path, method = 'GET', body) {
    const res = await fetcher(new URL(path, base).toString(), {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dsh-bots',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw await failure(res);
    return res.json();
  }

  /**
   * The open PRs of one repo. Cached by server + repo + token for `ttlMs`, and failures are not kept
   * (so the next poll retries). Never throws: a problem becomes `error` with an empty list.
   */
  function view({ repo, token, apiBase }) {
    const key = `${apiBase}|${repo}|${token}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const { host, path } = repoParts(repo);
    const base = apiBase ?? apiBaseOf(host);
    const task = (async () => {
      try {
        const list = await call(base, token, `repos/${path}/pulls?state=open&sort=updated&direction=desc&per_page=${max}`);
        const pulls = (Array.isArray(list) ? list : []).slice(0, max);
        const items = await Promise.all(
          pulls.map(async (pr) => {
            let decision = 'pending';
            try {
              const reviews = await call(base, token, `repos/${path}/pulls/${Number(pr.number)}/reviews?per_page=100`);
              decision = reviewDecision(reviews);
            } catch {
              // One PR's reviews failing must not hide the rest: it stays in the 待审批 bucket.
            }
            return prRow(pr, decision);
          }),
        );
        return { items, fetchedAt: now() };
      } catch (error) {
        return { items: [], error: error?.message ?? 'failed', fetchedAt: now() };
      }
    })();
    cache.set(key, { at: now(), value: task });
    void task.then((v) => {
      if (v.error) cache.delete(key);
    });
    return task;
  }

  /**
   * Merge one open PR of this repo, but only when it closes an issue the need is linked to. The token is
   * the app's own, passed in by the caller and never sent to the browser; the PR is re-read just before the
   * write so a stale panel state cannot merge a PR that has since moved on. Writes only after that check.
   *
   * @param {{repo: string, token: string, apiBase?: string, number: number, issueRefs: string[]}} args
   */
  async function merge({ repo, token, apiBase, number, issueRefs = [] }) {
    const n = Number(number);
    if (!Number.isInteger(n) || n <= 0) throw new Error('bad PR number');
    const refs = (Array.isArray(issueRefs) ? issueRefs : []).map((r) => String(r ?? ''));
    if (!refs.length) throw new Error('the need has no linked issue');
    const { host, path } = repoParts(repo);
    const base = apiBase ?? apiBaseOf(host);
    const pr = await call(base, token, `repos/${path}/pulls/${n}`);
    if (pr?.merged === true || String(pr?.state ?? 'open').toLowerCase() !== 'open') throw new Error('PR is not open');
    const matched = closedIssueRefs(pr?.body).find((ref) => refs.some((r) => sameIssue(r, ref)));
    if (!matched) throw new Error('PR does not close the issue linked to this need');
    const issue = Number(/#(\d+)$/.exec(matched)?.[1]) || null;
    const result = await call(base, token, `repos/${path}/pulls/${n}/merge`, 'PUT', { merge_method: 'merge' });
    let issueClosed = false;
    try {
      const closed = await call(base, token, `repos/${path}/issues/${issue}`, 'PATCH', { state: 'closed' });
      issueClosed = closed?.state === 'closed';
    } catch {
      // GitHub already closes an issue when the merged PR says it does; a redundant close must not fail the merge.
    }
    cache.clear();
    return { number: n, merged: result?.merged !== false, sha: String(result?.sha ?? ''), issue, issueClosed };
  }

  /** Forget every cached answer (called when the apps or their tokens change). */
  function clear() {
    cache.clear();
  }

  return { view, merge, clear };
}
