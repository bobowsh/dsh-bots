import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrApprovals } from '../lib/pr-approvals.mjs';

const home = () => mkdtempSync(join(tmpdir(), 'pr-approvals-'));

test('createPrApprovals: an approval is kept by repo (case-insensitive) and PR number', () => {
  const store = createPrApprovals(home(), { now: () => 1000 });
  assert.equal(store.has('acme/site', 81), false);
  const rec = store.approve({ repo: 'ACME/SITE', number: 81, by: 'atlas' });
  assert.deepEqual([rec.repo, rec.number, rec.by, rec.at], ['acme/site', 81, 'atlas', 1000]);
  assert.equal(store.has('acme/site', 81), true);
  assert.equal(store.has('acme/site', 82), false, 'another PR of the same repo is not approved');
  assert.equal(store.has('other/site', 81), false, 'another repo is not approved');
});

test('createPrApprovals: revoke clears only that PR, and a re-approval takes the new time', () => {
  let at = 1000;
  const store = createPrApprovals(home(), { now: () => at });
  store.approve({ repo: 'acme/site', number: 81, by: 'atlas' });
  store.approve({ repo: 'acme/site', number: 7, by: 'atlas' });
  store.revoke({ repo: 'acme/site', number: 81 });
  assert.deepEqual([store.has('acme/site', 81), store.has('acme/site', 7)], [false, true]);
  at = 2000;
  store.approve({ repo: 'acme/site', number: 7, by: 'atlas' });
  assert.equal(store.list().find((r) => r.number === 7).at, 2000);
});

test('createPrApprovals: approvals survive a reload, so a restarted panel keeps the 待审核 flags', () => {
  const dir = home();
  const first = createPrApprovals(dir, { now: () => 1000 });
  first.approve({ repo: 'acme/site', number: 81, by: 'atlas' });
  const second = createPrApprovals(dir, { now: () => 2000 });
  assert.equal(second.has('acme/site', 81), true);
  assert.equal(second.list().length, 1);
});

test('createPrApprovals: refuses an empty repo or a bad PR number', () => {
  const store = createPrApprovals(home());
  assert.throws(() => store.approve({ repo: '', number: 81, by: 'atlas' }), /repo/);
  for (const number of [0, -1, 1.5, 'x', '']) assert.throws(() => store.approve({ repo: 'acme/site', number, by: 'atlas' }), /PR number/);
});
