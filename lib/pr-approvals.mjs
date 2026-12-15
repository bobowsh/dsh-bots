/**
 * Dispatcher approvals of pull requests (issue #69, 需求内嵌审核).
 *
 * A PR is only shown as 待审核 — and only mergeable from a need's page — after the dispatcher (@atlas)
 * has reviewed it. That decision is kept here as a small local record keyed by repo + PR number, so it
 * survives a panel restart and needs no GitHub write access (the local account is often the PR author
 * and cannot submit its own APPROVE). The token and the merge itself stay server-side.
 *
 * @module @kadaliao/dsh-bots/lib/pr-approvals
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @param {string} dir the DSH home @param {{now?: Function}} [opts] */
export function createPrApprovals(dir, { now = Date.now } = {}) {
  const file = join(dir, 'pr-approvals.json');
  /** @type {{version: 1, approvals: object[]}|null} */
  let data = null;

  const load = () => {
    if (data) return data;
    let rows = [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.approvals)) rows = parsed.approvals;
    } catch {
      // No file yet, or a torn one: start empty.
    }
    data = { version: 1, approvals: rows.filter((r) => r && typeof r.repo === 'string' && r.repo.trim()).map((r) => ({
      repo: r.repo.trim().toLowerCase(),
      number: Number(r.number),
      by: String(r.by ?? ''),
      at: Number(r.at) || 0,
    })).filter((r) => Number.isInteger(r.number) && r.number > 0) };
    return data;
  };

  const save = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch {
      // Kept in memory; the next write tries again.
    }
  };

  const key = (repo, number) => `${String(repo ?? '').trim().toLowerCase()}#${number}`;
  const parsed = (repo, number) => {
    const name = String(repo ?? '').trim().toLowerCase();
    if (!name) throw new Error('an approval needs a repo');
    const n = Number(number);
    if (!Number.isInteger(n) || n <= 0) throw new Error('an approval needs a valid PR number');
    return { repo: name, number: n };
  };

  return {
    /** Whether the dispatcher has approved this PR of this repo. */
    has(repo, number) {
      const k = key(repo, number);
      return load().approvals.some((r) => key(r.repo, r.number) === k);
    },

    /** Approve (or re-approve, with a fresh time) one PR; returns the record. */
    approve({ repo, number, by } = {}) {
      const { repo: name, number: n } = parsed(repo, number);
      const rec = { repo: name, number: n, by: String(by ?? ''), at: now() };
      const list = load().approvals;
      const at = list.findIndex((r) => key(r.repo, r.number) === key(name, n));
      if (at >= 0) list[at] = rec;
      else list.push(rec);
      save();
      return rec;
    },

    /** Take an approval back (e.g. the review turned out to be wrong). */
    revoke({ repo, number } = {}) {
      const { repo: name, number: n } = parsed(repo, number);
      const list = load().approvals;
      const at = list.findIndex((r) => key(r.repo, r.number) === key(name, n));
      if (at < 0) return false;
      list.splice(at, 1);
      save();
      return true;
    },

    /** Every approval, oldest first. */
    list() {
      return load().approvals.slice().sort((a, b) => a.at - b.at);
    },
  };
}
