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
    createdAt: String(pr?.created_at ?? ''),
    updatedAt: String(pr?.updated_at ?? ''),
    comments: Number(pr?.comments) || 0,
  };
}

/**
 * @param {{fetchImpl?: Function, now?: Function, ttlMs?: number, max?: number}} [opts]
 */
export function createPrSource({ fetchImpl, now = Date.now, ttlMs = PR_TTL_MS, max = MAX_PRS } = {}) {
  const fetcher = fetchImpl ?? globalThis.fetch;
  const cache = new Map();

  async function call(base, token, path) {
    const res = await fetcher(new URL(path, base).toString(), {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dsh-bots',
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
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

  /** Forget every cached answer (called when the apps or their tokens change). */
  function clear() {
    cache.clear();
  }

  return { view, clear };
}
