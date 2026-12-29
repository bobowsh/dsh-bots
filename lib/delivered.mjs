/**
 * Files a bot handed over (Bots 0.22): what Harness's `present` tool recorded in the bot's
 * Session (a `deliverables/presented` event). The panel shows each as a card on the reply it came
 * with. A delivery keeps where Harness recorded it (`sessionId`, the event's `seq`, the file's
 * `index` in it): Harness opens the file by those, and only a file recorded so is opened or
 * downloaded. Nothing of the file is copied; it is opened where it is.
 */
import { statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

/** Deliveries one message carries at most (Harness's `present` takes eight a call). */
export const MAX_DELIVERED = 10;
const MAX_PATH = 1024;
const MAX_DESCRIPTION = 300;

const coordinate = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : -1);
const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/[\0\r\n]+/g, ' ').trim().slice(0, max) : '');

/** One delivery as a message or a report keeps it, or null when it is not one. */
export function cleanDelivered(f) {
  if (!f || typeof f !== 'object') return null;
  const path = typeof f.path === 'string' ? f.path : '';
  if (!path || path.length > MAX_PATH || /[\0\r\n]/.test(path) || !isAbsolute(path)) return null;
  const sessionId = typeof f.sessionId === 'string' && /^[^\0\r\n/?#]{1,200}$/.test(f.sessionId) ? f.sessionId : '';
  const seq = coordinate(f.seq);
  const index = coordinate(f.index);
  if (!sessionId || seq < 0 || index < 0) return null;
  const description = cleanText(f.description, MAX_DESCRIPTION);
  return { path, name: basename(path) || path, ...(description ? { description } : {}), sessionId, seq, index };
}

/** The key of a delivery: where Harness recorded it. */
export const deliveredKey = (f) => `${f.sessionId}\n${f.seq}\n${f.index}`;

/** A path with `/` as its separator, whichever one the host writes (Windows keeps `\`, #253). */
const slashed = (p) => String(p).split('\\').join('/');

/**
 * A list of deliveries, without bad ones or repeats: the first ten. A file handed over more than
 * once (presented again, or by the task it came from and again by the bot passing it on) is one
 * card, where it first came, as it was last recorded.
 */
export function deliveredRefs(list) {
  const seen = new Map();
  for (const f of (Array.isArray(list) ? list : []).map(cleanDelivered).filter(Boolean)) seen.set(f.path, f);
  return [...seen.values()].slice(0, MAX_DELIVERED);
}

/**
 * The deliveries of one `deliverables/presented` event of `sessionId` (Harness records the files
 * `present` declared with their full paths); a file recorded with a relative path is left out.
 */
export function deliveredOf(sessionId, event) {
  const files = event?.type === 'deliverables/presented' && Array.isArray(event.data?.files) ? event.data.files : [];
  return deliveredRefs(files.map((f, index) => ({ path: f?.path, description: f?.description, sessionId, seq: event.seq, index })));
}

/**
 * The deliveries among `list` that `names` names (a bot's `bot_reply`): each by its full path, its
 * name, or a path that ends with what was named. Throws, naming what there is, when a name matches
 * none or more than one.
 */
export function pickDelivered(list, names) {
  const wanted = [...new Set((Array.isArray(names) ? names : [names]).map((n) => (typeof n === 'string' ? n.trim() : '')).filter(Boolean))];
  if (!wanted.length) return [];
  const all = deliveredRefs(list);
  const what = () => (all.length ? `Files presented in this turn: ${all.map((f) => f.path).join(', ')}.` : 'No file was presented in this turn: present it with the `present` tool first, then reply with it.');
  const out = [];
  for (const name of wanted) {
    const exact = all.filter((f) => f.path === name);
    // A name given with either separator finds the file, whichever separator its path was recorded with.
    const tail = `/${slashed(name).replace(/^\.?\/+/, '')}`;
    const found = exact.length ? exact : all.filter((f) => f.name === name || slashed(f.path).endsWith(tail));
    const paths = new Set(found.map((f) => f.path));
    if (paths.size === 0) throw new Error(`"${name}" is no file presented in this turn. ${what()}`);
    if (paths.size > 1) throw new Error(`"${name}" names more than one presented file: give its full path. ${what()}`);
    out.push(...found);
  }
  return deliveredRefs(out);
}

/** A delivery as the panel shows it: `missing` once the file is no longer there. */
export function deliveredView(f, { isFile = fileThere } = {}) {
  return isFile(f.path) ? { ...f } : { ...f, missing: true };
}

function fileThere(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The `Content-Disposition` of a download named `name` (any language, safely quoted). */
export function attachmentHeader(name) {
  const plain = String(name ?? 'file').replace(/[^\x20-\x7e]|["\\]/g, '_') || 'file';
  const encoded = encodeURIComponent(String(name ?? 'file')).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}
