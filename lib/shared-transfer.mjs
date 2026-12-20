/**
 * What a bot shares with the team, and what travels with it (issue #149): the connectors it works
 * through, the notes every bot reads, the conventions of its own squad, and the name of a team of
 * the person's own.
 *
 * The board it worked with travels in lib/board-transfer.mjs; this is the rest of a working
 * environment:
 *
 * - **Connectors**: what a bot is connected to. The keys never travel (the package is a file that
 *   may be mailed around), so a connector comes in as a shell of its own: the person fills in its
 *   keys here. A connector that is here already is used as it is, so importing a bot does not make
 *   a second copy of the same GitHub app.
 * - **Team notes**: what every bot should know about the user, the business and the setup. They are
 *   shared, so they come in as a list and a note that is here already is left alone.
 * - **Squad notes**: the conventions of the bot's own team (its squad), kept under the team's id.
 * - **Project notes**: what a project knows, kept under the project's id; they travel with the
 *   project itself.
 * - **The team of the person's own**: a name, a line about it and a colour. A template team (one of
 *   the built-in ones) exists on every install, so only a team of the person's own travels; it is
 *   made again here, so the imported bot keeps its place in it.
 *
 * @module @kadaliao/dsh-bots/lib/shared-transfer
 */

import { normalizeConnections } from './store.mjs';
import { squadOf, squadScope } from './memory.mjs';

/** How a row that is already here is handled: left alone, taken over, or filled in. */
export const CONFLICT_STRATEGIES = ['skip', 'overwrite', 'merge'];
/** A conflict strategy the caller may choose; anything else is `skip`. */
export const conflictStrategy = (value) => (CONFLICT_STRATEGIES.includes(value) ? value : 'skip');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The connectors one bot works through, as they travel: which app it is, what it is called and
 * under which server name, but never its keys or its settings.
 * @param {{connections?: object[]}} bot
 * @param {object[]} apps - the team's apps (`apps.json`).
 * @returns {{id: string, template: string, name: string, serverName: string}[]}
 */
export function collectConnectors(bot, apps) {
  const byId = new Map((apps ?? []).map((a) => [a.id, a]));
  const out = [];
  for (const c of normalizeConnections(bot?.connections)) {
    const app = byId.get(c.app);
    if (!app) continue;
    out.push({ id: app.id, template: app.template, name: app.name, serverName: app.serverName });
  }
  return out;
}

/**
 * The notes that travel with the bot: the ones every bot reads, and the ones its own squad reads.
 * @param {{notes: (scope: string) => object[]}} memory
 * @param {{team?: string, role?: string}} bot
 * @returns {{teamNotes: object[], squadNotes: Record<string, object[]>}}
 */
export function collectSharedNotes(memory, bot) {
  const squad = squadOf(bot);
  return {
    teamNotes: memory.notes('team'),
    squadNotes: squad ? { [squad]: memory.notes(squadScope(squad)) } : {},
  };
}

/**
 * The notes of the projects that travel: what a project knows is kept under the project's id, so
 * it comes in with the project and not on its own.
 * @param {{notes: (scope: string) => object[]}} memory
 * @param {object[]} projects
 * @returns {Record<string, object[]>}
 */
export function collectProjectNotes(memory, projects) {
  const out = {};
  for (const p of projects ?? []) {
    if (!p?.id) continue;
    const notes = memory.notes(p.id);
    if (notes.length) out[p.id] = notes;
  }
  return out;
}

/**
 * The person's own words for the team the bot is in: its name, its line and its colour. A built-in
 * team travels only when the person renamed it or wrote a line for it — its id exists on every
 * install, its words do not.
 * @param {{team?: string, role?: string}} bot
 * @param {Record<string, object>} metas - the teams here (`settings.teams`).
 * @param {string[]} templateIds - the ids of the built-in teams.
 * @returns {{id: string, name: string, tagline: string, color: string}|null}
 */
export function collectTeamMeta(bot, metas, templateIds = []) {
  const id = String(bot?.team ?? '');
  if (!id) return null;
  const meta = metas?.[id];
  if (!meta) return null;
  const named = Boolean(meta.name || meta.tagline || meta.color);
  if (!named && templateIds.includes(id)) return null;
  return { id, name: String(meta.name ?? id), tagline: String(meta.tagline ?? ''), color: String(meta.color ?? '') };
}

/**
 * Put a package's connectors in. A connector that is here already (the same app under the same
 * server name) is used as it is: its keys stay, and the bot is pointed at it. One that is not
 * becomes a new connector of its own, without keys — the person fills them in.
 *
 * @param {{connectors: object[], apps: {list: Function, save: Function}}} input
 * @returns {{added: number, reused: number, skipped: number, conflicts: string[], ids: Record<string, string>}}
 */
export function applyConnectors({ connectors, apps }) {
  const out = { added: 0, reused: 0, skipped: 0, conflicts: [], ids: {} };
  const here = apps.list();
  for (const raw of Array.isArray(connectors) ? connectors : []) {
    const template = String(raw?.template ?? '').slice(0, 40);
    const serverName = String(raw?.serverName ?? '').slice(0, 32);
    const name = String(raw?.name ?? serverName).slice(0, 80);
    if (!template || !serverName) {
      out.skipped += 1;
      continue;
    }
    const same = here.find((a) => a.template === template && a.serverName === serverName);
    if (same) {
      // It is here already: it is used as it is, keys and all.
      out.reused += 1;
      if (raw?.id) out.ids[raw.id] = same.id;
      continue;
    }
    try {
      const app = apps.save({ template, name: name || serverName, serverName, values: {} });
      here.push(app);
      out.added += 1;
      if (raw?.id) out.ids[raw.id] = app.id;
    } catch (error) {
      out.skipped += 1;
      out.conflicts.push(`${name || serverName} (connector): ${error?.message ?? error}`);
    }
  }
  return out;
}

/**
 * The bot's connections after the import: the ones that point at a connector here. A package names
 * the connectors of the install it came from, so their ids mean nothing here unless the connectors
 * came along and were pointed at the ones here.
 * @param {object[]} connections - the connections as they are (of the package or of the local bot).
 * @param {Record<string, string>} ids - the connector ids of the other install → the ones here.
 * @param {{keepUnknown?: boolean}} [options] - `keepUnknown`: keep the ids that are not in `ids`
 *   (the local bot's own connections, which point at the connectors of this install).
 * @returns {{app: string}[]}
 */
export function fixConnections(connections, ids = {}, { keepUnknown = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const c of normalizeConnections(connections)) {
    const app = ids[c.app] ?? (keepUnknown ? c.app : '');
    if (!app || seen.has(app)) continue;
    seen.add(app);
    out.push({ app });
  }
  return out;
}

/**
 * Put a note list in: the team's, a squad's or a project's. A note that is here already is left
 * alone (`skip`), replaced (`overwrite`) or filled in (`merge`) — see lib/memory.mjs `adopt`.
 * @param {{memory: object, scope: string, rows: object[], conflict?: string}} input
 * @returns {{added: number, skipped: number, merged: number, conflicts: string[]}}
 */
export function applyNotes({ memory, scope, rows, conflict = 'skip' }) {
  if (!Array.isArray(rows) || !rows.length) return { added: 0, skipped: 0, merged: 0, conflicts: [] };
  return memory.adopt(scope, rows, { conflict });
}

/**
 * Put the person's words for a team in, so the imported bot keeps its place in it. A team that is
 * here already keeps its own words. A built-in team exists on every install, so only its words are
 * written; a team of the person's own is made here (issue #149).
 * @param {{id: string, name?: string, tagline?: string, color?: string}|null} meta
 * @param {{settings: {get: Function, save: Function}, templateIds?: string[]}} input
 * @returns {{created: boolean, kept: boolean, reason?: string}}
 */
export function applyTeamMeta(meta, { settings, templateIds = [] }) {
  if (!meta?.id) return { created: false, kept: false };
  const teams = settings.get()?.teams ?? {};
  if (teams[meta.id]) return { created: false, kept: true };
  const builtin = templateIds.includes(meta.id);
  const next = { ...teams };
  next[meta.id] = {
    ...(meta.name ? { name: String(meta.name).slice(0, 60) } : {}),
    ...(meta.tagline ? { tagline: String(meta.tagline).slice(0, 200) } : {}),
    ...(meta.color ? { color: String(meta.color).slice(0, 16) } : {}),
    ...(builtin ? {} : { custom: true }),
    at: Date.now(),
  };
  settings.save({ teams: next });
  return { created: true, kept: false };
}
