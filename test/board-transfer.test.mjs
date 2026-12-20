import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { collectBoard, applyBoard, boardCounts, hasBoard } = await import('../lib/board-transfer.mjs');
const { createProjects } = await import('../lib/projects.mjs');
const { createNeeds } = await import('../lib/needs.mjs');
const { createTickets } = await import('../lib/tickets.mjs');

const tmp = () => mkdtempSync(join(tmpdir(), 'bots-board-transfer-'));

/** A Bots data folder with its three board files, and helpers to fill them. */
function store(now = () => 1000) {
  const dir = tmp();
  return { dir, projects: createProjects(dir, { now }), needs: createNeeds(dir, { now }), tickets: createTickets(dir, { now }) };
}

/** One project, one card filed under it, and one task that card counts toward. */
function sample({ projects, needs, tickets }, botId = 'bot-a') {
  const p = projects.create({ name: 'One-person company', key: 'OPC', brief: 'Ship weekly.' });
  const t = tickets.create({ title: 'Compare pricing', text: 'Compare Q3 pricing', botId, projectId: p.id });
  const n = needs.create({ title: 'Competitor pricing', botId, projectId: p.id, number: projects.take(p.id), tickets: [t.id], description: 'Q3 vs Q2' });
  return { p, n, t };
}

test('collectBoard gathers a bot\'s tasks, the cards they serve and their projects', () => {
  const src = store();
  const { p, n, t } = sample(src);
  // Another bot's work stays out of this bot's package.
  const other = src.tickets.create({ title: 'Other', text: 'Other work', botId: 'bot-b' });
  const otherCard = src.needs.create({ title: 'Other card', botId: 'bot-b', tickets: [other.id] });

  const board = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  assert.deepEqual(board.projects.map((x) => x.id), [p.id]);
  assert.deepEqual(board.needs.map((x) => x.id), [n.id]);
  assert.deepEqual(board.tickets.map((x) => x.id), [t.id]);
  assert.ok(!board.needs.some((x) => x.id === otherCard.id));
  assert.equal(boardCounts(board).projects, 1, 'the counts the panel shows');
  assert.equal(hasBoard(board), true);
  assert.equal(hasBoard({}), false);
});

test('collectBoard takes a card in To do that has no task yet, with its project', () => {
  const src = store();
  const p = src.projects.create({ name: 'Research', key: 'RD' });
  const todo = src.needs.create({ title: 'Later work', botId: 'bot-a', projectId: p.id, number: src.projects.take(p.id), todo: true });
  const board = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  assert.deepEqual(board.needs.map((x) => x.id), [todo.id]);
  assert.deepEqual(board.projects.map((x) => x.id), [p.id]);
  assert.deepEqual(board.tickets, []);
});

test('applyBoard puts the board back with its ids and relations, handing its rows to the bot it became', () => {
  const src = store();
  const { p, n, t } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });

  const dst = store();
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.deepEqual(res.conflicts, []);
  assert.deepEqual([res.projects.added, res.needs.added, res.tickets.added], [1, 1, 1]);

  const project = dst.projects.get(p.id);
  assert.equal(project.key, 'OPC');
  assert.equal(project.brief, 'Ship weekly.');
  const card = dst.needs.get(n.id);
  assert.equal(card.projectId, p.id, 'the card still names its project');
  assert.equal(card.number, n.number, 'its number on the board is kept');
  assert.deepEqual(card.tickets, [t.id], 'the card still lists its task');
  assert.equal(card.botId, 'bot-new', 'the card belongs to the bot it came in with');
  assert.equal(card.description, 'Q3 vs Q2');
  const task = dst.tickets.get(t.id);
  assert.equal(task.botId, 'bot-new');
  assert.equal(task.projectId, p.id);
  assert.equal(task.ended.outcome, 'stopped', 'a task brought over does not run again on its own');
  assert.equal(task.sessionId, null, 'its conversation stayed on the other install');
});

test('applyBoard skips a row already here and names it, never overwriting it', () => {
  const src = store();
  const { p, n, t } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });

  const dst = store();
  applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  dst.projects.update(p.id, { brief: 'Changed here.' });
  const again = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.deepEqual([again.projects.skipped, again.needs.skipped, again.tickets.skipped], [1, 1, 1]);
  assert.equal(again.projects.added, 0);
  assert.equal(dst.projects.get(p.id).brief, 'Changed here.', 'the local project is left as it is');
  assert.equal(again.conflicts.length, 3, 'the panel can say what was left alone');
  assert.ok(again.conflicts.some((c) => c.includes('OPC-1')), 'a card is named by its board reference');
});

test('a project whose key another project holds does not come in, and its cards come unfiled', () => {
  const src = store();
  const { p, n } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });

  const dst = store();
  dst.projects.create({ name: 'Local company', key: 'OPC' });
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.equal(res.projects.skipped, 1);
  assert.equal(dst.projects.get(p.id), undefined, 'the clashing project stays out');
  const card = dst.needs.get(n.id);
  assert.ok(card, 'the card still comes in');
  assert.equal(card.projectId, undefined, 'it points at no project rather than one that is not here');
  assert.equal(card.number, undefined);
});

test('a task of another bot does not come in, and the card does not list it', () => {
  const src = store();
  const p = src.projects.create({ name: 'Research', key: 'RD' });
  const mine = src.tickets.create({ title: 'Mine', text: 'Mine', botId: 'bot-a' });
  const theirs = src.tickets.create({ title: 'Theirs', text: 'Theirs', botId: 'bot-b' });
  const card = src.needs.create({ title: 'Split work', botId: 'bot-a', projectId: p.id, number: 1, tickets: [mine.id, theirs.id] });
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });

  const dst = store();
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.equal(dst.tickets.get(theirs.id), undefined, 'another bot\'s task stays out');
  assert.equal(dst.tickets.get(mine.id).botId, 'bot-new');
  assert.deepEqual(dst.needs.get(card.id).tickets, [mine.id], 'the card lists only the task that came in');
  assert.equal(res.tickets.added, 1);
});

test('a package from before 0.27.4 (no source bot) hands its rows to the bot it is imported with', () => {
  const src = store();
  const { n, t } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const dst = store();
  const res = applyBoard({ pkg, botId: 'bot-new', projects: dst.projects, needs: dst.needs, tickets: dst.tickets, botExists: () => false });
  assert.equal(res.tickets.added, 1);
  assert.equal(dst.tickets.get(t.id).botId, 'bot-new');
  assert.equal(dst.needs.get(n.id).botId, 'bot-new');
});

test('a package from before 0.27.4 whose bot id is here already keeps that bot\'s rows apart from this one', () => {
  const src = store();
  const mine = src.tickets.create({ title: 'Mine', text: 'Mine', botId: 'bot-a' });
  const theirs = src.tickets.create({ title: 'Theirs', text: 'Theirs', botId: 'bot-here' });
  const card = src.needs.create({ title: 'Split work', botId: 'bot-a', tickets: [mine.id, theirs.id] });
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });

  const dst = store();
  // The old package names no source bot, but `bot-here` is a bot of this install: its task is not this bot's.
  const res = applyBoard({ pkg, botId: 'bot-new', projects: dst.projects, needs: dst.needs, tickets: dst.tickets, botExists: (id) => id === 'bot-here' });
  assert.equal(dst.tickets.get(mine.id).botId, 'bot-new', 'the task of a bot that is not here is the imported bot\'s');
  assert.equal(dst.tickets.get(theirs.id), undefined, 'the task of a bot that is here stays with it');
  assert.deepEqual(dst.needs.get(card.id).tickets, [mine.id], 'the card lists only the task that came in');
  assert.equal(res.tickets.added, 1);
});

test('a card filed without a bot comes in as the imported bot\'s, so the board still shows it', () => {
  // A package may carry a card with no bot of its own (filed on the board before anyone took it).
  const pkg = {
    projects: [{ id: 'pjresearch', key: 'RD', name: 'Research', brief: '', dir: '', repo: '', last: 1, createdAt: 1, updatedAt: 1 }],
    needs: [{ id: 'norphan01', title: 'Nobody filed this', botId: '', projectId: 'pjresearch', number: 1, tickets: [], asks: [], createdAt: 1, updatedAt: 1 }],
    tickets: [],
  };
  const dst = store();
  applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.equal(dst.needs.get('norphan01').botId, 'bot-new', 'it belongs to the bot it came with, not to nobody');
});

test('a write that fails halfway is reported as partial, with what did land', () => {
  const src = store();
  sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const dst = store();
  // A store that blows up outside a single `adopt` (here: reading the cards), after the project landed.
  const brokenNeeds = { ...dst.needs, has() { throw new Error('disk full'); } };
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: brokenNeeds, tickets: dst.tickets });
  assert.equal(res.partial, true, 'the caller is told it came in only in part');
  assert.match(res.error, /disk full/);
  assert.equal(res.projects.added, 1, 'what did land is counted');
  assert.equal(dst.projects.list().length, 1, 'and it is really there');
});

test('an unknown conflict strategy is read as skip: nothing local is ever overwritten by a typo', () => {
  const src = store();
  const { p } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const dst = store();
  dst.projects.adopt(p);
  dst.projects.update(p.id, { brief: 'Changed here.' });
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets, conflict: 'overwrit' });
  assert.equal(res.projects.skipped, 1, 'the unknown value is read as skip');
  assert.equal(dst.projects.get(p.id).brief, 'Changed here.', 'the local project is left as it is');
});

test('one row that cannot be written is a conflict, not a partial run', () => {
  const src = store();
  sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const dst = store();
  const brokenNeeds = { ...dst.needs, adopt() { throw new Error('that card is not a card'); } };
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: brokenNeeds, tickets: dst.tickets });
  assert.equal(res.partial, undefined, 'the run went on');
  assert.equal(res.projects.added, 1);
  assert.equal(res.needs.skipped, 1);
  assert.equal(res.conflicts.length, 1);
});

test('a card brought over waits for nothing here, so its work cannot start by itself', () => {
  const src = store();
  const done = src.needs.create({ title: 'Already done', botId: 'bot-a' });
  const todo = src.needs.create({ title: 'Waits for it', botId: 'bot-a', todo: true, after: [done.id] });
  const board = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const dst = store();
  const res = applyBoard({ pkg: board, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.equal(dst.needs.get(todo.id).after, undefined, 'it does not wait for a card that is not here');
  assert.deepEqual(res.addedNeeds.sort(), [done.id, todo.id].sort(), 'the caller knows which cards to refresh');
});

test('overwriting a card keeps the project it has here when the package did not bring one', () => {
  const src = store();
  const { n, t } = sample(src);
  const pkg = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  // The project did not travel: the package carries the cards and tasks alone.
  pkg.projects = [];
  const dst = store();
  const local = dst.projects.create({ name: 'Local work', key: 'LCL' });
  dst.needs.adopt({ ...n, projectId: local.id, number: 1 });
  dst.tickets.adopt({ ...t, projectId: local.id });
  const res = applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets, conflict: 'overwrite' });
  assert.equal(res.needs.merged, 1);
  assert.equal(dst.needs.get(n.id).projectId, local.id, 'the card keeps the project it has here');
  assert.equal(dst.tickets.get(t.id).projectId, local.id, 'so does the task');
});

test('a sub-task names its parent only when that parent comes too', () => {
  const src = store();
  const parent = src.tickets.create({ title: 'Parent', text: 'Parent', botId: 'bot-a' });
  const child = src.tickets.create({ title: 'Child', text: 'Child', botId: 'bot-a', parentId: parent.id });
  const board = collectBoard({ botId: 'bot-a', tickets: src.tickets, needs: src.needs, projects: src.projects });
  const pkg = { ...board, tickets: board.tickets.filter((t) => t.id !== parent.id) };
  const dst = store();
  applyBoard({ pkg, botId: 'bot-new', sourceBotId: 'bot-a', projects: dst.projects, needs: dst.needs, tickets: dst.tickets });
  assert.equal(dst.tickets.get(child.id).parentId, undefined, 'the child does not point at a task that is not here');
});
