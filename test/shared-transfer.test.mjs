import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  applyConnectors,
  applyNotes,
  applyTeamMeta,
  collectConnectors,
  collectProjectNotes,
  collectSharedNotes,
  collectTeamMeta,
  conflictStrategy,
  fixConnections,
} = await import('../lib/shared-transfer.mjs');
const { createMemory } = await import('../lib/memory.mjs');
const { createAppStore } = await import('../lib/app-store.mjs');
const { createSettings } = await import('../lib/settings.mjs');

const tmp = () => mkdtempSync(join(tmpdir(), 'bots-shared-transfer-'));

/** A memory folder with a team note, a squad note and a project note. */
function memoryWith() {
  const memory = createMemory(tmp());
  memory.put('team', { text: 'The user prefers dark mode.', kind: 'preference' });
  memory.put('squad:dev', { text: 'We review each other’s code.', kind: 'procedure' });
  memory.put('pjabcd1234', { text: 'The shop opens in March.', kind: 'fact' });
  return memory;
}

/** An app store with one app the bot is connected to. */
function appsWith() {
  const apps = createAppStore(tmp());
  const app = apps.save({ template: 'github-issues', name: 'GitHub', serverName: 'github', values: { token: 'ghp_secret' } });
  return { apps, app };
}

test('collectConnectors names the apps a bot works through, without their keys', () => {
  const { apps, app } = appsWith();
  const bot = { connections: [{ app: app.id }] };
  const out = collectConnectors(bot, apps.list());
  assert.equal(out.length, 1);
  assert.equal(out[0].template, 'github-issues');
  assert.equal(out[0].serverName, 'github');
  assert.equal(out[0].id, app.id);
  assert.equal(out[0].token, undefined, 'no key travels');
  assert.equal(out[0].values, undefined);
});

test('collectSharedNotes takes the team notes and the notes of the bot’s own squad', () => {
  const memory = memoryWith();
  const out = collectSharedNotes(memory, { team: 'dev', role: 'bot' });
  assert.equal(out.teamNotes.length, 1);
  assert.match(out.teamNotes[0].text, /dark mode/);
  assert.equal(Object.keys(out.squadNotes).length, 1);
  assert.equal(out.squadNotes.dev.length, 1);
  assert.match(out.squadNotes.dev[0].text, /review/);
  // A bot of no team takes the team notes only.
  const alone = collectSharedNotes(memory, { role: 'bot' });
  assert.deepEqual(alone.squadNotes, {});
});

test('collectProjectNotes takes what a project knows', () => {
  const memory = memoryWith();
  const out = collectProjectNotes(memory, [{ id: 'pjabcd1234' }, { id: 'pjother00' }]);
  assert.equal(Object.keys(out).length, 1);
  assert.match(out.pjabcd1234[0].text, /March/);
});

test('collectTeamMeta takes a team of the person’s own, not a built-in one', () => {
  const metas = { mine: { name: 'My team', tagline: 'Ours', color: '#3b82f6', custom: true }, opc: { name: 'Renamed' } };
  const out = collectTeamMeta({ team: 'mine' }, metas, ['opc']);
  assert.equal(out.id, 'mine');
  assert.equal(out.name, 'My team');
  assert.equal(out.tagline, 'Ours');
  // A built-in team is everywhere, but the person's words for it are not: those travel too.
  assert.equal(collectTeamMeta({ team: 'opc' }, metas, ['opc']).name, 'Renamed');
  assert.equal(collectTeamMeta({ team: 'opc' }, {}, ['opc']), null, 'a built-in team with no words of its own travels nothing');
  assert.equal(collectTeamMeta({ team: 'other' }, metas, ['opc']), null, 'a team that is not here has no words');
});

test('applyConnectors reuses a connector that is here and makes one that is not', () => {
  const { apps, app } = appsWith();
  const out = applyConnectors({
    connectors: [
      { id: 'app-old-1', template: 'github-issues', name: 'GitHub', serverName: 'github' },
      { id: 'app-old-2', template: 'slack', name: 'Slack', serverName: 'slack' },
    ],
    apps,
  });
  assert.equal(out.reused, 1, 'the GitHub connector here is used as it is');
  assert.equal(out.added, 1, 'Slack is made here');
  assert.equal(out.ids['app-old-1'], app.id, 'the old id points at the one here');
  const made = apps.list().find((a) => a.serverName === 'slack');
  assert.ok(made);
  assert.deepEqual(made.values, {}, 'a connector comes in without its keys');
  assert.equal(apps.get(app.id).values.token, 'ghp_secret', 'the keys of the one here stay');
});

test('applyConnectors names a connector it cannot make, and does not write it', () => {
  const { apps } = appsWith();
  const broken = {
    list: () => apps.list(),
    save: () => {
      throw new Error('at most 200 apps');
    },
  };
  const out = applyConnectors({ connectors: [{ id: 'a', template: 'slack', name: 'Slack', serverName: 'slack' }], apps: broken });
  assert.equal(out.added, 0);
  assert.equal(out.skipped, 1);
  assert.match(out.conflicts[0], /Slack \(connector\)/);
});

test('fixConnections points the connections at the connectors here and drops the rest', () => {
  assert.deepEqual(fixConnections([{ app: 'app-old' }], { 'app-old': 'app-new' }), [{ app: 'app-new' }]);
  assert.deepEqual(fixConnections([{ app: 'app-old' }], {}), [], 'a connector that did not travel is not named');
  assert.deepEqual(fixConnections([{ app: 'app-local' }], {}, { keepUnknown: true }), [{ app: 'app-local' }], 'the local ones stay');
});

test('applyNotes brings a note list in and leaves a note that is here alone', () => {
  const memory = memoryWith();
  const out = applyNotes({ memory, scope: 'team', rows: [{ id: 'n-new', text: 'The shop is in Shanghai.' }] });
  assert.equal(out.added, 1);
  assert.equal(memory.notes('team').length, 2);
  // The same note again: nothing new, nothing lost.
  const again = applyNotes({ memory, scope: 'team', rows: [{ id: 'n-new', text: 'The shop is in Shanghai.' }] });
  assert.equal(again.added, 0);
  assert.equal(memory.notes('team').length, 2);
});

test('a note that is here is taken over or filled in, as the person chose', () => {
  const memory = memoryWith();
  const rows = [{ id: memory.notes('team')[0].id, text: 'The user prefers light mode.', until: '2030-01-01' }];
  const skipped = applyNotes({ memory, scope: 'team', rows, conflict: 'skip' });
  assert.equal(skipped.skipped, 1);
  assert.match(memory.notes('team')[0].text, /dark mode/, 'the local note is left as it is');
  assert.ok(skipped.conflicts.length, 'and it is named');

  const merged = applyNotes({ memory, scope: 'team', rows, conflict: 'merge' });
  assert.equal(merged.merged, 1);
  assert.match(memory.notes('team')[0].text, /dark mode/, 'the local note stays');
  assert.equal(memory.notes('team')[0].until, '2030-01-01', 'what it lacked is filled in');

  const overwritten = applyNotes({ memory, scope: 'team', rows, conflict: 'overwrite' });
  assert.equal(overwritten.merged, 1);
  assert.match(memory.notes('team')[0].text, /light mode/, 'the package wins');
});

test('applyTeamMeta makes a team of the person’s own again, and keeps one that is here', () => {
  const settings = createSettings(tmp());
  const out = applyTeamMeta({ id: 'mine', name: 'My team', tagline: 'Ours', color: '#3b82f6' }, { settings, templateIds: ['opc'] });
  assert.equal(out.created, true);
  assert.equal(settings.get().teams.mine.name, 'My team');
  assert.equal(settings.get().teams.mine.custom, true);
  // A team that is here already is left as it is.
  const again = applyTeamMeta({ id: 'mine', name: 'Another name' }, { settings, templateIds: ['opc'] });
  assert.equal(again.created, false);
  assert.equal(again.kept, true);
  assert.equal(settings.get().teams.mine.name, 'My team');
});

test('conflictStrategy knows only the three ways a clash is handled', () => {
  assert.equal(conflictStrategy('skip'), 'skip');
  assert.equal(conflictStrategy('overwrite'), 'overwrite');
  assert.equal(conflictStrategy('merge'), 'merge');
  assert.equal(conflictStrategy('whatever'), 'skip');
  assert.equal(conflictStrategy(undefined), 'skip');
});
