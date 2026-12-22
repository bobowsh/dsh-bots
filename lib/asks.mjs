/**
 * A bot's question (`ask_user_question`) in a chat app: what the chat hears, and how a reply there
 * is read as the answer (Bots 0.29). The host keeps which questions wait and where they were posted
 * (index.js, "questions a bot asks"); this file is only words.
 *
 * A question's options are numbered. A reply answers it with a number, an option's own words, or
 * (the host decides when) anything else as the person's own answer. Several questions of one call
 * are asked one after another. A tool approval is answered in a private chat with a clear word
 * (`approvalWord`: "允许" / "allow", "拒绝" / "reject"), in a group only in DeepSeek Harness; a plan
 * review only in DeepSeek Harness (Bots 0.30).
 */

/** Whether a bot speaks Chinese: its name or persona is written in it. */
export const zhBot = (bot) => /[一-鿿]/.test(`${bot?.name ?? ''}${bot?.persona ?? ''}`);

const MAX_DETAIL = 1500;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cut = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/**
 * A question's short header before it ("口吻：用什么口吻？"). A header that is a sentence of its own ("这版文案用什么口吻？")
 * says what the question says, and is left out; one that ends in a colon stands on its own line.
 */
function headed(header, zh) {
  const h = oneLine(header);
  if (!h || /[.。!！?？]$/.test(h)) return '';
  return /[:：]$/.test(h) ? `${h}\n` : `${h}${zh ? '：' : ': '}`;
}

/**
 * What a chat hears when a bot waits for the person there: question `at` (from 0) of `questions`,
 * with its options numbered and how to answer. For a tool waiting for approval (`approval`: its text
 * by language in `display`) or a plan to review (`native`), what waits and that Harness takes it.
 * @param {{name: string, handle: string, persona?: string}} bot
 * @param {{question: string, header?: string, detail?: string, options?: {label: string, description?: string}[], multiSelect?: boolean}[]} questions
 * @param {{approval?: {display?: Record<string, string>} | null, native?: boolean, at?: number, direct?: boolean, front?: string}} [opts]
 *   `direct`: a private chat (elsewhere the person must reply to the message for the bot to hear them);
 *   `front`: the handle of the bot the chat belongs to, for a message about something else
 */
export function askNoticeText(bot, questions, { approval = null, native = false, at = 0, direct = true, front = '' } = {}) {
  const zh = zhBot(bot);
  const list = questions ?? [];
  if (approval) {
    const what = (zh ? approval.display?.zh : null) ?? approval.display?.en ?? list[0]?.question ?? '';
    if (direct)
      return [
        zh ? `${bot.name}（@${bot.handle}）等你批准：` : `${bot.name} (@${bot.handle}) is waiting for your approval:`,
        '',
        what,
        '',
        zh ? '回复「允许」，它就做这一次；回复「拒绝」，它就不做。也可以在 DeepSeek Harness 里处理。' : 'Reply "allow" to let it do this once, or "reject" to stop it. You can also decide in DeepSeek Harness.',
      ].join('\n');
    return [
      zh ? `${bot.name}（@${bot.handle}）在 DeepSeek Harness 里等你批准：` : `${bot.name} (@${bot.handle}) is waiting for your approval in DeepSeek Harness:`,
      '',
      what,
      '',
      zh ? '请到 DeepSeek Harness 里允许或拒绝（Bots 面板里也可以）。群里回复不算数，私聊里才能直接回复。' : 'Allow or reject it in DeepSeek Harness (the Bots panel has it too). A reply in a group does not count; in a private chat it does.',
    ].join('\n');
  }
  if (native) {
    const lines = [zh ? `${bot.name}（@${bot.handle}）在 DeepSeek Harness 里等你审阅：` : `${bot.name} (@${bot.handle}) is waiting for your review in DeepSeek Harness:`];
    for (const q of list) lines.push('', q.question);
    lines.push('', zh ? '请到 DeepSeek Harness 的会话里处理，在这里回复不算数。' : 'Review it in the DeepSeek Harness conversation; a reply here does not count.');
    return lines.join('\n');
  }
  const q = list[at] ?? {};
  const options = q.options ?? [];
  const count = list.length > 1 ? (zh ? `（第 ${at + 1} 题，共 ${list.length} 题）` : ` (question ${at + 1} of ${list.length})`) : '';
  const lines = [zh ? `${bot.name}（@${bot.handle}）想问你${count}：` : `${bot.name} (@${bot.handle}) asks you${count}:`, '', `${headed(q.header, zh)}${q.question ?? ''}`];
  if (q.detail) lines.push('', cut(String(q.detail).trim(), MAX_DETAIL));
  if (options.length) lines.push('');
  options.forEach((o, i) => lines.push(`${i + 1}. ${oneLine(o.label)}${o.description ? (zh ? `：${oneLine(o.description)}` : `: ${oneLine(o.description)}`) : ''}`));
  let how;
  if (zh) {
    const where = direct ? '直接回复' : '回复这条消息，写';
    how = !options.length ? (direct ? '直接回复你的答案就行。' : '回复这条消息，写上你的答案就行。') : q.multiSelect ? `${where}编号就行，可以选几个（比如 1、2），也可以写你自己的答案。` : `${where}编号就行，也可以写你自己的答案。`;
    if (direct && front) how += `想先说别的事，用 @${front} 开头。`;
  } else {
    const where = direct ? 'Reply with' : 'Reply to this message with';
    how = !options.length ? `${where} your answer.` : q.multiSelect ? `${where} one or more numbers (such as 1, 2), or with your own answer.` : `${where} a number, or with your own answer.`;
    if (direct && front) how += ` For anything else, start with @${front}.`;
  }
  lines.push('', how);
  return lines.join('\n');
}

/** Full-width digits and punctuation as plain ones, a keycap digit as its digit. */
const plain = (s) => String(s ?? '').normalize('NFKC').replace(/[\uFE0F\u20E3]/g, '');
/** Words compared: width and case folded, spaces closed up, closing punctuation and a "(recommended)" note left out. */
const fold = (s) =>
  oneLine(plain(s))
    .toLowerCase()
    .replace(/\s*\((?:recommended|推荐)\)\s*$/, '')
    .replace(/[\s.。!,;]+$/, '')
    .trim();

const HAN_DIGITS = '一二三四五六七八九十';
/** The option number a reply says ("2", "2.", "第二个", "选 2", "option 2"), from 1, or 0. */
function numberIn(text) {
  const m = /^(?:我?选项?|第|option|no\.?|#)?\s*(\d{1,2}|[一二三四五六七八九十])\s*(?:个|项|号|\)|、)?$/.exec(fold(text).replace(/^我?选第/, '第'));
  return !m ? 0 : HAN_DIGITS.includes(m[1]) ? HAN_DIGITS.indexOf(m[1]) + 1 : Number(m[1]);
}

/**
 * The options of `q` a reply names, by their words or numbers: `{selected, by: 'label' | 'number'}`, or
 * null when it names none (it may still be the person's own answer). Every part of a reply that
 * lists several must name one, and only a multi-select question takes several.
 */
export function pickOptions(q, text) {
  const options = Array.isArray(q?.options) ? q.options : [];
  if (!options.length || !oneLine(text)) return null;
  const one = (part) => {
    const words = fold(part);
    const byLabel = options.filter((o) => fold(o.label) === words);
    if (words && byLabel.length === 1) return { label: byLabel[0].label, by: 'label' };
    const n = numberIn(part);
    return n >= 1 && n <= options.length ? { label: options[n - 1].label, by: 'number' } : null;
  };
  const whole = one(text);
  if (whole) return { selected: [whole.label], by: whole.by };
  if (!q.multiSelect) return null;
  // "1,3", "1、3", "1 和 3", "1 3"; labels with spaces in them only between commas.
  const listed = plain(text).split(/\s*(?:[,、;\n]|和|及|\band\b|&|\+)\s*/i).filter(Boolean);
  const spaced = oneLine(plain(text)).split(' ');
  for (const parts of [listed, spaced]) {
    if (parts.length < 2) continue;
    const found = parts.map(one);
    if (found.every(Boolean)) return { selected: [...new Set(found.map((f) => f.label))], by: found.every((f) => f.by === 'label') ? 'label' : 'number' };
  }
  return null;
}

const ALLOW = new Set(['允许', '允许一次', '允许这一次', '批准', 'allow', 'allow once', 'allow it', 'approve']);
const REJECT = new Set(['拒绝', '不允许', '不批准', 'reject', 'deny', "don't allow", 'do not allow']);
/**
 * What a reply decides about a tool waiting for approval: 'allowed-once', 'rejected', or null. Only a clear
 * word counts ("允许", "allow"; "拒绝", "reject"), never a number, "yes" or "ok", so a message about
 * something else never lets a tool run.
 */
export function approvalWord(text) {
  const w = fold(text).replace(/[’`]/g, "'");
  return ALLOW.has(w) ? 'allowed-once' : REJECT.has(w) ? 'rejected' : null;
}

/** What a chat hears once its reply decided an approval. */
export function decidedText(bot, outcome) {
  const zh = zhBot(bot);
  if (outcome === 'allowed-once') return zh ? `好的，已允许 ${bot.name} 做这一次。` : `Done: ${bot.name} may do it this once.`;
  return zh ? `好的，已拒绝，${bot.name} 不会做这件事。` : `Done: rejected, ${bot.name} will not do it.`;
}

/** An answer in words: the options picked (without their "(recommended)" note), or what the person wrote. */
export const answerWords = (a) => [...(a?.selected ?? []).map((s) => s.replace(/\s*[(（](?:recommended|推荐)[)）]\s*$/i, '')), ...(a?.custom ? [a.custom] : [])].join(', ');

/** What a chat hears once its reply was taken as the answer, so a wrong one is seen at once. */
export function answeredText(bot, questions, answers) {
  const zh = zhBot(bot);
  const named = (label) => label + (/[?？]$/.test(label) ? ' ' : zh ? '：' : ': ');
  const said = questions.map((q) => ({ q, words: cut(oneLine(answerWords(answers.find((a) => a.id === q.id))), 200) }));
  if (said.length === 1) return zh ? `收到，已经告诉 ${bot.name}：${said[0].words}` : `Got it, I told ${bot.name}: ${said[0].words}`;
  return [zh ? `收到，已经告诉 ${bot.name}：` : `Got it, I told ${bot.name}:`, ...said.map(({ q, words }) => `- ${named(oneLine(q.header || q.question))}${words}`)].join('\n');
}

/** What a chat hears when several questions wait there and a reply does not say which one it answers. */
export function whichAskText(bot, waiting) {
  const zh = zhBot(bot);
  return [
    zh ? `现在有 ${waiting.length} 个问题在等你，我分不清你回答的是哪一个：` : `${waiting.length} questions are waiting for you, and I can't tell which one this answers:`,
    ...waiting.map((w) => `- ${w.bot.name}${zh ? '：' : ': '}${cut(oneLine(w.question), 120)}`),
    zh ? '请引用（回复）那条提问，再写答案。' : 'Reply to the question itself with your answer.',
  ].join('\n');
}

/** What a chat hears when its answer could not be handed over. */
export function notAnsweredText(bot, reason) {
  return zhBot(bot) ? `没能把这个回答交给 ${bot.name}：${reason}` : `Your answer did not reach ${bot.name}: ${reason}`;
}
