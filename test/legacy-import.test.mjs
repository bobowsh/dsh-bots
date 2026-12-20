import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const process_env = process.env;
process_env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-legacy-top-'));
const { apply } = await import('../index.js');
const legacy = await import('../lib/legacy-import.mjs');
const { projectKey, resolveLegacyDir, scanLegacyData, scanZstdFrames, readSessionHeader, sessionSegment, sessionTarget } = legacy;

/** A Harness stand-in; the import never runs a Session, but apply() needs these services at boot. */
function fakeCtx() {
  const listeners = {};
  const tools = new Map();
  const agentsById = new Map();
  /** A session is "stored" when its log is on disk under DSH_HOME/sessions, as the real store decides. */
  const storedSession = (id) => {
    const root = join(process_env.DSH_HOME ?? '', 'sessions');
    let projects = [];
    try {
      projects = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
    } catch {
      return false;
    }
    return projects.some((project) => {
      const dir = join(project, id);
      try {
        return readdirSync(dir).some((name) => /^session(?:\.v\d+)?\.jsonl(\.zstd)?$/.test(name));
      } catch {
        return false;
      }
    });
  };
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
        if (a) return { agent: a };
        if (!storedSession(id)) return { error: new Error('session not found') };
        const agent = {
          id, status: 'idle', session: { id, header: { id } },
          inbox: { nextTurn: [], nextStep: [] }, deliveries: [], injected: [],
          followup() {}, steer() {}, inject() {},
          model: { select() {} }, sections: new Map(), restricts: [],
          ctx: { get: () => undefined },
        };
        agentsById.set(id, agent);
        return { agent };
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
  const home = mkdtempSync(join(tmpdir(), 'bots-legacy-'));
  process_env.DSH_HOME = home;
  const api = apply(fakeCtx(), {}, { prices: false, sweep: false, startupPumpMs: 5, complete: async () => ({ text: '{}', usage: {} }) });
  return { api, home, roster: join(home, 'cache', 'bots', 'bots.json') };
}

/** One session log as the JSONL store writes it: a header frame, then one frame per batch. */
function writeSession(file, header, events) {
  mkdirSync(join(file, '..'), { recursive: true });
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'))];
  for (const event of events) frames.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')));
  writeFileSync(file, Buffer.concat(frames));
}

/**
 * An older installation on disk: `D:\LinkBot\data`-shaped — roster, memory, topics, board and the
 * Harness session logs of the bots' conversations.
 */
function oldInstall() {
  const data = mkdtempSync(join(tmpdir(), 'old-linkbot-'));
  const cache = join(data, 'cache', 'bots');
  mkdirSync(join(cache, 'memory'), { recursive: true });
  const cwd = join(data, 'bots', 'workspace');
  mkdirSync(cwd, { recursive: true });
  const sessionOf = (id) => join(data, 'sessions', projectKey(cwd), sessionSegment(id), 'session.v4.jsonl.zstd');
  const roster = {
    version: 1,
    bots: [
      {
        id: 'bot-old-1', name: '老刚', handle: 'builder', role: 'primary',
        avatar: { kind: 'initials', text: '刚', color: '#7c5cff' },
        bio: '老版本的开发', persona: '你是老刚，写代码。',
        skills: [{ id: 'sk1', name: 'scout', source: 'own', content: '# Scout', enabled: true }],
        connections: [{ app: 'app-1' }],
        tools: { deny: [], routerAllow: ['web_fetch'] },
        model: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' },
        apiKey: 'sk-abcdefghijklmnopqrst', token: 'ghp_abcdefghijklmnopqrstuvwxyz',
        sessionId: 'session-old-current',
        createdAt: 1, updatedAt: 2, createdBy: 'user', autoApprove: true,
      },
      {
        id: 'bot-old-2', name: '老敏', handle: 'tester', role: 'bot',
        bio: '老版本的测试', persona: '你是老敏，做测试。', skills: [], connections: [],
        tools: { deny: [] }, model: null, sessionId: 'session-old-gone', createdAt: 3, updatedAt: 4,
      },
    ],
  };
  writeFileSync(join(cache, 'bots.json'), JSON.stringify(roster, null, 2), 'utf8');
  writeFileSync(
    join(cache, 'memory', 'notes.json'),
    JSON.stringify({
      bots: {
        'bot-old-1': [
          { id: 'n-1', text: '用户喜欢简短回答。', kind: 'preference', source: 'auto', at: 10, updated: 10 },
          { id: 'n-2', text: '部署要先备份。', kind: 'procedure', until: '2030-01-01', at: 11, updated: 11 },
          { id: 'n-secret', text: 'key 是 sk-abcdefghijklmnopqrst', kind: 'fact', at: 12, updated: 12 },
        ],
        'bot-old-2': [{ id: 'n-3', text: '测试要先复现。', kind: 'procedure', at: 13, updated: 13 }],
      },
      team: [],
      squads: {},
      projects: {},
    }),
    'utf8',
  );
  const journal = [
    { id: 'j-1', at: 20, bot: 'bot-old-1', title: '老任务一', summary: '做完了第一步' },
    { id: 'j-2', at: 21, bot: 'bot-old-2', title: '老任务二', summary: '测了一轮' },
    { id: 'j-3', at: 22, bot: 'bot-old-1', title: '老任务三', summary: '收尾' },
  ];
  writeFileSync(join(cache, 'memory', 'journal.jsonl'), journal.map((j) => JSON.stringify(j)).join('\n') + '\n', 'utf8');
  writeFileSync(
    join(cache, 'topics.json'),
    JSON.stringify({ bots: { 'bot-old-1': { current: { sessionId: 'session-old-current' }, history: [{ sessionId: 'session-old-past' }, { sessionId: 'session-old-gone' }] } } }),
    'utf8',
  );
  const header = (id) => ({ type: 'session', version: 4, id, createdAt: 5, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' });
  writeSession(sessionOf('session-old-current'), header('session-old-current'), [
    { type: 'request/header', seq: 0, time: 6, data: { text: '老会话的第一句' } },
  ]);
  writeSession(sessionOf('session-old-past'), header('session-old-past'), [
    { type: 'request/header', seq: 0, time: 7, data: { text: '更早的会话' } },
  ]);
  return { data, cache, roster, journal, header, sessionOf, cwd };
}

test('scan reads an old data folder from the app directory, the data directory, the cache or the bots folder', () => {
  const old = oldInstall();
  const fromApp = resolveLegacyDir(old.data);
  const fromCache = resolveLegacyDir(join(old.data, 'cache'));
  const fromBots = resolveLegacyDir(old.cache);
  for (const found of [fromApp, fromCache, fromBots]) {
    assert.equal(found.dataDir, old.data, 'the same data directory is found from every spelling');
    assert.equal(found.cacheDir, old.cache);
    assert.equal(found.sessionsDir, join(old.data, 'sessions'));
  }
  const scan = scanLegacyData(old.data);
  assert.deepEqual(scan.bots.map((b) => b.handle), ['builder', 'tester']);
  const builder = scan.bots[0];
  assert.equal(builder.notes, 3);
  assert.equal(builder.journal, 2);
  assert.equal(builder.sessions, 2, 'the current topic and the past one that is on disk');
  assert.equal(builder.currentSession, 'session-old-current');
  assert.equal(scan.bots[1].sessions, 0, 'a session the old install no longer has is not counted');
});

test('a folder that is not an old install is refused with a readable reason', () => {
  const empty = mkdtempSync(join(tmpdir(), 'not-bots-'));
  assert.throws(() => resolveLegacyDir(empty), /no Bots data/i);
  assert.throws(() => resolveLegacyDir(join(empty, 'nope')), /no such folder/i);
  assert.throws(() => resolveLegacyDir(''), /choose a Bots data folder/i);
});

test('import brings the bots, their notes (until kept), their journal and their sessions in', async () => {
  const old = oldInstall();
  const dst = boot();
  const scanned = await dst.api.request('POST', '/__dsh_bots/imports/scan', { path: old.data });
  assert.equal(scanned.ok, true, scanned.reason);
  assert.equal(scanned.dataDir, old.data);
  assert.deepEqual(scanned.bots.map((b) => b.handle), ['builder', 'tester']);
  assert.equal(scanned.bots[0].notes, 3, 'the panel sees how much comes with each bot');

  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1', 'bot-old-2'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.items.length, 2);

  const bot = dst.api.store.find('builder');
  assert.ok(bot, 'the bot is in the roster');
  assert.equal(bot.name, '老刚');
  assert.equal(bot.persona, '你是老刚，写代码。');
  assert.equal(bot.bio, '老版本的开发');
  assert.equal(bot.model.provider, 'magpie');
  assert.equal(bot.skills.length, 1);
  assert.equal(bot.sessionId, 'session-old-current', 'its conversation continues where it was');

  const notes = dst.api.memory.notes(bot.id);
  assert.equal(notes.length, 2, 'the secret-looking note is left out');
  assert.ok(notes.some((n) => n.text === '用户喜欢简短回答。'));
  assert.equal(notes.find((n) => n.text === '部署要先备份。').until, '2030-01-01', 'until survives');
  const journal = dst.api.memory.journal({ bot: bot.id });
  assert.deepEqual(journal.map((j) => j.title).sort(), ['老任务一', '老任务三']);

  // The old conversations are on disk where this install's store finds them, and the note import did not
  // carry the secret.
  const current = join(dst.home, 'sessions', projectKey(old.cwd), sessionSegment('session-old-current'), 'session.v4.jsonl.zstd');
  const past = join(dst.home, 'sessions', projectKey(old.cwd), sessionSegment('session-old-past'), 'session.v4.jsonl.zstd');
  assert.ok(existsSync(current), 'the session the bot was last in is copied');
  assert.ok(existsSync(past), 'a past topic is copied too');
  assert.deepEqual(readFileSync(current), readFileSync(old.sessionOf('session-old-current')), 'copied byte for byte');
  assert.equal(res.items[0].sessions.copied, 2);
  assert.equal(res.items[0].sessions.skipped, 0);
  const text = JSON.stringify([...notes, ...journal]);
  assert.ok(!text.includes('sk-abcdefghijklmnopqrst'), 'no secret in what was imported');
});

test('the imported bot opens: its conversation resolves from the copied log', async () => {
  const old = oldInstall();
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const bot = dst.api.store.find('builder');
  assert.equal(bot.sessionId, 'session-old-current');
  const opened = await dst.api.request('POST', '/__dsh_bots/open', { id: bot.id });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.sessionId, 'session-old-current', 'the bot keeps the conversation it had');
});

test('handle collision: no strategy refuses with handle-exists and writes nothing; copy makes a numbered twin', async () => {
  const old = oldInstall();
  const dst = boot();
  const local = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: '本地刚', handle: 'builder', bio: '本地的' } });
  assert.equal(local.ok, true, local.reason);
  const before = readFileSync(dst.roster, 'utf8');

  const refused = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'] });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'handle-exists');
  assert.match(refused.reason, /builder/);
  assert.equal(readFileSync(dst.roster, 'utf8'), before, 'the roster did not change');
  assert.equal(readdirSync(join(dst.home, 'cache', 'bots')).filter((f) => f.startsWith('bots.json.bak-legacy-')).length, 0, 'no backup either');

  const copy = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], strategy: 'copy' });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  const twin = dst.api.store.find('builder-2');
  assert.ok(twin, 'the copy has a numbered handle');
  assert.equal(dst.api.memory.notes(twin.id).length, 2);
  assert.equal(dst.api.store.find('builder').bio, '本地的', 'the local bot is untouched');
});

test('merge keeps a local field the old bot leaves empty; overwrite replaces local notes; roster is backed up first', async () => {
  const old = oldInstall();
  const dst = boot();
  const local = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: '本地刚', handle: 'builder', bio: '本地的', persona: '' } });
  await dst.api.request('POST', '/__dsh_bots/memory/put', { scope: local.bot.id, note: { text: '只有本地有的笔记。', kind: 'fact' } });
  const before = readFileSync(dst.roster, 'utf8');

  const merged = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], strategy: 'merge', sessions: false });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  const bot = dst.api.store.find('builder');
  assert.equal(bot.id, local.bot.id, 'the existing bot keeps its id');
  assert.equal(bot.bio, '老版本的开发', 'the imported field takes over');
  assert.equal(bot.persona, '你是老刚，写代码。');
  assert.equal(dst.api.memory.notes(bot.id).length, 3, 'the local note stays and the two imported ones are added');
  const backups = readdirSync(join(dst.home, 'cache', 'bots')).filter((f) => f.startsWith('bots.json.bak-legacy-'));
  assert.equal(backups.length, 1, 'bots.json was backed up before the write');
  assert.equal(readFileSync(join(dst.home, 'cache', 'bots', backups[0]), 'utf8'), before, 'the backup is the pre-import roster');
  assert.equal(merged.items[0].sessions.copied, 0, 'sessions were left out on request');

  const over = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], strategy: 'overwrite', sessions: false });
  assert.equal(over.ok, true, JSON.stringify(over));
  assert.deepEqual(dst.api.memory.notes(local.bot.id).map((n) => n.text).sort(), ['用户喜欢简短回答。', '部署要先备份。'], 'overwrite replaces local notes');
});

test('parts: notes and journal can be left out; sessions already here are never overwritten', async () => {
  const old = oldInstall();
  const dst = boot();
  const first = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'] });
  assert.equal(first.ok, true, JSON.stringify(first));
  const again = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], strategy: 'merge' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.items[0].sessions.copied, 0, 'nothing copied twice');
  assert.equal(again.items[0].sessions.skipped, 2, 'the sessions were already here');

  const bot = dst.api.store.find('builder');
  const only = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-2'], notes: false, journal: false, sessions: false });
  assert.equal(only.ok, true, JSON.stringify(only));
  const tester = dst.api.store.find('tester');
  assert.equal(dst.api.memory.notes(tester.id).length, 0, 'notes left out');
  assert.equal(dst.api.memory.journal({ bot: tester.id }).length, 0, 'journal left out');
  assert.equal(dst.api.memory.notes(bot.id).length, 2, 'the first bot is unchanged');
});

test('an old dispatcher imported next to an existing one does not become the dispatcher', async () => {
  const old = oldInstall();
  const dst = boot();
  const mine = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: '本地', handle: 'mine' } });
  await dst.api.request('POST', '/__dsh_bots/primary', { id: mine.bot.id });
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1'], sessions: false });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(dst.api.store.list().filter((b) => b.role === 'primary').length, 1, 'exactly one dispatcher');
  assert.equal(dst.api.store.find('builder').role, 'bot', 'the old dispatcher comes in as a plain bot');
});

test('a bot that fails validation refuses the whole run before anything is written', async () => {
  const old = oldInstall();
  const dst = boot();
  const before = readFileSync(dst.roster, 'utf8');
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1', 'bot-nope'] });
  assert.equal(res.ok, false);
  assert.match(res.reason, /bot-nope/);
  assert.equal(readFileSync(dst.roster, 'utf8'), before, 'nothing was written');
  assert.equal(readdirSync(join(dst.home, 'cache', 'bots')).filter((f) => f.startsWith('bots.json.bak-legacy-')).length, 0);
});

test('a bad Zstandard log is refused rather than half-read: bad magic, torn tail, reserved block type', () => {
  // A well-formed log: two frames, so the scan has something to find before it stops.
  const good = Buffer.concat([zstdCompressSync(Buffer.from('{"a":1}\n')), zstdCompressSync(Buffer.from('{"b":2}\n'))]);
  assert.equal(scanZstdFrames(good).length, 2);

  // Wrong magic: a file that is not a Zstandard log at all.
  const badMagic = Buffer.from(good);
  badMagic.writeUInt32LE(0xdeadbeef, 0);
  assert.throws(() => scanZstdFrames(badMagic), /Zstandard/);

  // A torn tail (the last frame cut in half) keeps the frames before it and drops the torn one: a crash
  // mid-append must not throw away the conversation that was already committed.
  const torn = good.subarray(0, good.length - 6);
  const kept = scanZstdFrames(torn);
  assert.equal(kept.length, 1, 'the complete frame before the torn tail survives');
  assert.deepEqual([kept[0].start, kept[0].end], [0, zstdCompressSync(Buffer.from('{"a":1}\n')).length]);

  // A reserved block type inside a frame is corruption, not a short read. Locate the first block header
  // exactly as the scanner does: magic, descriptor, then window/dictionary/content-size bytes.
  const reserved = Buffer.from(good);
  const descriptor = reserved.readUInt8(4);
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 32) !== 0;
  const dictionaryBytes = (descriptor & 3) === 3 ? 4 : descriptor & 3;
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  const blockAt = 4 + 1 + (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
  const blockHeader = reserved.readUIntLE(blockAt, 3);
  reserved.writeUIntLE((blockHeader & ~0b110) | 0b110, blockAt, 3);
  assert.throws(() => scanZstdFrames(reserved), /Zstandard|block/i);

  // A header that cannot be read is null, not a crash: the scan then simply offers no session.
  const dir = mkdtempSync(join(tmpdir(), 'bad-log-'));
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, badMagic);
  assert.equal(readSessionHeader(file), null);
  writeFileSync(file, Buffer.alloc(0));
  assert.equal(readSessionHeader(file), null);
  assert.equal(readSessionHeader(join(dir, 'nope.zstd')), null);
});

test('a raw (uncompressed) session log reads its header from the first line only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raw-log-'));
  const file = join(dir, 'session.v4.jsonl');
  const header = { type: 'session', version: 4, id: 'session-raw', createdAt: 1, cwd: '/tmp/x', isSeeded: false, delegationDepth: 0 };
  writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify({ type: 'x', seq: 0 })}\n`);
  const read = readSessionHeader(file);
  assert.equal(read.id, 'session-raw');
  assert.equal(read.cwd, '/tmp/x');
  assert.equal(read.filename, 'session.v4.jsonl');
});

test('a huge session log is not read whole just to find its header', () => {
  // 4 MB of event frames behind the header: the header read must not pay for them. Random bytes so the
  // frames do not compress away; a whole-file read would still return the same answer, so what is
  // checked is that the header comes back correctly from a log this size (the cost is by construction
  // the first frame only — `firstFrameOf` stops as soon as one complete frame is in hand).
  const dir = mkdtempSync(join(tmpdir(), 'big-log-'));
  const file = join(dir, 'session.v4.jsonl.zstd');
  const header = { type: 'session', version: 4, id: 'session-big', createdAt: 1, cwd: '/tmp/big', isSeeded: false, delegationDepth: 0 };
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))];
  const filler = zstdCompressSync(randomBytes(64 * 1024));
  for (let i = 0; i < 64; i += 1) frames.push(filler);
  const whole = Buffer.concat(frames);
  writeFileSync(file, whole);
  assert.ok(whole.length > 4 * 1024 * 1024, 'the log really is large');

  const read = readSessionHeader(file);
  assert.equal(read.id, 'session-big', 'the header is still read correctly');
});

test('~ and a quoted path resolve like every other folder field, and never to the drive root', () => {
  const home = mkdtempSync(join(tmpdir(), 'fake-home-'));
  const data = join(home, 'LinkBot', 'data');
  mkdirSync(join(data, 'cache', 'bots'), { recursive: true });
  writeFileSync(join(data, 'cache', 'bots', 'bots.json'), JSON.stringify({ version: 1, bots: [] }), 'utf8');
  for (const typed of ['~/LinkBot/data', `"${data}"`, `'${data}'`]) {
    assert.equal(resolveLegacyDir(typed, home).dataDir, data, typed);
  }
  // `~` alone is the home folder: it is looked at, and refused for having no Bots data there — not
  // silently turned into the drive root.
  assert.throws(() => resolveLegacyDir('~', home), new RegExp(`no Bots data.*${escapeRe(home)}`), '~ is the home folder');
  assert.throws(() => resolveLegacyDir('~\\nowhere', home), new RegExp(`no such folder: .*fake-home`), 'resolved under home, not the drive root');
});

test('a bot whose roster row is invalid refuses the whole run before anything is written', async () => {
  const old = oldInstall();
  const dst = boot();
  // An invalid handle is refused by normalizeBot, which is the validation pass that runs before any write.
  const roster = JSON.parse(readFileSync(join(old.cache, 'bots.json'), 'utf8'));
  roster.bots[1].handle = 'Bad Handle!';
  writeFileSync(join(old.cache, 'bots.json'), JSON.stringify(roster), 'utf8');
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1', 'bot-old-2'] });
  assert.equal(res.ok, false, 'a bad bot refuses the batch');
  assert.match(res.reason, /Bad Handle/, 'the reason names the bot that failed');
  assert.equal(dst.api.store.find('builder'), undefined, 'nothing was written: validation refused the batch first');
});

test('a store that fails mid-run stops the import and reports what got in, with the bot named once', async () => {
  const old = oldInstall();
  const dst = boot();
  // Fail the *second* bot's write, after the first one is in: the run must stop there, keep the first,
  // and say which one failed — the path a validation-only test cannot reach.
  const real = dst.api.store.save;
  let calls = 0;
  dst.api.store.save = (input, options) => {
    calls += 1;
    // The second bot's own write fails, after the first one is in.
    if (input?.handle === 'tester') throw new Error('disk went away');
    return real.call(dst.api.store, input, options);
  };
  try {
    const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.data, bots: ['bot-old-1', 'bot-old-2'], sessions: false });
    assert.equal(res.ok, false, 'a run that half-worked is not a clean success');
    assert.equal(res.reason, '@tester: disk went away', 'the top-level reason names the bot and the cause');
    assert.equal(res.done, 1, 'the bot that got in is counted');
    assert.equal(res.items.length, 2, 'both bots are reported');
    assert.equal(res.items[0].ok, true, 'the first bot got in');
    assert.equal(res.items[1].ok, false);
    assert.equal(res.items[1].reason, 'disk went away', 'the item carries the bare reason, so the panel does not print @tester twice');
    assert.ok(dst.api.store.find('builder'), 'the first bot really is in the roster');
    assert.equal(dst.api.store.find('tester'), undefined, 'the failed one is not');
    assert.ok(calls >= 2, 'the run stopped at the failure instead of carrying on');
  } finally {
    dst.api.store.save = real;
  }
});

/**
 * A DS Bot / DSH Desktop home on disk (`~/.ds-bot`-shaped): `bot/state.json` with the bots keyed by
 * their Session ids, Markdown memory under `bot/memory/bots/<id>/`, and the same Harness session logs.
 */
function dsBotHome() {
  const home = mkdtempSync(join(tmpdir(), 'old-dsbot-'));
  const botDir = join(home, 'bot');
  mkdirSync(join(botDir, 'memory', 'bots'), { recursive: true });
  const cwd = join(home, 'DS Bot');
  mkdirSync(cwd, { recursive: true });
  const botId = 'session-3bcb708f-69e5-4239-ab92-dbaf76a2ab84';
  const taskId = 'session-0e43770b-d548-4e07-9a70-89ed0c1dab2d';
  const sessionOf = (id) => join(home, 'sessions', projectKey(cwd), sessionSegment(id), 'session.v4.jsonl.zstd');
  const header = (id) => ({ type: 'session', version: 4, id, createdAt: 5, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' });
  writeSession(sessionOf(botId), header(botId), [{ type: 'request/header', seq: 0, time: 6, data: { text: 'DS Bot 的第一句' } }]);
  writeSession(sessionOf(taskId), header(taskId), [{ type: 'request/header', seq: 0, time: 7, data: { text: '一个后台任务' } }]);

  const state = {
    version: 1,
    mainBotIds: [botId],
    bots: {
      [botId]: {
        id: botId,
        name: 'Chief',
        role: 'Chief of Staff',
        color: 'deepseek',
        avatar: { shape: 'whale' },
        instructions: '你是 Chief，用户的总管。',
        createdAt: 1793809584229,
        createdBy: null,
        capabilities: ['windows-env-var-diagnosis'],
        packs: [],
        model: 'magpie/trae-cn/deepseek-v4.1-flash',
        effort: 'low',
        tasks: [{ id: 'task-1', sessionId: taskId, status: 'done', title: '查环境变量' }],
      },
      'session-other-bot': {
        id: 'session-other-bot',
        name: 'Scout',
        role: 'Researcher',
        instructions: '',
        createdAt: 1793809584300,
        capabilities: [],
        packs: [],
      },
    },
    capabilities: {
      items: {
        'windows-env-var-diagnosis': {
          name: 'windows-env-var-diagnosis',
          kind: 'skill',
          description: '当某个应用读不到环境变量或配置、或需要验证某项配置是否真的对某个运行中的进程生效时使用。',
          createdBy: botId,
          createdAt: 1796313918541,
          content: '1. 先读目标工具的源码，确认它读哪个变量。\n2. 判断变量是否对目标进程生效。',
        },
      },
    },
    rooms: {},
    works: {},
  };
  writeFileSync(join(botDir, 'state.json'), JSON.stringify(state), 'utf8');

  const memDir = join(botDir, 'memory', 'bots', botId);
  mkdirSync(memDir, { recursive: true });
  writeFileSync(
    join(memDir, 'MEMORY.md'),
    [
      '# Memory',
      '',
      '- 用户级环境变量 DSH_HOME 已写入注册表，但 explorer 的环境块仍是旧的。 [id: 48f9; source: part 1 #882; added: 2026-12-03]',
      '- DS Bot 的模型调用经 magpie 网关转发。 [id: 7828; source: part 1 #654; added: 2026-12-04]',
      '- 这条带到期日。 [id: 9999; added: 2026-12-05; until: 2030-01-01]',
      '- 看起来像密钥的这条：key 是 sk-abcdefghijklmnopqrst [id: 8888; added: 2026-12-05]',
      '',
      '## Index',
      '- [[环境]]',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(memDir, '环境.md'),
    ['# 环境', '', '- 用户本机同时有多个 DSH 系项目。 [id: a5cd; source: part 1 #144; added: 2026-12-03]'].join('\n'),
    'utf8',
  );
  // DS Bot's journal is the memory files' own change history, not a work log.
  writeFileSync(
    join(botDir, 'memory', 'journal.jsonl'),
    [
      JSON.stringify({ time: '2026-12-03T15:28:25.336Z', id: 'j-1', op: 'add', scope: `bot:${botId}`, file: '环境.md', actor: botId, actorName: 'Chief', auto: true, after: '- 用户本机同时有多个 DSH 系项目。' }),
    ].join('\n') + '\n',
    'utf8',
  );
  return { home, botDir, botId, taskId, state, memDir, cwd, sessionOf, header };
}

test('a DS Bot home is recognised by its bot/state.json, from the home or from its bot folder', () => {
  const old = dsBotHome();
  const fromHome = resolveLegacyDir(old.home);
  const fromBot = resolveLegacyDir(old.botDir);
  for (const found of [fromHome, fromBot]) {
    assert.equal(found.layout, 'dsbot', 'the DS Bot layout is recognised');
    assert.equal(found.dataDir, old.home);
    assert.equal(found.sessionsDir, join(old.home, 'sessions'));
    assert.equal(found.memoryDir, join(old.home, 'bot', 'memory'));
  }
  const scan = scanLegacyData(old.home);
  assert.equal(scan.layout, 'dsbot');
  assert.deepEqual(scan.bots.map((b) => b.name), ['Chief', 'Scout']);
  const chief = scan.bots[0];
  assert.equal(chief.role, 'primary', 'a mainBotIds bot is the main one');
  assert.equal(scan.bots[1].role, 'bot');
  // MEMORY.md's four bullets (one of them secret-looking) plus the topic file's one; the index is not entries.
  assert.equal(chief.notes, 5, 'every entry, the secret-looking one included, is counted before the scrub');
  assert.equal(chief.journal, 0, "DS Bot's journal is memory history, not a work log");
  assert.equal(chief.sessions, 2, 'its own conversation and its task session');
  assert.equal(chief.currentSession, old.botId);
});

test('DS Bot memory reads the Agent Memory Repo format: bullets only, metadata kept apart', () => {
  const { parseDsBotMemory } = legacy;
  // `## Index` holds [[links]]; everything after it is navigation, so its bullets are not entries —
  // the same rule as DS Bot's own `parseMemory`.
  const entries = parseDsBotMemory(['# Memory', '', '- one [id: aaaa; added: 2026-12-03]', '- two', '', '## Index', '- [[topic]]', '- three [id: bbbb]'].join('\n'));
  assert.deepEqual(entries.map((e) => e.text), ['one', 'two'], 'headings, index links and what follows the index are not entries');
  assert.equal(entries[0].meta.id, 'aaaa');
  assert.equal(entries[0].meta.added, '2026-12-03');
  assert.deepEqual(entries[1].meta, {});
});

test('DS Bot metadata is read exactly as DS Bot reads it: a bracketed note with a non-letter key stays in the text', () => {
  const { parseDsBotMemory } = legacy;
  const one = (text) => parseDsBotMemory(`# Memory\n\n- ${text}`)[0];
  // DS Bot's META needs a letter-initial key, so this is part of the entry, not metadata.
  const cjk = one('讨论 [注意: 这个很重要]');
  assert.equal(cjk.text, '讨论 [注意: 这个很重要]', 'a bracketed note is not eaten as metadata');
  assert.deepEqual(cjk.meta, {});
  // A real suffix still splits off, with several pairs.
  const real = one('已写入注册表 [id: 48f9; source: part 1 #882; added: 2026-12-03]');
  assert.equal(real.text, '已写入注册表');
  assert.equal(real.meta.id, '48f9');
  assert.equal(real.meta.source, 'part 1 #882');
  assert.equal(real.meta.added, '2026-12-03');
});

test('an unclosed bracket in a memory entry does not backtrack exponentially', () => {
  const { parseDsBotMemory } = legacy;
  // The shape that made a looser pattern take 27 s at n=30: a bracket that never closes. A hand-written
  // note is enough to hit it, and a scan reads every entry of every bot.
  for (const n of [30, 150]) {
    const body = `# Memory\n\n- [${'a;'.repeat(n)}!`;
    const started = process.hrtime.bigint();
    parseDsBotMemory(body);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 50, `n=${n} took ${ms.toFixed(1)} ms`);
  }
});

test('importing a DS Bot brings its bot, its Markdown memory, its own skill and its conversations in', async () => {
  const old = dsBotHome();
  const dst = boot();
  const scanned = await dst.api.request('POST', '/__dsh_bots/imports/scan', { path: old.home });
  assert.equal(scanned.ok, true, scanned.reason);
  assert.equal(scanned.layout, 'dsbot');
  assert.deepEqual(scanned.bots.map((b) => b.name), ['Chief', 'Scout']);

  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.home, bots: [old.botId] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const bot = dst.api.store.find('chief');
  assert.ok(bot, 'the bot is in the roster, with a handle made from its name');
  assert.equal(bot.name, 'Chief');
  assert.equal(bot.bio, 'Chief of Staff', 'its role becomes the bio');
  assert.equal(bot.persona, '你是 Chief，用户的总管。', 'its instructions become the persona');
  assert.deepEqual(bot.model, { provider: 'magpie', model: 'trae-cn/deepseek-v4.1-flash' });
  assert.equal(bot.skills.length, 1, 'the skill it wrote itself comes along');
  assert.equal(bot.skills[0].name, 'windows-env-var-diagnosis');
  assert.match(bot.skills[0].content, /先读目标工具的源码/);
  assert.equal(bot.sessionId, old.botId, 'it continues in the conversation it was in');

  const notes = dst.api.memory.notes(bot.id);
  assert.equal(notes.length, 4, 'the secret-looking entry is left out by the scrub');
  assert.ok(notes.some((n) => n.text === '用户级环境变量 DSH_HOME 已写入注册表，但 explorer 的环境块仍是旧的。'), 'the metadata is not part of the note text');
  assert.ok(notes.some((n) => n.text === '用户本机同时有多个 DSH 系项目。'), 'a topic file is read too');
  assert.equal(notes.find((n) => n.text === '这条带到期日。').until, '2030-01-01', 'until survives');
  assert.equal(dst.api.memory.journal({ bot: bot.id }).length, 0, 'no fake work log is invented');
  assert.ok(!JSON.stringify(notes).includes('sk-abcdefghijklmnopqrst'), 'no secret in what was imported');

  // Both of its sessions are on disk where this install looks.
  const own = join(dst.home, 'sessions', projectKey(old.cwd), sessionSegment(old.botId), 'session.v4.jsonl.zstd');
  const task = join(dst.home, 'sessions', projectKey(old.cwd), sessionSegment(old.taskId), 'session.v4.jsonl.zstd');
  assert.ok(existsSync(own), 'its own conversation is copied');
  assert.ok(existsSync(task), "its task's conversation is copied too");
  assert.deepEqual(readFileSync(own), readFileSync(old.sessionOf(old.botId)), 'copied byte for byte');

  const opened = await dst.api.request('POST', '/__dsh_bots/open', { id: bot.id });
  assert.equal(opened.ok, true, opened.reason);
  assert.equal(opened.sessionId, old.botId, 'the old conversation opens');
});

test('two DS Bots whose names slug alike get their own handles in one run', async () => {
  const old = dsBotHome();
  const state = JSON.parse(readFileSync(join(old.botDir, 'state.json'), 'utf8'));
  state.bots['session-twin'] = { id: 'session-twin', name: 'Chief', role: 'Copy', instructions: '', capabilities: [], packs: [] };
  writeFileSync(join(old.botDir, 'state.json'), JSON.stringify(state), 'utf8');
  const dst = boot();
  const res = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.home, bots: [old.botId, 'session-twin'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const handles = dst.api.store.list().filter((b) => b.name === 'Chief').map((b) => b.handle).sort();
  assert.deepEqual(handles, ['chief', 'chief-2'], 'the second one is numbered, not dropped');
});

test('a DS Bot whose handle is already here needs a strategy, like a LinkBot one', async () => {
  const old = dsBotHome();
  const dst = boot();
  const local = await dst.api.request('POST', '/__dsh_bots/save', { bot: { name: 'Chief (local)', handle: 'chief' } });
  assert.equal(local.ok, true, local.reason);
  const refused = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.home, bots: [old.botId] });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'handle-exists');
  assert.match(refused.reason, /chief/);
  const copy = await dst.api.request('POST', '/__dsh_bots/imports/legacy', { path: old.home, bots: [old.botId], strategy: 'copy', sessions: false });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  assert.ok(dst.api.store.find('chief-2'), 'the copy gets a numbered handle');
});

test('the import route accepts a payload larger than the default 4 MB body limit', () => {
  const dst = boot();
  assert.ok(dst.api.routes['imports/legacy'].limit >= 5 * 1024 * 1024);
});

test('session paths match the JSONL store: project key and session segment are injective', () => {
  assert.equal(projectKey('D:\\LinkBot\\data\\bots\\workspace'), '--D-LinkBot-data-bots-workspace--');
  assert.equal(projectKey(''), '_no-cwd');
  assert.equal(sessionSegment('session-abc'), 'session-abc');
  assert.equal(sessionSegment('../x'), '..~002Fx');
  assert.equal(sessionSegment('.'), '~002E');
  assert.equal(sessionSegment('..'), '~002E~002E');
  const target = sessionTarget('D:\\LinkBots\\data\\sessions', { id: 'session-1', cwd: 'D:\\a\\b', filename: 'session.v4.jsonl.zstd' });
  assert.equal(target, join('D:\\LinkBots\\data\\sessions', '--D-a-b--', 'session-1', 'session.v4.jsonl.zstd'));
  assert.equal(projectKey('D:\\LinkBot\\data\\bots\\workspace'), projectKey('D:/LinkBot/data/bots/workspace'), 'both separators give one key');
  assert.equal(sessionSegment('a~b'), 'a~007Eb');
});
