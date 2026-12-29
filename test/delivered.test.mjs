import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { attachmentHeader, cleanDelivered, deliveredOf, deliveredRefs, deliveredView, MAX_DELIVERED, pickDelivered } from '../lib/delivered.mjs';

const at = (path, index = 0, extra = {}) => ({ path, sessionId: 'sess-1', seq: 7, index, ...extra });

test('a delivery is what Harness recorded: a full path, and the Session, event and index it was recorded at', () => {
  assert.deepEqual(cleanDelivered(at('/work/docs/plan.md', 1, { description: ' The plan\n(v2) ' })), { path: '/work/docs/plan.md', name: 'plan.md', description: 'The plan (v2)', sessionId: 'sess-1', seq: 7, index: 1 });
  for (const bad of [null, at('docs/plan.md'), at(''), at('/a\nb'), { ...at('/a'), sessionId: '' }, { ...at('/a'), sessionId: 'a/b' }, { ...at('/a'), seq: -1 }, { ...at('/a'), index: 1.5 }]) assert.equal(cleanDelivered(bad), null);
  // The same place twice is one; ten at most.
  assert.equal(deliveredRefs([at('/a'), at('/a'), at('/b', 1)]).length, 2);
  // The same file handed over twice (by a task, then by the bot passing it on) is one card, where it first came, as last recorded.
  assert.deepEqual(
    deliveredRefs([at('/w/cover.png', 0, { description: 'Cover' }), at('/b', 1), { ...at('/w/cover.png'), sessionId: 'sess-2', seq: 9, description: 'Poster cover' }]).map((f) => [f.path, f.sessionId, f.description]),
    [['/w/cover.png', 'sess-2', 'Poster cover'], ['/b', 'sess-1', undefined]],
  );
  assert.equal(deliveredRefs(Array.from({ length: 12 }, (_, i) => at(`/f${i}`, i))).length, MAX_DELIVERED);
});

test('a presented event gives its files by their index there; a relative path is left out', () => {
  const event = { type: 'deliverables/presented', seq: 9, data: { turn: 1, callId: 'c', files: [{ path: '/w/a.md', description: 'A' }, { path: 'rel.md' }, { path: '/w/b.xlsx' }] } };
  assert.deepEqual(deliveredOf('s', event).map((f) => [f.name, f.seq, f.index]), [['a.md', 9, 0], ['b.xlsx', 9, 2]]);
  assert.deepEqual(deliveredOf('s', { ...event, type: 'tool/result' }), []);
});

test('bot_reply names a presented file by its full path, its name or the end of its path; an unknown or ambiguous name is refused with the list', () => {
  const list = [at('/w/docs/plan.md', 0), at('/w/old/plan.md', 1), at('/w/notes.txt', 2)];
  assert.deepEqual(pickDelivered(list, ['/w/docs/plan.md']).map((f) => f.index), [0]);
  assert.deepEqual(pickDelivered(list, ['notes.txt', 'docs/plan.md']).map((f) => f.index), [2, 0]);
  // Windows writes `\`: the name given that way finds the file, whichever separator its path was recorded with (#253).
  assert.deepEqual(pickDelivered(list, ['docs\\plan.md']).map((f) => f.index), [0]);
  assert.deepEqual(pickDelivered(list, ['docs\\plan.md', 'old/plan.md']).map((f) => f.index), [0, 1]);
  // A path the host really records: on Windows this one has `\` separators, so the tail must match as well.
  const recorded = join(mkdtempSync(join(tmpdir(), 'bots-delivered-')), 'docs', 'plan.md');
  assert.deepEqual(pickDelivered([at(recorded)], ['docs/plan.md']).map((f) => f.index), [0]);
  assert.deepEqual(pickDelivered([at(recorded)], ['docs\\plan.md']).map((f) => f.index), [0]);
  assert.deepEqual(pickDelivered(list, []), []);
  assert.throws(() => pickDelivered(list, ['plan.md']), /"plan\.md" names more than one presented file: give its full path\. Files presented in this turn: \/w\/docs\/plan\.md, \/w\/old\/plan\.md, \/w\/notes\.txt\./);
  assert.throws(() => pickDelivered(list, ['x.md']), /"x\.md" is no file presented in this turn/);
  assert.throws(() => pickDelivered([], ['x.md']), /No file was presented in this turn: present it with the `present` tool first/);
});

test('a file no longer there is marked on its card; a download is named in any language', () => {
  assert.deepEqual(deliveredView(at('/w/a.md'), { isFile: () => false }).missing, true);
  assert.equal(deliveredView(at('/w/a.md'), { isFile: () => true }).missing, undefined);
  assert.equal(attachmentHeader('发布 "清单" (1).md'), `attachment; filename="__ ____ (1).md"; filename*=UTF-8''%E5%8F%91%E5%B8%83%20%22%E6%B8%85%E5%8D%95%22%20%281%29.md`);
});
