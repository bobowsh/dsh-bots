import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { botsUsing, connectedApps, createAppStore, isChannelApp, maskApp, normalizeConnections, unmaskApp, uniqueServerName } from '../lib/app-store.mjs';
import { planAppsMigration } from '../lib/apps-migration.mjs';
import { catalog } from '../lib/apps.mjs';
import { SECRET_MASK } from '../lib/channels.mjs';
import { createStore } from '../lib/store.mjs';

const entries = catalog();
const TG = '123456789:AAHsecret-telegram-token-value_xyz';

test('server names: numbered when taken, at most 32 characters', () => {
  assert.equal(uniqueServerName('github', new Set()), 'github');
  assert.equal(uniqueServerName('github', new Set(['github'])), 'github-2');
  assert.equal(uniqueServerName('github', new Set(['github', 'github-2'])), 'github-3');
  const long = 'a'.repeat(32);
  assert.equal(uniqueServerName(long, new Set([long])).length, 32);
  assert.equal(uniqueServerName('', new Set()), 'app');
});

test('connections: unique app ids, at most 20, from ids or records', () => {
  assert.deepEqual(normalizeConnections(['a', { app: 'b' }, 'a', '', null, { app: 7 }]), [{ app: 'a' }, { app: 'b' }]);
  assert.equal(normalizeConnections(Array.from({ length: 30 }, (_, i) => `x${i}`)).length, 20);
});

test('the team app store: added once, server names unique, kept for this user only, read by another process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-apps-'));
  const apps = createAppStore(dir);
  assert.equal(apps.exists(), false);
  const gh = apps.save({ template: 'github', name: 'GitHub', serverName: 'github', values: { GITHUB_TOKEN: 't1' } });
  assert.match(gh.id, /^app-/);
  assert.equal(gh.enabled, undefined, 'an app of the team has no switch: a bot is connected or not');
  const second = apps.save({ template: 'github', name: 'GitHub', serverName: 'github', values: { GITHUB_TOKEN: 't2' } });
  assert.equal(second.serverName, 'github-2', 'a new app with a taken name gets a number');
  assert.throws(() => apps.save({ id: second.id, serverName: 'github' }), /taken/);
  assert.throws(() => apps.save({ id: 'app-nope', name: 'x' }));
  assert.equal(apps.save({ id: gh.id, values: { GITHUB_TOKEN: 't3' } }).values.GITHUB_TOKEN, 't3');
  assert.equal(apps.exists(), true);
  // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
  if (process.platform !== 'win32') assert.equal(statSync(apps.file).mode & 0o777, 0o600);
  // Another process sees the change.
  const other = createAppStore(dir);
  assert.deepEqual(other.list().map((a) => a.serverName), ['github', 'github-2']);
  assert.equal(other.remove(second.id).id, second.id);
  assert.deepEqual(apps.list().map((a) => a.id), [gh.id]);
  assert.equal(JSON.parse(readFileSync(apps.file, 'utf8')).apps.length, 1);
});

test('a bot uses the apps it is connected to, in its order; a missing app is skipped', () => {
  const apps = [
    { id: 'a1', template: 'github', name: 'GitHub', serverName: 'github', values: {}, config: {} },
    { id: 'a2', template: 'telegram', name: 'Telegram', serverName: 'telegram', values: {}, config: {} },
  ];
  const bot = { id: 'b', connections: [{ app: 'a2' }, { app: 'gone' }, { app: 'a1' }] };
  assert.deepEqual(connectedApps(bot, apps).map((a) => [a.id, a.enabled]), [['a2', true], ['a1', true]]);
  assert.deepEqual(botsUsing('a1', [bot, { id: 'c', connections: [] }]).map((b) => b.id), ['b']);
  assert.equal(isChannelApp(apps[1], entries), true);
  assert.equal(isChannelApp(apps[0], entries), false);
});

test('every key is masked for the page, and a mask sent back keeps the stored key', () => {
  const tg = { id: 'a1', template: 'telegram', values: { token: TG } };
  const tav = { id: 'a2', template: 'tavily', values: { TAVILY_API_KEY: 'tvly-secret-key' } };
  const git = { id: 'a3', template: 'git', values: { repository: '/code/repo' } };
  const custom = { id: 'a4', template: 'mcp-stdio', config: { command: 'npx', args: ['-y', 'x'], env: { API_KEY: 'custom-secret', EMPTY: '' } } };
  const http = { id: 'a5', template: 'mcp-http', config: { url: 'https://x.example/mcp', headers: { Authorization: 'Bearer h-secret' } } };
  const masked = [tg, tav, git, custom, http].map((a) => maskApp(a, entries));
  assert.equal(masked[0].values.token, SECRET_MASK);
  assert.equal(masked[1].values.TAVILY_API_KEY, SECRET_MASK, 'an MCP app key too, not only chat tokens');
  assert.equal(masked[2].values.repository, '/code/repo', 'a path is no secret');
  assert.deepEqual(masked[3].config.env, { API_KEY: SECRET_MASK, EMPTY: '' });
  assert.deepEqual(masked[3].config.args, ['-y', 'x']);
  assert.equal(masked[4].config.headers.Authorization, SECRET_MASK);
  assert.equal(masked[4].config.url, 'https://x.example/mcp');
  const page = JSON.stringify(masked);
  for (const secret of [TG, 'tvly-secret-key', 'custom-secret', 'h-secret']) assert.equal(page.includes(secret), false, secret);
  assert.equal(tg.values.token, TG, 'the stored app is not changed');

  assert.equal(unmaskApp(masked[0], tg).values.token, TG);
  assert.equal(unmaskApp({ ...masked[0], values: { token: 'new:token' } }, tg).values.token, 'new:token');
  assert.equal(unmaskApp(masked[0], undefined).values.token, undefined, 'a mask without a stored key is no key');
  assert.deepEqual(unmaskApp(masked[3], custom).config.env, { API_KEY: 'custom-secret', EMPTY: '' });
  assert.equal(unmaskApp(masked[4], http).config.headers.Authorization, 'Bearer h-secret');
});

// --- moving the apps of 0.22 ------------------------------------------------------------

const app = (id, template, values = {}, extra = {}) => ({ id, template, name: entries.find((e) => e.id === template)?.name.en ?? template, serverName: template, enabled: true, values, ...extra });

test('moving 0.22 apps: the same app on three bots is one app connected to all three', () => {
  const bots = [
    { id: 'b1', name: 'Atlas', apps: [app('x1', 'github', { GITHUB_TOKEN: 'same' })] },
    { id: 'b2', name: 'Forge', apps: [app('x2', 'github', { GITHUB_TOKEN: ' same ' })] },
    { id: 'b3', name: 'Scout', apps: [app('x3', 'github', { GITHUB_TOKEN: 'same', EMPTY: '' })] },
  ];
  const plan = planAppsMigration(bots, entries);
  assert.equal(plan.apps.length, 1);
  assert.deepEqual([plan.apps[0].id, plan.apps[0].serverName, plan.apps[0].name], ['x1', 'github', 'GitHub']);
  assert.deepEqual(plan.connections, { b1: [{ app: 'x1' }], b2: [{ app: 'x1' }], b3: [{ app: 'x1' }] });
  assert.equal(plan.apps[0].enabled, undefined);
});

test('moving 0.22 apps: different keys are apps of their own, named after their bot, with numbered server names', () => {
  const bots = [
    { id: 'b1', name: 'Atlas', apps: [app('x1', 'github', { GITHUB_TOKEN: 'one' })] },
    { id: 'b2', name: 'Forge', apps: [app('x2', 'github', { GITHUB_TOKEN: 'two' }), app('x3', 'exa', { exaApiKey: 'e' })] },
  ];
  const plan = planAppsMigration(bots, entries);
  assert.deepEqual(
    plan.apps.map((a) => [a.id, a.serverName, a.name]),
    [
      ['x1', 'github', 'GitHub · Atlas'],
      ['x2', 'github-2', 'GitHub · Forge'],
      ['x3', 'exa', plan.apps[2].name],
    ],
  );
  assert.equal(plan.apps[2].name.includes('·'), false, 'an app that reads differently keeps its name');
  assert.deepEqual(plan.connections, { b1: [{ app: 'x1' }], b2: [{ app: 'x2' }, { app: 'x3' }] });
  // The same roster planned again gives the same apps (a start that stopped halfway runs it again).
  assert.deepEqual(planAppsMigration(bots, entries), plan);
});

test('moving 0.22 apps: an app that was off is only added; a chat app goes to the first bot that had it on', () => {
  const bots = [
    { id: 'b1', name: 'Atlas', apps: [app('t1', 'telegram', { token: TG }), app('o1', 'tavily', { TAVILY_API_KEY: 'k' }, { enabled: false })] },
    { id: 'b2', name: 'Forge', apps: [app('t2', 'telegram', { token: TG }), app('t3', 'telegram', { token: '987654321:BBother' })] },
  ];
  const plan = planAppsMigration(bots, entries);
  assert.deepEqual(plan.apps.map((a) => a.id), ['t1', 'o1', 't3']);
  assert.deepEqual(plan.connections, { b1: [{ app: 't1' }], b2: [{ app: 't3' }] }, 'the same token is not connected twice; the other keeps its id');
  assert.deepEqual(plan.apps.map((a) => a.serverName), ['telegram', 'tavily', 'telegram-2']);
});

test('moving 0.22 apps: custom servers keep their command; ids already taken are made new', () => {
  const custom = { id: 'dup', template: 'mcp-stdio', name: 'Mine', serverName: 'mine', enabled: true, config: { command: 'npx', args: ['-y', 'mine'], env: { K: 'v' } } };
  const bots = [
    { id: 'b1', name: 'Atlas', apps: [custom] },
    { id: 'b2', name: 'Forge', apps: [{ ...custom, config: { ...custom.config, env: { K: 'w' } } }] },
  ];
  const plan = planAppsMigration(bots, entries);
  assert.equal(plan.apps.length, 2);
  assert.equal(plan.apps[0].id, 'dup');
  assert.notEqual(plan.apps[1].id, 'dup');
  assert.deepEqual(plan.apps[0].config, custom.config);
  assert.deepEqual(plan.connections.b2, [{ app: plan.apps[1].id }]);
});

test('the roster keeps a bot\'s 0.22 apps as they were moved, and its connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-roster-'));
  const store = createStore(dir);
  const bot = store.save({ name: 'Atlas', connections: [{ app: 'a1' }, 'a1', { app: 'a2' }] });
  assert.deepEqual(bot.connections, [{ app: 'a1' }, { app: 'a2' }]);
  assert.deepEqual(bot.apps, [], 'a new bot has no apps of its own');
  // A save that sends apps does not change the old list (it only stays for going back to 0.22).
  const again = store.save({ id: bot.id, apps: [app('x', 'github')] });
  assert.deepEqual(again.apps, []);
  assert.deepEqual(again.connections, bot.connections);
});
