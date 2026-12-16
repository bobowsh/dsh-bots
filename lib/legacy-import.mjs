/**
 * An older Bots installation, read as an import source (issue #90).
 *
 * Until now a bot moved between machines only as a JSON package (`lib/export-import.mjs`, Settings →
 * 导出 / 导入). An older install — the old `dsh-desktop`, `ds-bot` or `LinkBot` data directory — keeps
 * the same files, so it can be read in place: its roster, its notes, its journal, its board and its
 * Harness session logs. This module only *reads* an old directory and describes what is there; the
 * write side reuses the export/import core (`buildExportPackage` → `parseImportPackage` →
 * `importMemory`) rather than growing a second importer.
 *
 * An old directory is `<data>/cache/bots/` holding `bots.json`, `memory/notes.json`,
 * `memory/journal.jsonl`, `tickets.json`, `needs.json` and `topics.json`, with Harness session logs
 * under `<data>/sessions/<project key>/<session id>/session.v<N>.jsonl[.zstd]`.
 *
 * @module @kadaliao/dsh-bots/lib/legacy-import
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

/** How many bots one old directory may offer: a bound on what the panel renders. */
export const MAX_LEGACY_BOTS = 200;
/** How many session ids one bot may carry over (its current topic plus the history). */
export const MAX_LEGACY_SESSIONS = 200;
const MAX_NOTES_PER_BOT = 5000;
const MAX_JOURNAL_PER_BOT = 20000;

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

/**
 * The bots cache (`…/cache/bots`) an old install's data directory is, from any of the folders someone
 * might point at: the data directory itself (`D:\LinkBot\data`), its parent (`D:\LinkBot`), the cache
 * folder (`…\data\cache\bots`), or `<data>\cache`. Throws a readable error when none of them is one.
 * @param {string} input - the path the person typed or picked.
 * @returns {{dataDir: string, cacheDir: string, sessionsDir: string}}
 */
export function resolveLegacyDir(input, home = homedir()) {
  const raw = String(input ?? '').trim().replace(/^(['"])(.*)\1$/, '$2');
  if (raw === '') throw new Error('choose the data folder of the older installation');
  // `~` is the user's home, as everywhere else a folder is typed (lib/skills.mjs `resolveLocalPath`):
  // `resolve('~/x')` alone would put it at the drive root on Windows.
  const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? join(home, raw.slice(1)) : raw;
  const start = resolve(expanded);
  if (!existsSync(start)) throw new Error(`no such folder: ${start}`);
  if (!isDir(start)) throw new Error(`not a folder: ${start}`);
  // Any of the folders someone might point at: the data directory, the app directory above it, the
  // cache folder, or the bots folder itself.
  const cacheDirs = [join(start, 'cache', 'bots'), join(start, 'data', 'cache', 'bots'), join(start, 'bots'), start];
  for (const cacheDir of cacheDirs) {
    if (!rosterOf(cacheDir)) continue;
    // The data directory is the one holding `cache/bots`: the bots folder's grandparent.
    const dataDir = basename(cacheDir) === 'bots' && basename(dirname(cacheDir)) === 'cache' ? dirname(dirname(cacheDir)) : cacheDir;
    return { dataDir, cacheDir, sessionsDir: join(dataDir, 'sessions') };
  }
  throw new Error(`this folder has no Bots data: expected ${join(start, 'cache', 'bots', 'bots.json')}`);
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
  const roster = readLegacyRoster(dirs.cacheDir);
  const notes = readLegacyNotes(dirs.cacheDir);
  const journal = readLegacyJournal(dirs.cacheDir);
  const topics = readLegacyTopics(dirs.cacheDir);
  const sessions = readLegacySessions(dirs.sessionsDir);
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
    dataDir: dirs.dataDir,
    cacheDir: dirs.cacheDir,
    sessionsDir: dirs.sessionsDir,
    bots,
    totalSessions: sessions.size,
    roster,
    notesByBot: notes,
    journalByBot,
    sessionsById: sessions,
  };
}

/**
 * One bot of an old directory as a package for the export/import core: its roster row (scrubbed there),
 * and the notes and journal lines that belong to it.
 * @param {object} scan - the result of {@link scanLegacyData}.
 * @param {string} botId
 * @param {{notes?: boolean, journal?: boolean}} [parts] - which of the two to carry (default: both).
 */
export function legacyPackage(scan, botId, parts = {}) {
  const row = (scan.roster ?? []).find((r) => String(r.id ?? '') === botId);
  if (!row) throw new Error(`no bot ${botId} in ${scan.dataDir}`);
  return {
    bot: row,
    notes: parts.notes === false ? [] : (scan.notesByBot?.[botId] ?? []),
    journal: parts.journal === false ? [] : (scan.journalByBot?.get?.(botId) ?? []),
  };
}

/**
 * The scan as the panel reads it: JSON-safe, without the raw rows or the note and journal text (the
 * panel only needs counts and names to offer the bots).
 * @param {object} scan
 */
export function legacyScanView(scan) {
  return {
    dataDir: scan.dataDir,
    sessions: scan.totalSessions,
    bots: scan.bots,
  };
}
