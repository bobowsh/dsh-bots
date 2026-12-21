import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { EMBED_SOURCE, embedSession } from '../lib/embed.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** A stand-in Session Controller that records retain/release calls and keeps per-source counts. */
function fakeSessions({ retainThrows = null } = {}) {
  const calls = [];
  const counts = new Map();
  return {
    calls,
    retain(sessionId, options) {
      calls.push({ kind: 'retain', sessionId, source: options?.source, facets: options?.facets });
      if (retainThrows) throw retainThrows;
      const by = counts.get(sessionId) ?? {};
      by[options.source] = (by[options.source] ?? 0) + 1;
      counts.set(sessionId, by);
      let held = true;
      return {
        sessionId,
        release() {
          if (!held) throw new Error('reference released twice');
          held = false;
          calls.push({ kind: 'release', sessionId, source: options?.source });
          const own = counts.get(sessionId) ?? {};
          own[options.source] = Math.max(0, (own[options.source] ?? 0) - 1);
          if (own[options.source] === 0) delete own[options.source];
          counts.set(sessionId, own);
        },
      };
    },
    retainInfo(sessionId) {
      return {
        getSnapshot() {
          const by = { ...(counts.get(sessionId) ?? {}) };
          return { referenceCount: Object.values(by).reduce((n, x) => n + x, 0), retainedBy: by };
        },
      };
    },
  };
}

test('embed: a hold retains the Session under its own source and releases it once', () => {
  const sessions = fakeSessions();
  const hold = embedSession(sessions, 'session-a');
  assert.equal(hold.ok, true);
  assert.equal(hold.reason, '');
  assert.ok(hold.reference);
  // The hold also keeps the `conversation` facet: DSH 0.3 renders no rows without it (issue #155).
  assert.deepEqual(sessions.calls, [{ kind: 'retain', sessionId: 'session-a', source: EMBED_SOURCE, facets: { conversation: true } }]);
  assert.equal(EMBED_SOURCE, 'botsTaskView');
  // The hold sits beside the views that already hold the Session; it does not replace them.
  assert.deepEqual(hold.describe(), { count: 1, by: { botsTaskView: 1 } });
  assert.equal(hold.release(), true);
  assert.equal(hold.release(), false, 'a second release does nothing');
  assert.deepEqual(sessions.calls.map((c) => c.kind), ['retain', 'release']);
  assert.deepEqual(hold.describe(), { count: 0, by: {} });
});

test('embed: two holds on one Session each release their own reference', () => {
  const sessions = fakeSessions();
  const first = embedSession(sessions, 'session-a');
  const second = embedSession(sessions, 'session-a');
  assert.deepEqual(first.describe(), { count: 2, by: { botsTaskView: 2 } });
  first.release();
  assert.deepEqual(second.describe(), { count: 1, by: { botsTaskView: 1 } });
  second.release();
  assert.deepEqual(second.describe(), { count: 0, by: {} });
});

test('embed: a failing retain answers a reason instead of throwing, and its release is free', () => {
  const throwing = embedSession(fakeSessions({ retainThrows: new Error('gone') }), 'session-a');
  assert.equal(throwing.ok, false);
  assert.equal(throwing.reason, 'retain-failed');
  assert.equal(throwing.message, 'gone');
  assert.equal(throwing.reference, null);
  assert.equal(throwing.release(), false);
  assert.equal(throwing.describe(), null);

  const noService = embedSession(null, 'session-a');
  assert.deepEqual([noService.ok, noService.reason], [false, 'unavailable']);
  assert.equal(noService.release(), false);

  const noId = embedSession(fakeSessions(), '');
  assert.deepEqual([noId.ok, noId.reason], [false, 'no-session']);
  assert.equal(noId.release(), false);

  // A host whose retainInfo is not there leaves describe() empty rather than throwing.
  const bare = embedSession({ retain: () => ({ release() {} }) }, 'session-b');
  assert.equal(bare.ok, true);
  assert.equal(bare.describe(), null);
});

test('embed: the client carries the same rules as lib/embed.mjs', () => {
  const client = readFileSync(join(root, 'client.js'), 'utf8');
  const lib = readFileSync(join(root, 'lib/embed.mjs'), 'utf8');
  // The two copies differ only in indentation (the client's sits inside its factory closure).
  const region = (text, file) => {
    const start = text.indexOf('// >>> embed-core');
    const end = text.indexOf('// <<< embed-core');
    assert.ok(start !== -1 && end > start, `${file}: embed-core markers`);
    return text
      .slice(start + '// >>> embed-core'.length, end)
      .split('\n')
      .map((line) => line.replace(/^\s+/, ''))
      .join('\n')
      .trim();
  };
  const clientCore = region(client, 'client.js');
  const libCore = region(lib, 'lib/embed.mjs');
  assert.equal(clientCore, libCore, 'the client copy of the embed rules drifted from lib/embed.mjs');

  // And behave the same: the client's copy is evaluated where its tests load it.
  const clientEmbed = new Function(`${clientCore}; return { embedSession, EMBED_SOURCE };`)();
  const sessions = fakeSessions();
  const hold = clientEmbed.embedSession(sessions, 'session-a');
  assert.equal(clientEmbed.EMBED_SOURCE, EMBED_SOURCE);
  assert.equal(hold.ok, true);
  assert.deepEqual(sessions.calls.at(-1).facets, { conversation: true }, 'the client copy keeps the conversation facet too');
  assert.deepEqual(hold.describe(), { count: 1, by: { [EMBED_SOURCE]: 1 } });
  assert.equal(hold.release(), true);
  assert.equal(hold.release(), false);
  const broken = clientEmbed.embedSession(fakeSessions({ retainThrows: new Error('nope') }), 'session-a');
  assert.deepEqual([broken.ok, broken.reason, broken.message], [false, 'retain-failed', 'nope']);
});
