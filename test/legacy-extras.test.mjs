import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

const process_env = process.env;
process_env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-legacy-full-top-'));
const { apply } = await import('../index.js');
const legacy = await import('../lib/legacy-import.mjs');
const { projectKey, scanLegacyData, sessionSegment, legacyPackage, legacyBoard } = legacy;

/** A Harness stand-in; the import never runs a Session, but apply() needs these services at boot. */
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
        return agentsById.get(id) ? { agent: agentsById.get(id) } : { error: new Error('gone') };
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
  const home = mkdtempSync(join(tmpdir(), 'bots-legacy-full-'));
  process_env.DSH_HOME = home;
  const api = apply(fakeCtx(), {}, { prices: false, sweep: false, startupPumpMs: 5, complete: async () => ({ text: '{}', usage: {} }) });
  return { api, home };
}

function writeSession(file, header, events) {
  mkdirSync(join(file, '..'), { recursive: true });
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'))];
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')));
  writeFileSync(file, Buffer.concat(frames));
}

/**
 * An older install that kept the whole working environment of issue #149: the board, the team's
 * apps, the names the person gave its teams, and the notes every bot (or a squad, or a project) read.
 */
function oldInstallFull() {
  const data = mkdtempSync(join(tmpdir(), 'old-linkbot-full-'));
  const cache = join(data, 'cache', 'bots');
  mkdirSync(join(cache, 'memory'), { recursive: true });
  const cwd = join(data, 'bots', 'workspace');
  mkdirSync(cwd, { recursive: true });
  const sessionOf = (id) => join(data, 'sessions', projectKey(cwd), sessionSegment(id), 'session.v4.jsonl.zstd');
  writeFileSync(
    join(cache, 'bots.json'),
    JSON.stringify({
      version: 1,
      bots: [
        {
          id: 'bot-old-1', name: '老刚', handle: 'builder', role: 'bot',
          bio: '老版本的开发', persona: '你是老刚，写代码。',
          skills: [], connections: [{ app: 'app-1' }], tools: { deny: [] },
          model: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' },
          team: 'dev', sessionId: 'session-old-current', createdAt: 1, updatedAt: 2,
        },
        {
          id: 'bot-old-2', name: '老敏', handle: 'tester', role: 'primary',
          bio: '老版本的测试', persona: '你是老敏。', skills: [], connections: [],
          tools: { deny: [] }, team: 'dev', sessionId: '', createdAt: 3, updatedAt: 4,
        },
      ],
    }),
    'utf8',
  );
  writeFileSync(
    join(cache, 'memory', 'notes.json'),
    JSON.stringify({
      bots: { 'bot-old-1': [{ id: 'n-1', text: '用户喜欢简短回答。', kind: 'preference', source: 'auto', at: 10, updated: 10 }] },
      team: [{ id: 't-old-1', text: '这个团队的规则是很久没改过。', kind: 'procedure', at: 11, updated: 11 }],
      squads: { dev: [{ id: 's-old-1', text: '小队约定：改完先跑测试。', kind: 'procedure', at: 12, updated: 12 }] },
      projects: { pjold00001: [{ id: 'p-old-1', text: '老项目三月上线。', kind: 'fact', at: 13, updated: 13 }] },
    }),
    'utf8',
  );
  writeFileSync(join(cache, 'memory', 'journal.jsonl'), `${JSON.stringify({ id: 'j-1', at: 20, bot: 'bot-old-1', title: '老任务一', summary: '做完了' })}\n`, 'utf8');
  writeFileSync(join(cache, 'topics.json'), JSON.stringify({ bots: { 'bot-old-1': { current: { sessionId: 'session-old-current' }, history: [] } } }), 'utf8');
  // The board of the old install: one project, one card, one task; a card of another bot that must not come.
  writeFileSync(join(cache, 'projects.json'), JSON.stringify({
    version: 1,
    projects: [
      { id: 'pjold00001', key: 'OPC', name: '老项目', brief: '老简报', dir: '', repo: '', last: 1, createdAt: 1, updatedAt: 1 },
      { id: 'pjold00002', key: 'OTH', name: '别人的项目', brief: '', dir: '', repo: '', last: 0, createdAt: 1, updatedAt: 1 },
    ],
  }), 'utf8');
  writeFileSync(join(cache, 'needs.json'), JSON.stringify({
    version: 1,
    needs: [
      { id: 'nold00001', title: '老需求', botId: 'bot-old-1', projectId: 'pjold00001', number: 1, tickets: ['told00001'], asks: [], createdAt: 1, updatedAt: 1 },
      { id: 'nold00002', title: '别人的需求', botId: 'bot-old-2', projectId: 'pjold00002', number: 1, tickets: ['told00002'], asks: [], createdAt: 1, updatedAt: 1 },
    ],
  }), 'utf8');
  writeFileSync(join(cache, 'tickets.json'), JSON.stringify({
    version: 1,
    tickets: [
      { id: 'told00001', title: '老任务', text: '做老任务', botId: 'bot-old-1', projectId: 'pjold00001', threads: [], reports: [], createdAt: 1, updatedAt: 2 },
      { id: 'told00002', title: '别人的任务', text: '别人做', botId: 'bot-old-2', projectId: 'pjold00002', threads: [], reports: [], createdAt: 1, updatedAt: 2 },
    ],
    threads: [],
  }), 'utf8');
  // The team's apps: the bot's connection names app-1, whose key must not travel.
  writeFileSync(join(cache, 'apps.json'), JSON.stringify({
    version: 0,
    apps: [{ id: 'app-1', template: 'github-issues', name: 'GitHub', serverName: 'github', values: { token: 'ghp_secretvalue' }, config: {} }],
  }), 'utf8');
  // The person renamed the built-in dev team.
  writeFileSync(join(cache, 'settings.json'), JSON.stringify({ teams: { dev: { name: '研发组', tagline: '改过的名字', color: '#3b82f6' } } }), 'utf8');
  const header = (id) => ({ type: 'session', version: 4, id, createdAt: 5, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' });
  writeSession(sessionOf('session-old-current'), header('session-old-current'), [{ type: 'request/header', seq: 0, time: 6, data: { text: '老会话' } }]);
  return { data, cache };
}

test('#149: the scan reads the board, the apps, the team names and the shared notes of an old folder', () => {
  const old = oldInstallFull();
  const scan = scanLegacyData(old.data);
  assert.deepEqual(scan.board.projects.map((p) => p.key), ['OPC', 'OTH']);
  assert.deepEqual(scan.board.tickets.map((t) => t.id), ['told00001', 'told00002']);
  assert.equal(scan.apps.length, 1);
  assert.equal(scan.apps[0].serverName, 'github');
  assert.equal(scan.teams.dev.name, '研发组');
  assert.equal(scan.sharedNotes.team.length, 1);
  assert.equal(scan.sharedNotes.squads.dev.length, 1);
  assert.equal(scan.sharedNotes.projects.pjold00001.length, 1);
});

test('#149: the board is scoped to one old bot: its task, its card and their project', () => {
  const old = oldInstallFull();
  const scan = scanLegacyData(old.data);
  const board = legacyBoard(scan, 'bot-old-1');
  assert.deepEqual(board.projects.map((p) => p.id), ['pjold00001']);
  assert.deepEqual(board.needs.map((n) => n.id), ['nold00001']);
  assert.deepEqual(board.tickets.map((t) => t.id), ['told00001']);
  // The other bot's card and task stay with it.
  assert.ok(!board.needs.some((n) => n.id === 'nold00002'));
});

test('#149: a legacy package carries the board, the connectors, the shared notes and the team’s words', () => {
  const old = oldInstallFull();
  const scan = scanLegacyData(old.data);
  const pkg = legacyPackage(scan, 'bot-old-1', {});
  assert.deepEqual(pkg.projects.map((p) => p.key), ['OPC']);
  assert.deepEqual(pkg.needs.map((n) => n.id), ['nold00001']);
  assert.deepEqual(pkg.tickets.map((t) => t.id), ['told00001']);
  assert.equal(pkg.connectors.length, 1);
  assert.equal(pkg.connectors[0].serverName, 'github');
  assert.equal(pkg.connectors[0].values, undefined, 'a connector travels without its keys');
  assert.equal(pkg.teamNotes.length, 1);
  assert.equal(pkg.squadNotes.dev.length, 1);
  assert.equal(pkg.projectNotes.pjold00001.length, 1);
  assert.equal(pkg.teamMeta.name, '研发组', 'the name the person gave the team travels');
  // Each kind can be left out, as the dialog offers.
  const plain = legacyPackage(scan, 'bot-old-1', { board: false, connectors: false, memory: false });
  for (const key of ['projects', 'needs', 'tickets', 'connectors', 'teamNotes', 'squadNotes', 'projectNotes', 'teamMeta']) {
    assert.equal(plain[key], undefined, `${key} left out`);
  }
});

test('#149: importing from an old folder brings the project, the card, the task, the connector, the notes and the team name', async () => {
  const old = oldInstallFull();
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'] });
  assert.equal(res.ok, true, res.reason);
  const bot = dst.api.store.find('builder');
  assert.ok(bot, 'the bot is here');
  // The board.
  assert.ok(dst.api.projects.get('pjold00001'), 'the project came in');
  assert.equal(dst.api.projects.get('pjold00001').name, '老项目');
  assert.ok(dst.api.needs.get('nold00001'), 'the card came in');
  assert.equal(dst.api.needs.get('nold00001').projectId, 'pjold00001', 'the card is still filed under its project');
  assert.equal(dst.api.needs.get('nold00001').botId, bot.id, 'the card belongs to the bot it came in with');
  assert.ok(dst.api.tickets.get('told00001'), 'the task came in');
  assert.equal(dst.api.tickets.get('told00001').botId, bot.id);
  assert.equal(dst.api.tickets.get('told00001').ended?.outcome, 'stopped', 'a task brought over does not run by itself');
  assert.equal(dst.api.projects.get('pjold00002'), undefined, 'another bot’s project stayed out');
  assert.equal(dst.api.needs.get('nold00002'), undefined, 'another bot’s card stayed out');
  // The connector, without its key.
  const app = dst.api.library.list().find((a) => a.serverName === 'github');
  assert.ok(app, 'the connector is here');
  assert.deepEqual(app.values, {}, 'it comes without its keys');
  assert.deepEqual(bot.connections.map((c) => c.app), [app.id], 'the bot is pointed at the connector here');
  // The shared notes.
  assert.equal(dst.api.memory.notes('team').length, 1);
  assert.match(dst.api.memory.notes('team')[0].text, /很久没改过/);
  assert.equal(dst.api.memory.notes('squad:dev').length, 1);
  assert.equal(dst.api.memory.notes('pjold00001').length, 1, 'the project’s notes travel with it');
  // The team’s name, under the bot’s team.
  assert.equal(bot.team, 'dev');
  assert.equal(dst.api.settings.get().teams.dev.name, '研发组', 'the name the person gave the team is applied');
});

test('#149: a legacy import can leave the working environment out, and then nothing of it is written', async () => {
  const old = oldInstallFull();
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], board: false, connectors: false, memory: false });
  assert.equal(res.ok, true, res.reason);
  assert.deepEqual(dst.api.projects.list(), []);
  assert.deepEqual(dst.api.needs.list(), []);
  assert.deepEqual(dst.api.tickets.list(), []);
  assert.equal(dst.api.library.list().length, 0);
  assert.deepEqual(dst.api.memory.notes('team'), []);
});

test('#149: a legacy import reports what came in with the board and the connector', async () => {
  const old = oldInstallFull();
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'] });
  assert.equal(res.ok, true, res.reason);
  const [item] = res.items;
  assert.equal(item.board.projects.added, 1);
  assert.equal(item.board.needs.added, 1);
  assert.equal(item.board.tickets.added, 1);
  assert.equal(item.connectors.added, 1);
  assert.equal(item.shared.team.added, 1);
});
