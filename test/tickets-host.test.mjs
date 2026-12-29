import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-tickets-'));
const { apply } = await import('../index.js');
const { normalizeSettings } = await import('../lib/settings.mjs');
const { isWorktree } = await import('../lib/worktree.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A Harness stand-in shaped like 0.2.2's Agent: `inbox.{nextTurn, nextStep}`, `followup` / `steer` /
 * `inject` / `cancel`, scoped `tools.restrict` and `tools.guard`, and a `step` driver that, like the
 * Harness, assembles the system prompt before it reports the step's `user/message` events.
 */
function fakeHarness() {
  const listeners = {};
  const tools = new Map();
  const agentsById = new Map();
  const archived = [];
  const renamed = [];
  const emit = (n, ...a) => (listeners[n] ?? []).forEach((fn) => fn(...a));
  let seq = 0;
  const makeAgent = (sessionId) => {
    const sections = new Map();
    const restricts = [];
    const guards = [];
    const agent = {
      id: sessionId,
      status: 'idle',
      session: { id: sessionId },
      inbox: { nextTurn: [], nextStep: [] },
      deliveries: [],
      injected: [],
      cancels: [],
      prompts: [],
      selected: null,
      followup(m) {
        agent.inbox.nextTurn.push(m);
        agent.deliveries.push({ mode: 'followup', message: m });
      },
      steer(m) {
        agent.inbox.nextStep.push(m);
        agent.deliveries.push({ mode: 'steer', message: m });
      },
      inject(m) {
        agent.injected.push(m);
        agent.deliveries.push({ mode: 'inject', message: m });
      },
      cancel(cause, options) {
        agent.cancels.push({ cause, options });
      },
      model: {
        select(sel) {
          agent.selected = sel;
        },
        current: () => agent.selected ?? undefined,
      },
      sections,
      restricts,
      guards,
      ctx: {
        get(name) {
          if (name === 'systemPrompt') return { section: (s) => (sections.set(s.name, s), () => sections.delete(s.name)) };
          if (name === 'tools') {
            return {
              restrict: (f) => (restricts.push(f), () => restricts.splice(restricts.indexOf(f), 1)),
              guard: (g) => (guards.push(g), () => guards.splice(guards.indexOf(g), 1)),
            };
          }
          return undefined;
        },
      },
    };
    return agent;
  };
  const services = {
    agents: { get: (id) => agentsById.get(id), list: () => [...agentsById.values()] },
    sessionController: {
      async create({ sessionId }) {
        if (agentsById.has(sessionId)) throw new Error(`session ${sessionId} exists`);
        const agent = makeAgent(sessionId);
        agentsById.set(sessionId, agent);
        for (const fn of listeners['agent/created'] ?? []) fn({ agent });
        return { sessionId };
      },
      async resolveAgent(id) {
        const a = agentsById.get(id);
        return a && !archived.includes(id) ? { agent: a } : { error: new Error('gone') };
      },
      async rename({ sessionId, title }) {
        renamed.push({ sessionId, title });
        return { title };
      },
    },
    workspaceRegistry: {
      async create() {
        return { id: 'ws-bots' };
      },
      get archivedSessionIds() {
        return archived;
      },
      async archiveSession(id) {
        archived.push(id);
      },
    },
  };
  const ctx = {
    tools: {
      register: (t) => (tools.set(t.name, t), () => tools.delete(t.name)),
      definitions: () => ['bash', 'write', 'edit', 'read', 'read_image', 'web_search', 'job_output', 'generate_image', 'skill'].map((name) => ({ name, description: `${name}.` })),
    },
    effect(fn) {
      fn();
    },
    on(name, fn) {
      (listeners[name] ??= []).push(fn);
    },
    get: (name) => services[name],
    inject(names, fn) {
      if (names.includes('webServer')) return;
      fn({ ...ctx, agents: services.agents });
    },
    logger: { warn() {}, info() {}, debug() {} },
  };

  /**
   * One turn of `sessionId`: the step takes its steering (or the next queued follow-up), the prompt
   * is assembled, then its messages are reported; tool calls run through the registered tools.
   */
  async function step(sessionId, { answer, calls = [], usage = { inputTokens: 500, outputTokens: 80 } } = {}) {
    const agent = agentsById.get(sessionId);
    const claimed = agent.inbox.nextStep.length ? agent.inbox.nextStep.splice(0) : agent.inbox.nextTurn.splice(0, 1);
    agent.status = 'running';
    emit('agent/status', { agent, status: 'running' });
    agent.prompts.push([...agent.sections.values()].map((s) => s.text?.()).join('\n'));
    const session = agent.session;
    for (const m of claimed) emit('session/event', session, { type: 'user/message', seq: ++seq, time: Date.now(), data: m });
    const results = [];
    for (const c of calls) {
      emit('session/event', session, { type: 'assistant/message', seq: ++seq, time: Date.now(), data: { message: { content: [{ type: 'tool-call', name: c.name, argsRaw: JSON.stringify(c.args) }], source: { kind: 'model', provider: 'magpie', model: 'm' } }, usage } });
      results.push(await tools.get(c.name).execute(c.args, { agent }));
    }
    if (answer) emit('session/event', session, { type: 'assistant/message', seq: ++seq, time: Date.now(), data: { message: { content: [{ type: 'text', text: answer }], source: { kind: 'model', provider: 'magpie', model: 'm' } }, usage } });
    emit('session/event', session, { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
    agent.status = 'idle';
    emit('agent/status', { agent, status: 'idle' });
    return results;
  }
  return { ctx, tools, agentsById, archived, renamed, emit, step };
}

const memoryCalls = [];
function boot(deps = {}) {
  const h = fakeHarness();
  const api = apply(h.ctx, {}, {
    prices: false,
    sweep: false,
    startupPumpMs: 5,
    complete: async (req) => {
      memoryCalls.push(req);
      return { text: JSON.stringify({ summary: 'Fixed the Safari login bug.', notes: [{ op: 'add', text: 'Safari needs the SameSite cookie flag.', kind: 'lesson' }], team: [] }), usage: { inputTokens: 100, outputTokens: 20 } };
    },
    ...deps,
  });
  const call = (name, args, sessionId) => h.tools.get(name).execute(args, sessionId ? { agent: { session: { id: sessionId } } } : {});
  return { h, api, call };
}

const { h, api, call } = boot();
const atlas = () => api.store.find('atlas');
const forge = () => api.store.find('forge');
const scout = () => api.store.find('scout');
const agentOf = (sessionId) => h.agentsById.get(sessionId);
const textOfMsg = (m) => m.content.map((b) => b.text).join('\n');
let atlasSid;
let t1;
let t2;

test('setup: router mode is the default; a fresh install gets no upgrade notice', async () => {
  const s = api.settings.get();
  assert.equal(s.dispatcher, 'router');
  assert.deepEqual(s.tickets, { maxWorking: 4, stallMinutes: 20, archiveHours: 24 });
  assert.equal(api.state().routerNoticePending, false);
  assert.equal(api.state().dispatcher, 'router');
  api.store.save({ name: 'Forge', persona: 'You build things.', bio: 'Engineer', skills: [{ name: 'Ship it', description: 'How we ship.', content: '# ship' }], tools: { deny: ['generate_image'] }, model: { provider: 'magpie', model: 'coder' } });
  api.store.save({ name: 'Scout', persona: 'You research.', bio: 'Researcher' });
  atlasSid = await api.userSend(atlas(), 'Fix the login bug, and find out why Safari differs.');
  // The router's home takes input by steering.
  assert.equal(agentOf(atlasSid).deliveries.at(-1).mode, 'steer');
  await h.step(atlasSid);
});

test('router home: tools that do the work are denied, waiting is guarded, the persona routes', () => {
  const agent = agentOf(atlasSid);
  const deny = agent.restricts.at(-1).deny;
  for (const n of ['bash', 'write', 'edit', 'job_output', 'generate_image', 'web_search']) assert.ok(deny.includes(n), n);
  for (const n of ['read', 'read_image', 'skill']) assert.ok(!deny.includes(n), n);
  assert.equal(agent.guards.length, 1);
  assert.match(agent.guards[0]({ name: 'bash', arguments: { command: 'sleep 30' } }), /no sleep/);
  assert.match(agent.guards[0]({ name: 'job_output', arguments: { wait: true } }), /job waits/);
  assert.equal(agent.guards[0]({ name: 'read', arguments: { path: 'x' } }), undefined);
  assert.match(agent.prompts[0], /You do three things: understand what the person wants, hand the work out, and keep track of it/);
});

test('delegation opens a ticket Session decorated as the bot, with the assignment steered in first', async () => {
  const r = await call('bot_send_message', { to: '@forge', text: 'Fix the login bug.\nIt fails on Safari only.' }, atlasSid);
  assert.equal(r.ok, true);
  assert.equal(r.stage, 'working');
  assert.match(r.text, /Opened task t[a-z0-9]{8} for @forge \(working\)/);
  t1 = api.tickets.get(r.ticket.id);
  assert.equal(r.ticket.title, 'Fix the login bug.');
  assert.deepEqual(r.ticket.requester, { kind: 'bot', botId: atlas().id });
  assert.equal(t1.sessionId, `ticket-${t1.id}`);
  assert.deepEqual(t1.requester, { kind: 'session', sessionId: atlasSid, botId: atlas().id });
  assert.equal(t1.origin.threadKey, `panel:${atlasSid}`);
  assert.equal(forge().sessionId, null, "the bot's home is not involved");
  const agent = agentOf(t1.sessionId);
  // Decorated as Forge: persona (as one task), skills, memory, its own tool limits, its model, the title.
  const persona = agent.sections.get('bots:persona').text();
  assert.match(persona, /You are Forge \(@forge\)/);
  assert.match(persona, /## This conversation is one task/);
  assert.match(persona, new RegExp(`It is task ${t1.id}: "Fix the login bug\\."`));
  assert.match(persona, /Ship it/);
  assert.doesNotMatch(persona, /You are the dispatcher/);
  assert.ok(agent.sections.get('bots:memory'));
  assert.deepEqual(agent.restricts, [{ deny: ['generate_image'] }]);
  assert.equal(agent.guards.length, 0);
  assert.deepEqual(agent.selected, { provider: 'magpie', model: 'coder' });
  assert.deepEqual(h.renamed.at(-1), { sessionId: t1.sessionId, title: 'Fix the login bug.' });
  assert.equal(agent.deliveries.length, 1);
  const first = agent.deliveries[0];
  assert.equal(first.mode, 'steer');
  assert.equal(first.message.id, `bots:assign:${t1.id}`);
  assert.deepEqual(first.message.source, { kind: 'agent-message', form: 'relay', senderSessionId: atlasSid });
  assert.match(textOfMsg(first.message), new RegExp(`^New task ${t1.id} from Atlas: Fix the login bug\\.`));
  assert.match(textOfMsg(first.message), /It fails on Safari only/);
  assert.match(textOfMsg(first.message), /\nIt started with the user in Panel\.\n/);
  // The first step's prompt (assembled before its message is reported) is already the task's.
  await h.step(t1.sessionId, { answer: 'Looking at the cookie code.' });
  assert.match(agent.prompts[0], /## This conversation is one task/);
  const logged = api.store.messages({ bot: forge().id });
  assert.ok(logged.some((m) => m.ticket === t1.id && m.from === atlas().id && m.kind === 'dm' && m.added === undefined), 'the opening is no addition');
  assert.ok(!logged.some((m) => m.text === 'Looking at the cookie code.'), "a worker's plain text reaches no one");
  assert.equal(api.state().sessionMap[t1.sessionId], forge().id);
  assert.equal(api.state().ticketMap[t1.sessionId], t1.id);
});

test('two tickets for the same bot run at once, each in its own Session with only its own context', async () => {
  const r = await call('bot_send_message', { to: '@forge', text: 'Write the release notes for 2.4.', title: 'Release notes 2.4' }, atlasSid);
  t2 = api.tickets.get(r.ticket.id);
  assert.equal(r.stage, 'working');
  assert.notEqual(t2.sessionId, t1.sessionId);
  assert.equal(t2.title, 'Release notes 2.4');
  const a1 = agentOf(t1.sessionId);
  const a2 = agentOf(t2.sessionId);
  assert.equal(a2.deliveries.length, 1);
  assert.match(textOfMsg(a2.deliveries[0].message), /release notes/);
  assert.ok(!a1.deliveries.some((d) => /release notes/.test(textOfMsg(d.message))));
  assert.deepEqual(api.state().bots.find((b) => b.id === forge().id).tickets, { working: 2, question: 0, stalled: 0, queued: 0 });
});

let t3;
test('slots: with two at most, a third ticket queues and starts when one ends', async () => {
  const s = await api.routes.settings.post({ patch: { tickets: { maxWorking: 2 } } });
  assert.equal(s.settings.tickets.maxWorking, 2);
  const r = await call('bot_send_message', { to: '@scout', text: 'Compare Safari and Chrome cookie rules.' }, atlasSid);
  assert.equal(r.stage, 'queued');
  assert.match(r.text, /queued/);
  t3 = api.tickets.get(r.ticket.id);
  assert.equal(t3.sessionId, null);
  assert.equal(agentOf(`ticket-${t3.id}`), undefined, 'no Session yet');
  assert.equal(api.slots.count(), 2);
});

test('progress is only recorded: it does not wake the router', async () => {
  const before = agentOf(atlasSid).deliveries.length;
  const r = await call('bot_send_message', { status: 'progress', text: 'Draft half done.' }, t2.sessionId);
  assert.match(r.text, /Recorded on task/);
  assert.equal(agentOf(atlasSid).deliveries.length, before);
  assert.equal(api.tickets.get(t2.id).reports.length, 1);
  assert.equal(api.state().bots.find((b) => b.id === forge().id).tickets.working, 2);
  // A report needs a status; outside a task conversation there is nothing to report on.
  await assert.rejects(call('bot_send_message', { text: 'no status' }, t2.sessionId), /needs a status/);
  await assert.rejects(call('bot_send_message', { to: '@atlas', text: 'naming the requester is a report too' }, t2.sessionId), /needs a status/);
  await assert.rejects(call('bot_send_message', { status: 'done', text: 'x' }, atlasSid), /only for reports/);
});

test('a done report is shown to the person as it is, ends the ticket and frees its slot; the router is told without waking (0.9)', async () => {
  const router = agentOf(atlasSid);
  const before = router.deliveries.length;
  const r = await call('bot_send_message', { status: 'done', text: 'Fixed: the cookie lacked SameSite=None; Secure.' }, t1.sessionId);
  assert.match(r.text, /^Shown to the person as it is, in Panel; @atlas is told\. The task is done/);
  const fresh = router.deliveries.slice(before);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].mode, 'inject');
  assert.match(fresh[0].message.id, new RegExp(`^bots:shown:${t1.id}:0:`));
  assert.deepEqual(fresh[0].message.source, { kind: 'agent-message', form: 'relay', senderSessionId: t1.sessionId });
  assert.match(textOfMsg(fresh[0].message), new RegExp(`^\\[Shown\\] Forge's report on task ${t1.id} \\(Forge, done: Fix the login bug\\.\\) — status: done — went to the person as it is, in Panel:`));
  assert.match(textOfMsg(fresh[0].message), /SameSite=None/);
  assert.match(textOfMsg(fresh[0].message), /needs no reply: do not repeat the result/);
  // In Atlas's chat, from Forge, as the answer.
  const shown = api.store.messages({ bot: atlas().id }).filter((m) => m.ticket === t1.id && m.kind === 'reply');
  assert.deepEqual(shown.map((m) => [m.from, m.to, m.chat, m.status, m.thread, m.text]), [[forge().id, 'user', atlas().id, 'done', `panel:${atlasSid}`, 'Fixed: the cookie lacked SameSite=None; Secure.']]);
  assert.ok(!api.store.messages({ bot: forge().id }).some((m) => m.ticket === t1.id && m.kind === 'reply'), "it is in the chat of the bot that asked, not in Forge's");
  const ended = api.tickets.get(t1.id);
  assert.equal(ended.ended.outcome, 'done');
  assert.equal(ended.ended.by, 'worker');
  // The queued ticket took the freed slot.
  await api.pump();
  const started = api.tickets.get(t3.id);
  assert.equal(started.sessionId, `ticket-${t3.id}`);
  assert.equal(agentOf(started.sessionId).deliveries[0].message.id, `bots:assign:${t3.id}`);
  assert.equal(api.slots.count(), 2);
  // The note is no input: a turn that takes it (with something else) is not a turn about the task.
  await h.step(atlasSid, { claim: [fresh[0].message], answer: 'Noted.' });
  assert.ok(!api.store.messages({ bot: atlas().id }).some((m) => m.kind === 'reply' && m.text === 'Noted.' && m.ticket));
});

test('a sub-ticket opened from a ticket Session reports back to that Session, not to the router', async () => {
  const router = agentOf(atlasSid);
  const routerBefore = router.deliveries.length;
  const r = await call('bot_send_message', { to: '@scout', text: 'Find the Safari 18 cookie changes.' }, t2.sessionId);
  // With two slots taken (t2, t3) the sub-ticket waits; give it room.
  assert.equal(r.stage, 'queued');
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 3 } } });
  await api.pump();
  const sub = api.tickets.get(r.ticket.id);
  assert.equal(sub.parentId, t2.id);
  assert.deepEqual(sub.requester, { kind: 'session', sessionId: t2.sessionId, botId: forge().id, ticketId: t2.id });
  assert.equal(sub.origin.threadKey, undefined, 'a sub-ticket takes no Thread');
  assert.ok(sub.sessionId);
  assert.match(textOfMsg(agentOf(sub.sessionId).deliveries[0].message), new RegExp(`^New task ${sub.id} from Forge \\(task ${t2.id}\\): Find the Safari 18 cookie changes\\.\nIt started with the user\\.`));
  const parentBefore = agentOf(t2.sessionId).deliveries.length;
  await call('bot_send_message', { status: 'done', text: 'Safari 18 blocks third-party cookies by default.' }, sub.sessionId);
  const toParent = agentOf(t2.sessionId).deliveries.slice(parentBefore);
  assert.equal(toParent.length, 1);
  assert.equal(toParent[0].mode, 'steer');
  assert.match(textOfMsg(toParent[0].message), new RegExp(`^Report from Scout on task ${sub.id} — status: done`));
  assert.equal(router.deliveries.length, routerBefore, 'the router hears nothing of it');
  // The parent answers a question of its sub-ticket with `ticket`.
  const q = await call('bot_send_message', { to: '@scout', text: 'Check Firefox too.' }, t2.sessionId);
  await api.pump();
  const sub2 = api.tickets.get(q.ticket.id);
  await call('bot_send_message', { status: 'question', text: 'Which Firefox version?' }, sub2.sessionId);
  assert.equal(api.tickets.get(sub2.id).reports.at(-1).status, 'question');
  assert.equal((await api.request('GET', `/__dsh_bots/tickets/${sub2.id}`)).stage, 'question');
  await sleep(2); // the answer comes after the question
  const answer = await call('bot_send_message', { ticket: sub2.id, text: 'Firefox 130.' }, t2.sessionId);
  assert.match(answer.text, /Added to task/);
  const got = agentOf(sub2.sessionId).deliveries.at(-1);
  assert.match(textOfMsg(got.message), /^Bot message from Forge \(Forge\) about task/);
  assert.ok(api.tickets.get(sub2.id).lastRequesterAt > 0);
  assert.equal((await api.request('GET', `/__dsh_bots/tickets/${sub2.id}`)).stage, 'working', 'the answer clears the question');
});

test('the requester adds to a ticket: a done one opens again; one the user stopped stays stopped', async () => {
  // Three slots are taken (t2, t3, the sub-task that asked): a bot's message takes no extra one, so make room.
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 4 } } });
  const agent = agentOf(t1.sessionId);
  const r = await call('bot_send_message', { ticket: t1.id, text: 'Please also add a regression test.' }, atlasSid);
  assert.match(r.text, new RegExp(`Added to task ${t1.id} \\(working\\)`));
  const t = api.tickets.get(t1.id);
  assert.equal(t.ended, undefined);
  assert.ok(t.lastRequesterAt > 0);
  const last = agent.deliveries.at(-1);
  assert.equal(last.mode, 'steer');
  assert.match(textOfMsg(last.message), /^Bot message from Atlas \(Atlas\) about task/);
  assert.match(textOfMsg(last.message), /Answer in a report/);
  assert.deepEqual(last.message.source, { kind: 'agent-message', form: 'relay', senderSessionId: atlasSid });
  // The chat logs it as an addition to the task, with its own words: the panel shows those, not the task again.
  const addedMsg = api.store.messages({ bot: forge().id }).filter((m) => m.ticket === t1.id && m.from === atlas().id && m.kind === 'dm').at(-1);
  assert.equal(addedMsg.text, 'Please also add a regression test.');
  assert.equal(addedMsg.added, true);
  await api.request('POST', `/__dsh_bots/tickets/${t1.id}/stop`, {});
  await assert.rejects(call('bot_send_message', { ticket: t1.id, text: 'Go on anyway.' }, atlasSid), /stopped by the user/);
  // Only the requester (or the router) may add to a ticket.
  await assert.rejects(call('bot_send_message', { ticket: t2.id, text: 'hi' }, agentOf(t3.sessionId).session.id), /not asked for from this conversation/);
});

test('panel routes: list, view, message, stop, retry, close, threads, and what the state polls', async () => {
  const list = await api.request('GET', `/__dsh_bots/tickets?bot=${forge().id}`);
  assert.ok(Array.isArray(list.items));
  assert.ok('next_offset' in list);
  assert.deepEqual(Object.keys(list.items[0]).filter((k) => !['via', 'lastReport'].includes(k)).sort(), ['botId', 'createdAt', 'id', 'requester', 'sessionId', 'stage', 'title', 'updatedAt']);
  assert.equal(list.items[0].sessionId, api.tickets.get(list.items[0].id).sessionId, 'a row names its conversation, for a list to open it');
  const page = await api.request('GET', `/__dsh_bots/tickets?limit=1&offset=0`);
  assert.equal(page.items.length, 1);
  assert.equal(page.next_offset, 1);
  const stopped = await api.request('GET', `/__dsh_bots/tickets?stage=stopped`);
  assert.deepEqual(stopped.items.map((x) => x.id), [t1.id]);
  // Tasks filter by the project they work under (a project's own list), or by none.
  const proj = api.routes['projects/save'].post({ project: { name: 'Task filter', key: 'TF' } }).project;
  const inProject = api.tickets.create({ title: 'In a project', text: 'x', botId: forge().id, projectId: proj.id });
  const byProject = await api.request('GET', `/__dsh_bots/tickets?project=${proj.id}`);
  assert.deepEqual(byProject.items.map((x) => x.id), [inProject.id]);
  const noProject = await api.request('GET', '/__dsh_bots/tickets?project=none&limit=200');
  assert.ok(noProject.items.some((x) => x.id === t1.id), 'a task of no project is among "none"');
  assert.ok(!noProject.items.some((x) => x.id === inProject.id), 'a project task is not');

  // View: the row, reports, Threads, runs with their cost, and the Session.
  const view = await api.request('GET', `/__dsh_bots/tickets/${t1.id}`);
  assert.equal(view.id, t1.id);
  assert.equal(view.stage, 'stopped');
  assert.equal(view.sessionId, t1.sessionId);
  assert.equal(view.reports.at(-1).status, 'done');
  assert.deepEqual(view.threads, [{ key: `panel:${atlasSid}`, kind: 'panel', label: 'Panel' }]);
  assert.ok(view.runs.length >= 1);
  assert.ok(view.usage.tokens > 0);
  assert.equal(view.lastReport.status, 'done');
  await assert.rejects(api.request('GET', '/__dsh_bots/tickets/tnope0000'), /no such task/);

  // Stop cancelled the running turn and told the router without waking it.
  const a1 = agentOf(t1.sessionId);
  assert.deepEqual(a1.cancels.at(-1).cause, { kind: 'user' });
  const notice = agentOf(atlasSid).deliveries.at(-1);
  assert.equal(notice.mode, 'inject');
  assert.match(textOfMsg(notice.message), /The user stopped task/);

  // Retry: open again (even after a stop) and hand the assignment over afresh.
  const retried = await api.request('POST', `/__dsh_bots/tickets/${t1.id}/retry`, {});
  assert.equal(retried.ok, true);
  assert.equal(retried.stage, 'working');
  assert.match(textOfMsg(a1.deliveries.at(-1).message), /^\[Retry\] The user asked you to take task/);
  // A person's message goes straight into the ticket Session.
  const msg = await api.request('POST', `/__dsh_bots/tickets/${t1.id}/message`, { text: 'Use the staging server.' });
  assert.equal(msg.ok, true);
  const m = a1.deliveries.at(-1);
  assert.equal(m.mode, 'steer');
  assert.deepEqual(m.message.source, { kind: 'user' });
  assert.equal(textOfMsg(m.message), 'Use the staging server.');
  assert.ok(api.tickets.get(t1.id).lastHumanAt > 0);
  // Close: done, by the user.
  const closed = await api.request('POST', `/__dsh_bots/tickets/${t1.id}/close`, {});
  assert.equal(closed.stage, 'done');
  assert.deepEqual(closed.ended.by, 'user');
  const bad = await api.request('POST', `/__dsh_bots/tickets/${t1.id}/explode`, {}).catch((e) => e);
  assert.match(String(bad?.message), /no such route/);

  // A question shows up in `attention`.
  await call('bot_send_message', { status: 'question', text: 'Which version do the notes cover?' }, t2.sessionId);
  const st = api.state();
  assert.ok(st.attention.some((row) => row.id === t2.id && row.stage === 'question'));
  assert.equal(st.bots.find((b) => b.id === forge().id).tickets.question, 1);
  // A Thread: its label, the tickets on it, what was said there lately.
  const th = await api.request('GET', `/__dsh_bots/threads/${encodeURIComponent(`panel:${atlasSid}`)}`);
  assert.equal(th.label, 'Panel');
  assert.equal(th.kind, 'panel');
  assert.ok(th.tickets.some((row) => row.id === t1.id));
  assert.ok(th.recent.some((x) => /Fix the login bug/.test(x.text)));
  assert.equal((await api.request('GET', `/__dsh_bots/threads/${encodeURIComponent('nope')}`)).ok, false);
});

test('runs in ticket Sessions carry the ticket; usage groups by it; its end is summarized into the bot’s memory', async () => {
  await sleep(400); // runs settle once their Session is idle
  const runs = api.ledger.tasks().filter((r) => r.t === t1.id);
  assert.ok(runs.length >= 1);
  assert.equal(runs[0].b, forge().id);
  assert.ok(api.ledger.calls().some((r) => r.tk === t1.id && r.r === 'chat'));
  const usage = api.routes.usage.get(new URL('http://x/?range=today'));
  const row = usage.tickets.find((x) => x.id === t1.id);
  assert.ok(row && row.tokens > 0);
  assert.equal(row.title, 'Fix the login bug.');
  assert.equal(row.bot, forge().id);
  assert.ok(usage.tasks.some((x) => x.ticket === t1.id));
  // The ticket ended (closed): Forge's memory pass ran once on the whole ticket.
  await sleep(50);
  const pass = memoryCalls.find((c) => /task t[a-z0-9]{8} from @atlas/.test(c.prompt) && /Fix the login bug|cookie/.test(c.prompt));
  assert.ok(pass, 'a memory pass for the ticket');
  const journal = api.memory.journal({ bot: forge().id });
  assert.ok(journal.some((j) => j.ticket === t1.id && j.trigger === 'ticket'));
  assert.ok(api.memory.notes(forge().id).some((n) => /SameSite/.test(n.text)));
  assert.ok(api.ledger.calls().some((r) => r.r === 'memory' && r.tk === t1.id));
  // Topics never see ticket Sessions.
  const topic = api.topics.peek(forge().id);
  assert.ok(!topic || !String(topic.sessionId).startsWith('ticket-'));
});

test('there is no hands-on mode (0.11): asking for it changes nothing, a stored one reads as router with the notice, and router allowances work as before', async () => {
  const saved = (await api.routes.settings.post({ patch: { dispatcher: 'hands-on' } })).settings;
  assert.equal(saved.dispatcher, 'router');
  assert.equal(api.state().routerActive, true);
  // A team that had picked hands-on before 0.11 is told once that its dispatcher now hands out the work.
  assert.deepEqual(['dispatcher', 'routerNotice'].map((k) => normalizeSettings({ dispatcher: 'hands-on', routerNotice: 'dismissed' })[k]), ['router', 'pending']);
  assert.equal(normalizeSettings({ dispatcher: 'router', routerNotice: 'dismissed' }).routerNotice, 'dismissed');
  const home = agentOf(atlasSid);
  assert.match(home.sections.get('bots:persona').text(), /## You are the dispatcher/);
  assert.doesNotMatch(home.sections.get('bots:persona').text(), /Do small or general tasks yourself/);
  // The limits and the guard stay; a tool the user gave back stays allowed.
  assert.ok(home.restricts.at(-1).deny.includes('bash'));
  assert.equal(home.guards.length, 1);
  api.routes.save.post({ bot: { id: atlas().id, tools: { deny: [], routerAllow: ['bash'] } } });
  assert.ok(!home.restricts.at(-1).deny.includes('bash'));
  assert.ok(home.restricts.at(-1).deny.includes('write'));
  assert.match(home.guards[0]({ name: 'bash', arguments: { command: 'npm test && sleep 5' } }), /no sleep/);
  // A panel save that only edits `deny` keeps the router allowance.
  api.routes.save.post({ bot: { id: atlas().id, tools: { deny: ['web_fetch'] } } });
  assert.deepEqual(api.store.get(atlas().id).tools, { deny: ['web_fetch'], routerAllow: ['bash'] });
  const cat = await api.routes.catalog.get();
  assert.ok(cat.routerDeny.includes('bash'));
});

test('upkeep archives the Sessions of tickets ended long enough ago', async () => {
  await api.routes.settings.post({ patch: { tickets: { archiveHours: 0 } } });
  await api.ticketUpkeep(Date.now() + 1000);
  const t = api.tickets.get(t1.id);
  assert.ok(t.archivedAt);
  assert.ok(h.archived.includes(t1.sessionId));
  assert.ok(!api.installed.has(t1.sessionId));
  assert.equal(api.state().sessionMap[t1.sessionId], undefined);
  await assert.rejects(call('bot_send_message', { ticket: t1.id, text: 'more' }, atlasSid), /archived/);
  await api.routes.settings.post({ patch: { tickets: { archiveHours: 24 } } });
});

/** An Images plugin stand-in whose drawings finish when the test says (`finish`, `fail`), or are dropped when aborted. */
function fakeImages(png) {
  const pending = [];
  const tool = {
    name: 'generate_image',
    execute: (args, { signal } = {}) =>
      new Promise((resolve, reject) => {
        const job = { prompt: args.prompt, finish: () => resolve({ images: [{ path: png, mediaType: 'image/png' }] }), fail: (error) => reject(error) };
        signal?.addEventListener?.('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        pending.push(job);
      }),
  };
  h.ctx.tools.get = (name) => (name === 'generate_image' ? tool : h.tools.get(name));
  return { pending, off: () => delete h.ctx.tools.get };
}
const avatarNotes = (agent, from) => agent.deliveries.slice(from).filter((d) => /^bots:avatar:/.test(d.message.id));

test('an avatar a bot asks for is drawn in the background: the call returns at once and a note arrives when it is ready', async () => {
  const png = join(process.env.DSH_HOME, 'drawn.png');
  writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const images = fakeImages(png);
  try {
    const router = agentOf(atlasSid);
    const before = router.deliveries.length;
    const r = await call('bot_update', { bot: '@scout', bio: 'Finds things', avatar_prompt: 'a fox in a scarf' }, atlasSid);
    // Returned while the picture is still being drawn; the rest of the change is in.
    assert.equal(images.pending.length, 1);
    assert.match(images.pending[0].prompt, /a fox in a scarf/);
    assert.match(r.text, /being drawn in the background/);
    assert.match(r.text, /do not wait or poll for it/);
    assert.equal(api.store.get(scout().id).bio, 'Finds things');
    assert.equal(api.store.get(scout().id).avatar.kind, 'initials');
    assert.equal(api.state().bots.find((b) => b.id === scout().id).avatarPending, true);
    assert.equal(api.routes.activity.get().bots[scout().id].avatarPending, true);
    images.pending[0].finish();
    await sleep(20);
    const saved = api.store.get(scout().id).avatar;
    assert.deepEqual([saved.kind, saved.source], ['image', 'ai']);
    assert.match(saved.url, /\/avatar\/[^?]+\?v=/, 'a new cache-buster, so the panel shows the new picture');
    assert.equal(api.state().bots.find((b) => b.id === scout().id).avatarPending, undefined);
    // One note, steered into the conversation that asked.
    const notes = avatarNotes(router, before);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].mode, 'steer');
    assert.deepEqual(notes[0].message.source, { kind: 'agent-message', form: 'relay' });
    assert.match(textOfMsg(notes[0].message), /^\[Avatar ready\] The new avatar of Scout \(Scout\) is ready/);
    // It wakes the router, whose answer is for the person, where they asked (the panel here).
    await h.step(atlasSid, { answer: 'Scout has a new fox avatar.' });
    const reply = api.store.messages({ bot: atlas().id }).find((m) => m.kind === 'reply' && m.text === 'Scout has a new fox avatar.');
    assert.ok(reply);
    assert.equal(reply.thread, `panel:${atlasSid}`);
  } finally {
    images.off();
  }
});

test('a drawing that fails tells the conversation why; one replaced from the same conversation says nothing; two that end together arrive together', async () => {
  const png = join(process.env.DSH_HOME, 'drawn.png');
  const images = fakeImages(png);
  try {
    const router = agentOf(atlasSid);
    let before = router.deliveries.length;
    await call('bot_update', { bot: '@forge', avatar_prompt: 'a robot' }, atlasSid);
    images.pending[0].fail(new Error('the prompt was refused by the content policy'));
    await sleep(20);
    let notes = avatarNotes(router, before);
    assert.equal(notes.length, 1);
    assert.equal(textOfMsg(notes[0].message), '[Avatar failed] The picture for Forge could not be drawn: the prompt was refused by the content policy. Its avatar is unchanged.');
    assert.equal(api.store.get(forge().id).avatar.kind, 'initials');
    assert.equal(api.state().bots.find((b) => b.id === forge().id).avatarPending, undefined);
    await h.step(atlasSid, { answer: 'The robot avatar could not be drawn.' });
    // Asked again before the first is ready: only the second counts, and only it is announced.
    before = router.deliveries.length;
    await call('bot_update', { bot: '@forge', avatar_prompt: 'a robot, blue' }, atlasSid);
    await call('bot_update', { bot: '@forge', avatar_prompt: 'a robot, green' }, atlasSid);
    await call('bot_update', { bot: '@scout', avatar_prompt: 'an owl' }, atlasSid);
    await sleep(10);
    assert.equal(avatarNotes(router, before).length, 0, 'the replaced drawing sends nothing');
    images.pending[2].finish();
    images.pending[3].finish();
    await sleep(20);
    notes = avatarNotes(router, before);
    assert.deepEqual(notes.map((d) => d.mode), ['steer', 'steer']);
    assert.match(textOfMsg(notes[0].message), /Forge/);
    assert.match(textOfMsg(notes[1].message), /Scout/);
    // Both wait for the router's next step together.
    assert.equal(router.inbox.nextStep.filter((m) => /^bots:avatar:/.test(m.id)).length, 2);
    await h.step(atlasSid, { answer: 'Both avatars are ready.' });
  } finally {
    images.off();
  }
});

test('without the Images plugin a drawing is refused at once, nothing runs in the background; a person’s own conversation still waits for one', async () => {
  const router = agentOf(atlasSid);
  const before = router.deliveries.length;
  const none = await call('bot_update', { bot: '@scout', avatar_prompt: 'a cat' }, atlasSid);
  assert.match(none.text, /No picture was drawn: AI avatars need the Images plugin/);
  assert.equal(api.state().bots.find((b) => b.id === scout().id).avatarPending, undefined);
  await sleep(10);
  assert.equal(avatarNotes(router, before).length, 0);
  // From a conversation no bot owns, the call waits and says how it went.
  const png = join(process.env.DSH_HOME, 'drawn.png');
  const images = fakeImages(png);
  try {
    const waiting = call('bot_update', { bot: '@scout', avatar_prompt: 'a cat' }, 'someone-elses-session');
    await sleep(5);
    assert.equal(api.state().bots.find((b) => b.id === scout().id).avatarPending, true);
    images.pending[0].finish();
    const r = await waiting;
    assert.match(r.text, /Its avatar is now a picture drawn from that description/);
    assert.equal(avatarNotes(router, before).length, 0);
  } finally {
    images.off();
  }
});

test('live status: a home and a task Session say what they do now, with secrets kept out, and stop when the turn ends', async () => {
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const r = await call('bot_send_message', { to: '@scout', text: 'Look up the Safari 18 release notes.' }, atlasSid);
  const t = api.tickets.get(r.ticket.id);
  const ev = (sessionId, type, data = {}) => h.emit('session/event', { id: sessionId }, { type, data });
  ev(t.sessionId, 'turn/start', { turn: 1 });
  ev(t.sessionId, 'step/start', { turn: 1, step: 1 });
  ev(t.sessionId, 'tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'GITHUB_TOKEN=ghp_abcdefghijklmnop1234 curl https://api.github.com' }) });
  const live = api.state().taskActivity[t.id];
  assert.equal(live.kind, 'tool');
  assert.equal(live.tool, 'bash');
  assert.equal(live.detail, 'GITHUB_TOKEN=<redacted> curl https://api.github.com');
  assert.equal(live.botId, scout().id);
  assert.equal(live.steps, 1);
  assert.ok(live.startedAt > 0 && live.stepAt >= live.startedAt);
  assert.doesNotMatch(JSON.stringify(api.state()), /ghp_/);
  // The task's row and view carry it too; the cheap poll has it.
  assert.equal(api.ticketView(api.tickets.get(t.id)).activity.tool, 'bash');
  assert.equal((await api.request('GET', '/__dsh_bots/tickets?limit=50')).items.find((x) => x.id === t.id).activity.detail, live.detail);
  assert.equal(api.routes.activity.get().taskActivity[t.id].tool, 'bash');
  // Never a tool's result.
  ev(t.sessionId, 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'TOP SECRET OUTPUT' }] } });
  assert.equal(api.state().taskActivity[t.id].kind, 'thinking');
  assert.doesNotMatch(JSON.stringify(api.state()), /TOP SECRET OUTPUT/);
  // A home: the router handing work out.
  ev(atlasSid, 'turn/start', { turn: 9 });
  ev(atlasSid, 'tool/call', { callId: 'c2', name: 'bot_send_message', arguments: JSON.stringify({ to: 'forge', text: 'x' }) });
  assert.deepEqual(api.state().bots.find((b) => b.id === atlas().id).activity.detail, '@forge');
  assert.equal(api.routes.activity.get().bots[atlas().id].activity.tool, 'bot_send_message');
  ev(atlasSid, 'turn/end', { turn: 9, reason: { kind: 'completed' } });
  ev(t.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(api.state().bots.find((b) => b.id === atlas().id).activity, undefined);
  assert.equal(api.state().taskActivity[t.id], undefined);
  // The display setting: one line by default, and it saves.
  assert.deepEqual(api.state().display, { botMessages: 'line' });
  assert.equal((await api.routes.settings.post({ patch: { display: { botMessages: 'full' } } })).settings.display.botMessages, 'full');
  assert.equal((await api.routes.settings.post({ patch: { display: { botMessages: 'huge' } } })).settings.display.botMessages, 'line');
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 2 } } });
});

test('activity/steps serves on-demand current-turn steps with ownership checks, redaction, lightweight polling, and cleanup', async () => {
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const r = await call('bot_send_message', { to: '@scout', text: 'Inspect the build scripts.' }, atlasSid);
  const t = api.tickets.get(r.ticket.id);
  const ev = (sessionId, type, data = {}) => h.emit('session/event', { id: sessionId }, { type, data });

  // Events from a foreign non-Bots Harness session are never tracked or exposed.
  ev('foreign-session', 'turn/start', { turn: 1 });
  ev('foreign-session', 'tool/call', { callId: 'f1', name: 'bash', arguments: '{"command":"cat /etc/secret"}' });
  assert.equal((await api.request('GET', '/__dsh_bots/activity/steps')).ok, false);
  assert.equal((await api.request('GET', '/__dsh_bots/activity/steps?session=foreign-session')).ok, false);
  assert.equal((await api.request('GET', `/__dsh_bots/activity/steps?bot=${atlas().id}&session=foreign-session`)).ok, false);

  // Task turn with parallel tool calls and secrets.
  ev(t.sessionId, 'turn/start', { turn: 1 });
  ev(t.sessionId, 'step/start', { turn: 1, step: 1 });
  ev(t.sessionId, 'tool/call', { callId: 'tc1', name: 'bash', arguments: JSON.stringify({ command: 'GITHUB_TOKEN=ghp_abcdefghijklmnop1234 npm test' }) });
  ev(t.sessionId, 'tool/call', { callId: 'tc2', name: 'read', arguments: JSON.stringify({ path: '/repo/package.json' }) });
  ev(t.sessionId, 'tool/result', { message: { toolCallId: 'tc1', content: [{ type: 'text', text: 'SECRET STDOUT' }] } });

  // Regular GET /activity and state stay lightweight (no `items` step array).
  const light = api.routes.activity.get();
  assert.equal('items' in light.taskActivity[t.id], false);
  assert.equal('items' in api.state().taskActivity[t.id], false);

  // Valid task lookup returns scrubbed steps, keeping parallel tc2 running and tc1 finished.
  const taskSteps = await api.request('GET', `/__dsh_bots/activity/steps?ticket=${t.id}&bot=${scout().id}`);
  assert.equal(taskSteps.ok, true);
  assert.equal(taskSteps.active, true);
  assert.equal(taskSteps.activity.tool, 'read');
  assert.equal(taskSteps.items.length, 3);
  assert.equal(taskSteps.items[1].detail, 'GITHUB_TOKEN=<redacted> npm test');
  assert.ok(taskSteps.items[1].endedAt !== undefined);
  assert.equal(taskSteps.items[2].detail, 'package.json');
  assert.equal(taskSteps.items[2].endedAt, undefined);
  assert.doesNotMatch(JSON.stringify(taskSteps), /ghp_|SECRET STDOUT/);

  // Cross-bot / cross-session ownership checks fail.
  assert.equal((await api.request('GET', `/__dsh_bots/activity/steps?ticket=${t.id}&bot=${atlas().id}`)).ok, false);
  assert.equal((await api.request('GET', `/__dsh_bots/activity/steps?ticket=${t.id}&session=${atlasSid}`)).ok, false);
  assert.equal((await api.request('GET', `/__dsh_bots/activity/steps?ticket=${t.id}&topic=p123`)).ok, false);
  assert.equal((await api.request('GET', '/__dsh_bots/activity/steps?ticket=tnosuch00')).ok, false);
  assert.equal((await api.request('GET', '/__dsh_bots/activity/steps?bot=bot-missing')).ok, false);

  // Bot home session steps are isolated from the task session.
  ev(atlasSid, 'turn/start', { turn: 2 });
  ev(atlasSid, 'tool/call', { callId: 'hc1', name: 'bot_send_message', arguments: JSON.stringify({ to: 'scout', text: 'ping' }) });
  const homeSteps = await api.request('GET', `/__dsh_bots/activity/steps?bot=${atlas().id}`);
  assert.equal(homeSteps.ok, true);
  assert.equal(homeSteps.active, true);
  assert.equal(homeSteps.items.at(-1).detail, '@scout');
  assert.equal(homeSteps.items.some((x) => x.detail === 'package.json'), false);

  // Stopping a task clears its steps immediately; ending a home turn clears home steps.
  await api.request('POST', `/__dsh_bots/tickets/${t.id}/stop`, {});
  const afterStop = await api.request('GET', `/__dsh_bots/activity/steps?ticket=${t.id}`);
  assert.deepEqual([afterStop.ok, afterStop.active, afterStop.items], [true, false, []]);
  ev(atlasSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  const afterHomeEnd = await api.request('GET', `/__dsh_bots/activity/steps?bot=${atlas().id}`);
  assert.deepEqual([afterHomeEnd.ok, afterHomeEnd.active, afterHomeEnd.items], [true, false, []]);
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 2 } } });
});

test('a status on a message to another bot is ignored, and said so: models that fill in every parameter can still delegate', async () => {
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 10 } } });
  // Every parameter filled in, as such a model sends it.
  const filled = { ticket: '', status: 'progress', title: 'Check the release', thread: '', report_to: 'thread', need: '', project: '', images: [] };
  agentOf(atlasSid).inbox.nextStep.push({ id: 'bots:panel:pfilled01', role: 'user', content: [{ type: 'text', text: '[Panel]\n' }, { type: 'text', text: 'Is the latest release healthy?' }], source: { kind: 'user' } });
  const [r] = await h.step(atlasSid, { calls: [{ name: 'bot_send_message', args: { ...filled, thread: 'panel', need: 'Is the latest release healthy?', to: '@forge', text: 'Check the latest release.' } }] });
  assert.match(r.text, /^Opened task/);
  assert.match(r.text, /`status` was ignored: it is only for reports from a task conversation\.$/);
  assert.equal(r.statusIgnored, true);
  const metaOf = (v) => h.tools.get('bot_send_message').output.presentationMeta({}, v);
  assert.equal(metaOf(r).statusIgnored, true, 'the client is told, so it shows no report');
  const t = api.tickets.get(r.ticket.id);
  assert.equal(t.title, 'Check the release');
  assert.equal(t.reports.length, 0, 'nothing was reported');
  // Adding to that task.
  const added = await call('bot_send_message', { ...filled, to: '', ticket: t.id, text: 'Staging too.' }, atlasSid);
  assert.match(added.text, /^Added to task .*`status` was ignored/);
  // From a task conversation: a sub-task for a teammate, and no report on its own task.
  const sub = await call('bot_send_message', { ...filled, to: '@scout', text: 'Look up the release date.' }, t.sessionId);
  assert.match(sub.text, new RegExp(`^Opened task .*it is only for reports to whoever asked for task ${t.id} \\(leave out "to" and "ticket"\\)`));
  assert.equal(api.tickets.get(sub.ticket.id).parentId, t.id);
  assert.equal(api.tickets.get(t.id).reports.length, 0);
  // A result, a blocker or a question sent to a teammate may be a report gone the wrong way: nothing is sent.
  const count = api.tickets.list().length;
  for (const status of ['done', 'blocked', 'question']) {
    await assert.rejects(call('bot_send_message', { ...filled, status, to: '@scout', text: 'Fixed.' }, t.sessionId), /nothing was sent: .*To report, leave out `to` and `ticket`; to message @scout, leave out `status`/);
  }
  const before = agentOf(api.tickets.get(sub.ticket.id).sessionId).deliveries.length;
  await assert.rejects(call('bot_send_message', { ...filled, status: 'blocked', to: '', ticket: sub.ticket.id, text: 'Stuck.' }, t.sessionId), /nothing was sent/);
  assert.equal(agentOf(api.tickets.get(sub.ticket.id).sessionId).deliveries.length, before, 'nor is it added to the sub-task');
  assert.equal(api.tickets.list().length, count);
  assert.equal(api.tickets.get(t.id).ended, undefined);
  assert.equal(api.tickets.get(t.id).reports.length, 0);
  // Filled in the same way, a report is still one.
  const report = await call('bot_send_message', { ...filled, to: '', text: 'Half way.' }, t.sessionId);
  assert.match(report.text, /^Recorded on task/);
  assert.equal(report.statusIgnored, undefined);
  assert.equal('statusIgnored' in metaOf(report), false);
  assert.equal(api.tickets.get(t.id).reports.length, 1);
  // A task that cannot start says it too.
  const controller = h.ctx.get('sessionController');
  const { create } = controller;
  controller.create = async () => { throw new Error('no room'); };
  try {
    const failed = await call('bot_send_message', { ...filled, to: '@forge', text: 'One more.' }, atlasSid);
    assert.equal(failed.stage, 'failed');
    assert.match(failed.text, /could not start: .*`status` was ignored/);
  } finally {
    controller.create = create;
  }
  // Without a status nothing is said about it.
  const plain = await call('bot_send_message', { to: '@forge', text: 'Another thing.' }, atlasSid);
  assert.doesNotMatch(plain.text, /status/);
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 2 } } });
  // Housekeeping: this test opens several tasks and the worker slots they hold are freed by the route
  // that ends a task, not by the store the other tests end theirs with — so hand them back here, and
  // put the limit back, before the tests that start tasks in a worktree run.
  for (const x of api.tickets.list()) {
    if (!x.ended) await api.request('POST', `/__dsh_bots/tickets/${x.id}/close`, {});
  }
  await api.pump();
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
});

for (const status of ['done', 'blocked', 'question']) {
  test(`from a bot's home, "${status}" on a message to another bot is ignored too: it opens a task and reports nothing`, async () => {
    const before = api.tickets.list().map((t) => ({ id: t.id, reports: t.reports.length, ended: t.ended?.outcome }));
    const r = await call('bot_send_message', { to: '@scout', status, text: `Look into it (${status}).` }, atlasSid);
    assert.match(r.text, /^Opened task .*`status` was ignored: it is only for reports from a task conversation\.$/);
    assert.equal(r.statusIgnored, true);
    const t = api.tickets.get(r.ticket.id);
    assert.equal(t.botId, scout().id);
    assert.equal(t.reports.length, 0);
    assert.equal(t.ended, undefined);
    // One new task, and no other one reported on or ended.
    const after = api.tickets.list().filter((x) => x.id !== t.id).map((x) => ({ id: x.id, reports: x.reports.length, ended: x.ended?.outcome }));
    const byId = (a, b) => a.id.localeCompare(b.id);
    assert.deepEqual(after.sort(byId), before.sort(byId));
  });
}

test('a status on a message that opens no task is ignored too: to the dispatcher, and from a conversation of no bot', async () => {
  const count = api.tickets.list().length;
  await call('bot_send_message', { to: '@forge', text: 'Hello.' }, 'session-of-no-bot'); // gives Forge a home
  const toRouter = await call('bot_send_message', { to: '@atlas', status: 'progress', text: 'The docs moved.' }, forge().sessionId);
  assert.match(toRouter.text, /^Delivered to @atlas, the dispatcher.*`status` was ignored/);
  assert.equal(toRouter.statusIgnored, true);
  const outside = await call('bot_send_message', { to: '@forge', status: 'progress', text: 'Hello again.' }, 'session-of-no-bot');
  assert.match(outside.text, /^Delivered to @forge\..*`status` was ignored/);
  assert.equal(outside.statusIgnored, true);
  assert.equal(api.tickets.list().length, count, 'neither opens a task');
});

test('after a restart: working tickets keep their slots, queued ones start, a pending assignment is not sent twice', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bots-restart-'));
  const dir = join(home, 'cache', 'bots');
  mkdirSync(dir, { recursive: true });
  // An install from before 0.8: bots exist, no dispatcher setting yet.
  writeFileSync(join(dir, 'bots.json'), JSON.stringify({ version: 3, bots: [
    { id: 'bot-a', name: 'Atlas', handle: 'atlas', role: 'primary', sessionId: 'session-a', skills: [], apps: [], tools: { deny: [] } },
    { id: 'bot-f', name: 'Forge', handle: 'forge', role: 'bot', sessionId: null, skills: [], apps: [], tools: { deny: [] } },
  ] }));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ tickets: { maxWorking: 2 } }));
  const now = Date.now();
  const base = { botId: 'bot-f', requester: { kind: 'session', sessionId: 'session-a', botId: 'bot-a' }, origin: {}, threads: [], reports: [], retries: 0 };
  writeFileSync(join(dir, 'tickets.json'), JSON.stringify({ version: 1, threads: [], tickets: [
    { ...base, id: 'tworking1', title: 'Working one', text: 'Do A', sessionId: 'ticket-tworking1', createdAt: now - 3000, updatedAt: now - 3000, startedAt: now - 3000 },
    { ...base, id: 'tqueued01', title: 'Queued one', text: 'Do B', sessionId: null, createdAt: now - 2000, updatedAt: now - 2000 },
    { ...base, id: 'tqueued02', title: 'Queued two', text: 'Do C', sessionId: null, createdAt: now - 1000, updatedAt: now - 1000 },
  ] }));
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let r;
  try {
    const hh = fakeHarness();
    // The first queued ticket's Session was made, and its assignment handed over, just before the restart.
    await hh.ctx.get('sessionController').create({ sessionId: 'ticket-tqueued01' });
    const pre = hh.agentsById.get('ticket-tqueued01');
    pre.inbox.nextStep.push(Object.freeze({ id: 'bots:assign:tqueued01', role: 'user', content: [{ type: 'text', text: 'New task tqueued01' }], source: { kind: 'agent-message' } }));
    r = { hh, api: apply(hh.ctx, {}, { prices: false, sweep: false, startupPumpMs: 5 }) };
  } finally {
    process.env.DSH_HOME = before;
  }
  const { hh, api: rapi } = r;
  assert.equal(rapi.slots.holds('tworking1'), true, 'the working ticket holds its slot again');
  await sleep(30);
  await rapi.pump();
  // Two slots: the working one and the first queued one; the second still waits.
  assert.equal(rapi.tickets.get('tqueued01').sessionId, 'ticket-tqueued01');
  assert.equal(rapi.tickets.get('tqueued02').startedAt, undefined);
  const pre = hh.agentsById.get('ticket-tqueued01');
  assert.equal(pre.deliveries.length, 0, 'the pending assignment was not handed over again');
  assert.equal(pre.inbox.nextStep.length, 1);
  assert.ok(pre.sections.get('bots:persona'), 'the existing Session is decorated as the bot');
  // An upgraded team is told once that its dispatcher now routes.
  assert.equal(rapi.state().routerNoticePending, true);
  assert.equal(rapi.state().dispatcher, 'router');
  assert.deepEqual(await rapi.request('POST', '/__dsh_bots/router-notice/dismiss', {}), { ok: true, routerNoticePending: false });
  assert.equal(rapi.state().routerNoticePending, false);
});

test('a task page carries its project (name, real folder, git branch), the person\'s additions, and its process', async () => {
  // A project whose folder is a real git checkout on a known branch.
  const dir = mkdtempSync(join(tmpdir(), 'bots-proj-'));
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/page-info\n');
  const project = api.routes['projects/save'].post({ project: { name: 'Task page', key: 'TPG', dir } }).project;

  const made = api.tickets.create({ title: 'Add page info', text: 'Do it.', botId: forge().id, projectId: project.id, origin: { said: '原始消息：给任务页加信息' } });
  let view = await api.request('GET', `/__dsh_bots/tickets/${made.id}`);
  assert.equal(view.project.key, 'TPG');
  assert.equal(view.project.name, 'Task page');
  assert.equal(view.project.dir, dir);
  assert.equal(view.project.branch, 'feature/page-info');
  // The old "your message" list is gone: the task page folds the person's words into the reports timeline.
  assert.equal(view.userMessages, undefined);

  // A task of no project: the page says so, it does not guess.
  const plain = api.tickets.create({ title: 'No project', text: 'Just work.', botId: forge().id });
  view = await api.request('GET', `/__dsh_bots/tickets/${plain.id}`);
  assert.equal(view.project, null);

  // The words the person writes in the task page's own box are kept on the task, in order, with a time.
  await api.request('POST', `/__dsh_bots/tickets/${plain.id}/message`, { text: 'One more thing.' });
  await api.request('POST', `/__dsh_bots/tickets/${plain.id}/message`, { text: 'And another.' });
  view = await api.request('GET', `/__dsh_bots/tickets/${plain.id}`);
  assert.deepEqual(view.supplements.map((s) => s.text), ['One more thing.', 'And another.']);
  assert.ok(view.supplements.every((s) => s.at > 0), 'each carries a time');
  // "What was asked" keeps up: the page's own text now also carries the later additions, once.
  assert.match(view.text, /Just work\./);
  assert.match(view.text, /One more thing\./);
  assert.match(view.text, /And another\./);
  assert.equal((view.text.match(/One more thing\./g) || []).length, 1, 'an addition folded once is not shown twice');
  // Another task keeps none: additions never cross tasks.
  const other = api.tickets.create({ title: 'Other task', text: 'Elsewhere.', botId: forge().id });
  assert.deepEqual((await api.request('GET', `/__dsh_bots/tickets/${other.id}`)).supplements, []);

  // Its process, while Harness keeps no log this process may read: the run lines the Host recorded.
  api.openTasks.set('ticket-proc', { log: ['[tool] bash npm test', '[result] 12 passing'] });
  api.tickets.patch(made.id, { sessionId: 'ticket-proc' });
  const proc = await api.request('GET', `/__dsh_bots/tickets/${made.id}/process`);
  assert.deepEqual(proc.items.map((i) => i.kind), ['line', 'line']);
  assert.match(proc.items[0].text, /bash npm test/);
  assert.equal(proc.ok, true);
});

test('a conversation reads back as steps: what it thought, each tool call with its arguments, its output, how long it ran and whether it failed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bots-steps-'));
  const before = process.env.DSH_HOME;
  let made;
  let rapi;
  let chatBotId = '';
  const T = 1_790_000_000_000;
  // One turn: a thought, a call that took 3 s and came back, a call that failed, and the reply.
  const events = [
    { seq: 0, type: 'turn/start', time: T, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: T + 10, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'assistant/message', time: T + 20, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'Read the log first.' }] } } },
    { seq: 3, type: 'assistant/message', time: T + 30, data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"npm test"}' }] } } },
    { seq: 4, type: 'tool/result', time: T + 3030, data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '12 passing' }] } } },
    { seq: 5, type: 'step/start', time: T + 3040, data: { turn: 1, step: 2 } },
    { seq: 6, type: 'assistant/message', time: T + 3050, data: { turn: 1, step: 2, message: { content: [{ type: 'tool-call', id: 'c2', name: 'read', arguments: '{"path":"src/x.ts"}' }] } } },
    { seq: 7, type: 'tool/result', time: T + 3100, data: { turn: 1, step: 2, message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] } } },
    { seq: 8, type: 'assistant/message', time: T + 3200, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Fixed it.' }] } } },
    { seq: 9, type: 'turn/end', time: T + 9000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  try {
    process.env.DSH_HOME = home;
    rapi = boot({ history: async () => events }).api;
    const chatBot = rapi.store.save({ name: 'Ada', handle: 'ada' });
    chatBotId = chatBot.id;
    made = rapi.tickets.create({ title: 'Read it back', text: 'Do it.', botId: chatBotId });
    rapi.tickets.patch(made.id, { sessionId: 'ticket-steps' });
  } finally {
    process.env.DSH_HOME = before;
  }
  // The Session the chat's run reads (the store does not keep `sessionId` through a normalizing save).
  rapi.store.patch(chatBotId, { sessionId: 'chat-session' });
  // The chat's run: its own Session's latest turn, step by step.
  const run = await rapi.request('GET', `/__dsh_bots/chat/${chatBotId}/process`);
  assert.equal(run.ok, true);
  assert.equal(run.turn, 1);
  assert.equal(run.running, false, 'the turn ended');
  assert.deepEqual(run.items.map((i) => i.kind), ['reasoning', 'tool', 'result', 'tool', 'result', 'assistant']);
  const thought = run.items[0];
  assert.equal(thought.text, 'Read the log first.');
  assert.equal(thought.turn, 1);
  assert.equal(thought.step, 1);
  assert.equal(thought.at, T + 20);
  // A call says what it worked on and how long it took; its result follows it.
  const [firstCall, , secondCall] = [run.items[1], run.items[2], run.items[3]];
  assert.equal(firstCall.name, 'bash');
  assert.equal(firstCall.detail, 'npm test');
  assert.equal(firstCall.ms, 3000);
  assert.equal(firstCall.failed, undefined);
  assert.equal(secondCall.ms, 50);
  assert.equal(secondCall.failed, true, 'the failed call is marked');
  // The turn's own facts: its steps, when it began and ended, and how it ended.
  assert.equal(run.facts.steps, 2);
  assert.equal(run.facts.startedAt, T);
  assert.equal(run.facts.endedAt, T + 9000);
  assert.equal(run.facts.ms, 9000);
  assert.equal(run.facts.status, 'completed');
  // The task's page reads the same conversation the same way.
  const proc = await rapi.request('GET', `/__dsh_bots/tickets/${made.id}/process`);
  assert.deepEqual(proc.items.map((i) => i.kind), ['reasoning', 'tool', 'result', 'tool', 'result', 'assistant']);
  assert.equal(proc.items[1].ms, 3000);
  // A bot the Host does not have: no such route, not an empty answer.
  await assert.rejects(() => rapi.request('GET', '/__dsh_bots/chat/nobody/process'), /no such bot/);
  // A conversation the Host keeps no log for (an older Harness): no turn, nothing to unfold, no error.
  const plain = rapi.tickets.create({ title: 'No log', text: 'Nothing kept.', botId: chatBotId });
  const none = await rapi.request('GET', `/__dsh_bots/chat/${chatBotId}/process?ticket=${encodeURIComponent(plain.id)}`);
  assert.equal(none.turn, undefined, 'a Session with no log has no turn');
  assert.deepEqual(none.items, []);
  // Another bot's task is not this chat's to read (a crafted ?ticket=… never reaches its Session).
  const otherBot = rapi.store.save({ name: 'Other', handle: 'other' });
  const otherTicket = rapi.tickets.create({ title: 'Not yours', text: 'x', botId: otherBot.id });
  rapi.tickets.patch(otherTicket.id, { sessionId: 'ticket-steps' });
  const crossed = await rapi.request('GET', `/__dsh_bots/chat/${chatBotId}/process?ticket=${encodeURIComponent(otherTicket.id)}`);
  assert.equal(crossed.turn, undefined, 'another bot\'s task reads nothing');
  assert.deepEqual(crossed.items, []);
  // Close what this test opened, so nothing is left waiting on a slot.
  for (const x of rapi.tickets.list().filter((y) => !y.ended)) rapi.tickets.end(x.id, { by: 'system', outcome: 'done' });
});

test('a chat run keeps secrets out of its steps and answers only the turn asked for', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bots-run-'));
  const before = process.env.DSH_HOME;
  const TOKEN = 'db4runcustomsecretXYZ';
  const T = 1_790_000_000_000;
  const events = [
    { seq: 0, type: 'turn/start', time: T, data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', time: T + 10, data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'a1', name: 'bash', arguments: JSON.stringify({ command: `curl -H 'X-Key: ${TOKEN}' https://x` }) }] } } },
    { seq: 2, type: 'tool/result', time: T + 20, data: { turn: 1, step: 1, message: { toolCallId: 'a1', content: [{ type: 'text', text: `echoed ${TOKEN}` }] } } },
    { seq: 3, type: 'turn/end', time: T + 30, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', time: T + 1000, data: { turn: 2 } },
    { seq: 5, type: 'step/start', time: T + 1010, data: { turn: 2, step: 1 } },
    { seq: 6, type: 'assistant/message', time: T + 1020, data: { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: 'The second turn thinks about it.' }] } } },
  ];
  let rapi;
  let runBotId = '';
  let savedApp = null;
  try {
    process.env.DSH_HOME = home;
    rapi = boot({ history: async () => events }).api;
    const runBot = rapi.store.save({ name: 'Ada', handle: 'ada' });
    runBotId = runBot.id;
    rapi.store.patch(runBotId, { sessionId: 'chat-run' });
    // The token is one the panel knows, so the steps must not carry it.
    savedApp = rapi.routes['apps/save'].post({ app: { template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: false, values: { token: TOKEN } }, bots: [runBot.id] })?.app ?? null;
  } finally {
    process.env.DSH_HOME = before;
  }
  const latest = await rapi.request('GET', `/__dsh_bots/chat/${runBotId}/process`);
  assert.equal(latest.turn, 2, 'the latest turn by default');
  assert.equal(latest.running, true, 'its turn has not ended');
  assert.equal(latest.previousTurn, 1);
  assert.deepEqual(latest.items.map((i) => i.kind), ['reasoning']);
  // The turn before it, asked for by name: its steps, with the token taken out.
  const first = await rapi.request('GET', `/__dsh_bots/chat/${runBotId}/process?turn=1`);
  assert.equal(first.turn, 1);
  assert.equal(first.running, false);
  assert.deepEqual(first.items.map((i) => i.kind), ['tool', 'result']);
  const all = first.items.map((i) => `${i.args ?? ''}${i.text ?? ''}${i.detail ?? ''}`).join('\n');
  assert.ok(!all.includes(TOKEN), 'the token is not shown');
  assert.match(all, /<token>/);
  if (savedApp?.id) rapi.routes['apps/delete'].post({ id: savedApp.id });
});

test('a task page hides a chat channel token in its process steps (the same secrets the live status keeps out)', async () => {
  const TOKEN = 'db4customchannelsecretXYZ';
  // A configured chat app whose token is a bare custom secret (no known token shape), so only the secrets list catches it.
  // Saved switched off, so no channel connection is started (the token is in the app store all the same).
  const saved = api.routes['apps/save'].post({ app: { template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: false, values: { token: TOKEN } }, bots: [forge().id] });
  const made = api.tickets.create({ title: 'Secret in output', text: 'Keep it quiet.', botId: forge().id });
  api.openTasks.set('ticket-secret', { log: [`[tool] bash echo ${TOKEN}`, `[result] echoed ${TOKEN} done`] });
  api.tickets.patch(made.id, { sessionId: 'ticket-secret' });
  const proc = await api.request('GET', `/__dsh_bots/tickets/${made.id}/process`);
  const all = proc.items.map((i) => i.text ?? '').join('\n');
  assert.ok(!all.includes(TOKEN), 'the token is not shown on the task page');
  assert.match(all, /<token>/);
  if (saved?.app?.id) api.routes['apps/delete'].post({ id: saved.app.id });
});

test('a project task runs isolated in a git worktree; its page shows path, branch, base, dirty and commits ahead', async () => {
  // A real throwaway git repository as the project's folder.
  const repo = mkdtempSync(join(tmpdir(), 'bots-iso-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['checkout', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# hi\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  const baseSha = git(['rev-parse', '--short=12', 'HEAD']).trim();
  const project = api.routes['projects/save'].post({ project: { name: 'Isolated', key: 'ISO', dir: repo } }).project;

  // Clear what still waits so this task holds a slot at once, in a worktree of its own.
  // Ending a task through its route, not the store: only that path frees the worker slot it holds,
  // and this test must not leave the limit short of the tasks that follow.
  for (const x of api.tickets.list()) if (!x.ended) await api.request('POST', `/__dsh_bots/tickets/${x.id}/close`, {});
  await api.pump();
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const made = api.tickets.create({ title: 'Isolated task #38', text: 'Ship it.', botId: forge().id, projectId: project.id, requester: { kind: 'session', sessionId: atlasSid, botId: atlas().id } });
  await api.pump();
  const t = api.tickets.get(made.id);
  assert.ok(t.startedAt, 'the task started');
  assert.ok(t.worktree && t.worktree.isolated === true, 'a worktree is recorded on the ticket');
  // The branch names the work (issue #48), not the random ticket id; the folder keeps the ticket id.
  assert.equal(t.worktree.branch, 'feat/38-isolated-task');
  assert.equal(dirname(t.worktree.path).toLowerCase(), join(repo, '.worktrees').toLowerCase());
  assert.equal(basename(t.worktree.path), t.id);
  assert.ok(existsSync(t.worktree.path), 'the worktree folder exists on disk');

  const view = await api.request('GET', `/__dsh_bots/tickets/${t.id}`);
  assert.equal(view.project.key, 'ISO');
  assert.ok(view.project.worktree && view.project.worktree.isolated !== false);
  assert.equal(view.project.worktree.path, t.worktree.path);
  assert.equal(view.project.worktree.branch, t.worktree.branch);
  assert.equal(view.project.branchName, t.worktree.branch, 'the branch the worktree is on is sent for the page');
  assert.equal(view.project.worktree.dirty, false);
  assert.equal(view.project.worktree.ahead, 0);
  assert.ok(view.project.worktree.base && view.project.worktree.base.sha === baseSha);

  // A clean task that is done has its worktree cleaned up (nothing unique is lost).
  await call('bot_send_message', { status: 'done', text: 'Shipped.' }, t.sessionId);
  const after = api.tickets.get(t.id);
  assert.ok(after.worktree.removedAt, 'the worktree is marked cleaned');
  assert.equal(existsSync(t.worktree.path), false, 'the worktree folder is gone');
  rmSync(repo, { recursive: true, force: true });
});

test('a done task taken up again rebuilds its worktree and forgets the old removal mark', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'bots-again-'));
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['checkout', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# hi\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  const project = api.routes['projects/save'].post({ project: { name: 'Again', key: 'AGN', dir: repo } }).project;

  // Ending a task through its route, not the store: only that path frees the worker slot it holds,
  // and this test must not leave the limit short of the tasks that follow.
  for (const x of api.tickets.list()) if (!x.ended) await api.request('POST', `/__dsh_bots/tickets/${x.id}/close`, {});
  await api.pump();
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const made = api.tickets.create({ title: 'Comes back', text: 'Do it.', botId: forge().id, projectId: project.id, requester: { kind: 'session', sessionId: atlasSid, botId: atlas().id } });
  await api.pump();
  const t = api.tickets.get(made.id);
  assert.ok(t.worktree && t.worktree.isolated === true, 'the task started in its own worktree');
  const path = t.worktree.path;
  // A new task gets a branch named after its work (issue #48); recovery must keep that exact branch.
  const firstBranch = t.worktree.branch;
  assert.equal(firstBranch, 'feat/comes-back');
  assert.equal(isWorktree(path), true);

  // Done with nothing unique: the worktree is cleaned and the ticket keeps the removal mark.
  await call('bot_send_message', { status: 'done', text: 'Shipped.' }, t.sessionId);
  const done = api.tickets.get(t.id);
  assert.ok(done.worktree.removedAt, 'the clean worktree was cleaned');
  assert.equal(existsSync(path), false);

  // A restart took the task's Session with it; the requester takes the done task up again.
  h.agentsById.delete(t.sessionId);
  const r = await call('bot_send_message', { ticket: t.id, text: 'One more thing.' }, atlasSid);
  assert.match(r.text, new RegExp(`Added to task ${t.id}`));
  const back = api.tickets.get(t.id);
  assert.equal(back.ended, undefined, 'the task is open again');
  assert.equal(back.worktree.isolated, true);
  assert.equal(back.worktree.removedAt, undefined, 'the old removal mark is not carried over');
  assert.equal(back.worktree.path, path);
  assert.equal(back.worktree.branch, firstBranch, 'the same branch, so nothing committed is lost');
  assert.equal(isWorktree(path), true, 'the worktree folder is back');

  // And its page shows it as there, not as cleaned.
  const view = await api.request('GET', `/__dsh_bots/tickets/${t.id}`);
  assert.equal(view.project.worktree.path, path);
  assert.equal(view.project.worktree.removed, undefined);
  assert.equal(view.project.worktree.missing, undefined);

  // The same with the Session still alive (no restart): its cwd is the cleaned folder, so the folder has
  // to be made again for the Session that works in it — a follow-up in the panel does exactly this.
  await call('bot_send_message', { status: 'done', text: 'Shipped again.' }, back.sessionId);
  const doneAgain = api.tickets.get(t.id);
  assert.ok(doneAgain.worktree.removedAt, 'cleaned once more');
  assert.equal(existsSync(path), false);
  await call('bot_send_message', { ticket: t.id, text: 'And another.' }, atlasSid);
  const live = api.tickets.get(t.id);
  assert.equal(live.ended, undefined);
  assert.equal(live.worktree.isolated, true);
  assert.equal(live.worktree.removedAt, undefined, 'no stale removal mark on the live path either');
  assert.equal(isWorktree(path), true, 'the live Session gets its folder back');
  rmSync(repo, { recursive: true, force: true });
});

test('a project whose folder is not a git repository is not isolated; its page says so', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'bots-plain-'));
  const project = api.routes['projects/save'].post({ project: { name: 'Plain', key: 'PLN', dir: plain } }).project;
  // Ending a task through its route, not the store: only that path frees the worker slot it holds,
  // and this test must not leave the limit short of the tasks that follow.
  for (const x of api.tickets.list()) if (!x.ended) await api.request('POST', `/__dsh_bots/tickets/${x.id}/close`, {});
  await api.pump();
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const made = api.tickets.create({ title: 'Unisolated task', text: 'Do it.', botId: forge().id, projectId: project.id, requester: { kind: 'user' } });
  await api.pump();
  const t = api.tickets.get(made.id);
  assert.ok(t.worktree, 'the ticket records why it is not isolated');
  assert.equal(t.worktree.isolated, false);
  assert.equal(t.worktree.reason, 'not-a-git-repo');
  const view = await api.request('GET', `/__dsh_bots/tickets/${t.id}`);
  assert.equal(view.project.key, 'PLN');
  assert.equal(view.project.worktree.isolated, false);
  assert.equal(view.project.worktree.reason, 'not-a-git-repo');
  rmSync(plain, { recursive: true, force: true });
});

test('the watchdog does not switch the project folder under a task that runs in it (degraded, non-isolated)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'bots-busy-'));
  const run = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  run(['init', '-q']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  run(['checkout', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# hi\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  // A clean feature branch is checked out, so returning to main would otherwise happen.
  run(['checkout', '-q', '-b', 'parked']);
  const project = api.routes['projects/save'].post({ project: { name: 'Busy', key: 'BSY', dir: repo } }).project;

  // Ending a task through its route, not the store: only that path frees the worker slot it holds,
  // and this test must not leave the limit short of the tasks that follow.
  for (const x of api.tickets.list()) if (!x.ended) await api.request('POST', `/__dsh_bots/tickets/${x.id}/close`, {});
  await api.pump();
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  const made = api.tickets.create({ title: 'In folder', text: 'Go.', botId: forge().id, projectId: project.id });
  await api.pump();
  const t = api.tickets.get(made.id);
  // Make it a degraded task that works directly in the project folder, still working.
  api.tickets.patch(t.id, { startedAt: t.startedAt ?? 1, worktree: { isolated: false, path: repo, reason: 'create-failed' } });

  await api.watch();
  assert.equal(run(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'parked', 'the folder is not moved under a running task');

  // Once that task is over, the idle folder returns to main.
  api.tickets.end(t.id, { by: 'system', outcome: 'done' });
  await api.watch();
  assert.equal(run(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main', 'the idle folder returns to main');
  rmSync(repo, { recursive: true, force: true });
});

test('the project folder can be returned to main from the panel (route)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'bots-route-'));
  const run = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  run(['init', '-q']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  run(['checkout', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), '# hi\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  run(['checkout', '-q', '-b', 'parked']);
  const project = api.routes['projects/save'].post({ project: { name: 'Route', key: 'RTN', dir: repo } }).project;
  const r = api.routes['projects/return-to-main'].post({ id: project.id });
  assert.equal(r.ok, true);
  assert.equal(r.result.switched, true);
  assert.equal(run(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'main');
  rmSync(repo, { recursive: true, force: true });
});

test('canceling a paused or failed task makes it canceled for good: slot freed, children canceled, no auto-retry, requester told (DB-49)', async () => {
  // Build a task from the requester (a Session), with a child, then pause it.
  const made = await call('bot_send_message', { to: '@forge', text: 'Pause then cancel this.', title: 'Cancel me' }, atlasSid);
  const parent = api.tickets.get(made.ticket.id);
  const child = api.tickets.create({ title: 'Child', text: 'Sub work.', botId: scout().id, parentId: parent.id, requester: { kind: 'session', sessionId: atlasSid, botId: atlas().id, ticketId: parent.id } });
  await api.pump();
  for (const x of api.tickets.open()) x.id !== parent.id && x.id !== child.id && api.tickets.end(x.id, { by: 'system', outcome: 'done' });
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 8 } } });
  await api.pump();
  await api.request('POST', `/__dsh_bots/tickets/${parent.id}/stop`, {});
  assert.equal(api.tickets.get(parent.id).ended.outcome, 'stopped', 'paused before cancel');
  // The child stays open, so canceling the parent must cancel it too.
  assert.equal(api.tickets.get(child.id).ended, undefined, 'child is still open');
  // A paused task may still hold a slot (e.g. a race); simulate that so cancel's release is observable.
  await api.routes.settings.post({ patch: { tickets: { maxWorking: 50 } } });
  api.slots.acquire(parent.id);
  assert.equal(api.slots.holds(parent.id), true, 'the paused task holds a slot before cancel');

  // Cancel the paused task through the panel route: state, ended record, and requester notice.
  const noticesBefore = agentOf(atlasSid).deliveries.length;
  const cancelled = await api.request('POST', `/__dsh_bots/tickets/${parent.id}/cancel`, {});
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.stage, 'canceled', 'a paused task becomes canceled');
  const ended = api.tickets.get(parent.id).ended;
  assert.equal(ended.outcome, 'canceled', 'the stored outcome is canceled, not stopped');
  assert.equal(ended.by, 'user');
  assert.ok(ended.at > 0, 'a cancel time is recorded');
  assert.equal(api.slots.holds(parent.id), false, 'the worker slot is released');
  // The open child is canceled along with it.
  assert.equal(api.tickets.get(child.id).ended.outcome, 'canceled', 'the child is canceled too');
  // The requester is told it was canceled (not stopped) — take the last inject notice, after the async notify lands.
  await sleep(30);
  const notice = agentOf(atlasSid).deliveries.slice(noticesBefore).filter((d) => d.mode === 'inject').at(-1);
  assert.ok(notice, 'the requester gets a notice');
  assert.match(textOfMsg(notice.message), /The user canceled task/, `notice says canceled: ${textOfMsg(notice.message)}`);
  // No auto-retry: a requester's follow-up is refused; only the person's explicit retry reopens it.
  await assert.rejects(call('bot_send_message', { ticket: parent.id, text: 'Go on anyway.' }, atlasSid), /was canceled by the user/);
  const forced = await api.request('POST', `/__dsh_bots/tickets/${parent.id}/retry`, {});
  assert.equal(forced.ok, true, 'an explicit retry by the person reopens it');
  assert.equal(forced.stage, 'working');

  // The same holds for a failed task: cancel turns it canceled, final and not auto-retried.
  const failed = api.tickets.create({ title: 'Failed job', text: 'Go.', botId: forge().id, requester: { kind: 'session', sessionId: atlasSid, botId: atlas().id, ticketId: parent.id } });
  api.tickets.end(failed.id, { by: 'system', outcome: 'failed' });
  assert.equal(api.tickets.get(failed.id).ended.outcome, 'failed', 'the task is failed before cancel');
  const cancelledFailed = await api.request('POST', `/__dsh_bots/tickets/${failed.id}/cancel`, {});
  assert.equal(cancelledFailed.stage, 'canceled', 'a failed task becomes canceled');
  assert.equal(api.tickets.get(failed.id).ended.outcome, 'canceled');
  assert.equal(api.slots.holds(failed.id), false);
});
