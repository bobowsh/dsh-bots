import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { personaOptimizePrompt, cleanOptimizedPersona } from '../lib/prompt.mjs';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'bots-persona-route-'));
const { apply } = await import('../index.js');

/** Minimal Harness stand-in that lets `apply` mount its panel routes and inject `complete`. */
function harness(deps = {}, services = {}) {
  const emptyAgents = { list: () => [], get: () => undefined };
  const ctx = {
    get: (name) => services[name],
    on() {},
    effect() {},
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    inject(names, fn) {
      if (names.includes('webServer')) return; // no real server; `api.request` drives the routes
      fn({ ...ctx, agents: emptyAgents, effect: (f) => f(), commandUi: { decorate: () => () => {} } });
    },
  };
  return apply(ctx, {}, {
    prices: false,
    sweep: false,
    startupPumpMs: 5,
    mobile: { defaultPort: 0, tailnetAddresses: () => [] },
    ...deps,
  });
}

test('personaOptimizePrompt: Chinese persona keeps Chinese, second person, context and guardrails', () => {
  const p = personaOptimizePrompt({ persona: '你是助手，帮忙查资料', name: '研究员', bio: '调查研究', role: 'bot', lang: 'zh' });
  assert.equal(typeof p.system, 'string');
  assert.equal(typeof p.user, 'string');
  // The whole request is in Chinese and keeps the original persona verbatim as material to rewrite.
  assert.match(p.system + p.user, /中文/);
  assert.match(p.user, /你是助手，帮忙查资料/);
  assert.match(p.user, /研究员/);
  assert.match(p.user, /调查研究/);
  // Guardrails: second person, faithful to the original meaning, do not invent, stay short, structured.
  assert.match(p.system, /第二人称|你是/);
  assert.match(p.system, /原意|不改变|保持/);
  assert.match(p.system, /不(要)?(编造|虚构|添加)/);
  assert.match(p.system, /简洁|长度|简短|篇幅/);
});

test('personaOptimizePrompt: English persona keeps English and the same rules', () => {
  const p = personaOptimizePrompt({ persona: 'You dig into topics and report back.', name: 'Scout', bio: 'Researcher', role: 'bot', lang: 'en' });
  assert.match(p.system + p.user, /English/);
  assert.match(p.user, /You dig into topics and report back\./);
  assert.match(p.user, /Scout/);
  assert.match(p.user, /Researcher/);
  assert.match(p.system, /second person|you are/i);
  assert.match(p.system, /not invent|fabricat|don't invent/i);
});

test('personaOptimizePrompt: role context is only added when present, no crash on sparse input', () => {
  const p = personaOptimizePrompt({ persona: '你是…', name: '', bio: '', role: '', lang: 'zh' });
  assert.ok(p.system);
  assert.ok(p.user.includes('你是…'));
  // Empty optional context must not produce dangling "Name: " lines.
  assert.doesNotMatch(p.user, /名字：\s*\n/);
  assert.doesNotMatch(p.user, /简介：\s*\n/);
  assert.doesNotMatch(p.user, /角色：\s*\n/);
});

test('personaOptimizePrompt: the rewrite target is clearly separated from the context', () => {
  const p = personaOptimizePrompt({ persona: 'ORIGINAL TEXT', name: 'N', bio: 'B', lang: 'en' });
  // The model must know exactly what to rewrite and to return only the rewrite.
  assert.match(p.user, /ORIGINAL TEXT/);
  assert.match(p.system + p.user, /only|just the|return|output/i);
});

test('cleanOptimizedPersona: strips code fences and surrounding blanks, keeps inner newlines', () => {
  assert.equal(cleanOptimizedPersona('  ```markdown\n你是研究员，\n善于检索。\n```  '), '你是研究员，\n善于检索。');
  assert.equal(cleanOptimizedPersona('\n\n  你是助手。  \n\n'), '你是助手。');
  assert.equal(cleanOptimizedPersona('line1\nline2'), 'line1\nline2');
});

test('cleanOptimizedPersona: empty / whitespace returns empty string', () => {
  assert.equal(cleanOptimizedPersona(''), '');
  assert.equal(cleanOptimizedPersona('   \n\t '), '');
  assert.equal(cleanOptimizedPersona(null), '');
});

test('cleanOptimizedPersona: caps an overwrought reply to a reasonable length', () => {
  const long = '你是助手。'.repeat(500);
  const out = cleanOptimizedPersona(long, 4000);
  assert.ok(out.length <= 4000);
});

// --- the panel route, reusing the existing `complete` (LLM) channel --------------------------------

const baseBody = {
  persona: '你是助手，帮忙查资料',
  name: '研究员',
  bio: '调查研究',
  role: 'bot',
  lang: 'zh',
  model: { provider: 'local', model: 'chat' },
};

test('persona/optimize rewrites through complete, passing context and a dedicated purpose', async () => {
  let seen;
  const api = harness({ complete: async (req) => (seen = req, { text: '  ```\n你是资深研究员，善于检索并核对来源。\n```  ', usage: { input: 10, output: 5 } }) });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, true);
  assert.equal(res.persona, '你是资深研究员，善于检索并核对来源。');
  assert.equal(seen.provider, 'local');
  assert.equal(seen.model, 'chat');
  assert.equal(seen.purpose, 'bots-persona-optimize');
  assert.match(seen.system + seen.prompt, /你是助手，帮忙查资料/);
  assert.match(seen.system + seen.prompt, /研究员/);
  assert.match(seen.prompt, /调查研究/);
});

test('persona/optimize rejects empty input without calling the model', async () => {
  let called = 0;
  const api = harness({ complete: async () => (called += 1, { text: 'x' }) });
  const res = await api.request('POST', '/persona/optimize', { ...baseBody, persona: '   \n ' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'empty');
  assert.equal(called, 0);
});

test('persona/optimize reports no model configured (no body model, no setting)', async () => {
  let called = 0;
  const api = harness({ complete: async () => (called += 1, { text: 'x' }) });
  const res = await api.request('POST', '/persona/optimize', { ...baseBody, model: undefined });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-model');
  assert.equal(called, 0);
});

test('persona/optimize surfaces a model error (timeout, no service) instead of failing silently', async () => {
  const api = harness({ complete: async () => { throw new Error('operation timed out'); } });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, false);
  assert.match(res.reason, /timed out/);
});

test('persona/optimize reports an empty model reply', async () => {
  const api = harness({ complete: async () => ({ text: '  \n ```\n\n``` ', usage: {} }) });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'empty-result');
});

test('persona/optimize only uses a well-formed model selection', async () => {
  let called = 0;
  const api = harness({ complete: async () => (called += 1, { text: 'ok' }) });
  const res = await api.request('POST', '/persona/optimize', { ...baseBody, model: { provider: '', model: '' } });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-model');
  assert.equal(called, 0);
});

// --- Regression tests for the Issue #170 fix -------------------------------------------------------

const llmError = (message, code) => Object.assign(new Error(message), { code });
const defaultModel = { agentDefaultModel: { currentSelection: () => ({ provider: ' magpie ', model: ' auto/deepseek-v4.1-flash ' }) } };

test('persona/optimize skips blank or malformed body.model and falls back to the default model, trimmed', async () => {
  let seen;
  const api = harness({ complete: async (req) => (seen = req, { text: 'ok' }) }, defaultModel);
  for (const model of [{ provider: '   ', model: '   ' }, [], { provider: 'magpie', model: '' }, null]) {
    seen = undefined;
    const res = await api.request('POST', '/persona/optimize', { ...baseBody, model });
    assert.equal(res.ok, true);
    assert.equal(seen.provider, 'magpie');
    assert.equal(seen.model, 'auto/deepseek-v4.1-flash');
  }
});

test('persona/optimize skips a whitespace-only settings.memory.model and uses the default model', async () => {
  let seen;
  const api = harness({ complete: async (req) => (seen = req, { text: 'ok' }) }, defaultModel);
  await api.request('POST', '/settings', { patch: { memory: { model: { provider: '   ', model: '   ' } } } });
  try {
    const res = await api.request('POST', '/persona/optimize', { ...baseBody, model: undefined });
    assert.equal(res.ok, true);
    assert.equal(seen.provider, 'magpie');
    assert.equal(seen.model, 'auto/deepseek-v4.1-flash');
  } finally {
    await api.request('POST', '/settings', { patch: { memory: { model: null } } });
  }
});

test('persona/optimize maps model-unavailable errors (LlmError code or Harness text) to no-model', async () => {
  const errors = [
    llmError('pi-ai provider "magpie" has no configured model "auto/deepseek-v4.1-flash"', 'UNKNOWN_MODEL'),
    llmError('DeepSeek model "x" is not supported by DeepSeek Harness; current version is 1.2.3', 'MODEL_UNSUPPORTED'),
    llmError('no adapter registered for provider "xdpool"', 'NO_ADAPTER'),
    llmError('no model service in this Harness'),
    llmError('provider rejected the request', 'UNKNOWN_MODEL'),
  ];
  for (const err of errors) {
    const api = harness({ complete: async () => { throw err; } });
    const res = await api.request('POST', '/persona/optimize', baseBody);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no-model');
  }
});

test('persona/optimize keeps unrelated model errors raw instead of mapping them to no-model', async () => {
  const api = harness({ complete: async () => { throw new Error('invalid model output: empty choices'); } });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid model output: empty choices');
});

test('persona/optimize keeps the LlmError code of a llm.stream finish failure and maps it to no-model', async () => {
  const llm = {
    stream: async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider rejected the request', code: 'UNKNOWN_MODEL' } } };
    },
  };
  const api = harness({}, { llm });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-model');
});

test('persona/optimize maps pi-ai "does not own provider" finish failure without a code to no-model', async () => {
  const llm = {
    stream: async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'pi-ai adapter does not own provider "magpie"' } } };
    },
  };
  const api = harness({}, { llm });
  const res = await api.request('POST', '/persona/optimize', baseBody);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-model');
});
