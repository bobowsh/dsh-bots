import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const process_env = process.env;
process_env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-export-top-'));
const { apply } = await import('../index.js');
// This import is the feature under test: the module does not exist yet (RED).
const { EXPORT_VERSION, buildExportPackage, parseImportPackage } = await import('../lib/export-import.mjs');

/** A Harness stand-in; export/import never runs a Session, but apply() needs these services at boot. */
function fakeCtx() {
  const listeners = {};
  const tools = new Map();
  const agentsById = new Map();
  const services = {
    llm: { listProviders: () => [], listModels: async () => [] },
    agents: { get: (id) => agentsById.get(id), list: () => [] },
    sessionController: {
      async create({ sessionId }) {
        const agent = {
          id: sessionId, status: 'idle', session: { id: sessionId },
          inbox: { nextTurn: [], nextStep: [] }, deliveries: [], injected: [],
          followup() {}, steer() {}, inject() {},
          model: { select() {} }, sections: new Map(), restricts: [],
          ctx: { get: () => undefined },
        };
        agentsById.set(sessionId, agent);
        for (const fn of listeners['agent/created'] ?? []) fn({ agent });
        return { sessionId };
      },
      async resolveAgent(id) {
        const a = agentsById.get(id);
        return a ? { agent: a } : { error: new Error('gone') };
      },
      async rename() { return {}; },
    },
    workspaceRegistry: { archivedSessionIds: [], async create() { return { id: 'ws-bots' }; }, async archiveSession() {} },
    schedule: { async create(e) { return { ...e, id: 'schedule-1' }; }, async catalog() { return []; }, async edit() { return {}; }, async run() { return {}; } },
  };
  const ctx = {
    tools: { register: (t) => (tools.set(t.name, t), () => tools.delete(t.name)), definitions: () => [] },
    effect(fn) { fn(); },
    on(name, fn) { (listeners[name] ??= []).push(fn); },
    get: (name) => services[name],
    inject(names, fn) { if (!names.includes('webServer')) fn({ ...ctx, agents: services.agents }); },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
  };
  return ctx;
}

function boot() {
  const home = mkdtempSync(join(tmpdir(), 'bots-export-'));
  process_env.DSH_HOME = home;
  const api = apply(fakeCtx(), {}, { prices: false, sweep: false, startupPumpMs: 5, complete: async () => ({ text: '{}', usage: {} }) });
  return { api, home, roster: join(home, 'cache', 'bots', 'bots.json') };
}

/** Build one export package through the real API, with a note (incl. until) and a journal line. */
async function samplePackage() {
  const src = boot();
  const made = await src.api.request('POST', '/__dsh_bots/save', {
    bot: {
      name: 'Export Scout', handle: 'export-scout', bio: 'Scouts exports', persona: 'You scout exports.',
      skills: [{ name: 'scout', source: 'own', content: '# Scout\nLook around.', enabled: true }],
      model: { provider: 'local', model: 'chat::small' },
    },
  });
  assert.equal(made.ok, true, made.reason);
  const id = made.bot.id;
  await src.api.request('POST', '/__dsh_bots/memory/put', { scope: id, note: { text: 'Prefers dark mode.', kind: 'preference', until: '2030-01-01' } });
  src.api.memory.addJournal({ bot: id, title: 'Scouted', summary: 'Found the export path.' });
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=export-scout');
  assert.equal(pkg.version, EXPORT_VERSION);
  assert.equal(pkg.bot.handle, 'export-scout');
  assert.equal(pkg.notes.length, 1);
  assert.equal(pkg.journal.length, 1);
  return pkg;
}

test('export → import into a roster that has no such handle: bot, notes, until and journal all arrive, and it can open a session', async () => {
  const pkg = await samplePackage();
  const dst = boot();
  assert.equal(dst.api.store.find('export-scout'), undefined, 'the handle is free before import');

  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg });
  assert.equal(res.ok, true, res.reason);
  const bot = dst.api.store.find('export-scout');
  assert.ok(bot, 'the bot is in the roster');
  assert.equal(bot.name, 'Export Scout');
  assert.equal(bot.persona, 'You scout exports.');
  const notes = dst.api.memory.notes(bot.id);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'Prefers dark mode.');
  assert.equal(notes[0].until, '2030-01-01', 'the until date survives');
  assert.equal(dst.api.memory.journal({ bot: bot.id }).length, 1);
  const opened = await dst.api.request('POST', '/__dsh_bots/open', { id: bot.id });
  assert.equal(opened.ok, true, 'the imported bot can start a conversation');
});

test('handle collision with strategy=merge: one bot, notes merged by id, extra local note kept, bots.json backed up first', async () => {
  const pkg = await samplePackage();
  const dst = boot();
  const local = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Local Scout', handle: 'export-scout', bio: 'Local bio' } });
  await dst.api.request('POST', '/__dsh_bots/memory/put', { scope: local.bot.id, note: { text: 'Local-only note.', kind: 'fact' } });

  const before = readFileSync(dst.roster, 'utf8');
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge' });
  assert.equal(res.ok, true, res.reason);
  const all = dst.api.store.list().filter((b) => b.handle === 'export-scout');
  assert.equal(all.length, 1, 'no duplicate bot');
  assert.equal(all[0].id, local.bot.id, 'the existing bot keeps its id');
  assert.equal(all[0].bio, 'Scouts exports', 'the imported fields take over');
  const notes = dst.api.memory.notes(local.bot.id);
  assert.equal(notes.length, 2, 'the local note stays and the imported one is added');
  assert.ok(notes.some((n) => n.text === 'Local-only note.'));
  assert.ok(notes.some((n) => n.text === 'Prefers dark mode.' && n.until === '2030-01-01'));
  const backups = readdirSync(join(dst.home, 'cache', 'bots')).filter((f) => f.startsWith('bots.json.bak-import-'));
  assert.equal(backups.length, 1, 'bots.json was backed up before the write');
  assert.equal(readFileSync(join(dst.home, 'cache', 'bots', backups[0]), 'utf8'), before, 'the backup is the pre-import roster');
});

test('a bad package is refused with a clear reason and does not touch bots.json or leave a backup', async () => {
  const dst = boot();
  const before = readFileSync(dst.roster, 'utf8');
  const bad = await dst.api.request('POST', '/__dsh_bots/import', { pkg: { version: 999, kind: 'dsh-bots-bot', bot: {} } });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /version/i);
  assert.equal(readFileSync(dst.roster, 'utf8'), before, 'the roster did not change');
  assert.equal(readdirSync(join(dst.home, 'cache', 'bots')).filter((f) => f.startsWith('bots.json.bak-import-')).length, 0);

  const malformed = await dst.api.request('POST', '/__dsh_bots/import', { pkg: { version: EXPORT_VERSION, kind: 'dsh-bots-bot', bot: [], notes: [] } });
  assert.equal(malformed.ok, false);
  assert.match(malformed.reason, /bot/i);
});

test('export never leaks credentials or secret-shaped fields, and skips secret-looking note/journal text', () => {
  const bot = {
    id: 'bot-1', name: 'Secretive', handle: 'secretive', role: 'bot',
    bio: 'bio', persona: 'persona',
    avatar: { kind: 'initials', color: '#123456' },
    apiKey: 'sk-abcdefghijklmnopqrst', token: 'ghp_abcdefghijklmnopqrstuvwxyz', password: 'hunter2',
    config: { env: { OPENAI_API_KEY: 'sk-should-not-appear' } },
    tools: { deny: [] }, model: null, sessionId: 'session-secret',
    skills: [{ id: 'sk1', name: 'clean', source: 'own', content: '# clean', enabled: true }],
    apps: [{ id: 'app1', name: 'Keyed', serverName: 'keyed', config: { env: { TOKEN: 'x' }, headers: { Authorization: 'Bearer x' } } }],
    connections: [{ app: 'app1' }],
  };
  const notes = [
    { id: 'n1', text: 'A harmless durable fact.', kind: 'fact', until: '2030-05-05', at: 1, updated: 1 },
    { id: 'n2', text: 'The key is sk-abcdefghijklmnopqrst.', kind: 'fact', at: 2, updated: 2 },
  ];
  const journal = [
    { id: 'j1', bot: 'bot-1', title: 'Safe', summary: 'Did a thing.', at: 3 },
    { id: 'j2', bot: 'bot-1', title: 'Unsafe', summary: 'token ghp_abcdefghijklmnopqrstuvwxyz leaked.', at: 4 },
  ];
  const pkg = buildExportPackage(bot, notes, journal);
  const text = JSON.stringify(pkg);
  assert.equal(pkg.bot.handle, 'secretive');
  assert.equal(pkg.bot.name, 'Secretive');
  assert.equal(pkg.notes.length, 1, 'the secret note is skipped');
  assert.equal(pkg.journal.length, 1, 'the secret journal line is skipped');
  for (const leaked of ['sk-abcdefghijklmnopqrst', 'ghp_abcdefghijklmnopqrstuvwxyz', 'hunter2', 'sk-should-not-appear', 'Bearer x']) {
    assert.ok(!text.includes(leaked), `${leaked} must not be in the package`);
  }
  assert.equal(pkg.bot.apps, undefined, 'stored apps (with keys) are not exported');
  assert.equal(pkg.bot.sessionId, undefined);
  assert.equal(pkg.bot.apiKey, undefined);
  assert.equal(pkg.bot.config, undefined);
  assert.equal(pkg.bot.skills.length, 1);

  assert.throws(() => parseImportPackage({ version: 1, kind: 'dsh-bots-bot', bot: {} }), /handle/i, 'a package without a handle is rejected');
});

test('export drops secrets embedded in bot name, bio, persona and skill text', () => {
  const secret = 'sk-abcdefghijklmnopqrst';
  const bot = {
    id: 'bot-x', name: secret, handle: 'x', role: 'bot',
    bio: `bio ${secret}`, persona: `persona ${secret}`,
    skills: [{ id: 's1', name: 'skill-x', source: 'own', content: secret, description: secret, enabled: true }],
  };
  const pkg = buildExportPackage(bot, [], []);
  const text = JSON.stringify(pkg);
  assert.ok(!text.includes(secret), 'no secret in any bot text');
  assert.notEqual(pkg.bot.name, secret);
  assert.equal(pkg.bot.skills.length, 0, 'the skill carrying a secret is left out');
});

test('importing over the dispatcher keeps that bot as the dispatcher', async () => {
  const pkg = await samplePackage();
  const dst = boot();
  const second = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Second', handle: 'export-scout' } });
  assert.equal(second.ok, true, second.reason);
  assert.equal((await dst.api.request('POST', '/__dsh_bots/primary', { id: second.bot.id })).ok, true);
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'overwrite' });
  assert.equal(res.ok, true, res.reason);
  assert.equal(dst.api.store.list().filter((b) => b.role === 'primary').length, 1, 'exactly one dispatcher');
  assert.equal(dst.api.store.find('export-scout').role, 'primary', 'the existing dispatcher keeps its role');
  assert.equal(dst.api.store.find('atlas').role, 'bot', 'the first bot is not promoted');
});

test('the import route accepts a package larger than the default 4 MB body limit', () => {
  const dst = boot();
  assert.ok(dst.api.routes.import.limit >= 5 * 1024 * 1024, 'import has a body limit above 4 MB');
});

test('the same journal line is not imported twice even when its title is longer than 200 chars', async () => {
  const pkg = {
    version: 1, kind: 'dsh-bots-bot', bot: { name: 'Journal', handle: 'journal-bot' }, notes: [],
    journal: [{ id: 'j-long', bot: 'old-bot', title: 'T'.repeat(260), summary: 'sum', at: 1 }],
  };
  const dst = boot();
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg })).ok, true);
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge' })).ok, true);
  const bot = dst.api.store.find('journal-bot');
  assert.equal(dst.api.memory.journal({ bot: bot.id }).length, 1, 'the long-title line is not duplicated');
});

test('strategy=copy makes a numbered twin; overwrite replaces local notes', async () => {
  const pkg = await samplePackage();
  const dst = boot();
  const local = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Local', handle: 'export-scout' } });
  await dst.api.request('POST', '/__dsh_bots/memory/put', { scope: local.bot.id, note: { text: 'Local-only note.', kind: 'fact' } });
  const copy = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'copy' });
  assert.equal(copy.ok, true, copy.reason);
  const twin = dst.api.store.find('export-scout-2');
  assert.ok(twin, 'the copy has a numbered handle');
  assert.equal(dst.api.memory.notes(twin.id).length, 1);
  assert.equal(dst.api.memory.notes(local.bot.id).length, 1, 'the original notes are untouched');
  const over = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'overwrite' });
  assert.equal(over.ok, true, over.reason);
  assert.deepEqual(dst.api.memory.notes(local.bot.id).map((n) => n.text), ['Prefers dark mode.'], 'overwrite replaces local notes');
});

test('optional tickets and cards are scrubbed of secret fields and secret text', () => {
  const tickets = [{ id: 't1', botId: 'bot-t', title: 'ok', text: 'key sk-abcdefghijklmnopqrst', apiKey: 'x', appSecret: 'y', 'x-api-key': 'z', reports: [{ text: 'ghp_abcdefghijklmnopqrstuvwxyz' }] }];
  const needs = [{ id: 'n1', title: 'ok', description: 'sk-abcdefghijklmnopqrst', token: 'secret' }];
  const pkg = buildExportPackage({ name: 'T', handle: 't' }, [], [], { tickets, needs });
  const text = JSON.stringify(pkg);
  assert.ok(!text.includes('sk-abcdefghijklmnopqrst'));
  assert.ok(!text.includes('ghp_abcdefghijklmnopqrstuvwxyz'));
  for (const key of ['apiKey', 'appSecret', 'x-api-key', 'token']) assert.ok(!text.includes(key), `${key} is dropped`);
});

test('a note with repeated whitespace is not inserted twice when the same package is imported again', async () => {
  const pkg = {
    version: 1, kind: 'dsh-bots-bot', bot: { name: 'Whitespace', handle: 'ws-bot' },
    notes: [{ id: 'n-ws', text: 'line one\n\nline   two', kind: 'fact', until: '2030-01-01' }], journal: [],
  };
  const dst = boot();
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg })).ok, true);
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge' })).ok, true);
  const bot = dst.api.store.find('ws-bot');
  const notes = dst.api.memory.notes(bot.id);
  assert.equal(notes.length, 1, 'the folded text is treated as the same note');
  assert.equal(notes[0].text, 'line one line two');
  assert.equal(notes[0].until, '2030-01-01');
});

// --- issue #143: projects, cards and tasks travel with the bot when asked for ------------------

/** A source install with one bot, a project, a card filed under it and a task that card counts. */
async function boardSource() {
  const src = boot();
  const made = await src.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Board Scout', handle: 'board-scout' } });
  assert.equal(made.ok, true, made.reason);
  const botId = made.bot.id;
  const project = (await src.api.request('POST', '/__dsh_bots/projects/save', { project: { name: 'One-person company', key: 'OPC', brief: 'Ship weekly.' } })).project;
  const filed = await src.api.request('POST', '/__dsh_bots/needs/create', { title: 'Competitor pricing', description: 'Q3 vs Q2', projectId: project.id, start: false });
  assert.equal(filed.ok, true, filed.reason);
  const card = src.api.needs.get(filed.id);
  assert.ok(card, 'the card was filed');
  const task = src.api.tickets.create({ title: 'Compare pricing', text: 'Compare Q3 pricing', botId, projectId: project.id });
  src.api.needs.addTicket(card.id, task.id, []);
  return { src, botId, project, card, task };
}

test('#143: export without the board carries the bot alone, as before', async () => {
  const { src } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout');
  assert.equal(pkg.bot.handle, 'board-scout');
  assert.equal(pkg.projects, undefined, 'no projects unless asked for');
  assert.equal(pkg.needs, undefined);
  assert.equal(pkg.tickets, undefined);
  assert.equal(pkg.sourceBotId, undefined, 'no bot id either');
});

test('#143: export?board=1 carries the project, the card and its task', async () => {
  const { src, project, card, task } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  assert.deepEqual(pkg.projects.map((p) => p.key), ['OPC']);
  assert.deepEqual(pkg.needs.map((n) => n.id), [card.id]);
  assert.deepEqual(pkg.tickets.map((t) => t.id), [task.id]);
  assert.equal(pkg.sourceBotId, src.api.store.find('board-scout').id, 'the package says which bot its rows were');
  // What cannot travel is not in it.
  const [row] = pkg.tickets;
  assert.equal(row.sessionId, undefined, 'no Session of the other install');
  assert.equal(row.worktree, undefined);
  assert.equal(row.threads, undefined, 'no Threads of the other install');
  assert.equal(pkg.needs[0].origin?.threadKey, undefined);
});

test('#143: importing with the board brings the project, card and task back, related and not running', async () => {
  const { src, project, card, task } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.board.projects.added, 1);
  assert.equal(res.board.needs.added, 1);
  assert.equal(res.board.tickets.added, 1);
  assert.deepEqual(res.board.conflicts, []);
  const bot = dst.api.store.find('board-scout');

  const importedProject = dst.api.projects.get(project.id);
  assert.equal(importedProject.key, 'OPC');
  assert.equal(importedProject.brief, 'Ship weekly.');
  const importedCard = dst.api.needs.get(card.id);
  assert.equal(importedCard.title, 'Competitor pricing');
  assert.equal(importedCard.projectId, project.id, 'the card is still filed under its project');
  assert.equal(importedCard.number, card.number);
  assert.deepEqual(importedCard.tickets, [task.id], 'the card still counts its task');
  assert.equal(importedCard.botId, bot.id, 'its rows belong to the bot that came in');
  const importedTask = dst.api.tickets.get(task.id);
  assert.equal(importedTask.botId, bot.id);
  assert.equal(importedTask.projectId, project.id);
  assert.equal(importedTask.ended?.outcome, 'stopped', 'it does not run where it was never asked for');
  // The board shows the card as its tasks say, and the panel's own views find it.
  const board = await dst.api.request('GET', '/__dsh_bots/needs?project=' + encodeURIComponent(project.id));
  assert.deepEqual(board.items.map((n) => n.id), [card.id]);
  assert.equal(board.items[0].ref, 'OPC-1', 'its board reference came over');
});

test('#143: importing with board: false brings the bot alone and leaves the board untouched', async () => {
  const { src } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  const dst = boot();
  const before = dst.api.projects.list().length;
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, board: false });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.board, undefined, 'nothing of the board was looked at');
  assert.equal(dst.api.projects.list().length, before, 'no project came in');
  assert.deepEqual(dst.api.needs.list(), []);
  assert.deepEqual(dst.api.tickets.list(), []);
});

test('#143: importing the same board twice skips what is here and says which rows it left alone', async () => {
  const { src } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  const dst = boot();
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg })).ok, true);
  const again = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge' });
  assert.equal(again.ok, true, again.reason);
  assert.deepEqual([again.board.projects.added, again.board.needs.added, again.board.tickets.added], [0, 0, 0], 'nothing is written twice');
  assert.deepEqual([again.board.projects.skipped, again.board.needs.skipped, again.board.tickets.skipped], [1, 1, 1]);
  assert.equal(again.board.conflicts.length, 3, 'the answer names them');
  assert.ok(again.board.backups.length >= 1, 'the board files were backed up before the write');
});

test('#143: a task brought over is not started by the queue', async () => {
  const { src, task } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  const dst = boot();
  assert.equal((await dst.api.request('POST', '/__dsh_bots/import', { pkg })).ok, true);
  const imported = dst.api.tickets.get(task.id);
  assert.ok(imported.ended, 'it ends as stopped, so the pump skips it');
  assert.equal(imported.startedAt, undefined, 'it never started here');
  assert.deepEqual(dst.api.tickets.open(), [], 'nothing is queued');
});

test('#143: a board that fails halfway answers partial with the rows that did land', async () => {
  const { src } = await boardSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=board-scout&board=1');
  const dst = boot();
  // The cards file blows up outside a single row (a read-only data folder, a full disk).
  const had = dst.api.needs.has;
  dst.api.needs.has = () => {
    throw new Error('EACCES: permission denied');
  };
  try {
    const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg });
    assert.equal(res.ok, false, 'the import says it did not finish');
    assert.equal(res.code, 'board-failed');
    assert.equal(res.partial, true, 'and that it came in only in part');
    assert.equal(res.botImported, true, 'the bot itself is here');
    assert.equal(res.projects.added, 1, 'what did land is reported as data, not only in the reason');
    assert.equal(res.needs.added, 0);
    assert.match(res.reason, /only in part/);
    assert.ok(dst.api.store.find('board-scout'), 'the bot is really here');
    assert.equal(dst.api.projects.list().length, 1, 'and so is the project that landed');
  } finally {
    dst.api.needs.has = had;
  }
});

test('#143: a package carrying more board rows than the cap is refused whole', () => {
  const tooMany = Array.from({ length: 5001 }, (_, i) => ({ id: `t${i}`, botId: 'b' }));
  assert.throws(() => parseImportPackage({ version: 1, kind: 'dsh-bots-bot', bot: { name: 'X', handle: 'x' }, tickets: tooMany }), /more than 5000/);
});

// --- issue #149: every kind of data is chosen on its own ----------------------------------------

/** A source install with a bot, a project, a card, a task, a connector, a team and shared notes. */
async function fullSource() {
  const src = boot();
  const made = await src.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Full Scout', handle: 'full-scout' } });
  assert.equal(made.ok, true, made.reason);
  const botId = made.bot.id;
  const project = (await src.api.request('POST', '/__dsh_bots/projects/save', { project: { name: 'One-person company', key: 'OPC', brief: 'Ship weekly.' } })).project;
  const filed = await src.api.request('POST', '/__dsh_bots/needs/create', { title: 'Competitor pricing', projectId: project.id, start: false });
  const card = src.api.needs.get(filed.id);
  const task = src.api.tickets.create({ title: 'Compare pricing', text: 'Compare Q3 pricing', botId, projectId: project.id });
  src.api.needs.addTicket(card.id, task.id, []);
  // A connector of the team, with a key that must not travel.
  const app = src.api.library.save({ template: 'github-issues', name: 'GitHub', serverName: 'github', values: { token: 'ghp_secretvalue' } });
  const linked = await src.api.request('POST', '/__dsh_bots/apps/connect', { botId, appId: app.id });
  assert.equal(linked.ok, true, linked.reason);
  // A team of the person's own, with the notes the team and the squad read.
  const team = (await src.api.request('POST', '/__dsh_bots/teams/create', { name: 'My team', tagline: 'Ours', members: [botId] })).team;
  assert.ok(team?.id, 'the team was made');
  src.api.memory.put('team', { text: 'The user prefers dark mode.', kind: 'preference' });
  src.api.memory.put(`squad:${team.id}`, { text: 'We review each other’s code.', kind: 'procedure' });
  src.api.memory.put(project.id, { text: 'The shop opens in March.', kind: 'fact' });
  return { src, botId, project, card, task, app, team };
}

test('#149: an export without a switch carries the bot alone', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout');
  assert.equal(pkg.bot.handle, 'full-scout');
  for (const key of ['projects', 'needs', 'tickets', 'connectors', 'teamNotes', 'squadNotes', 'projectNotes', 'teamMeta']) {
    assert.equal(pkg[key], undefined, `${key} is not in the package unless it is asked for`);
  }
});

test('#149: an export carries each kind that is asked for, and no key with it', async () => {
  const { src, project, card, task, team } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1&needs=1&tickets=1&connectors=1&memory=1');
  assert.deepEqual(pkg.projects.map((p) => p.key), ['OPC']);
  assert.deepEqual(pkg.needs.map((n) => n.id), [card.id]);
  assert.deepEqual(pkg.tickets.map((t) => t.id), [task.id]);
  assert.equal(pkg.connectors.length, 1);
  assert.equal(pkg.connectors[0].template, 'github-issues');
  assert.equal(pkg.teamNotes.length, 1);
  assert.match(pkg.teamNotes[0].text, /dark mode/);
  assert.equal(pkg.squadNotes[team.id].length, 1, 'the notes of the bot’s own squad travel');
  assert.ok(pkg.projectNotes[project.id], 'what the project knows travels with the project');
  assert.equal(pkg.teamMeta.id, team.id, 'the team of the person’s own travels');
  assert.ok(!JSON.stringify(pkg).includes('ghp_secretvalue'), 'no key travels');
  // Only what was asked for: the projects alone.
  const some = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1');
  assert.deepEqual(some.projects.map((p) => p.key), ['OPC']);
  assert.equal(some.needs, undefined, 'the cards are not in it');
  assert.equal(some.connectors, undefined);
});

test('#149: importing with the connectors brings them, and the bot is pointed at the one here', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&connectors=1');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { connectors: true } });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.connectors.added, 1);
  const app = dst.api.library.list().find((a) => a.serverName === 'github');
  assert.ok(app, 'the connector is here');
  assert.deepEqual(app.values, {}, 'it comes without its keys: the person fills them in');
  const bot = dst.api.store.find('full-scout');
  assert.deepEqual(bot.connections.map((c) => c.app), [app.id], 'the bot works through the connector here');
});

test('#149: importing the connectors twice reuses the one that is here', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&connectors=1');
  const dst = boot();
  await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { connectors: true } });
  const again = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge', data: { connectors: true } });
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.connectors.added, 0, 'no second copy of the same connector');
  assert.equal(again.connectors.reused, 1);
  assert.equal(dst.api.library.list().filter((a) => a.serverName === 'github').length, 1);
  // The file the connectors live in is backed up before it is written to.
  assert.ok((again.backups ?? []).some((f) => f.startsWith('apps.json.bak-import-')), 'apps.json is backed up');
});

test('#149: the team’s notes and its squad’s come in when they are asked for', async () => {
  const { src, team } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&memory=1');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { memory: true } });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.shared.team.added, 1);
  assert.equal(dst.api.memory.notes('team').length, 1);
  assert.match(dst.api.memory.notes('team')[0].text, /dark mode/);
  assert.equal(res.shared.squads[team.id].added, 1, 'the notes of the squad come in');
  assert.equal(dst.api.memory.notes(`squad:${team.id}`).length, 1);
  // The team of the person's own is made again, so the bot keeps its place in it.
  const bot = dst.api.store.find('full-scout');
  assert.equal(bot.team, team.id);
  assert.ok(dst.api.settings.get().teams[team.id], 'the team is here again');
  assert.equal(dst.api.settings.get().teams[team.id].name, 'My team');
});

test('#149: the first import files a project’s notes, once the project itself is here', async () => {
  const { src, project } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1&needs=1&tickets=1&memory=1');
  const dst = boot();
  assert.equal(dst.api.projects.get(project.id), undefined, 'the project is not here yet');
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { projects: true, needs: true, tickets: true, memory: true } });
  assert.equal(res.ok, true, res.reason);
  assert.ok(dst.api.projects.get(project.id), 'the project came in');
  assert.equal(res.shared.projects[project.id].added, 1, 'its notes are filed on the first import');
  assert.equal(dst.api.memory.notes(project.id).length, 1);
  assert.match(dst.api.memory.notes(project.id)[0].text, /March/);
});

test('#149: a kind that is not asked for does not touch what is here', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1&needs=1&tickets=1&memory=1');
  const dst = boot();
  // The target has a project and a team note of its own.
  const local = (await dst.api.request('POST', '/__dsh_bots/projects/save', { project: { name: 'Local work', key: 'LCL' } })).project;
  dst.api.memory.put('team', { text: 'The local team knows this.', kind: 'fact' });
  const before = dst.api.projects.list().length;

  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { needs: true } });
  assert.equal(res.ok, true, res.reason);
  assert.equal(dst.api.projects.list().length, before, 'no project came in');
  assert.equal(dst.api.projects.get(local.id).name, 'Local work', 'the local project is left as it is');
  assert.equal(dst.api.memory.notes('team').length, 1, 'the team’s notes are left as they are');
  assert.match(dst.api.memory.notes('team')[0].text, /local team knows/);
  // The card came in, but it points at no project: the project did not travel.
  const card = dst.api.needs.list().find((n) => n.title === 'Competitor pricing');
  assert.ok(card, 'the card came in');
  assert.equal(card.projectId, undefined, 'it points at no project rather than one that is not here');
});

test('#149: a row that is already here is left alone and named, never overwritten', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1&needs=1&tickets=1');
  const dst = boot();
  const first = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { projects: true, needs: true, tickets: true } });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.board.projects.added, 1);
  const project = dst.api.projects.list()[0];
  dst.api.projects.update(project.id, { brief: 'Changed here.' });

  const again = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge', data: { projects: true, needs: true, tickets: true } });
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.board.projects.added, 0);
  assert.equal(again.board.projects.skipped, 1, 'the row that is here is counted as left alone');
  assert.ok(again.board.conflicts.length >= 1, 'and it is named');
  assert.equal(dst.api.projects.get(project.id).brief, 'Changed here.', 'the local project is left as it is');
});

test('#149: with overwrite the package’s row wins, with merge the local row is filled in', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&projects=1&needs=1&tickets=1');
  const dst = boot();
  await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { projects: true, needs: true, tickets: true } });
  const project = dst.api.projects.list()[0];
  dst.api.projects.update(project.id, { brief: '' });

  const merged = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge', conflict: 'merge', data: { projects: true, needs: true, tickets: true } });
  assert.equal(merged.ok, true, merged.reason);
  assert.equal(merged.board.projects.merged, 1, 'the row that is here was filled in, not written twice');
  assert.equal(dst.api.projects.get(project.id).brief, 'Ship weekly.', 'what it lacked is filled in');
  assert.equal(dst.api.projects.get(project.id).name, 'One-person company', 'what it had stays');

  dst.api.projects.update(project.id, { brief: 'Changed here.' });
  const overwritten = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge', conflict: 'overwrite', data: { projects: true, needs: true, tickets: true } });
  assert.equal(overwritten.ok, true, overwritten.reason);
  assert.equal(overwritten.board.projects.merged, 1);
  assert.equal(dst.api.projects.get(project.id).brief, 'Ship weekly.', 'the package wins');
});

test('#149: a note that is here is left alone, taken over or filled in, as the person chose', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&memory=1');
  const dst = boot();
  dst.api.memory.put('team', { text: 'The user prefers dark mode.', kind: 'preference' });
  const skipped = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { memory: true } });
  assert.equal(skipped.ok, true, skipped.reason);
  assert.equal(skipped.shared.team.added, 0, 'the same note is not written twice');
  assert.equal(skipped.shared.team.skipped, 1);
  assert.equal(dst.api.memory.notes('team').length, 1);

  const overwritten = await dst.api.request('POST', '/__dsh_bots/import', { pkg, strategy: 'merge', conflict: 'overwrite', data: { memory: true } });
  assert.equal(overwritten.ok, true, overwritten.reason);
  assert.equal(overwritten.shared.team.merged, 1, 'the note was taken over');
  assert.equal(dst.api.memory.notes('team').length, 1);
});

test('#149: a built-in team’s own name travels with the bot, and a name here is not overwritten', async () => {
  const src = boot();
  const made = await src.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Team Scout', handle: 'team-scout' } });
  const botId = made.bot.id;
  // The bot joins the built-in dev team, which the person renames.
  src.api.store.save({ id: botId, team: 'dev' });
  const renamed = await src.api.request('POST', '/__dsh_bots/teams/update', { id: 'dev', name: '研发组', tagline: '改过的名字' });
  assert.equal(renamed.ok, true, renamed.reason);
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=team-scout&memory=1');
  assert.equal(pkg.teamMeta?.name, '研发组', 'the name the person gave the team travels');
  assert.equal(pkg.teamMeta?.id, 'dev');

  // Into an install that never renamed it: the name is applied.
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg, data: { memory: true } });
  assert.equal(res.ok, true, res.reason);
  assert.equal(dst.api.settings.get().teams.dev?.name, '研发组');
  assert.equal(dst.api.store.find('team-scout').team, 'dev', 'the bot keeps its team');

  // Into one that named it itself: that name stays.
  const other = boot();
  const mine = await other.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Local Lead', handle: 'local-lead' } });
  other.api.store.save({ id: mine.bot.id, team: 'dev' });
  await other.api.request('POST', '/__dsh_bots/teams/update', { id: 'dev', name: '本机组' });
  const kept = await other.api.request('POST', '/__dsh_bots/import', { pkg, data: { memory: true } });
  assert.equal(kept.ok, true, kept.reason);
  assert.equal(other.api.settings.get().teams.dev.name, '本机组', 'the name here is not overwritten');
});

test('#149: a bot whose team is not here says so instead of joining a team that is not', async () => {
  const { src, team } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg });
  assert.equal(res.ok, true, res.reason);
  assert.ok(res.warnings?.some((w) => w.includes(team.id)), 'the team that did not travel is named');
  assert.equal(dst.api.store.find('full-scout').team, undefined, 'the bot joined no team');
});

test('#149: an import of a package without the shared data leaves the shared data here alone', async () => {
  const { src } = await fullSource();
  const pkg = await src.api.request('GET', '/__dsh_bots/export?handle=full-scout&connectors=1&memory=1');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/import', { pkg });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.shared, undefined, 'the shared data was not even looked at');
  assert.equal(dst.api.library.list().length, 0, 'no connector came in');
  assert.deepEqual(dst.api.memory.notes('team'), [], 'no team note came in');
});
