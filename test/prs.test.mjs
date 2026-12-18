import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrSource, reviewDecision, prRow, closedIssueRefs, sameIssue, permissionText, PR_TTL_MS } from '../lib/prs.mjs';

const review = (login, state, at = '2026-12-10T00:00:00Z') => ({ state, submitted_at: at, user: { login } });
const pr = (number, over = {}) => ({
  number,
  title: `PR ${number}`,
  html_url: `https://github.com/acme/site/pull/${number}`,
  user: { login: 'forge' },
  head: { ref: `feat/${number}` },
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-10T00:00:00Z',
  comments: 2,
  draft: false,
  merged: false,
  ...over,
});
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

test('reviewDecision: no reviews or only comments means waiting (待审批)', () => {
  assert.equal(reviewDecision([]), 'pending');
  assert.equal(reviewDecision([review('a', 'COMMENTED'), review('b', 'PENDING')]), 'pending');
});

test('reviewDecision: an approval with no outstanding change request is 已审批', () => {
  assert.equal(reviewDecision([review('reviewer', 'APPROVED')]), 'approved');
  assert.equal(reviewDecision([review('r1', 'APPROVED'), review('r2', 'COMMENTED')]), 'approved');
});

test('reviewDecision: a later change request from the same person wins over an earlier approval', () => {
  assert.equal(reviewDecision([review('r', 'APPROVED', '2026-12-08T00:00:00Z'), review('r', 'CHANGES_REQUESTED', '2026-12-09T00:00:00Z')]), 'changes-requested');
});

test('prRow keeps the fields the panel needs, with a safe default decision', () => {
  assert.deepEqual(prRow(pr(7, { draft: true })), {
    number: 7,
    title: 'PR 7',
    url: 'https://github.com/acme/site/pull/7',
    author: 'forge',
    branch: 'feat/7',
    draft: true,
    merged: false,
    review: 'pending',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-10T00:00:00Z',
    comments: 2,
    closes: [],
  });
});

test('createPrSource.view: lists open PRs, classifies each by reviews, and targets the repo server', () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (/\/pulls\?/.test(url)) return json([pr(1), pr(2, { draft: true })]);
    if (/\/pulls\/1\/reviews/.test(url)) return json([review('reviewer', 'APPROVED')]);
    if (/\/pulls\/2\/reviews/.test(url)) return json([]);
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  return source.view({ repo: 'acme/site', token: 'tok', apiBase: 'https://api.github.test/' }).then((r) => {
    assert.equal(r.error, undefined);
    assert.deepEqual(r.items.map((x) => [x.number, x.review]), [[1, 'approved'], [2, 'pending']]);
    assert.match(seen[0], /^https:\/\/api\.github\.test\/repos\/acme\/site\/pulls\?state=open/);
    assert.ok(seen.some((u) => /\/repos\/acme\/site\/pulls\/1\/reviews/.test(u)), 'reviews of PR 1 were read');
  });
});

test('createPrSource.view: caps the number of PRs listed and reviewed', async () => {
  let listed = 0;
  const fetchImpl = async (url) => {
    if (/\?state=open/.test(String(url))) {
      listed = Number(/per_page=(\d+)/.exec(String(url))[1]);
      return json(Array.from({ length: listed + 10 }, (_, i) => pr(i + 1)));
    }
    return json([review('r', 'APPROVED')]);
  };
  const source = createPrSource({ fetchImpl, max: 3 });
  const result = await source.view({ repo: 'acme/site', token: 't' });
  assert.equal(listed, 3, 'per_page asks for the cap');
  assert.equal(result.items.length, 3, 'only the cap many PRs are listed');
});

test('createPrSource.view: a PR whose reviews fail stays pending without hiding the others', async () => {
  const fetchImpl = async (url) => {
    if (/\?state=open/.test(String(url))) return json([pr(1), pr(2)]);
    if (/\/pulls\/1\/reviews/.test(url)) return json(null, false);
    if (/\/pulls\/2\/reviews/.test(url)) return json([review('r', 'APPROVED')]);
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  const result = await source.view({ repo: 'acme/site', token: 't' });
  assert.deepEqual(result.items.map((x) => [x.number, x.review]), [[1, 'pending'], [2, 'approved']]);
});

test('createPrSource.view: caches within the TTL, refreshes after it, and does not keep failures', async () => {
  let lists = 0;
  let fail = false;
  let clock = 1_000;
  const fetchImpl = async (url) => {
    if (/\?state=open/.test(String(url))) {
      lists += 1;
      return fail ? json(null, false) : json([pr(1)]);
    }
    return json([review('r', 'APPROVED')]);
  };
  const source = createPrSource({ fetchImpl, now: () => clock, ttlMs: PR_TTL_MS });
  const args = { repo: 'acme/site', token: 't' };
  await source.view(args);
  await source.view(args);
  assert.equal(lists, 1, 'two polls inside the TTL make one call');
  clock += PR_TTL_MS + 1;
  await source.view(args);
  assert.equal(lists, 2, 'a poll after the TTL refreshes');
  clock += PR_TTL_MS + 1;
  fail = true;
  const bad = await source.view(args);
  assert.deepEqual(bad.items, []);
  assert.match(bad.error, /GitHub 500/);
  fail = false;
  await source.view(args);
  assert.equal(lists, 4, 'a failed answer is not cached, so the next poll retries');
});

// --- Issue #69 rewrite: a need is reviewed by merging the PR that closes its issue -----------------

test('closedIssueRefs: reads only the issues a PR body actually closes', () => {
  assert.deepEqual(closedIssueRefs('closes #69\nfixes bobowsh/dsh-bots#70 and resolves #71'), ['#69', 'bobowsh/dsh-bots#70', '#71']);
  assert.deepEqual(closedIssueRefs('mentions #99 but never says it closes it'), []);
  assert.deepEqual(closedIssueRefs(''), []);
});

test('sameIssue: a bare #N matches a need of any repo; a qualified ref must match the repo', () => {
  assert.equal(sameIssue('bobowsh/dsh-bots#69', '#69'), true);
  assert.equal(sameIssue('bobowsh/dsh-bots#69', 'BOBOWSH/DSH-BOTS#69'), true);
  assert.equal(sameIssue('bobowsh/dsh-bots#69', 'other/repo#69'), false);
  assert.equal(sameIssue('bobowsh/dsh-bots#69', '#70'), false);
  assert.equal(sameIssue('', '#69'), false);
});

test('prRow keeps the issue refs its body closes, so the panel can match a need to its PR', () => {
  assert.deepEqual(prRow(pr(9, { body: 'closes #69' })).closes, ['#69']);
});

test('createPrSource.merge: verifies the PR closes the need issue, then merges and closes the issue with the bound token', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body });
    if (/\/pulls\/81$/.test(url)) return json(pr(81, { body: 'closes #69', state: 'open', merged: false }));
    if (/\/pulls\/81\/merge$/.test(url)) return json({ merged: true, sha: 'abc', message: 'Merged' });
    if (/\/issues\/69$/.test(url)) return json({ number: 69, state: 'closed' });
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  const result = await source.merge({ repo: 'acme/site', token: 'tok', apiBase: 'https://api.github.test/', number: 81, issueRefs: ['acme/site#69'] });
  assert.equal(result.merged, true);
  assert.equal(result.issue, 69);
  assert.deepEqual(seen.map((s) => [s.method, s.url.replace('https://api.github.test/', '')]), [
    ['GET', 'repos/acme/site/pulls/81'],
    ['PUT', 'repos/acme/site/pulls/81/merge'],
    ['PATCH', 'repos/acme/site/issues/69'],
  ]);
  assert.equal(seen[1].headers.authorization, 'Bearer tok', 'the merge uses the app token, never a client one');
  assert.match(seen[1].body, /merge_method/);
});

test('createPrSource.merge: refuses a PR that does not close the need issue, before any write', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? 'GET' });
    if (/\/pulls\/81$/.test(url)) return json(pr(81, { body: 'closes #42' }));
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  await assert.rejects(() => source.merge({ repo: 'acme/site', token: 'tok', number: 81, issueRefs: ['acme/site#69'] }), /does not close/);
  assert.equal(seen.some((s) => s.method !== 'GET'), false, 'nothing was written on a mismatch');
});

test('createPrSource.merge: refuses a PR that is already merged or closed', async () => {
  for (const over of [{ merged: true }, { state: 'closed' }]) {
    const fetchImpl = async (url) => {
      if (/\/pulls\/81$/.test(url)) return json(pr(81, { body: 'closes #69', ...over }));
      throw new Error(`unexpected URL ${url}`);
    };
    const source = createPrSource({ fetchImpl });
    await assert.rejects(() => source.merge({ repo: 'acme/site', token: 'tok', number: 81, issueRefs: ['#69'] }), /not open/);
  }
});

test('createPrSource.merge: refuses an invalid PR number without any network call', async () => {
  let calls = 0;
  const source = createPrSource({ fetchImpl: async () => { calls += 1; throw new Error('should not be called'); } });
  for (const number of [0, -1, 1.5, 'x', '']) await assert.rejects(() => source.merge({ repo: 'acme/site', token: 'tok', number, issueRefs: ['#69'] }), /PR number/);
  assert.equal(calls, 0);
});

test('createPrSource: merge clears the cached PR list so the next poll drops the merged PR', async () => {
  let lists = 0;
  const fetchImpl = async (url) => {
    if (/\?state=open/.test(String(url))) { lists += 1; return json([pr(81, { body: 'closes #69' })]); }
    if (/\/pulls\/81\/reviews/.test(url)) return json([]);
    if (/\/pulls\/81$/.test(url)) return json(pr(81, { body: 'closes #69', state: 'open' }));
    if (/\/pulls\/81\/merge$/.test(url)) return json({ merged: true });
    if (/\/issues\/69$/.test(url)) return json({ state: 'closed' });
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  await source.view({ repo: 'acme/site', token: 'tok' });
  await source.merge({ repo: 'acme/site', token: 'tok', number: 81, issueRefs: ['#69'] });
  await source.view({ repo: 'acme/site', token: 'tok' });
  assert.equal(lists, 2, 'the second poll refetches after a merge');
});

test('permissionText: turns GitHub’s x-accepted-github-permissions into words a person finds in the token settings', () => {
  assert.equal(permissionText('contents=write'), 'Contents: read and write');
  assert.equal(permissionText('pull_requests=write, contents=write'), 'Pull requests: read and write, Contents: read and write');
  assert.equal(permissionText('contents'), 'Contents');
  assert.equal(permissionText(''), '');
  assert.equal(permissionText(undefined), '');
});

test('createPrSource.merge: a GitHub 403 carries GitHub’s own message and the permission the token lacks', async () => {
  const fetchImpl = async (url) => {
    if (/\/pulls\/81$/.test(url)) return json(pr(81, { body: 'closes #69', state: 'open' }));
    if (/\/pulls\/81\/merge$/.test(url)) {
      return {
        ok: false,
        status: 403,
        headers: { get: (k) => (String(k).toLowerCase() === 'x-accepted-github-permissions' ? 'contents=write' : null) },
        json: async () => ({ message: 'Resource not accessible by personal access token' }),
      };
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const source = createPrSource({ fetchImpl });
  await assert.rejects(
    () => source.merge({ repo: 'acme/site', token: 'tok', number: 81, issueRefs: ['#69'] }),
    (error) => {
      assert.match(error.message, /^GitHub 403: Resource not accessible by personal access token/);
      assert.match(error.message, /Contents: read and write/);
      return true;
    },
  );
});

test('createPrSource.view: a GitHub 403 in the error names GitHub’s message, not only the status', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    json: async () => ({ message: 'API rate limit exceeded' }),
  });
  const source = createPrSource({ fetchImpl });
  const result = await source.view({ repo: 'acme/site', token: 'tok' });
  assert.match(result.error, /GitHub 403: API rate limit exceeded/);
});

test('createPrSource.view: a non-JSON error body still reports the status and nothing more', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 502,
    headers: { get: () => null },
    json: async () => { throw new Error('not json'); },
  });
  const source = createPrSource({ fetchImpl });
  const result = await source.view({ repo: 'acme/site', token: 'tok' });
  assert.equal(result.error, 'GitHub 502');
});
