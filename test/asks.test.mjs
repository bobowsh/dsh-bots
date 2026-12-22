import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answeredText, approvalWord, askNoticeText, decidedText, notAnsweredText, pickOptions, whichAskText } from '../lib/asks.mjs';

const echo = { name: 'Echo 增长', handle: 'echo' };
const forge = { name: 'Forge', handle: 'forge' };
const TONE = { id: 'tone', header: '口吻', question: '用什么口吻？', options: [{ label: '轻松口语（推荐）', description: '像朋友聊天' }, { label: '专业严谨' }, { label: '3 段短句' }] };

test('a question in a chat: its options numbered, how to answer, in the bot\'s language', () => {
  assert.equal(
    askNoticeText(echo, [TONE], { front: 'atlas' }),
    'Echo 增长（@echo）想问你：\n\n口吻：用什么口吻？\n\n1. 轻松口语（推荐）：像朋友聊天\n2. 专业严谨\n3. 3 段短句\n\n直接回复编号就行，也可以写你自己的答案。想先说别的事，用 @atlas 开头。',
  );
  // In a group the bot hears only what is said to it.
  assert.match(askNoticeText(echo, [TONE], { direct: false, front: 'atlas' }), /\n\n回复这条消息，写编号就行，也可以写你自己的答案。$/);
  assert.match(askNoticeText(forge, [{ ...TONE, multiSelect: true }], { direct: false }), /Reply to this message with one or more numbers \(such as 1, 2\), or with your own answer\.$/);
  assert.match(askNoticeText(echo, [{ question: '叫什么？' }, TONE], { at: 0 }), /^Echo 增长（@echo）想问你（第 1 题，共 2 题）：\n\n叫什么？\n\n直接回复你的答案就行。$/);
  assert.match(askNoticeText(echo, [{ question: '叫什么？' }, TONE], { at: 1 }), /（第 2 题，共 2 题）：\n\n口吻/);
  // A header that is a sentence says what the question says: left out. One ending in a colon has its own line.
  assert.match(askNoticeText(echo, [{ header: '这版文案用什么口吻？', question: '小林，这次的文案你想用哪种口吻？' }]), /想问你：\n\n小林，这次的文案你想用哪种口吻？\n\n/);
  assert.match(askNoticeText(echo, [{ header: '关于口吻：', question: '先写预告的话，用哪种？' }]), /\n\n关于口吻：\n先写预告的话，用哪种？\n\n/);
  // What the question rests on is there too: the person may be far from the computer.
  assert.match(askNoticeText(forge, [{ question: 'Ship it?', detail: 'Two tests are flaky.' }]), /Ship it\?\n\nTwo tests are flaky\.\n\nReply with your answer\.$/);
  // A plan review is still Harness's.
  assert.match(askNoticeText(forge, [{ question: 'Approve the plan?' }], { native: true }), /waiting for your review in DeepSeek Harness:\n\nApprove the plan\?\n\n.*a reply here does not count\.$/);
});

test('a reply names an option by its number or its words, however it is typed', () => {
  const pick = (text, q = TONE) => pickOptions(q, text)?.selected;
  for (const text of ['1', '1.', '１', '1、', '1️⃣', '第一个', '第1个', '选 1', '我选第1个', '轻松口语', '轻松口语（推荐）', '轻松口语。', 'option 1', '一']) assert.deepEqual(pick(text), ['轻松口语（推荐）'], text);
  for (const text of ['2', '选二', '专业严谨！']) assert.deepEqual(pick(text), ['专业严谨'], text);
  // An option's own words before its number.
  assert.deepEqual(pick('3', { options: [{ label: '5' }, { label: '3' }, { label: '1' }] }), ['3']);
  assert.equal(pickOptions({ options: [{ label: '5' }, { label: '3' }] }, '3').by, 'label');
  // The person's own answer names none.
  for (const text of ['4', '0', '12 条', '1 和 2 都行', '1, 2', '口语一点，但别太随便', '', '   ', '第二天再说', '一般般']) assert.equal(pick(text), undefined, text);
  assert.equal(pickOptions({ question: 'Name?' }, '1'), null);
  const many = { ...TONE, multiSelect: true };
  for (const text of ['1,2', '1，2', '1、2', '1 2', '1 和 2', '1 and 2', '1+2', '轻松口语、专业严谨', '1\n2', '1, 专业严谨', '1,2,2']) assert.deepEqual(pick(text, many), ['轻松口语（推荐）', '专业严谨'], text);
  assert.deepEqual(pick('3', many), ['3 段短句']);
  assert.equal(pick('1, 9', many), undefined);
  assert.equal(pick('1, 其他再说', many), undefined);
});

test('the chat hears what was taken as the answer, or that it cannot tell which question', () => {
  assert.equal(answeredText(echo, [TONE], [{ id: 'tone', selected: ['专业严谨'] }]), '收到，已经告诉 Echo 增长：专业严谨');
  assert.equal(answeredText(echo, [TONE], [{ id: 'tone', selected: ['轻松口语（推荐）'] }]), '收到，已经告诉 Echo 增长：轻松口语');
  assert.equal(answeredText(echo, [TONE, { id: 'n', question: '叫什么？' }], [{ id: 'tone', selected: ['专业严谨'] }, { id: 'n', selected: [], custom: 'Apollo' }]), '收到，已经告诉 Echo 增长：\n- 口吻：专业严谨\n- 叫什么？ Apollo');
  assert.match(whichAskText(echo, [{ bot: echo, question: 'A？' }, { bot: forge, question: 'B?' }]), /^现在有 2 个问题在等你.*\n- Echo 增长：A？\n- Forge：B\?\n请引用（回复）那条提问，再写答案。$/);
  assert.equal(notAnsweredText(forge, 'gone'), 'Your answer did not reach Forge: gone');
});

test('only a clear word decides a tool approval (0.30)', () => {
  for (const w of ['允许', '允许。', '允许一次', '批准', 'Allow', 'allow once', 'ALLOW!', 'approve']) assert.equal(approvalWord(w), 'allowed-once', w);
  for (const w of ['拒绝', '不允许', 'reject', 'Deny.', "don't allow", 'don’t allow']) assert.equal(approvalWord(w), 'rejected', w);
  for (const w of ['1', 'yes', 'ok', '好', '可以', 'allow it to delete everything', '允许吗？', 'no']) assert.equal(approvalWord(w), null, w);
  assert.equal(decidedText({ name: 'Forge 开发', handle: 'forge' }, 'allowed-once'), '好的，已允许 Forge 开发 做这一次。');
  assert.equal(decidedText({ name: 'Forge', handle: 'forge' }, 'rejected'), 'Done: rejected, Forge will not do it.');
});
