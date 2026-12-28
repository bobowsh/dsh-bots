/**
 * Bot memory: what a bot keeps across conversations and topics.
 *
 * - **Notes**: short durable facts, one sentence each. Every bot has its own;
 *   the team shares one more list every bot reads (about the user, the business,
 *   the setup); each squad has one for its members' conventions; and each
 *   project has one its tasks read (Bots 0.16: what concerns that piece of work only). Notes are written by the bot itself (`bots_memory_save`),
 *   by the user in the panel, after every task by a reflection pass, and rewritten
 *   once a day by consolidation ("dreaming"). A note about something with a date
 *   has `until` (YYYY-MM-DD, 0.16): after that day it is no longer read, and the
 *   next consolidation removes it (a pinned one stays).
 * - **Journal**: one line per finished task — what was asked and what came of
 *   it — so a bot knows what it did yesterday after its conversation moved on.
 * - **Digests**: once a day the team's journal is written up as a short
 *   digest every bot reads the latest of.
 *
 * Files under `<bots cache>/memory/`: `notes.json` ({bots: {botId: Note[]}, team: Note[], squads: {teamId: Note[]}, projects: {projectId: Note[]}}),
 * `journal.jsonl`, `digests.json`, `dream.json`.
 *
 * The prompt builders and reply parsers here are pure; the model calls are the Host's.
 *
 * @module @kadaliao/dsh-bots/lib/memory
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEAM_ID_RE } from './settings.mjs';

export const KINDS = ['fact', 'preference', 'person', 'project', 'procedure', 'lesson'];
export const MAX_NOTE = 400;
export const BOT_CAP = 150;
export const TEAM_CAP = 100;
export const SQUAD_CAP = 60;
/** Most notes one project keeps (Bots 0.16). */
export const PROJECT_CAP = 60;
/** What the prompt shows at most, in characters. */
export const PROMPT_BUDGET = { bot: 6000, team: 4000, squad: 3000, project: 3000, journal: 6, digest: 1500 };
const KEEP_JOURNAL = 20_000;
const KEEP_DIGESTS = 90;

/** Text that looks like a credential is never stored. */
const SECRET = /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
export const looksSecret = (text) => SECRET.test(String(text ?? ''));

const clean = (text) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NOTE);
/** Two notes say the same when their letters and digits match. */
const same = (a, b) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const newId = (prefix) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A day as notes keep it (YYYY-MM-DD), or '' when it is not one. */
export const cleanDay = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && !Number.isNaN(Date.parse(`${v.trim()}T00:00:00Z`)) ? v.trim() : '');
/** A project's notes are kept under its id (`pj` and 8 letters and digits, lib/projects.mjs). */
export const isProjectScope = (scope) => /^pj[a-z0-9]{8}$/.test(String(scope ?? ''));
/** Scope for the notes shared by members of one hired or custom team. */
export const squadScope = (teamId) => `squad:${teamId}`;
/** The dispatcher belongs to no squad, even when the roster still records its old team. */
export const squadOf = (bot) => bot?.role !== 'primary' && typeof bot?.team === 'string' && TEAM_ID_RE.test(bot.team) ? bot.team : '';
/** Whether a note's last day is before `today` (YYYY-MM-DD); a pinned note never runs out. */
export const expired = (n, today) => Boolean(n?.until && today && n.until < today && !n.pinned);

function normalizeNote(n, prefix) {
  const text = clean(n?.text);
  if (!text) return null;
  const at = Number(n?.at) || Date.now();
  return {
    id: typeof n?.id === 'string' && n.id ? n.id.slice(0, 40) : newId(prefix),
    text,
    kind: KINDS.includes(n?.kind) ? n.kind : 'fact',
    ...(n?.pinned === true ? { pinned: true } : {}),
    source: ['auto', 'tool', 'user', 'dream'].includes(n?.source) ? n.source : 'user',
    ...(cleanDay(n?.until) ? { until: cleanDay(n.until) } : {}),
    at,
    updated: Number(n?.updated) || at,
  };
}

/**
 * Model output → edits: `{op:'add', text, kind?, until?}`, `{op:'update', id, text, until?}`,
 * `{op:'remove', id}`, `{op:'merge', ids, text, until?}`. Anything else is dropped. `until` is a day
 * (YYYY-MM-DD); an update with `until` null or '' takes it away.
 */
export function normalizeOps(list) {
  const out = [];
  for (const o of Array.isArray(list) ? list.slice(0, 60) : []) {
    if (!o || typeof o !== 'object') continue;
    const op = String(o.op ?? (o.id ? 'update' : 'add')).toLowerCase();
    const text = clean(o.text);
    const kind = KINDS.includes(o.kind) ? { kind: o.kind } : {};
    const until = cleanDay(o.until) ? { until: cleanDay(o.until) } : {};
    if (op === 'add' && text) out.push({ op, text, ...kind, ...until });
    else if (op === 'update' && typeof o.id === 'string' && text) out.push({ op, id: o.id, text, ...kind, ...(until.until ? until : o.until === null || o.until === '' ? { until: '' } : {}) });
    else if ((op === 'remove' || op === 'delete' || op === 'forget') && typeof o.id === 'string') out.push({ op: 'remove', id: o.id });
    else if (op === 'merge' && Array.isArray(o.ids) && o.ids.length > 0 && text) out.push({ op, ids: o.ids.map(String).slice(0, 20), text, ...kind, ...until });
  }
  return out;
}

/**
 * Apply edits to a note list. Pinned notes are never removed or merged away by
 * `auto`/`dream` edits; a note that would repeat another refreshes it instead.
 * @returns {{notes: object[], added: number, updated: number, removed: number}}
 */
export function applyOps(notes, ops, { source = 'auto', prefix = 'n', cap = BOT_CAP, now = Date.now() } = {}) {
  let list = notes.slice();
  let added = 0;
  let updated = 0;
  let removed = 0;
  /** Ids of the notes an edit added, refreshed or changed, in order. */
  const touched = [];
  // Only the user changes a pinned note; the machine and the bot leave it alone.
  const protectedNote = (n) => n.pinned && source !== 'user';
  for (const o of ops) {
    if ((o.text && looksSecret(o.text)) || (o.op === 'add' && !o.text)) continue;
    if (o.op === 'add') {
      const dup = list.find((n) => same(n.text, o.text));
      if (dup) {
        dup.updated = now;
        if (o.until && !protectedNote(dup)) dup.until = o.until;
        touched.push(dup.id);
        continue;
      }
      const id = newId(prefix);
      list.push({ id, text: o.text, kind: o.kind ?? 'fact', source, ...(o.until ? { until: o.until } : {}), at: now, updated: now });
      touched.push(id);
      added += 1;
    } else if (o.op === 'update') {
      const n = list.find((x) => x.id === o.id);
      if (!n) continue;
      if (protectedNote(n)) continue;
      n.text = o.text;
      if (o.kind) n.kind = o.kind;
      if (o.until) n.until = o.until;
      else if (o.until === '') delete n.until;
      n.updated = now;
      touched.push(n.id);
      updated += 1;
    } else if (o.op === 'remove') {
      const n = list.find((x) => x.id === o.id);
      if (!n || protectedNote(n)) continue;
      list = list.filter((x) => x !== n);
      removed += 1;
    } else if (o.op === 'merge') {
      const parts = list.filter((x) => o.ids.includes(x.id) && !protectedNote(x));
      if (parts.length === 0) continue;
      const keep = parts[0];
      keep.text = o.text;
      if (o.kind) keep.kind = o.kind;
      if (o.until) keep.until = o.until;
      keep.updated = now;
      keep.source = source === 'dream' ? 'dream' : keep.source;
      list = list.filter((x) => !parts.includes(x) || x === keep);
      touched.push(keep.id);
      removed += parts.length - 1;
      updated += 1;
    }
  }
  // Over the cap: the oldest unpinned notes the machine wrote go first, then the oldest unpinned.
  while (list.length > cap) {
    const pool = list.filter((n) => !n.pinned);
    if (pool.length === 0) break;
    const auto = pool.filter((n) => n.source === 'auto' || n.source === 'dream');
    const victim = (auto.length ? auto : pool).reduce((a, b) => (a.updated <= b.updated ? a : b));
    list = list.filter((n) => n !== victim);
    removed += 1;
  }
  return { notes: list, added, updated, removed, touched: touched.filter((id) => list.some((n) => n.id === id)) };
}

/** The first JSON object in a model's answer (code fences and prose around it allowed). */
export function parseJsonReply(text) {
  const s = String(text ?? '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < body.length; i += 1) {
    const c = body[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(body.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const day = (ms, tz) => new Date(ms + tz * 60_000).toISOString().slice(0, 10);
const stamp = (ms, tz) => new Date(ms + tz * 60_000).toISOString().slice(5, 16).replace('T', ' ');
/** A note's line in a prompt: its id, its text, and its last day when it has one. */
const noteLine = (n) => `[${n.id}]${n.pinned ? ' (pinned)' : ''} ${n.text}${n.until ? ` (until ${n.until})` : ''}`;
const listNotes = (notes, budget, today = '') => {
  const sorted = notes
    .filter((n) => !expired(n, today))
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updated - a.updated);
  const lines = [];
  let used = 0;
  for (const n of sorted) {
    const line = `- [${n.id}] ${n.text}${n.until ? ` (until ${n.until})` : ''}`;
    if (used + line.length > budget && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, hidden: sorted.length - lines.length };
};

/** What a note never says, in every prompt that writes notes (Bots 0.16). */
const NOT_NOTES = 'Never note the state of work (started, done, delivered, waiting, blocked), where a deliverable or file is, or who is on the team: the journal, the board and the roster keep those.';
const untilLine = (today) => `A note about something with a date (an event, a deadline, an offer, a trip) gets "until": the last day it matters (YYYY-MM-DD); after that it is forgotten.${today ? ` Today is ${today}.` : ''}`;

/**
 * The memory section of one bot's system prompt. `project` (Bots 0.16): the project the conversation
 * works on, `{key, name, notes}`, whose notes it reads too. `today` (YYYY-MM-DD) leaves out notes past their day.
 * @param {{bot: object, notes: object[], team: object[], journal: object[], digest?: {date, text}|null, tz?: number, today?: string, squad?: {id: string, name?: string, notes: object[]}, project?: {key: string, name: string, notes: object[]}}} m
 */
export function memoryText({ bot, notes, team, journal, digest, tz = 0, today = '', squad, project }) {
  const out = [
    '## Your memory',
    'You keep long-term memory across conversations: a new topic starts a fresh conversation, but these notes, your recent work and the team digest stay. After every task a summary of it is saved by itself.',
    `- \`bots_memory_save\` (scope "self", "team"${squad ? ', "squad"' : ''} or "project") when the user tells you to remember something, or you learn a lasting fact, preference, decision or lesson. Give \`replace_id\` when it corrects a note below. Use "team" only for what every bot should know in every piece of work (about the user, the business, the setup, shared conventions); what concerns one project only goes in "project"${project ? ` (here: ${project.key})` : ' (name it with `project`)'}.${squad ? ' Use "squad" for conventions shared only by members of your squad, even when you learn them during a project.' : ''} A note about something with a date (an event, a deadline, an offer) gets \`until\`, its last day (YYYY-MM-DD): after that it is forgotten.`,
    `- ${NOT_NOTES}`,
    '- `bots_memory_forget` removes a note that is wrong or no longer true. `bots_memory_search` looks through your notes and the team journal when the user refers to earlier work you cannot see.',
    '- Never store secrets (keys, passwords, tokens).',
  ];
  const own = listNotes(notes, PROMPT_BUDGET.bot, today);
  out.push('', `### What you remember${own.hidden ? ` (newest ${own.lines.length} of ${notes.length}; bots_memory_search finds the rest)` : ''}`);
  out.push(...(own.lines.length ? own.lines : ['(nothing yet)']));
  const shared = listNotes(team, PROMPT_BUDGET.team, today);
  if (shared.lines.length) out.push('', `### Team memory (shared by every bot)${shared.hidden ? ` (newest ${shared.lines.length} of ${team.length})` : ''}`, ...shared.lines);
  if (squad) {
    const notes = squad.notes ?? [];
    const { lines, hidden } = listNotes(notes, PROMPT_BUDGET.squad, today);
    out.push('', `### Squad memory: ${squad.name || squad.id} (shared by this squad)${hidden ? ` (newest ${lines.length} of ${notes.length})` : ''}`, ...(lines.length ? lines : ['(nothing yet)']));
  }
  if (project) {
    const mine = listNotes(project.notes ?? [], PROMPT_BUDGET.project, today);
    out.push('', `### Project memory: ${project.key} · ${project.name} (every task of this project reads it)${mine.hidden ? ` (newest ${mine.lines.length} of ${project.notes.length})` : ''}`, ...(mine.lines.length ? mine.lines : ['(nothing yet)']));
  }
  const recent = journal.slice(-PROMPT_BUDGET.journal);
  if (recent.length) {
    out.push('', '### Your recent work');
    for (const j of recent) out.push(`- ${stamp(j.at, tz)} · ${clean(j.summary || j.title).slice(0, 240)}`);
  }
  if (digest?.text) out.push('', `### Latest team digest (${digest.date})`, String(digest.text).trim().slice(0, PROMPT_BUDGET.digest));
  void bot;
  return out.join('\n');
}

// --- prompts for the model -----------------------------------------------------------------

const opsSpec = [
  'Edits are objects in a list:',
  '- {"op":"add","text":"…","kind":"fact|preference|person|project|procedure|lesson","until":"YYYY-MM-DD"} — `until` only for a note about something with a date',
  '- {"op":"update","id":"<id>","text":"…"} — a note that changed or was wrong; it keeps its "until" unless you give a new one, or "until": null when it no longer has a last day',
  '- {"op":"remove","id":"<id>"} — a note that is no longer true',
  '- {"op":"merge","ids":["<id>","<id>"],"text":"…"} — notes that say the same thing',
  'Each note is one self-contained sentence of at most 200 characters. Never store secrets (keys, passwords, tokens), one-off details or anything already in memory.',
].join('\n');

const LANGUAGES = { zh: 'Simplified Chinese', en: 'English' };

/**
 * The language the user writes to the bots in, from what they wrote: `zh` when Han characters
 * outweigh Latin words, `en` when Latin words do, '' when there is too little to tell. Code,
 * links and @handles don't count.
 * @param {Iterable<string>} texts
 * @returns {'zh'|'en'|''}
 */
export function languageOf(texts) {
  let han = 0;
  let latin = 0;
  for (const t of texts ?? []) {
    const s = String(t ?? '').replace(/```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+|@[\w-]+/g, ' ');
    han += (s.match(/[\u3400-\u9fff]/g) ?? []).length;
    latin += (s.match(/[A-Za-z]{2,}/g) ?? []).length;
  }
  if (han + latin < 3) return '';
  return han >= latin ? 'zh' : 'en';
}

/**
 * The line telling a memory pass which language to write in. The model never sees the user's
 * own words in a consolidation, so it is named; `fix` asks to rewrite notes left in another one.
 */
function languageLine(language, { fix = false } = {}) {
  const name = LANGUAGES[language];
  if (!name) return 'Write everything in the language the user writes to the bots in.';
  return `Write everything in ${name}, the language the user writes to the bots in, whatever language the material below is in.${fix ? ` A note written in another language is rewritten in ${name} (an "update").` : ''}`;
}

const notesBlock = (notes) => (notes.length ? notes.map(noteLine).join('\n') : '(none)');

/** Shorten a transcript to its head and tail. */
export function clip(text, max = 12_000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.3);
  return `${s.slice(0, head)}\n…(${s.length - max} characters left out)…\n${s.slice(s.length - (max - head))}`;
}

/**
 * After a task: summarize it and update the bot's notes (and propose team notes). `project` (Bots 0.16):
 * the task's project, `{key, name, notes}`. `squad` is the bot's own squad, `{id, name, notes}`.
 * When supplied, their notes may be edited too. `today` (YYYY-MM-DD) is for `until`.
 */
export function reflectionPrompt({ bot, notes, team, transcript, trigger, language = '', project, squad, today = '' }) {
  return {
    system: [
      `You keep the long-term memory of ${bot.name} (@${bot.handle}), one of the user's AI bots${bot.bio ? ` — ${bot.bio}` : ''}.`,
      'You are given a task the bot just finished and its current notes. Answer with one JSON object and nothing else:',
      `{"summary": "<one or two sentences: what was asked and what came of it, with names, numbers and links that matter>", "notes": [<edits to the bot's own notes>], "team": [<edits to the team notes>]${squad ? ', "squad": [<edits to the squad notes>]' : ''}${project ? ', "project": [<edits to the project notes>]' : ''}}`,
      '',
      opsSpec,
      languageLine(language),
      'Save only what will still matter in a week: stable preferences and facts about the user, people, projects and decisions; procedures that worked; lessons from mistakes. Most tasks need no note at all — then answer with empty lists.',
      NOT_NOTES,
      `Team notes are only for what every bot should know in every piece of work: the user, the business, the setup, shared conventions.${project ? ` What concerns project ${project.key} (${project.name}) only — its decisions, conventions, contacts, links, dates — goes in the project notes.` : ' Nothing that concerns one piece of work only goes in the team notes.'}`,
      'The summary goes in the global work journal. Keep squad-only conventions out of the summary, the shared team notes and the project notes.',
      ...(squad ? ['Save lasting conventions specific to this squad in its squad notes, including its review procedures and working agreements.'] : []),
      untilLine(today),
    ].join('\n'),
    user: [
      `# The bot's notes\n${notesBlock(notes)}`,
      `# Team notes\n${notesBlock(team)}`,
      ...(squad ? [`# Notes of squad ${squad.id} (${squad.name})\n${notesBlock(squad.notes ?? [])}`] : []),
      ...(project ? [`# Notes of project ${project.key} (${project.name})\n${notesBlock(project.notes ?? [])}`] : []),
      `# The task (${trigger})\n${clip(transcript)}`,
    ].join('\n\n'),
  };
}

/**
 * Tickets (tasks) whose title or one of whose reports contains every word of
 * `query` (case-insensitive, as `search` matches notes), most recently changed
 * first. A title hit wins over a report hit; a report hit carries the newest
 * matching report's status and a short snippet around the first word.
 * @param {string} query
 * @param {object[]} tickets - tickets in the shape of docs/PLAN-0.8.md §10
 * @param {{limit?: number}} [opts]
 * @returns {Array<{ticket: object, where: 'title'|'report', status?: string, snippet?: string}>}
 */
export function searchTickets(query, tickets, { limit = 10 } = {}) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hit = (text) => {
    const s = String(text ?? '').toLowerCase();
    return words.every((w) => s.includes(w));
  };
  const snippet = (text) => {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    const at = Math.max(0, s.toLowerCase().indexOf(words[0]) - 60);
    const cut = s.slice(at, at + 200);
    return `${at > 0 ? '…' : ''}${cut}${at + 200 < s.length ? '…' : ''}`;
  };
  const out = [];
  for (const t of [...(tickets ?? [])].sort((a, b) => (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0))) {
    if (!t?.id) continue;
    if (hit(t.title)) {
      out.push({ ticket: t, where: 'title' });
    } else {
      const report = [...(Array.isArray(t.reports) ? t.reports : [])].reverse().find((r) => hit(r?.text));
      if (report) out.push({ ticket: t, where: 'report', status: report.status, snippet: snippet(report.text) });
    }
    if (out.length >= limit) break;
  }
  return out;
}

/** Once a day per bot: tidy the notes with the last days of its journal. */
export function dreamBotPrompt({ bot, notes, journal, tz = 0, language = '', today = '' }) {
  return {
    system: [
      `You consolidate the long-term memory of ${bot.name} (@${bot.handle}), one of the user's AI bots${bot.bio ? ` — ${bot.bio}` : ''}, as it sleeps.`,
      'Merge notes that repeat each other, fix ones the journal shows are outdated, drop one-off or trivial notes, and add durable lessons or facts the journal reveals that are missing. Keep pinned notes as they are. Keep the list short and useful (well under 80 notes).',
      `Drop notes that only say: ${NOT_NOTES.replace(/^Never note /, '').replace(/: the journal.*$/, '')}. ${untilLine(today)} A note without one whose date has passed is dropped.`,
      'Answer with one JSON object and nothing else: {"notes": [<edits>]}',
      '',
      opsSpec,
      languageLine(language, { fix: true }),
    ].join('\n'),
    user: [`# Notes\n${notesBlock(notes)}`, `# Journal of recent tasks\n${clip(journal.map((j) => `${stamp(j.at, tz)} ${j.summary || j.title}`).join('\n'), 14_000) || '(none)'}`].join('\n\n'),
  };
}

/** Once a day for one squad. The caller supplies only this squad's journal and notes. */
export function dreamSquadPrompt({ squad, journal, date, tz = 0, language = '', today = '' }) {
  return {
    system: [
      `Consolidate the notes shared by members of ${squad.name} (${squad.id}) for ${date}. Keep lasting conventions that apply within this squad, such as its review procedures and working agreements.`,
      'Merge duplicates, correct outdated notes and use the journal to fill gaps. Drop one-off details and notes that concern only one project or bot. Leave pinned notes unchanged.',
      NOT_NOTES,
      `${untilLine(today)} Drop unpinned notes whose date has passed.`,
      'Answer with one JSON object and nothing else: {"notes": [<edits>]}',
      opsSpec,
      languageLine(language, { fix: true }),
    ].join('\n'),
    user: [
      `# Notes of squad ${squad.id} (${squad.name})\n${notesBlock(squad.notes ?? [])}`,
      `# Squad journal\n${clip(journal.map((j) => `${stamp(j.at, tz)} ${j.summary || j.title}`).join('\n'), 14_000) || '(none)'}`,
    ].join('\n\n'),
  };
}

/**
 * Once a day for the team: a digest of what every bot did, and the shared notes tidied; with `projects`
 * (Bots 0.16, `{key, name, notes}`) their notes tidied too, and a team note about one of them moved there.
 */
export function dreamTeamPrompt({ bots, team, journal, date, tz = 0, language = '', projects = [], today = '' }) {
  const name = (id) => {
    const b = bots.find((x) => x.id === id);
    return b ? `@${b.handle}` : 'a removed bot';
  };
  return {
    system: [
      "You keep the shared memory of the user's team of AI bots.",
      `Write the team's digest for ${date}: what was done (by whom), results worth remembering, what is still open or blocked, and what comes next — in Markdown, at most 1000 characters. Then tidy the shared team notes: merge repeats, drop outdated ones, add facts every bot should know that the journal shows.`,
      `Team notes are only for what every bot should know in every piece of work: the user, the business, the setup, shared conventions. Drop team notes that only say the state of work, a delivery, where a file is, or who is on the team (the journal, the board and the roster keep those).${projects.length ? ' A team note about one of the projects below only moves there: remove it from the team notes and add it to that project. Tidy each project\'s notes the same way.' : ' A team note about one piece of work only that is over is dropped.'}`,
      'Every bot reads the global digest and shared team notes. Keep squad-only conventions out of the digest, shared team notes and project notes, even when the journal mentions them during project work.',
      `${untilLine(today)} A note without one whose date has passed is dropped.`,
      `Answer with one JSON object and nothing else: {"digest": "…", "team": [<edits>]${projects.length ? ', "projects": {"<KEY>": [<edits>]}' : ''}}`,
      '',
      opsSpec,
      languageLine(language, { fix: true }),
    ].join('\n'),
    user: [
      `# Team: ${bots.map((b) => `@${b.handle} (${b.name})`).join(', ')}`,
      `# Team notes\n${notesBlock(team)}`,
      ...(projects.length ? [`# Projects\n${clip(projects.map((p) => `## ${p.key} · ${p.name}\n${notesBlock(p.notes ?? [])}`).join('\n\n'), 12_000)}`] : []),
      `# Journal for ${date}\n${clip(journal.map((j) => `${stamp(j.at, tz)} ${name(j.bot)}: ${j.summary || j.title}`).join('\n'), 16_000) || '(nothing happened)'}`,
    ].join('\n\n'),
  };
}

// --- the store ----------------------------------------------------------------------------

/** The memory files under `dir`. */
export function createMemory(dir) {
  const notesFile = join(dir, 'notes.json');
  const journalFile = join(dir, 'journal.jsonl');
  const digestsFile = join(dir, 'digests.json');
  const dreamFile = join(dir, 'dream.json');
  let state = { bots: {}, team: [], squads: {}, projects: {} };
  /** The JSON text of the notes file last read or written (#239) — `undefined` until the first read. */
  let seen;
  let journal = null;
  let journalSeen = '';
  const listeners = new Set();
  const readText = (p) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  };
  const parseJson = (text, d) => {
    if (text == null) return d;
    try {
      return JSON.parse(text);
    } catch {
      return d;
    }
  };
  const readJson = (p, d) => parseJson(readText(p), d);
  const writeJson = (p, v) => {
    mkdirSync(dir, { recursive: true });
    const text = JSON.stringify(v, null, 1);
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, p);
    return text;
  };
  /**
   * A file's version for the append-only journal, which may be big enough that re-reading
   * it on every call costs something (#239): a bigint stat keeps both `size` and the name
   * of the inode, and `mtimeNs` out of the float range `mtimeMs * 1e6` lands in.
   */
  const version = (p) => {
    try {
      const s = statSync(p, { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}`;
    } catch {
      return '-1';
    }
  };
  function reload() {
    // The text itself, never the file's stat (#239): a rewrite in the same millisecond,
    // of the same length, changes neither `mtimeMs` nor `size` — so a stat key can serve
    // the old notes forever (and `mtimeMs * 1e6` loses `size` to float rounding anyway,
    // since 1e18 is past Number.MAX_SAFE_INTEGER). Several processes may share the file,
    // so only what is on disk decides.
    const text = readText(notesFile);
    if (text === seen) return;
    seen = text;
    const raw = parseJson(text, {});
    const normalizeList = (list, prefix) => (Array.isArray(list) ? list : []).map((n) => normalizeNote(n, prefix)).filter(Boolean);
    const listsById = (rawLists, prefix, validId = () => true) => {
      const lists = Object.create(null);
      for (const [id, list] of Object.entries(rawLists ?? {})) if (validId(id)) lists[id] = normalizeList(list, prefix);
      return lists;
    };
    state = {
      bots: listsById(raw?.bots, 'n'),
      team: normalizeList(raw?.team, 't'),
      squads: listsById(raw?.squads, 's', (id) => TEAM_ID_RE.test(id)),
      projects: listsById(raw?.projects, 'p', isProjectScope),
    };
  }
  function save() {
    seen = writeJson(notesFile, state);
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // A listener never breaks a write.
      }
    }
  }
  function storageFor(scope) {
    if (scope === 'team') return { lists: state, key: 'team', prefix: 't', cap: TEAM_CAP };
    if (typeof scope === 'string' && scope.startsWith('squad:')) {
      const key = scope.slice('squad:'.length);
      if (!TEAM_ID_RE.test(key)) throw new Error('invalid squad id');
      return { lists: state.squads, key, prefix: 's', cap: SQUAD_CAP };
    }
    if (isProjectScope(scope)) return { lists: state.projects, key: scope, prefix: 'p', cap: PROJECT_CAP };
    return { lists: state.bots, key: scope, prefix: 'n', cap: BOT_CAP };
  }
  function readJournal() {
    const now = version(journalFile);
    if (journal && now === journalSeen) return journal;
    journalSeen = now;
    journal = [];
    try {
      for (const line of readFileSync(journalFile, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          journal.push(JSON.parse(line));
        } catch {
          // A torn line.
        }
      }
    } catch {
      // None yet.
    }
    return journal;
  }

  return {
    dir,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Notes of a bot or project (its id), all bots ('team'), or one squad (squadScope(teamId)). */
    notes(scope) {
      reload();
      const { lists, key } = storageFor(scope);
      return (lists[key] ?? []).map((n) => ({ ...n }));
    },
    /** Apply edits; returns {added, updated, removed}. */
    edit(scope, ops, options = {}) {
      reload();
      const { lists, key, prefix, cap } = storageFor(scope);
      const r = applyOps(lists[key] ?? [], normalizeOps(ops), { prefix, cap, ...options });
      lists[key] = r.notes;
      if (r.added + r.updated + r.removed > 0 || ops.length) save();
      return { added: r.added, updated: r.updated, removed: r.removed, touched: r.touched };
    },
    /** One note as the user wrote it in the panel (add when no id), or its pin. */
    put(scope, note) {
      reload();
      const { lists, key, prefix, cap } = storageFor(scope);
      const list = lists[key] ?? [];
      const text = clean(note.text);
      if (looksSecret(text)) throw new Error('that looks like a secret; memory never stores keys, passwords or tokens');
      const existing = note.id ? list.find((n) => n.id === note.id) : null;
      if (note.id && !existing) throw new Error('no such note');
      if (existing) {
        if (text) existing.text = text;
        if (KINDS.includes(note.kind)) existing.kind = note.kind;
        if ('until' in note) {
          if (cleanDay(note.until)) existing.until = cleanDay(note.until);
          else delete existing.until;
        }
        if (typeof note.pinned === 'boolean') {
          if (note.pinned) existing.pinned = true;
          else delete existing.pinned;
        }
        existing.updated = Date.now();
        save();
        return { ...existing };
      }
      if (!text) throw new Error('write the note first');
      const n = normalizeNote({ text, kind: note.kind, pinned: note.pinned === true, source: note.source ?? 'user', until: note.until }, prefix);
      const dup = list.find((x) => same(x.text, n.text));
      if (dup) return { ...dup };
      list.push(n);
      lists[key] = list.length > cap ? applyOps(list, [], { cap }).notes : list;
      save();
      return { ...n };
    },
    /**
     * Put notes in as they are, ids kept: a note list coming from another install (issue #149).
     *
     * A note whose id is here is left alone (`conflict: 'skip'`, the default), or replaced
     * (`'overwrite'`), or filled in with what it lacks (`'merge'`); a note that says the same as
     * one here is left alone too, since it is nothing new. A note that looks like a secret never
     * comes in.
     * @param {string} scope
     * @param {object[]} rows
     * @param {{conflict?: 'skip'|'overwrite'|'merge'}} [options]
     * @returns {{added: number, skipped: number, merged: number, conflicts: string[]}}
     */
    adopt(scope, rows, { conflict = 'skip' } = {}) {
      reload();
      const { lists, key, prefix, cap } = storageFor(scope);
      const list = lists[key] ?? [];
      const out = { added: 0, skipped: 0, merged: 0, conflicts: [] };
      const next = list.slice();
      for (const raw of Array.isArray(rows) ? rows : []) {
        const n = normalizeNote(raw, prefix);
        if (!n || looksSecret(n.text)) continue;
        // A note that is here: the same id, or the same thing said in other words.
        const at = next.findIndex((x) => x.id === n.id);
        const known = at !== -1 ? at : next.findIndex((x) => same(x.text, n.text));
        if (known !== -1) {
          const local = next[known];
          if (conflict === 'overwrite') {
            next[known] = { ...n, id: local.id, pinned: n.pinned === true ? true : local.pinned };
            out.merged += 1;
          } else if (conflict === 'merge') {
            // The local note stays; what it lacks is filled in.
            if (!local.until && n.until) local.until = n.until;
            if (n.pinned === true) local.pinned = true;
            out.merged += 1;
          } else {
            out.skipped += 1;
            out.conflicts.push(n.text.slice(0, 40));
          }
          continue;
        }
        next.push(n);
        out.added += 1;
      }
      if (out.added || out.merged) {
        lists[key] = next.length > cap ? applyOps(next, [], { cap }).notes : next;
        save();
      }
      return out;
    },
    remove(scope, id) {
      reload();
      const { lists, key } = storageFor(scope);
      const list = lists[key] ?? [];
      const next = list.filter((n) => n.id !== id);
      if (next.length === list.length) return false;
      lists[key] = next;
      save();
      return true;
    },
    /** Forget the notes of one hired or custom team. */
    dropSquad(teamId) {
      reload();
      if (!state.squads[teamId]) return;
      delete state.squads[teamId];
      save();
    },
    /** Forget a removed project's notes (Bots 0.16). */
    dropProject(projectId) {
      reload();
      if (!state.projects[projectId]) return;
      delete state.projects[projectId];
      save();
    },
    /** The projects that hold notes, by id. */
    projectIds() {
      reload();
      return Object.keys(state.projects).filter((id) => state.projects[id].length > 0);
    },
    /**
     * Remove the notes whose last day is before `today` (YYYY-MM-DD), in every scope; a pinned one stays.
     * Returns how many went.
     */
    prune(today) {
      reload();
      let gone = 0;
      const keep = (list) => {
        const next = list.filter((n) => !expired(n, today));
        gone += list.length - next.length;
        return next;
      };
      state.team = keep(state.team);
      for (const lists of [state.bots, state.squads, state.projects]) {
        for (const [id, list] of Object.entries(lists)) lists[id] = keep(list);
      }
      if (gone) save();
      return gone;
    },
    /** Forget everything a removed bot kept (its journal lines stay for the team digest). */
    dropBot(botId) {
      reload();
      if (!state.bots[botId]) return;
      delete state.bots[botId];
      save();
    },
    addJournal(entry) {
      const row = { id: newId('j'), at: Date.now(), ...entry, summary: clean(entry.summary).slice(0, 400), title: clean(entry.title).slice(0, 200) };
      const all = readJournal();
      all.push(row);
      try {
        mkdirSync(dir, { recursive: true });
        if (all.length > KEEP_JOURNAL * 1.2) {
          journal = all.slice(-KEEP_JOURNAL);
          writeFileSync(journalFile, journal.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
        } else appendFileSync(journalFile, JSON.stringify(row) + '\n', 'utf8');
        journalSeen = version(journalFile);
      } catch {
        // A lost line.
      }
      for (const fn of listeners) {
        try {
          fn();
        } catch {
          // Ignored.
        }
      }
      return row;
    },
    /** Journal lines, oldest first: of one bot (`bot`), since a time, at most `limit`. */
    journal({ bot = '', since = 0, until = Infinity, limit = 200 } = {}) {
      const rows = readJournal().filter((j) => (!bot || j.bot === bot) && j.at >= since && j.at < until);
      return rows.slice(-Math.max(1, limit));
    },
    digests() {
      const d = readJson(digestsFile, []);
      return Array.isArray(d) ? d : [];
    },
    addDigest(digest) {
      const all = this.digests().filter((d) => d.date !== digest.date);
      all.push({ date: digest.date, text: String(digest.text ?? '').trim().slice(0, 4000), at: Date.now() });
      all.sort((a, b) => a.date.localeCompare(b.date));
      writeJson(digestsFile, all.slice(-KEEP_DIGESTS));
      return all[all.length - 1];
    },
    dreamState() {
      return readJson(dreamFile, {});
    },
    setDreamState(v) {
      writeJson(dreamFile, v);
    },
    /**
     * Notes and journal lines that contain every word of `query` (case-insensitive). `squad` and
     * `projects` select additional note lists by team id and project ids respectively.
     */
    search(query, { bot = '', squad = '', projects = [], limit = 20 } = {}) {
      reload();
      const words = String(query ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const hit = (text) => {
        const s = String(text ?? '').toLowerCase();
        return words.length > 0 && words.every((w) => s.includes(w));
      };
      const notes = [
        ...(bot ? (state.bots[bot] ?? []).map((n) => ({ scope: 'self', ...n })) : []),
        ...state.team.map((n) => ({ scope: 'team', ...n })),
        ...(state.squads[squad] ?? []).map((n) => ({ scope: 'squad', squad, ...n })),
        ...projects.flatMap((id) => (state.projects[id] ?? []).map((n) => ({ scope: 'project', project: id, ...n }))),
      ].filter((n) => hit(n.text));
      const lines = readJournal()
        .filter((j) => hit(`${j.title} ${j.summary}`))
        .slice(-limit)
        .reverse();
      const digests = this.digests()
        .filter((d) => hit(d.text))
        .slice(-5)
        .reverse();
      return { notes: notes.slice(0, limit), journal: lines, digests };
    },
    /** The prompt section of `bot`; `project` (`{id, key, name}`, Bots 0.16): the project its conversation works on. */
    promptFor(bot, { tz = 0, now = Date.now(), project } = {}) {
      reload();
      const digests = this.digests();
      const proj = project?.id ? { key: project.key, name: project.name, notes: state.projects[project.id] ?? [] } : undefined;
      const teamId = squadOf(bot);
      return memoryText({
        bot, notes: state.bots[bot.id] ?? [], team: state.team,
        squad: teamId ? { id: teamId, notes: state.squads[teamId] ?? [] } : undefined,
        project: proj, journal: this.journal({ bot: bot.id, limit: PROMPT_BUDGET.journal }),
        digest: digests[digests.length - 1] ?? null, tz, today: day(now, tz),
      });
    },
    /** Local date (YYYY-MM-DD) in zone offset `tz` minutes. */
    dayOf: (ms, tz = 0) => day(ms, tz),
  };
}
