/** Hooks (Bots 0.34, lib/hooks.mjs): the store, what a script's request becomes, and the listener it arrives on. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHookRequests, createHooks, HOOK_LIMITS, hookCard, hookMessage, hookState, MAX_HOOK_BODY, MAX_HOOK_NAME, MAX_HOOKS } from '../lib/hooks.mjs';
import { createMobileGateway } from '../lib/mobile.mjs';
import { createNeeds, MAX_DESCRIPTION } from '../lib/needs.mjs';

const R = '/__dsh_bots';
const folder = () => mkdtempSync(join(tmpdir(), 'bots-hooks-'));

test('a hook is made without a token, and enabling it gives one that is kept only as a hash', () => {
  const dir = folder();
  const hooks = createHooks(dir);
  const made = hooks.create({ name: '  Nightly\n backup ', botId: 'bot-b' });
  assert.match(made.id, /^h[a-z0-9]{8}$/);
  assert.deepEqual([made.name, made.botId, made.projectId, made.autoStart, hookState(made)], ['Nightly backup', 'bot-b', '', false, 'pending']);
  assert.equal(hooks.verify(made.id, ''), undefined);
  assert.equal(hooks.verify(made.id, 'anything'), undefined);

  const { hook, token } = hooks.enable(made.id);
  assert.equal(hookState(hook), 'on');
  assert.ok(token.length >= 43);
  assert.equal(hooks.verify(made.id, token).id, made.id);
  const file = join(dir, 'hooks.json');
  assert.ok(!readFileSync(file, 'utf8').includes(token));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  // Read again after a restart: the same token opens it.
  const again = createHooks(dir);
  assert.equal(again.verify(made.id, token).name, 'Nightly backup');
  // Enabling again makes another token; the first one stops working.
  const second = again.enable(made.id).token;
  assert.notEqual(second, token);
  assert.equal(again.verify(made.id, token), undefined);
  assert.ok(again.verify(made.id, second));
  // Revoked: no token works, also after another restart, until it is enabled again.
  assert.equal(hookState(again.revoke(made.id)), 'off');
  assert.equal(again.verify(made.id, second), undefined);
  assert.equal(createHooks(dir).verify(made.id, second), undefined);
});

test('a hook keeps its token when its settings change, and one hook never answers to another’s token', () => {
  const hooks = createHooks(folder());
  const a = hooks.create({ name: 'A' });
  const b = hooks.create({ name: 'B' });
  const { token } = hooks.enable(a.id);
  hooks.enable(b.id);
  hooks.update(a.id, { name: 'CI', autoStart: true });
  assert.deepEqual([hooks.get(a.id).name, hooks.get(a.id).autoStart], ['CI', true]);
  assert.ok(hooks.verify(a.id, token));
  assert.equal(hooks.verify(b.id, token), undefined);
  assert.throws(() => hooks.update(a.id, { name: ' ' }), /needs a name/);
  assert.throws(() => hooks.update('hnosuch00', { name: 'x' }), /no hook/);
  assert.equal(hooks.remove(a.id), true);
  assert.equal(hooks.verify(a.id, token), undefined);
  assert.equal(hooks.remove(a.id), false);
});

test('a hooks file that is not ours is set aside, and there is a limit to how many hooks there are', () => {
  const dir = folder();
  writeFileSync(join(dir, 'hooks.json'), '{broken');
  const hooks = createHooks(dir, { now: () => 5 });
  assert.deepEqual(hooks.list(), []);
  assert.ok(readdirSync(dir).includes('hooks.json.corrupt-5'));
  for (let i = 0; i < MAX_HOOKS; i += 1) hooks.create({ name: `Hook ${i}` });
  assert.throws(() => hooks.create({ name: 'One more' }), /at most/);
  assert.throws(() => createHooks(folder()).create({ name: '' }), /needs a name/);
});

test('a name that is too long is refused, not cut, and nothing is made or changed (#85)', () => {
  const hooks = createHooks(folder());
  assert.throws(() => hooks.create({ name: 'x'.repeat(MAX_HOOK_NAME + 1) }), /at most 60 characters, and this one has 61/);
  assert.deepEqual(hooks.list(), []);
  // Counted as it is kept: in characters, with the spaces around and between put right.
  const { id } = hooks.create({ name: `  ${'💾'.repeat(MAX_HOOK_NAME - 4)}  \n end ` });
  assert.equal([...hooks.get(id).name].length, MAX_HOOK_NAME);
  assert.throws(() => hooks.update(id, { name: '备'.repeat(MAX_HOOK_NAME + 1), autoStart: true }), /at most 60/);
  assert.deepEqual([hooks.get(id).name.endsWith(' end'), hooks.get(id).autoStart], [true, false]);
});

test('what a script sends becomes a card: its own form, a text alone, and any other JSON whole', () => {
  const card = (value) => hookCard(typeof value === 'string' ? value : JSON.stringify(value), 'CI');
  assert.deepEqual(card({ title: 'Build failed', text: 'main is red', key: 'build-7' }), { title: 'Build failed', description: 'main is red', key: 'build-7' });
  assert.deepEqual(card({ title: 'Build failed', key: 7 }), { title: 'Build failed', description: '', key: '7' });
  // A text alone names the card by its first line.
  assert.deepEqual(card({ text: 'Disk is full\nOnly 2 GB left' }), { title: 'Disk is full', description: 'Only 2 GB left', key: '' });
  // A title the board cuts is still there whole.
  const long = card({ title: 'x'.repeat(200), text: 'more' });
  assert.equal([...long.title].length, 80);
  assert.equal(long.description, `${'x'.repeat(200)}\n\nmore`);
  // Another shape: kept as it was sent, under its own title or the hook's name; its `key` is not ours.
  const raw = '{"event": "deploy", "key": "same-every-time", "log": "``` a fence"}';
  const other = card(raw);
  assert.deepEqual([other.title, other.key], ['CI', '']);
  assert.equal(other.description, `\`\`\`\`json\n${raw}\n\`\`\`\``);
  assert.equal(card({ title: 'Alert', severity: 'high' }).title, 'Alert');
  assert.equal(card([1, 2]).title, 'CI');
  // Files and images are not taken: they are only words of the JSON.
  assert.match(card({ title: 'Look', files: ['/etc/passwd'] }).description, /^```json\n/);
  assert.deepEqual(Object.keys(card({ title: 'Look', files: ['/etc/passwd'] })), ['title', 'description', 'key']);

  const status = (value) => card(value).error?.status;
  assert.equal(status('not json'), 400);
  for (const empty of ['{}', '[]', 'null', '""', '{"title": " "}']) assert.equal(status(empty), 400, empty);
  assert.equal(status({ title: 'x', text: { a: 1 } }), 400);
  assert.equal(status({ title: 'x', key: 'k'.repeat(201) }), 400);
  assert.equal(status({ title: 'x', text: 'y'.repeat(MAX_DESCRIPTION + 1) }), 413);

  assert.deepEqual(hookMessage('{"text": " Fixed by a rerun "}'), { text: 'Fixed by a rerun' });
  for (const bad of ['nope', '{}', '{"text": 1}', 'null']) assert.equal(hookMessage(bad).error.status, 400, bad);
});

/** The request handler over a store, with cards kept in a map; `ask` makes one request. */
function handler({ now = () => 1_000_000 } = {}) {
  const hooks = createHooks(folder(), { now });
  const cards = new Map();
  const requests = createHookRequests({
    hooks,
    now,
    file: async (hook, input) => {
      const had = [...cards.values()].find((c) => c.hook === hook.id && input.key && c.key === input.key);
      if (had) return { card: { id: had.id, status: 'todo' }, duplicate: true };
      const id = `n${String(cards.size).padStart(8, '0')}`;
      cards.set(id, { id, hook: hook.id, ...input });
      return { card: { id, status: 'todo' } };
    },
    card: (hook, id) => (cards.get(id)?.hook === hook.id ? { id, status: 'todo' } : null),
    say: async (hook, id, text) => (cards.get(id)?.hook !== hook.id ? null : text === 'late' ? { refused: 'this card is done: send a new one' } : { id, status: 'todo' }),
  });
  const ask = (method, path, token, body) => requests({ method, path, token, read: async (limit) => ((body ?? '').length > limit ? null : body ?? '') });
  return { hooks, cards, ask };
}

test('a hook takes requests only with its own token while it is on, and says the same to every other', async () => {
  const { hooks, cards, ask } = handler();
  const a = hooks.create({ name: 'A' });
  const b = hooks.create({ name: 'B' });
  const body = '{"title": "Work"}';
  assert.equal((await ask('POST', a.id, 'x', body)).status, 401);
  const ta = hooks.enable(a.id).token;
  const tb = hooks.enable(b.id).token;
  const refused = { status: 401, body: { ok: false, reason: 'unauthorized' } };
  for (const [path, token] of [[a.id, ''], [a.id, tb], ['hnosuch00', ta], ['', ta], [`${a.id}/cards/n1`, tb]]) assert.deepEqual(await ask('POST', path, token, body), refused, path);
  assert.equal(cards.size, 0);

  const made = await ask('POST', a.id, ta, body);
  assert.deepEqual([made.status, made.body.ok, made.body.duplicate], [201, true, undefined]);
  // Its card is its own: the other hook does not find it, by reading or by writing.
  assert.equal((await ask('GET', `${a.id}/cards/${made.body.id}`, ta)).status, 200);
  assert.equal((await ask('GET', `${b.id}/cards/${made.body.id}`, tb)).status, 404);
  assert.equal((await ask('POST', `${b.id}/cards/${made.body.id}`, tb, '{"text": "hi"}')).status, 404);
  assert.equal((await ask('POST', `${a.id}/cards/${made.body.id}`, ta, '{"text": "hi"}')).status, 200);
  assert.deepEqual((await ask('POST', `${a.id}/cards/${made.body.id}`, ta, '{"text": "late"}')).body, { ok: false, reason: 'this card is done: send a new one' });

  assert.equal((await ask('GET', a.id, ta)).status, 405);
  assert.equal((await ask('DELETE', `${a.id}/cards/${made.body.id}`, ta)).status, 405);
  assert.equal((await ask('POST', `${a.id}/state`, ta, body)).status, 404);
  assert.equal((await ask('POST', a.id, ta, 'x'.repeat(MAX_HOOK_BODY + 1))).status, 413);
  hooks.revoke(a.id);
  assert.deepEqual(await ask('POST', a.id, ta, body), refused);
  assert.deepEqual(await ask('GET', `${a.id}/cards/${made.body.id}`, ta), refused);
});

test('a hook is held to its rate, each on its own, and may go on a minute later', async () => {
  let at = 1_000_000;
  const { hooks, ask } = handler({ now: () => at });
  const a = hooks.create({ name: 'A' });
  const b = hooks.create({ name: 'B' });
  const ta = hooks.enable(a.id).token;
  const tb = hooks.enable(b.id).token;
  const send = (h, token) => ask('POST', h.id, token, '{"title": "Work"}');
  for (let i = 0; i < HOOK_LIMITS.write; i += 1) assert.equal((await send(a, ta)).status, 201);
  at += 20_000;
  const over = await send(a, ta);
  assert.deepEqual([over.status, over.headers['retry-after']], [429, '40']);
  assert.equal((await send(b, tb)).status, 201);
  // Reading is counted apart.
  assert.equal((await ask('GET', `${a.id}/cards/n00000000`, ta)).status, 200);
  at += 40_001;
  assert.equal((await send(a, ta)).status, 201);
  assert.equal(hooks.get(a.id).lastUsedAt, at);
});

test('a need remembers the hook that filed it and the script’s key for it, across a restart and a merge', () => {
  const dir = folder();
  const needs = createNeeds(dir);
  const n = needs.create({ title: 'Build failed', origin: { via: 'hook', who: 'CI', hook: 'haaaaaaaa', key: 'build-7' }, todo: true });
  const other = needs.create({ title: 'Fix the build', origin: { via: 'board', who: 'the user' } });
  needs.create({ title: 'No key', origin: { via: 'hook', who: 'CI', hook: 'haaaaaaaa' } });
  const again = createNeeds(dir);
  assert.equal(again.filedBy('haaaaaaaa', { key: 'build-7' }).id, n.id);
  assert.equal(again.filedBy('haaaaaaaa', { id: n.id }).id, n.id);
  assert.equal(again.filedBy('haaaaaaaa', { key: '' }), undefined);
  assert.equal(again.filedBy('hbbbbbbbb', { key: 'build-7' }), undefined);
  assert.equal(again.filedBy('hbbbbbbbb', { id: n.id }), undefined);
  assert.equal(again.filedBy('haaaaaaaa', { id: other.id }), undefined);
  again.merge(n.id, other.id);
  assert.equal(again.filedBy('haaaaaaaa', { key: 'build-7' }).mergedInto, other.id);
});

/** One HTTP request to a listener. */
function call({ port, path, method = 'POST', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: `${R}/${path}`, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the local listener answers a hook with its own token only, and that token opens nothing of the app’s', async (t) => {
  const { hooks, cards } = handler();
  const dir = folder();
  const requests = createHookRequests({ hooks, file: async (hook, input) => (cards.set('n1', { ...input }), { card: { id: 'n1', status: 'todo' } }), card: () => null, say: async () => null });
  const g = createMobileGateway({ dir, defaultPort: 0, hooks: requests, lanAddresses: () => [], tailnetAddresses: () => [], allInterfaceAddresses: () => new Set(), wait: async () => {} });
  const seen = [];
  g.registry.register({ kind: 'exact', path: `${R}/state`, handler: (_req, res) => (seen.push('state'), res.end('{"ok":true}')) });
  await g.start();
  t.after(() => g.stop());
  const port = g.localPort;
  const appToken = JSON.parse(readFileSync(join(dir, 'mobile.json'), 'utf8')).token;
  const hook = hooks.create({ name: 'CI' });
  const { token } = hooks.enable(hook.id);
  const auth = { authorization: `Bearer ${token}` };
  const body = JSON.stringify({ title: 'Work', text: '中文说明' });

  const ok = await call({ port, path: `hooks/${hook.id}`, headers: auth, body });
  assert.deepEqual([ok.status, ok.json], [201, { ok: true, id: 'n1', status: 'todo' }]);
  assert.equal(ok.headers['access-control-allow-origin'], undefined);
  assert.equal(cards.get('n1').description, '中文说明');

  // The hook's token is not the app's, and the app's is not the hook's.
  for (const path of ['state', 'hooks', 'mobile/hello', 'needs/create']) assert.equal((await call({ port, path, method: 'GET', headers: auth })).status, 401, path);
  assert.deepEqual(seen, []);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { authorization: `Bearer ${appToken}` }, body })).status, 401);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, body })).status, 401);
  // Nor does either reach the panel's own hook routes here.
  for (const path of ['hooks/enable', 'hooks/save', 'hooks/revoke']) for (const key of [appToken, token]) assert.equal((await call({ port, path, headers: { authorization: `Bearer ${key}` }, body: `{"id":"${hook.id}"}` })).status, 401, path);
  assert.equal((await call({ port, path: 'hooks', method: 'GET', headers: { authorization: `Bearer ${appToken}` } })).status, 404);

  // A web page cannot use it, whatever it knows.
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { ...auth, origin: 'https://example.com' }, body })).status, 403);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { ...auth, 'sec-fetch-site': 'cross-site' }, body })).status, 403);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { ...auth, host: 'evil.example' }, body })).status, 403);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: auth, body: JSON.stringify({ title: 'x', text: 'y'.repeat(MAX_HOOK_BODY) }) })).status, 413);
});

/** A port nothing listens on just now. */
async function freePort() {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  return port;
}

test('a phone’s listener does not have the hooks', async (t) => {
  const hooks = createHooks(folder());
  const hook = hooks.create({ name: 'CI' });
  const { token } = hooks.enable(hook.id);
  const reached = [];
  // The loopback address stands in for a Tailscale one: a plain HTTP listener of the phone's.
  // This fork's phone gateway pairs over `tailscale` rather than 0.33.0's unified `direct` listener.
  const g = createMobileGateway({ dir: folder(), defaultPort: 0, hooks: async (req) => (reached.push(req.path), { status: 200, body: { ok: true } }), tailnetAddresses: () => ['127.0.0.1'], allInterfaceAddresses: () => new Set(['127.0.0.1']), wait: async () => {} });
  await g.start();
  t.after(() => g.stop());
  const port = await freePort();
  await g.configure({ tailscale: true, local: false, port });
  const pairing = g.pair();
  assert.deepEqual([pairing.address, pairing.port], ['127.0.0.1', port]);
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { authorization: `Bearer ${token}` }, body: '{"title":"x"}' })).status, 401);
  // A paired phone's token finds no such route.
  const phone = await call({ port, path: 'mobile/claim', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: new URL(pairing.link).searchParams.get('c'), name: 'Phone' }) });
  assert.equal(phone.json.ok, true, JSON.stringify(phone.json));
  assert.equal((await call({ port, path: `hooks/${hook.id}`, headers: { authorization: `Bearer ${phone.json.token}` }, body: '{"title":"x"}' })).status, 404);
  assert.deepEqual(reached, []);
});
