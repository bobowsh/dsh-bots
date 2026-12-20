/**
 * An older Bots installation, read as an import source (issue #90).
 *
 * Until now a bot moved between machines only as a JSON package (`lib/export-import.mjs`, Settings →
 * 导出 / 导入). An older install can be read in place instead. Two layouts are supported:
 *
 * - **LinkBot / dsh-bots** (`<data>/cache/bots/`): `bots.json`, `memory/notes.json`,
 *   `memory/journal.jsonl`, `tickets.json`, `needs.json`, `topics.json`.
 * - **DS Bot / DSH Desktop** (`<home>/bot/`): `state.json` (bots keyed by their Session id, each with
 *   `name`/`role`/`color`/`instructions`/`model` and its `capabilities`), Markdown memory in the
 *   Agent Memory Repo format under `memory/bots/<botId>/` (`MEMORY.md` plus `[[topic]]` files), and
 *   `memory/journal.jsonl`, which is the history of those memory files rather than a work log.
 *
 * Both keep their Harness session logs under `sessions/<project key>/<session id>/session.v<N>.jsonl[.zstd]`,
 * in the same format, so the conversations are carried the same way. This module only *reads* an old
 * directory and describes what is there; the write side reuses the export/import core
 * (`buildExportPackage` → `parseImportPackage` → `importMemory`) rather than growing a second importer.
 *
 * @module @kadaliao/dsh-bots/lib/legacy-import
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

import { slugify } from './store.mjs';
import { squadOf } from './memory.mjs';
import { collectTeamMeta } from './shared-transfer.mjs';
import { TEAMS } from './teams.mjs';

/** How many bots one old directory may offer: a bound on what the panel renders. */
export const MAX_LEGACY_BOTS = 200;
/** How many session ids one bot may carry over (its current topic plus the history). */
export const MAX_LEGACY_SESSIONS = 200;
const MAX_NOTES_PER_BOT = 5000;
const MAX_JOURNAL_PER_BOT = 20000;

/** The two layouts this module reads. */
export const LAYOUT_LINKBOT = 'linkbot';
export const LAYOUT_DSBOT = 'dsbot';

const ZSTD_MAGIC = 0xfd2fb528;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The `bots.json` of a data directory, or '' when this is not one. */
function rosterOf(dir) {
  const file = join(dir, 'bots.json');
  return isFile(file) ? file : '';
}

/** The `state.json` of a DS Bot home's `bot/` folder, or '' when this is not one. */
function dsBotStateOf(home) {
  const file = join(home, 'bot', 'state.json');
  return isFile(file) ? file : '';
}

/**
 * Where an old installation's data lives, from any of the folders someone might point at.
 *
 * A LinkBot install is found by its `bots.json` (in `<path>/cache/bots`, `<path>/data/cache/bots`,
 * `<path>/bots` or `<path>` itself); a DS Bot install by its `bot/state.json` (in `<path>`, or in
 * `<path>` when the folder picked is already the `bot` one). Throws a readable error when neither.
 * @param {string} input - the path the person typed or picked.
 * @param {string} [home] - what `~` means (the user's home by default; injected by tests).
 * @returns {{layout: string, dataDir: string, cacheDir: string, sessionsDir: string, memoryDir: string}}
 */
export function resolveLegacyDir(input, home = homedir()) {
  const raw = String(input ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (raw === '') throw new Error('choose a Bots data folder');
  // `~` is the user's home, as everywhere else a folder is typed (lib/skills.mjs `resolveLocalPath`):
  // `resolve('~/x')` alone would put it at the drive root on Windows.
  const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? join(home, raw.slice(1)) : raw;
  const start = resolve(expanded);
  if (!existsSync(start)) throw new Error(`no such folder: ${start}`);
  if (!isDir(start)) throw new Error(`not a folder: ${start}`);
  // LinkBot / dsh-bots: any of the folders someone might point at — the data directory, the app
  // directory above it, the cache folder, or the bots folder itself.
  const cacheDirs = [join(start, 'cache', 'bots'), join(start, 'data', 'cache', 'bots'), join(start, 'bots'), start];
  for (const cacheDir of cacheDirs) {
    if (!rosterOf(cacheDir)) continue;
    // The data directory is the one holding `cache/bots`: the bots folder's grandparent.
    const dataDir = basename(cacheDir) === 'bots' && basename(dirname(cacheDir)) === 'cache' ? dirname(dirname(cacheDir)) : cacheDir;
    return { layout: LAYOUT_LINKBOT, dataDir, cacheDir, sessionsDir: join(dataDir, 'sessions'), memoryDir: join(cacheDir, 'memory') };
  }
  // DS Bot / DSH Desktop: the home itself (`~/.ds-bot`), or its `bot` folder.
  const homes = [start, dirname(start), join(start, 'data'), join(start, '.ds-bot')];
  if (basename(start) === 'bot') homes.unshift(dirname(start));
  for (const dsHome of homes) {
    if (!dsBotStateOf(dsHome)) continue;
    return { layout: LAYOUT_DSBOT, dataDir: dsHome, cacheDir: join(dsHome, 'bot'), sessionsDir: join(dsHome, 'sessions'), memoryDir: join(dsHome, 'bot', 'memory') };
  }
  throw new Error(
    `this folder has no Bots data: expected ${join(start, 'cache', 'bots', 'bots.json')} (LinkBot) or ${join(start, 'bot', 'state.json')} (DS Bot)`,
  );
}

/** The roster rows of an old `bots.json` (`{version, bots: []}` or a bare list); [] when unreadable. */
export function readLegacyRoster(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'bots.json'), 'utf8'));
  } catch (error) {
    throw new Error(`could not read ${join(cacheDir, 'bots.json')}: ${error?.message ?? error}`);
  }
  const rows = Array.isArray(parsed) ? parsed : isObj(parsed) && Array.isArray(parsed.bots) ? parsed.bots : null;
  if (!rows) throw new Error(`${join(cacheDir, 'bots.json')} is not a Bots roster`);
  return rows.filter(isObj);
}

/** `notes.json` as `{botId: Note[]}` (0.25's shape); {} when there is none. */
export function readLegacyNotes(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'memory', 'notes.json'), 'utf8'));
  } catch {
    return {};
  }
  const bots = isObj(parsed?.bots) ? parsed.bots : {};
  const out = {};
  for (const [id, list] of Object.entries(bots)) {
    if (Array.isArray(list) && list.length) out[id] = list.filter(isObj).slice(0, MAX_NOTES_PER_BOT);
  }
  return out;
}

/** The notes every bot read, the squads' and the projects' (issue #149); empty lists when none. */
export function readLegacySharedNotes(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'memory', 'notes.json'), 'utf8'));
  } catch {
    return { team: [], squads: {}, projects: {} };
  }
  const list = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
  const map = (v) => (isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, rows]) => [k, list(rows)])) : {});
  return { team: list(parsed?.team), squads: map(parsed?.squads), projects: map(parsed?.projects) };
}

/** The board an old install kept: `projects.json`, `needs.json`, `tickets.json`, as they are. */
export function readLegacyBoard(cacheDir) {
  const rows = (name, key) => {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(cacheDir, name), 'utf8'));
    } catch {
      return [];
    }
    const list = Array.isArray(parsed) ? parsed : isObj(parsed) && Array.isArray(parsed[key]) ? parsed[key] : [];
    return list.filter(isObj);
  };
  return { projects: rows('projects.json', 'projects'), needs: rows('needs.json', 'needs'), tickets: rows('tickets.json', 'tickets') };
}

/** The team's apps in an old install (`apps.json`), keys included; [] when none. */
export function readLegacyApps(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'apps.json'), 'utf8'));
  } catch {
    return [];
  }
  return (isObj(parsed) && Array.isArray(parsed.apps) ? parsed.apps : []).filter(isObj);
}

/** The person's own words for the teams (`settings.json` → `teams`); {} when none. */
export function readLegacyTeams(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
  return isObj(parsed?.teams) ? parsed.teams : {};
}

/** `journal.jsonl` rows, oldest first; [] when there is none. A torn line is skipped. */
export function readLegacyJournal(cacheDir) {
  let text;
  try {
    text = readFileSync(join(cacheDir, 'memory', 'journal.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (isObj(row)) rows.push(row);
    } catch {
      // A torn line never spoils the import.
    }
  }
  return rows;
}

// --- DS Bot / DSH Desktop ----------------------------------------------------------------
// `bot/state.json` keeps the bots keyed by their own Session id; memory is Markdown in the Agent
// Memory Repo format (one bullet per entry, `[key: value; …]` metadata, `## Index` holds [[links]]).

/**
 * One DS Bot entry line's text and metadata, exactly as ds-bot's own `META` (`memory-entries.js`)
 * reads it: a key starts with a letter, a value stops at `;` or `]`, and each pair is anchored, so the
 * match is unambiguous. Copied rather than re-derived — a looser pattern would both split entries
 * DS Bot keeps whole and backtrack catastrophically on an unclosed bracket.
 */
const DS_META = /\s*\[([A-Za-z][\w-]*:[^\];]*(?:;\s*[A-Za-z][\w-]*:[^\];]*)*)\]\s*$/;
function splitDsMeta(body) {
  const found = DS_META.exec(body);
  if (!found) return { text: String(body ?? '').trim(), meta: {} };
  const meta = {};
  for (const pair of found[1].split(';')) {
    const at = pair.indexOf(':');
    if (at < 0) continue;
    const key = pair.slice(0, at).trim().toLowerCase();
    if (key !== '') meta[key] = pair.slice(at + 1).trim();
  }
  return { text: body.slice(0, found.index).trim(), meta };
}

/**
 * The entries of one DS Bot Markdown memory file: its bullet lines outside `## Index`, each with its
 * `[id: …; added: …; until: …]` metadata. Titles, `> notes` and the index links are not entries.
 * @param {string} markdown
 */
export function parseDsBotMemory(markdown) {
  const entries = [];
  let inIndex = false;
  for (const line of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      inIndex = /^#{1,6}\s+index\s*$/i.test(line.trim());
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bullet) continue;
    if (inIndex) continue;
    const { text, meta } = splitDsMeta(bullet[1]);
    if (text === '') continue;
    entries.push({ text, meta });
  }
  return entries;
}

/** Every `.md` file of one DS Bot memory folder, MEMORY.md first, as `{file, markdown}`. */
function dsBotMemoryFiles(dir) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.md'));
  } catch {
    return [];
  }
  // MEMORY.md is the entry point, so its entries come first; topics follow in a stable order.
  names.sort((a, b) => (a.toLowerCase() === 'memory.md' ? -1 : b.toLowerCase() === 'memory.md' ? 1 : a.localeCompare(b)));
  return names.map((name) => {
    let markdown = '';
    try {
      markdown = readFileSync(join(dir, name), 'utf8');
    } catch {
      // A file that cannot be read contributes nothing.
    }
    return { file: name, markdown };
  });
}

/** The DS Bot `state.json` of one home (`<home>/bot/state.json`); throws a readable error when unreadable. */
export function readDsBotState(home) {
  const file = join(home, 'bot', 'state.json');
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isObj(parsed) || !isObj(parsed.bots)) throw new Error('not a DS Bot state');
    return parsed;
  } catch (error) {
    throw new Error(`could not read ${file}: ${error?.message ?? error}`);
  }
}

/**
 * The notes of one DS Bot: one note per memory entry, its text and its `until`/`added` day kept. The
 * metadata the note carries is dropped from the text, so a note reads as it did in DS Bot.
 * @param {string} memoryDir - the DS Bot `bot/memory` folder.
 * @param {string} botId
 */
export function readDsBotNotes(memoryDir, botId) {
  const notes = [];
  for (const file of dsBotMemoryFiles(join(memoryDir, 'bots', botId))) {
    for (const entry of parseDsBotMemory(file.markdown)) {
      const day = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.meta?.added ?? '').trim()) ? entry.meta.added.trim() : '';
      const until = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.meta?.until ?? '').trim()) ? entry.meta.until.trim() : '';
      notes.push({
        id: entry.meta?.id ?? '',
        text: entry.text,
        // DS Bot has no note kinds; its entries are durable facts, and `pinned` is kept as one.
        kind: 'fact',
        ...(until ? { until } : {}),
        ...(day ? { at: Date.parse(`${day}T00:00:00Z`) || undefined } : {}),
        ...(entry.meta?.pinned ? { pinned: true } : {}),
        source: 'user',
      });
      if (notes.length >= MAX_NOTES_PER_BOT) return notes;
    }
  }
  return notes;
}

/**
 * One DS Bot as a roster row shaped like a LinkBot one, so the export/import core can carry it: its
 * name, role folded into the bio, its instructions as the persona, its model, and the skills it wrote
 * itself (`capabilities.items`).
 * @param {object} bot - one `state.bots[id]` row.
 * @param {object} state - the whole `state.json` (for `capabilities.items`).
 */
export function dsBotRow(bot, state) {
  const caps = isObj(state?.capabilities?.items) ? state.capabilities.items : {};
  const own = (Array.isArray(bot?.capabilities) ? bot.capabilities : [])
    .map((name) => (isObj(caps[name]) ? { ...caps[name], name: caps[name].name ?? name } : null))
    .filter((c) => c && String(c.name ?? '').trim() !== '')
    .slice(0, 200)
    .map((c) => ({
      id: '',
      name: String(c.name).slice(0, 80),
      source: 'own',
      description: String(c.description ?? '').slice(0, 1000),
      content: String(c.content ?? ''),
      enabled: true,
    }));
  const role = String(bot?.role ?? '').trim();
  const model = /^([^/]+)\/(.+)$/.exec(String(bot?.model ?? '').trim());
  return {
    id: String(bot?.id ?? ''),
    name: String(bot?.name ?? '').slice(0, 60),
    // DS Bot has no handle: the name gives one, and the importer numbers a taken one.
    handle: '',
    role: 'bot',
    bio: role.slice(0, 300),
    persona: String(bot?.instructions ?? '').slice(0, 20_000),
    // A DS Bot avatar is a shape or an image; neither carries over, so letters are used.
    avatar: { kind: 'initials', color: '#7c5cff' },
    ...(own.length ? { skills: own } : {}),
    ...(model ? { model: { provider: model[1], model: model[2] } } : {}),
    tools: { deny: [] },
    createdAt: Number(bot?.createdAt) || undefined,
  };
}

/**
 * The session ids that belong to one DS Bot: its own conversation (`sessionId`, or the id it was keyed
 * by), then its background tasks' sessions — only the ones that are actually on disk.
 * @param {object} bot
 * @param {Map<string, object>} sessions - {@link readLegacySessions}' result.
 */
export function dsBotSessions(bot, sessions) {
  const ids = [];
  const own = typeof bot?.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : String(bot?.id ?? '');
  if (own) ids.push(own);
  for (const task of Array.isArray(bot?.tasks) ? bot.tasks : []) {
    if (typeof task?.sessionId === 'string' && task.sessionId !== '') ids.push(task.sessionId);
  }
  const seen = new Set();
  return ids.filter((id) => (seen.has(id) ? false : (seen.add(id), sessions.has(id)))).slice(0, MAX_LEGACY_SESSIONS);
}

/** The session ids of a bot's current topic and its past ones (`topics.json`), newest first. */
export function readLegacyTopics(cacheDir) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(cacheDir, 'topics.json'), 'utf8'));
  } catch {
    return {};
  }
  const bots = isObj(parsed?.bots) ? parsed.bots : {};
  const out = {};
  for (const [id, row] of Object.entries(bots)) {
    if (!isObj(row)) continue;
    const ids = [row.current?.sessionId, ...[...(Array.isArray(row.history) ? row.history : [])].reverse().map((h) => h?.sessionId)];
    const list = [...new Set(ids.filter((x) => typeof x === 'string' && x !== ''))];
    if (list.length) out[id] = list.slice(0, MAX_LEGACY_SESSIONS);
  }
  return out;
}

/**
 * Locate complete Zstandard frames in one session log (the container is a concatenation of independent
 * frames: a header frame, then one per durable batch).
 * @param {Buffer} buffer
 * @returns {Array<{start: number, end: number}>} the frames found before any torn tail.
 */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`not a Zstandard log (bad frame at byte ${offset})`);
    offset += 4;
    if (offset === buffer.length) break;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error('corrupt Zstandard frame header');
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remaining = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remaining) break;
    offset += remaining;
    let complete = false;
    while (!complete) {
      if (buffer.length - offset < 3) return frames;
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error('corrupt Zstandard block header');
      const payload = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payload) return frames;
      offset += payload;
      complete = lastBlock;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return frames;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/**
 * The bytes up to and including the first complete Zstandard frame of `file`, read in chunks so a
 * multi-megabyte conversation costs a header read rather than a whole-file read; null when there is
 * no complete frame (a torn or empty log).
 * @param {number} fd
 * @param {number} size
 */
function firstFrameOf(fd, size) {
  const chunk = Buffer.alloc(8192);
  let collected = Buffer.alloc(0);
  let position = 0;
  while (position < size) {
    const want = Math.min(chunk.length, size - position);
    const bytesRead = readSync(fd, chunk, 0, want, position);
    if (bytesRead <= 0) return null;
    position += bytesRead;
    collected = Buffer.concat([collected, chunk.subarray(0, bytesRead)]);
    let frames;
    try {
      frames = scanZstdFrames(collected);
    } catch {
      return null;
    }
    if (frames.length) return collected.subarray(frames[0].start, frames[0].end);
  }
  return null;
}

/**
 * The header line of one session log (its id, cwd, format version), or null when it cannot be read.
 * Only the first frame (a compressed log) or the first line (a raw one) is read, so a multi-megabyte
 * conversation costs a header read.
 * @param {string} file - a `session.v<N>.jsonl[.zstd]` file.
 */
export function readSessionHeader(file) {
  let fd;
  let size;
  try {
    size = statSync(file).size;
    fd = openSync(file, 'r');
  } catch {
    if (fd !== undefined) closeSync(fd);
    return null;
  }
  let line = '';
  try {
    if (file.endsWith('.zstd')) {
      const frame = firstFrameOf(fd, size);
      if (!frame) return null;
      line = zstdDecompressSync(frame).toString('utf8');
    } else {
      const chunk = Buffer.alloc(8192);
      const bytesRead = readSync(fd, chunk, 0, Math.min(chunk.length, size), 0);
      const head = chunk.subarray(0, Math.max(0, bytesRead));
      const nl = head.indexOf(10);
      line = head.subarray(0, nl === -1 ? head.length : nl).toString('utf8');
    }
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
  const first = line.split('\n').find((l) => l.trim() !== '');
  if (!first) return null;
  try {
    const header = JSON.parse(first);
    if (!isObj(header) || typeof header.id !== 'string' || header.id === '') return null;
    return {
      id: header.id,
      cwd: typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : '',
      version: Number(header.version) || 0,
      file,
      filename: basename(file),
    };
  } catch {
    return null;
  }
}

/** The highest `session.v<N>.jsonl[.zstd]` generation in one session folder, or ''. */
function newestLog(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return '';
  }
  let best = '';
  let bestVersion = -1;
  for (const name of names) {
    const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name);
    if (!m) continue;
    const version = m[1] === undefined ? 0 : Number(m[1]);
    if (version > bestVersion) {
      bestVersion = version;
      best = name;
    }
  }
  return best ? join(dir, best) : '';
}

/**
 * Every session log under an old `<data>/sessions`, keyed by session id: `{id: header}` with the newest
 * generation's `file`/`filename` and its `cwd`. A session id in two project folders keeps the first.
 * @param {string} sessionsDir
 */
export function readLegacySessions(sessionsDir) {
  const out = new Map();
  if (!isDir(sessionsDir)) return out;
  let projects;
  try {
    projects = readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return out;
  }
  for (const project of projects) {
    const projectDir = join(sessionsDir, project.name);
    let sessions;
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const entry of sessions) {
      const file = newestLog(join(projectDir, entry.name));
      if (!file) continue;
      const header = readSessionHeader(file);
      if (!header || out.has(header.id)) continue;
      out.set(header.id, header);
    }
  }
  return out;
}

/**
 * One project directory name for a session's cwd, exactly as the JSONL session store writes it
 * (separators and the drive colon become `-`, runs collapse, anything else unsafe becomes `~XXXX`).
 * @param {string} cwd
 */
export function projectKey(cwd) {
  const text = String(cwd ?? '');
  if (text === '') return '_no-cwd';
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/** One session id as a single safe path segment, exactly as the JSONL session store writes it. */
export function sessionSegment(id) {
  const text = String(id ?? '');
  if (text === '') throw new Error('cannot encode an empty session id');
  if (text === '.') return '~002E';
  if (text === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ch = String.fromCharCode(code);
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/**
 * Where one old session log belongs under this install's session root: the store finds a log by
 * `<root>/<project key of its cwd>/<session id>/<generation file>`.
 * @param {string} root - this install's `<data>/sessions`.
 * @param {{id: string, cwd: string, filename: string}} header
 */
export function sessionTarget(root, header) {
  return join(root, projectKey(header.cwd), sessionSegment(header.id), header.filename);
}

/** A folder of this install's sessions already holds a log for `id` (in any project folder). */
export function hasSession(root, id) {
  if (!isDir(root)) return false;
  const segment = sessionSegment(id);
  try {
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      if (newestLog(join(root, project.name, segment))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * What an old data directory offers: each bot with what would come with it, and the sessions found.
 * Nothing is written and no secret is carried: the rows are handed to `buildExportPackage`, which
 * scrubs them.
 * @param {string} input - any folder of the old installation (see {@link resolveLegacyDir}).
 * @param {{now?: number}} [options]
 */
export function scanLegacyData(input, options = {}) {
  const dirs = resolveLegacyDir(input);
  const sessions = readLegacySessions(dirs.sessionsDir);
  if (dirs.layout === LAYOUT_DSBOT) return scanDsBot(dirs, sessions);
  const roster = readLegacyRoster(dirs.cacheDir);
  const notes = readLegacyNotes(dirs.cacheDir);
  const journal = readLegacyJournal(dirs.cacheDir);
  const topics = readLegacyTopics(dirs.cacheDir);
  const journalByBot = new Map();
  for (const row of journal) {
    const bot = String(row?.bot ?? '');
    if (!bot) continue;
    if (!journalByBot.has(bot)) journalByBot.set(bot, []);
    const list = journalByBot.get(bot);
    if (list.length < MAX_JOURNAL_PER_BOT) list.push(row);
  }
  const bots = roster.slice(0, MAX_LEGACY_BOTS).map((row) => {
    const id = String(row.id ?? '');
    const topicSessions = topics[id] ?? [];
    const own = [...new Set([...(row.sessionId ? [row.sessionId] : []), ...topicSessions])].filter((sid) => sessions.has(sid)).slice(0, MAX_LEGACY_SESSIONS);
    return {
      id,
      name: String(row.name ?? ''),
      handle: String(row.handle ?? ''),
      role: row.role === 'primary' ? 'primary' : 'bot',
      bio: String(row.bio ?? ''),
      avatar: isObj(row.avatar) ? row.avatar : null,
      notes: (notes[id] ?? []).length,
      journal: (journalByBot.get(id) ?? []).length,
      sessions: own.length,
      // The session its conversation was last in: the one an import continues.
      currentSession: typeof row.sessionId === 'string' && sessions.has(row.sessionId) ? row.sessionId : own[0] ?? '',
      sessionIds: own,
    };
  });
  return {
    layout: LAYOUT_LINKBOT,
    dataDir: dirs.dataDir,
    cacheDir: dirs.cacheDir,
    sessionsDir: dirs.sessionsDir,
    bots,
    totalSessions: sessions.size,
    roster,
    notesByBot: notes,
    journalByBot,
    sessionsById: sessions,
    // The rest of a working environment (issue #149): the board, the team's apps, the person's
    // words for its teams, and the notes every bot (or a squad or a project) read.
    board: readLegacyBoard(dirs.cacheDir),
    apps: readLegacyApps(dirs.cacheDir),
    teams: readLegacyTeams(dirs.cacheDir),
    sharedNotes: readLegacySharedNotes(dirs.cacheDir),
  };
}

/**
 * A DS Bot home, read the same way: its bots from `bot/state.json`, their notes from the Markdown
 * memory, and the sessions that belong to each. DS Bot's `journal.jsonl` is the history of those
 * memory files rather than a work log, so nothing is offered as a journal.
 * @param {{layout: string, dataDir: string, cacheDir: string, sessionsDir: string, memoryDir: string}} dirs
 * @param {Map<string, object>} sessions
 */
function scanDsBot(dirs, sessions) {
  const state = readDsBotState(dirs.dataDir);
  const roster = [];
  const notesByBot = {};
  const bots = [];
  const mains = new Set(Array.isArray(state.mainBotIds) ? state.mainBotIds.map(String) : []);
  for (const [key, bot] of Object.entries(state.bots).slice(0, MAX_LEGACY_BOTS)) {
    if (!isObj(bot)) continue;
    const id = String(bot.id ?? key);
    const row = dsBotRow({ ...bot, id }, state);
    roster.push(row);
    const notes = readDsBotNotes(dirs.memoryDir, id);
    notesByBot[id] = notes;
    const own = dsBotSessions({ ...bot, id }, sessions);
    bots.push({
      id,
      name: row.name,
      handle: '',
      role: mains.has(id) ? 'primary' : 'bot',
      bio: row.bio,
      avatar: null,
      notes: notes.length,
      // DS Bot keeps no work log: its journal is the memory files' own history.
      journal: 0,
      sessions: own.length,
      currentSession: typeof bot.sessionId === 'string' && sessions.has(bot.sessionId) ? bot.sessionId : own[0] ?? '',
      sessionIds: own,
    });
  }
  return {
    layout: LAYOUT_DSBOT,
    dataDir: dirs.dataDir,
    cacheDir: dirs.cacheDir,
    sessionsDir: dirs.sessionsDir,
    bots,
    totalSessions: sessions.size,
    roster,
    notesByBot,
    journalByBot: new Map(),
    sessionsById: sessions,
    // DS Bot keeps no board, apps or shared notes of its own.
    board: { projects: [], needs: [], tickets: [] },
    apps: [],
    teams: {},
    sharedNotes: { team: [], squads: {}, projects: {} },
  };
}

/**
 * The board rows that go with one old bot (issue #149): its tasks, the cards those tasks serve
 * (or cards it filed itself), and the projects those cards are under.
 * @param {object} scan - the result of {@link scanLegacyData}.
 * @param {string} botId
 * @returns {{projects: object[], needs: object[], tickets: object[]}}
 */
export function legacyBoard(scan, botId) {
  const board = scan.board ?? { projects: [], needs: [], tickets: [] };
  const tickets = (board.tickets ?? []).filter((t) => String(t.botId ?? '') === botId);
  const ids = new Set(tickets.map((t) => String(t.id ?? '')));
  const needs = (board.needs ?? []).filter((n) => String(n.botId ?? '') === botId || (Array.isArray(n.tickets) && n.tickets.some((id) => ids.has(id))));
  const projectIds = new Set(needs.map((n) => String(n.projectId ?? '')).filter(Boolean));
  const projects = (board.projects ?? []).filter((p) => projectIds.has(String(p.id ?? '')));
  return { projects, needs, tickets };
}

/**
 * The connectors one old bot worked through, as they travel: which app it is and what it is called,
 * never its keys (issue #149). Its connections name the apps of the old install; the ids come along
 * so an import can point the bot at the ones here.
 * @param {object} scan
 * @param {object} row - the old bot's roster row.
 */
export function legacyConnectors(scan, row) {
  const apps = new Map((scan.apps ?? []).map((a) => [String(a.id ?? ''), a]));
  const out = [];
  for (const c of Array.isArray(row?.connections) ? row.connections : []) {
    const id = typeof c === 'string' ? c : String(c?.app ?? '');
    const app = apps.get(id);
    if (!app) continue;
    out.push({ id, template: String(app.template ?? ''), name: String(app.name ?? app.serverName ?? ''), serverName: String(app.serverName ?? '') });
  }
  return out;
}

/**
 * One bot of an old directory as a package for the export/import core: its roster row (scrubbed there),
 * the notes and journal lines that belong to it, and — unless turned off — the board it worked with,
 * the connectors it used, the shared notes and its team's own words (issue #149).
 *
 * A DS Bot has no handle, so one is made from its name (`slugify`). It is not moved out of the way of a
 * handle this install already has: that collision is what the person is asked about (merge, overwrite or
 * a copy), and a silently numbered twin would take the choice away from them.
 * @param {object} scan - the result of {@link scanLegacyData}.
 * @param {string} botId
 * @param {{notes?: boolean, journal?: boolean, board?: boolean, connectors?: boolean, memory?: boolean}} [parts]
 */
export function legacyPackage(scan, botId, parts = {}) {
  const row = (scan.roster ?? []).find((r) => String(r.id ?? '') === botId);
  if (!row) throw new Error(`no bot ${botId} in ${scan.dataDir}`);
  const given = String(row.handle ?? '').trim().toLowerCase();
  const handle = given !== '' ? given : slugify(row.name || botId) || 'bot';
  const pkg = {
    bot: { ...row, handle },
    notes: parts.notes === false ? [] : (scan.notesByBot?.[botId] ?? []),
    journal: parts.journal === false ? [] : (scan.journalByBot?.get?.(botId) ?? []),
  };
  if (parts.board !== false) {
    const board = legacyBoard(scan, botId);
    if (board.projects.length) pkg.projects = board.projects;
    if (board.needs.length) pkg.needs = board.needs;
    if (board.tickets.length) pkg.tickets = board.tickets;
    // What a project knows travels with the project.
    const projectNotes = {};
    for (const p of board.projects) {
      const notes = scan.sharedNotes?.projects?.[String(p.id ?? '')];
      if (Array.isArray(notes) && notes.length) projectNotes[String(p.id)] = notes;
    }
    if (Object.keys(projectNotes).length) pkg.projectNotes = projectNotes;
  }
  if (parts.connectors !== false) {
    const connectors = legacyConnectors(scan, row);
    if (connectors.length) pkg.connectors = connectors;
  }
  if (parts.memory !== false) {
    const teamNotes = scan.sharedNotes?.team ?? [];
    if (teamNotes.length) pkg.teamNotes = teamNotes;
    const squad = squadOf(row);
    const squadNotes = squad ? scan.sharedNotes?.squads?.[squad] : null;
    if (Array.isArray(squadNotes) && squadNotes.length) pkg.squadNotes = { [squad]: squadNotes };
    const teamMeta = collectTeamMeta(row, scan.teams ?? {}, TEAMS.map((t) => t.id));
    if (teamMeta) pkg.teamMeta = teamMeta;
  }
  return pkg;
}

/**
 * The scan as the panel reads it: JSON-safe, without the raw rows or the note and journal text (the
 * panel only needs counts and names to offer the bots).
 * @param {object} scan
 */
export function legacyScanView(scan) {
  return {
    dataDir: scan.dataDir,
    layout: scan.layout,
    sessions: scan.totalSessions,
    bots: scan.bots,
  };
}
