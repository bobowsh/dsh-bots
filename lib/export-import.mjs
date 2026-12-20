/**
 * One bot, portable: a versioned JSON package of its config, notes and journal,
 * and, when the person asks for them, the projects, cards and tasks it worked
 * with (issue #143), and the data it shares with the team: its connectors, the
 * team's notes, its squad's notes, its projects' notes and the name of a team
 * of the person's own (issue #149).
 *
 * The package is meant to move a bot between machines. Everything in it is
 * whitelisted: a stored bot carries app keys and chat tokens, and notes and
 * journal lines are free text that may hold a key someone pasted by hand. A
 * field whose name looks like a credential is dropped wherever it appears,
 * and a note or journal line that looks like a secret is left out entirely.
 * The bot's own id and session are not carried: an import matches by handle.
 *
 * The board data (`projects`, `needs`, `tickets`) keeps its ids, because a card
 * names its project and its tasks, and a task names the card it was asked for:
 * an import brings those relations over as they are, and skips (rather than
 * overwrites) an id that is already here. `projects`, `needs` and `tickets` are
 * each optional, so a package from before 0.27.4 imports as it did.
 *
 * The shared data is optional too, and each kind is on its own: `connectors`
 * (without their keys), `teamNotes`, `squadNotes`, `projectNotes` and
 * `teamMeta`. A kind the person did not ask for is not in the package, and an
 * import that does not ask for it does not touch what is here.
 *
 * @module @kadaliao/dsh-bots/lib/export-import
 */

import { cleanDay, looksSecret } from './memory.mjs';

/** Bump when the shape changes; an import refuses a version it does not know. */
export const EXPORT_VERSION = 1;
/** Marks the package as a single bot rather than some other JSON someone picked. */
export const PACKAGE_KIND = 'dsh-bots-bot';
/** Most rows of each kind a package carries; a bigger one is refused rather than half-read. */
export const MAX_DATA_ROWS = 5000;

// Whole names and compound ones (`appSecret`, `secretKey`, `x-api-key`) both count.
const SECRET_KEY = /(api[-_]?key|apikey|token|secret|password|passwd|credential|authorization|cookie|^env$|^headers$|^config$|private[-_]?key|session[-_]?id|^auth$)/i;
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Drop credential-shaped fields and blank out any string that looks like a key, at any depth. */
function scrubData(v) {
  if (Array.isArray(v)) return v.map(scrubData);
  if (!isObj(v)) return typeof v === 'string' && looksSecret(v) ? '' : v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) continue;
    out[k] = scrubData(val);
  }
  return out;
}

/** Drop credential-shaped fields at any depth, leaving the rest of the value alone. */
function stripSecrets(v) {
  if (Array.isArray(v)) return v.map(stripSecrets);
  if (!isObj(v)) return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) continue;
    out[k] = stripSecrets(val);
  }
  return out;
}

/** Keep only the named fields, after the secret pass. */
function pick(v, fields) {
  const o = isObj(v) ? stripSecrets(v) : {};
  return Object.fromEntries(fields.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
}

const BOT_FIELDS = ['name', 'handle', 'role', 'bio', 'persona', 'skills', 'connections', 'tools', 'model', 'team', 'lead', 'autoApprove', 'createdBy', 'createdAt', 'updatedAt'];
const SKILL_FIELDS = ['id', 'name', 'source', 'description', 'content', 'enabled', 'dir', 'origin', 'linked', 'from'];
const MODEL_FIELDS = ['provider', 'model', 'reasoningEffort'];
const NOTE_FIELDS = ['id', 'text', 'kind', 'pinned', 'source', 'until', 'at', 'updated'];
const JOURNAL_FIELDS = ['id', 'at', 'bot', 'title', 'summary'];
/** A connector as it travels: which app it is and what it is called, never its keys. */
const CONNECTOR_FIELDS = ['id', 'template', 'name', 'serverName'];
/** The words of a team of the person's own. */
const TEAM_META_FIELDS = ['id', 'name', 'tagline', 'color'];

/** A picture avatar points at the old bot's id; on another machine it would 404, so keep its letters and colour. */
function cleanAvatar(a) {
  const v = isObj(a) ? stripSecrets(a) : {};
  const color = typeof v.color === 'string' && /^#[0-9a-f]{3,8}$|^(rgb|hsl)a?\(/i.test(v.color.trim()) ? v.color.trim().slice(0, 40) : '#7c5cff';
  const text = typeof v.text === 'string' && !looksSecret(v.text) ? [...v.text.trim()].slice(0, 2).join('').toUpperCase() : '';
  return { kind: 'initials', ...(text ? { text } : {}), color };
}

/** The portable part of one bot: no id, no home session, no apps (those hold keys). */
export function cleanBot(bot) {
  const b = isObj(bot) ? stripSecrets(bot) : {};
  const out = pick(b, BOT_FIELDS);
  const plain = (v, max) => (typeof v === 'string' && !looksSecret(v) ? v.trim().slice(0, max) : '');
  out.name = plain(b.name, 60) || 'Imported bot';
  out.handle = String(b.handle ?? '').trim().toLowerCase().slice(0, 32);
  out.role = b.role === 'primary' ? 'primary' : 'bot';
  out.bio = plain(b.bio, 300);
  out.persona = typeof b.persona === 'string' && !looksSecret(b.persona) ? b.persona.slice(0, 20_000) : '';
  out.avatar = cleanAvatar(b.avatar);
  out.skills = (Array.isArray(b.skills) ? b.skills : []).slice(0, 200)
    .map((s) => pick(s, SKILL_FIELDS))
    .filter((s) => String(s.name ?? '').trim() !== '')
    .filter((s) => !['name', 'description', 'content', 'origin'].some((k) => typeof s[k] === 'string' && looksSecret(s[k])));
  out.connections = (Array.isArray(b.connections) ? b.connections : []).slice(0, 20)
    .map((c) => (typeof c === 'string' ? { app: c } : pick(c, ['app'])))
    .filter((c) => String(c.app ?? '').trim() !== '');
  if (isObj(b.tools)) {
    out.tools = {
      deny: (Array.isArray(b.tools.deny) ? b.tools.deny : []).map(String).filter(Boolean).slice(0, 200),
      ...(Array.isArray(b.tools.routerAllow) ? { routerAllow: [...new Set(b.tools.routerAllow.map(String).filter(Boolean))].slice(0, 200) } : {}),
    };
  }
  if (isObj(b.model)) {
    const m = pick(b.model, MODEL_FIELDS);
    if (m.provider && m.model) out.model = m;
    else delete out.model;
  }
  return out;
}

function cleanNote(n) {
  if (!isObj(n)) return null;
  const o = stripSecrets(n);
  const text = String(o.text ?? '').trim().slice(0, 400);
  if (!text || looksSecret(text)) return null;
  const out = {};
  for (const k of NOTE_FIELDS) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  out.text = text;
  const day = cleanDay(o.until);
  if (day) out.until = day;
  else delete out.until;
  return out;
}

function cleanJournal(j) {
  if (!isObj(j)) return null;
  const o = stripSecrets(j);
  const title = String(o.title ?? '');
  const summary = String(o.summary ?? '');
  if (looksSecret(title) || looksSecret(summary)) return null;
  const out = {};
  for (const k of JOURNAL_FIELDS) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  return out;
}

/**
 * Build a package. `notes` and `journal` are already scoped to this bot by the caller, as are
 * `projects`, `needs` and `tickets` (issue #143): each is left out unless the person asked for it.
 * The same goes for the shared data of issue #149: `connectors` (which apps the bot works through),
 * `teamNotes` and `squadNotes` (what every bot and the bot's own squad read), `projectNotes` (what
 * the carried projects know) and `teamMeta` (the words of a team of the person's own).
 * `options.sourceBotId` is the id this bot has here, so an import can hand its rows to the new bot.
 */
export function buildExportPackage(bot, notes = [], journal = [], options = {}) {
  return {
    version: EXPORT_VERSION,
    kind: PACKAGE_KIND,
    exportedAt: Number(options.exportedAt) || Date.now(),
    bot: cleanBot(bot),
    ...(typeof options.sourceBotId === 'string' && options.sourceBotId ? { sourceBotId: options.sourceBotId } : {}),
    notes: (Array.isArray(notes) ? notes : []).map(cleanNote).filter(Boolean),
    journal: (Array.isArray(journal) ? journal : []).map(cleanJournal).filter(Boolean),
    ...(options.projects ? { projects: options.projects.map((p) => scrubData(p)) } : {}),
    ...(options.tickets ? { tickets: options.tickets.map((t) => scrubData(t)) } : {}),
    ...(options.needs ? { needs: options.needs.map((n) => scrubData(n)) } : {}),
    ...(options.connectors ? { connectors: options.connectors.map((c) => pick(c, CONNECTOR_FIELDS)).filter((c) => c.template && c.serverName) } : {}),
    ...(options.teamNotes ? { teamNotes: options.teamNotes.map(cleanNote).filter(Boolean) } : {}),
    ...(options.squadNotes ? { squadNotes: noteMap(options.squadNotes) } : {}),
    ...(options.projectNotes ? { projectNotes: noteMap(options.projectNotes) } : {}),
    ...(options.teamMeta ? { teamMeta: pick(options.teamMeta, TEAM_META_FIELDS) } : {}),
  };
}

/** A map of lists of notes (a squad's, a project's): the notes of each, cleaned. */
function noteMap(map) {
  const out = {};
  for (const [key, rows] of Object.entries(map ?? {})) {
    if (!/^[a-z0-9-]{1,40}$/i.test(String(key ?? ''))) continue;
    const notes = (Array.isArray(rows) ? rows : []).map(cleanNote).filter(Boolean);
    if (notes.length) out[key] = notes;
  }
  return out;
}

/** One row of board data from a package: a list of objects with an id, at most MAX_DATA_ROWS of them. */
function dataRows(pkg, key) {
  const rows = pkg[key];
  if (rows === undefined) return undefined;
  if (!Array.isArray(rows)) throw new Error(`package ${key} must be a list`);
  if (rows.length > MAX_DATA_ROWS) throw new Error(`package ${key} carries more than ${MAX_DATA_ROWS} rows`);
  return rows.map((r) => scrubData(r)).filter((r) => isObj(r) && typeof r.id === 'string' && r.id !== '');
}

/** A list of notes from a package: cleaned, and at most MAX_DATA_ROWS of them. */
function noteRows(rows, label) {
  if (!Array.isArray(rows)) throw new Error(`package ${label} must be a list`);
  if (rows.length > MAX_DATA_ROWS) throw new Error(`package ${label} carries more than ${MAX_DATA_ROWS} rows`);
  return rows.map(cleanNote).filter(Boolean);
}

/** A map of note lists from a package (a squad's, a project's). */
function noteMapRows(map, label) {
  if (!isObj(map)) throw new Error(`package ${label} must be an object of note lists`);
  const out = {};
  for (const [key, rows] of Object.entries(map)) {
    if (!/^[a-z0-9-]{1,40}$/i.test(String(key ?? ''))) continue;
    out[key] = noteRows(rows, `${label}.${key}`);
  }
  return out;
}

/**
 * Validate and normalize a package before a single byte is written. Throws a
 * readable error on anything that is not a supported single-bot export.
 */
export function parseImportPackage(pkg) {
  if (!isObj(pkg)) throw new Error('package must be a JSON object');
  if (pkg.version !== EXPORT_VERSION) throw new Error(`unsupported package version ${String(pkg.version)}; expected ${EXPORT_VERSION}`);
  if (pkg.kind !== PACKAGE_KIND) throw new Error('not a bot export package');
  if (!isObj(pkg.bot)) throw new Error('package bot must be an object');
  const bot = cleanBot(pkg.bot);
  if (!HANDLE_RE.test(bot.handle)) throw new Error('package bot needs a valid handle');
  if (!bot.name) throw new Error('package bot needs a name');
  for (const key of ['notes', 'journal']) {
    if (pkg[key] !== undefined && !Array.isArray(pkg[key])) throw new Error(`package ${key} must be a list`);
  }
  const projects = dataRows(pkg, 'projects');
  const tickets = dataRows(pkg, 'tickets');
  const needs = dataRows(pkg, 'needs');
  // The shared data of issue #149: the connectors, the team's notes, the squad's and the projects'.
  const connectors = dataRows(pkg, 'connectors');
  const teamNotes = pkg.teamNotes === undefined ? undefined : noteRows(pkg.teamNotes, 'teamNotes');
  const squadNotes = pkg.squadNotes === undefined ? undefined : noteMapRows(pkg.squadNotes, 'squadNotes');
  const projectNotes = pkg.projectNotes === undefined ? undefined : noteMapRows(pkg.projectNotes, 'projectNotes');
  const teamMeta = pkg.teamMeta === undefined ? undefined : pick(pkg.teamMeta, TEAM_META_FIELDS);
  return {
    version: EXPORT_VERSION,
    kind: PACKAGE_KIND,
    bot,
    ...(typeof pkg.sourceBotId === 'string' && pkg.sourceBotId ? { sourceBotId: pkg.sourceBotId } : {}),
    notes: (pkg.notes ?? []).map(cleanNote).filter(Boolean),
    journal: (pkg.journal ?? []).map(cleanJournal).filter(Boolean),
    ...(projects ? { projects } : {}),
    ...(tickets ? { tickets } : {}),
    ...(needs ? { needs } : {}),
    ...(connectors ? { connectors } : {}),
    ...(teamNotes ? { teamNotes } : {}),
    ...(squadNotes ? { squadNotes } : {}),
    ...(projectNotes ? { projectNotes } : {}),
    ...(teamMeta && teamMeta.id ? { teamMeta } : {}),
  };
}

/** Append rows whose id is not there yet; duplicates are skipped, never overwritten. */
export function mergeById(existing = [], incoming = []) {
  const ids = new Set();
  const items = [];
  for (const row of Array.isArray(existing) ? existing : []) {
    if (!isObj(row) || !row.id || ids.has(row.id)) continue;
    ids.add(row.id);
    items.push(row);
  }
  let added = 0;
  let skipped = 0;
  for (const row of Array.isArray(incoming) ? incoming : []) {
    if (!isObj(row) || !row.id) continue;
    if (ids.has(row.id)) { skipped += 1; continue; }
    ids.add(row.id);
    items.push(row);
    added += 1;
  }
  return { items, added, skipped };
}
