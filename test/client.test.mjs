import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, 'client.js'), 'utf8');
const allHooks = [];
afterEach(() => {
  for (const hooks of allHooks.splice(0)) hooks.runCleanups();
  delete globalThis.fetch;
});

/** A hook-capable stand-in for React that renders plain element trees. */
function fakeReact() {
  let slots = [];
  let cursor = 0;
  let component;
  const hooks = {
    reset() {
      slots = [];
      cursor = 0;
    },
    rewind() {
      cursor = 0;
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      const owner = component;
      const state = slots;
      const set = (value) => {
        hooks.onStateChange?.(owner);
        state[index] = typeof value === 'function' ? value(state[index]) : value;
      };
      return [slots[index], set];
    },
    cleanups: [],
    useEffect(effect, deps) {
      const index = cursor++;
      const last = slots[index];
      if (last !== undefined && deps !== undefined && deps.length === last.length && deps.every((d, i) => Object.is(d, last[i]))) return;
      slots[index] = deps ?? [];
      const cleanup = effect();
      if (typeof cleanup === 'function') hooks.cleanups.push(cleanup);
    },
    runCleanups() {
      for (const cleanup of hooks.cleanups.splice(0)) cleanup();
    },
  };
  const createElement = (type, props, ...children) => {
    const kids = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
    if (typeof type === 'function') {
      // Each mounted component owns its hooks; a sibling's list growing must not shift the draft's state.
      const index = cursor++;
      const parentSlots = slots;
      const parent = component;
      const last = slots[index];
      if (last?.type !== type || last.key !== props?.key) slots[index] = { type, key: props?.key, slots: [] };
      slots = slots[index].slots;
      cursor = 0;
      component = type.name;
      try {
        return type({ ...(props ?? {}), ...(kids.length ? { children: kids.length === 1 ? kids[0] : kids } : {}) });
      } finally {
        slots.length = cursor;
        component = parent;
        slots = parentSlots;
        cursor = index + 1;
      }
    }
    return { type, props: props ?? {}, children: kids };
  };
  allHooks.push(hooks);
  return { React: { createElement, useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect }, hooks };
}

async function loadClient({ primitives } = {}) {
  const { React, hooks } = fakeReact();
  let factory;
  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory: make }) {
        assert.equal(id, '@kadaliao/dsh-bots');
        factory = make;
      },
    },
  };
  new Function('source', `${source}\n//# sourceURL=client.js`)(source);
  const exports = factory((name) => {
    if (name === 'react') return React;
    if (name === '@deepseek-ai/dsh-client-ui-primitives' && primitives) return primitives;
    throw new Error(`unexpected require ${name}`);
  });
  return { exports, hooks };
}

/** The dsh primitives the task page composes its process from: the native DisclosureRow / CodeBlock / tool icons. */
function nativePrimitives() {
  const elem = (type, props, children) => ({ type, props, children: (children ?? []).filter((c) => c !== undefined && c !== null && c !== false) });
  const icon = (name) => () => elem('span', { 'data-native-icon': name }, []);
  return {
    DisclosureRow: (props) => elem('div', { ...props, 'data-native-disclosure': true }, [props.title, props.collapsedContent, props.children]),
    CodeBlock: (props) => elem('pre', { 'data-native-code': props.lang }, [props.code]),
    IconApiOutlineRegular: icon('api'),
    IconBrowseOutlineRegular: icon('browse'),
    IconEditOutlineRegular: icon('edit'),
    IconSearchOutlineRegular: icon('search'),
    IconCodeOutlineRegular: icon('code'),
    IconCheckOutlineRegular: icon('check'),
    IconSparkleRegular: icon('sparkle'),
  };
}

function fakeContext({ services = {} } = {}) {
  const seen = { slots: [], locale: null, decorations: [], selected: [], opened: [] };
  const all = {
    layout: { selectPanel: (id) => seen.selected.push(id) },
    uiWorkspace: { openSession: (id) => seen.opened.push(id) },
    ...services,
  };
  const ctx = {
    get: (name) => all[name],
    inject(names, callback) {
      seen.injected = [...(seen.injected ?? []), ...names];
      callback({
        ...services,
        effect: (fn) => fn(),
        commandUi: {
          decorate(decoration) {
            seen.decorations.push(decoration);
            return () => {};
          },
        },
      });
    },
    effect: (fn) => fn(),
    locale: {
      register(ns, dict) {
        seen.locale = { ns, dict };
        return () => {};
      },
    },
    slots: {
      inject: (_key, callback) => callback(),
      register(options, component) {
        seen.slots.push({ options, component });
        return () => {};
      },
    },
  };
  return { ctx, seen };
}

function collect(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return out;
  }
  for (const child of node.children ?? []) collect(child, out);
  return out;
}
function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, pred, out);
  return out;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const BOTS = [
  { id: 'bot-a', name: 'Ada', handle: 'ada', role: 'primary', avatar: { kind: 'initials', color: '#7c5cff' }, bio: 'Dispatches work', persona: 'You are Ada.', skills: [{ id: 's1', name: 'weekly', description: 'Weekly report', content: '# Do it', enabled: true }], apps: [], tools: { deny: ['bash'] }, model: null, sessionId: 'sess-a', status: 'running' },
  { id: 'bot-b', name: 'Bob', handle: 'bob', role: 'bot', avatar: { kind: 'image', url: '/__dsh_bots/avatar/bot-b?v=1', color: '#3b82f6' }, bio: 'Codes', persona: '', skills: [], apps: [
    { id: 'app1', template: 'mcp-stdio', name: 'Files', serverName: 'files', enabled: true, values: {}, config: { command: 'npx', args: ['-y', 'x'], env: {} } },
    { id: 'app2', template: 'tavily', name: 'Tavily Search', serverName: 'tavily', enabled: true, values: {}, config: {} },
  ], appIssues: { app2: 'Tavily Search needs: API key' }, tools: { deny: [] }, model: { provider: 'p', model: 'm' }, sessionId: 'sess-b', status: 'idle' },
  { id: 'bot-c', name: '研究员', handle: 'yj', role: 'bot', avatar: { kind: 'initials', color: '#10b981' }, bio: '', persona: '', skills: [], apps: [], appIssues: {}, tools: { deny: [] }, model: null, sessionId: null, status: 'offline' },
];
// The team's apps (Bots 0.23): Bob is connected to both.
const TEAM_APPS = [
  { ...BOTS[1].apps[0], enabled: undefined, issue: '', usedBy: ['bot-b'] },
  { ...BOTS[1].apps[1], enabled: undefined, issue: 'Tavily Search needs: API key', usedBy: ['bot-b'] },
];
/** Harness's own Computer Use as the `computer-use` route answers: here in this Harness, switched off. */
const COMPUTER_USE_ENTRY = {
  id: 'dsh-computer-use', package: '@deepseek-ai/dsh-cua-bundle', helper: 'DSH Computer Use.app', preset: 'ptc', name: { en: 'Computer Use', zh: 'Computer Use 电脑操控' },
  description: { en: 'Harness’s own computer use.', zh: 'Harness 自带的电脑操控。' }, category: 'computer', icon: 'CU', color: '#111827', runtime: 'plugin', featured: true,
  supported: true, offered: true, enabled: false, loaded: false, permissions: null, mode: 'standard', version: '0.2.2', canEnable: true,
};
let COMPUTER_USE = { ...COMPUTER_USE_ENTRY };
const STATE = { bots: BOTS, apps: TEAM_APPS, primaryId: 'bot-a', sessionMap: { 'sess-a': 'bot-a', 'sess-b': 'bot-b' }, messageCount: 2, version: 1 };
const CATALOG = {
  templates: [
    { id: 'open-computer-use', name: { en: 'Axline', zh: 'Axline 电脑操控' }, description: { en: 'Control your Mac.', zh: '操作 Mac。' }, category: 'computer', icon: 'OC', color: '#111827', transport: 'stdio', serverName: 'axline', command: '/x/axline', args: ['mcp'], runtime: 'binary', homepage: 'https://github.com/kadaliao/axline', featured: true, fields: [{ key: 'OCU_API_KEY', kind: 'secret', label: { en: 'Planner API key (optional)', zh: '规划模型 API Key（可选）' } }] },
    { id: 'fetch', name: { en: 'Fetch', zh: '网页抓取' }, description: { en: 'Fetch any URL.', zh: '抓取任意网址。' }, category: 'search', icon: 'FE', color: '#0ea5e9', transport: 'stdio', serverName: 'fetch', command: 'uvx', args: ['mcp-server-fetch'], runtime: 'uv', homepage: 'https://example.com/fetch', featured: true },
    { id: 'tavily', name: { en: 'Tavily Search', zh: 'Tavily 搜索' }, description: { en: 'Search for agents.', zh: '为 Agent 设计的搜索。' }, category: 'search', icon: 'TV', color: '#7c3aed', transport: 'stdio', serverName: 'tavily', command: 'npx', runtime: 'node', homepage: 'https://example.com/tavily', keyUrl: 'https://app.tavily.com', fields: [{ key: 'TAVILY_API_KEY', kind: 'secret', required: true, label: { en: 'API key', zh: 'API Key' } }] },
    { id: 'filesystem', name: { en: 'Filesystem', zh: '文件系统' }, description: { en: 'Files in folders you allow.', zh: '在允许的文件夹里读写文件。' }, category: 'data', icon: 'FS', color: '#0f766e', transport: 'stdio', serverName: 'files', command: 'npx', runtime: 'node', homepage: 'https://example.com/fs', fields: [{ key: 'dirs', kind: 'path', arg: true, multi: true, required: true, label: { en: 'Allowed folders (one per line)', zh: '允许访问的文件夹（每行一个）' }, default: '/Users/x/Documents', help: { en: 'Absolute paths.', zh: '绝对路径。' } }] },
    { id: 'amap', name: { en: 'Amap', zh: '高德地图' }, description: { en: 'Maps in China.', zh: '高德地图。' }, category: 'life', icon: '高', color: '#2f6bff', transport: 'stdio', serverName: 'amap', command: 'npx', runtime: 'node', region: 'cn', homepage: 'https://lbs.amap.com', keyUrl: 'https://console.amap.com', fields: [{ key: 'AMAP_MAPS_API_KEY', kind: 'secret', required: true, label: { en: 'Web service key', zh: 'Web 服务 Key' } }] },
    { id: 'mcp-stdio', name: { en: 'Custom local server', zh: '自定义本地服务' }, description: { en: 'Any local server.', zh: '任意本地服务。' }, category: 'custom', icon: '{ }', color: '#475569', transport: 'stdio', serverName: 'tools', command: 'npx', args: ['-y', 'your-mcp-server'], homepage: 'https://modelcontextprotocol.io', custom: true },
  ],
  categories: [
    { id: 'computer', en: 'Computer & browser', zh: '电脑与浏览器' },
    { id: 'search', en: 'Search & web', zh: '搜索与网页' },
    { id: 'data', en: 'Files & data', zh: '文件与数据' },
    { id: 'life', en: 'Maps & everyday', zh: '地图与生活' },
    { id: 'custom', en: 'Custom', zh: '自定义' },
  ],
  imageGen: true,

  tools: [
    { name: 'bash', description: 'Run a command.' },
    { name: 'read', description: 'Read a file.' },
  ],
  models: [{ provider: 'p', model: 'm', label: 'P · M' }],
  skills: [{ name: 'pdf', description: 'PDF things' }],
  axline: { installed: false, path: '/Users/x/.local/share/axline/axline' },
  mcp: true,
  zone: 'Asia/Singapore',
  abilities: [
    { id: 'web', name: { en: 'Web search & reading', zh: '联网搜索与阅读' }, description: { en: 'Search the web.', zh: '搜索网络。' }, tools: ['web_search', 'web_fetch'], available: ['web_search', 'web_fetch'] },
    { id: 'code', name: { en: 'Run commands & code', zh: '运行命令与代码' }, description: { en: 'Run shell commands.', zh: '执行命令。' }, tools: ['bash', 'job_list'], available: ['bash'] },
    { id: 'images', name: { en: 'Image generation', zh: 'AI 作图' }, description: { en: 'Draw.', zh: '画图。' }, tools: ['generate_image'], available: [] },
    { id: 'plugins', name: { en: 'Manage Harness plugins', zh: '管理 Harness 插件' }, description: { en: 'Plugins.', zh: '插件。' }, tools: ['plugin_manager'], available: ['plugin_manager'], risky: true },
  ],
  skillSources: [{ id: 'anthropics', repo: 'anthropics/skills', path: 'skills', name: { en: 'Anthropic skills', zh: 'Anthropic 官方技能' }, description: { en: 'Docs and design.', zh: '文档与设计。' } }],
};
const TEAMS = [
  {
    id: 'opc', name: { en: 'One-person company', zh: '一人公司' }, tagline: { en: 'Four people.', zh: '四个角色。' }, description: { en: 'For founders.', zh: '给创始人。' }, color: '#7c5cff', kickoff: { en: 'Hi, introduce the team.', zh: '你好，介绍一下团队。' },
    desk: [{ when: 'weekly 1,2,3,4,5 09:00', title: { en: 'Morning brief', zh: '早间简报' } }, { when: 'weekly 5 17:30', title: { en: 'Weekly review', zh: '周复盘' } }],
    bots: [
      { key: 'growth', handle: 'echo', name: { en: 'Echo', zh: 'Echo 增长' }, color: '#db2777', bio: { en: 'Growth & content: posts.', zh: '增长与内容：发帖。' }, skills: [{ name: 'deep-research', source: 'dsh', available: true }, { name: 'morning', source: 'dsh', available: false }], apps: [], tasks: [] },
      { key: 'builder', handle: 'forge', name: { en: 'Forge', zh: 'Forge 工程师' }, color: '#0f766e', bio: { en: 'Product engineer: builds.', zh: '产品工程师：开发。' }, skills: [{ name: 'webapp-testing', source: 'import', repo: 'anthropics/skills', available: true }], apps: [{ id: 'tavily', available: true }], tasks: [] },
    ],
  },
  { id: 'dev', name: { en: 'Software squad', zh: '研发小队' }, tagline: { en: 'Plan, build.', zh: '规划、开发。' }, description: { en: 'Ship.', zh: '交付。' }, color: '#0f766e', kickoff: { en: 'Lead: ask me.', zh: '负责人：问我。' }, bots: [] },
];
const LIBRARY = { skills: [{ name: 'deep-research', description: 'Research a topic.', source: 'user' }, { name: 'xlsx', description: 'Spreadsheets.', source: 'bundled' }, { name: 'weekly', description: 'Already there', source: 'user' }], sources: [] };
const GITHUB = { ok: true, owner: 'anthropics', repo: 'skills', ref: 'main', skills: [{ name: 'mcp-builder', description: 'Build MCP servers.', path: 'skills/mcp-builder', files: 9 }, { name: 'pdf', description: 'PDFs.', path: 'skills/pdf', files: 12 }] };
const LOCAL = { ok: true, root: '/home/me/skills', truncated: false, skills: [
  { name: 'fresh', description: 'A new one.', path: '/home/me/skills/fresh', files: 3 },
  { name: 'notes', description: 'Imported before.', path: '/home/me/skills/notes', files: 2 },
  { name: 'report', description: 'Clashes with a hand-written one.', path: '/home/me/skills/report', files: 1 },
] };
const EXTERNAL = { items: [
  { from: 'Codex', name: 'mcp-logseq', serverName: 'mcp-logseq', template: 'mcp-stdio', config: { command: 'uvx', args: ['mcp-logseq'], env: { LOGSEQ_API_TOKEN: 'lsq…' } } },
  { from: 'Codex', name: 'files', serverName: 'files', template: 'mcp-stdio', config: { command: 'npx', args: ['x'], env: {} } },
  { from: 'Claude Code', name: 'gh', serverName: 'gh', template: 'mcp-http', config: { url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bea…' } } },
] };
const MESSAGES = [
  { id: 'm1', from: 'user', to: 'bot-a', text: 'Plan the launch', at: Date.now() - 60_000, kind: 'user' },
  { id: 'm2', from: 'bot-a', to: 'bot-b', text: 'Please write the code', at: Date.now() - 30_000, kind: 'dm' },
  { id: 'm3', from: 'bot-a', to: 'user', text: 'Bob is on it', at: Date.now() - 10_000, kind: 'reply' },
];
const TASKS = [
  { id: 't1', botId: 'bot-a', title: 'Morning brief', prompt: 'Brief me', kind: 'schedule', scheduledAt: new Date(Date.now() + 3_600_000).toISOString(), status: 'active', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Singapore' } }, describe: 'daily 09:00', lastDelivery: { deliveredAt: new Date(Date.now() - 86_400_000).toISOString() } },
  { id: 't2', botId: 'bot-a', title: 'Weekly', prompt: 'Report', scheduledAt: null, status: 'paused', timing: { kind: 'weekly', weekly: { time: '10:30:00', time_zone: 'UTC', weekdays: [1, 2, 3, 4, 5] } } },
];

const DAY = 86_400_000;
const USAGE = {
  range: { name: '7d', from: Date.now() - 6 * DAY, to: Date.now() + DAY, bucket: DAY },
  totals: { tokens: 1_250_000, input: 50_000, output: 20_000, cacheRead: 1_180_000, cacheWrite: 0, calls: 42, cost: { USD: 1.234 }, unpriced: 3000, tasks: 7, cacheRate: 0.95 },
  prev: { tokens: 1_000_000, calls: 30, cost: {}, unpriced: 0, tasks: 5 },
  series: Array.from({ length: 7 }, (_, i) => ({ t: Date.now() - (6 - i) * DAY, tokens: i * 100_000, byBot: { 'bot-a': i * 60_000, 'bot-b': i * 40_000 }, cost: { USD: i * 0.1 } })),
  bots: [{ bot: 'bot-a', tokens: 800_000, calls: 30, tasks: 5, cost: { USD: 1 } }, { bot: 'bot-b', tokens: 450_000, calls: 12, tasks: 2, cost: { USD: 0.234 } }],
  models: [{ provider: 'p', model: 'm', tokens: 1_247_000, calls: 40, cost: { USD: 1.234 }, priced: true }, { provider: 'q', model: 'mystery-1', tokens: 3000, calls: 2, cost: {}, priced: false }],
  kinds: [{ kind: 'chat', tokens: 1_200_000, calls: 38, cost: { USD: 1.2 } }, { kind: 'memory', tokens: 50_000, calls: 4, cost: { USD: 0.034 } }],
  schedules: [{ id: 'sch-1', title: 'Morning brief', bot: 'bot-a', runs: 3, tokens: 300_000, cost: { USD: 0.3 } }],
  tasks: [{ id: 'task-1', bot: 'bot-a', trigger: 'schedule', sched: 'sch-1', title: 'Morning brief', start: Date.now() - 3_600_000, end: Date.now() - 3_500_000, status: 'done', tokens: 100_000, calls: 5, cost: { USD: 0.1 } }, { id: 'task-2', bot: 'bot-b', trigger: 'chat', via: 'telegram', title: 'Fix the login bug', start: Date.now() - 60_000, end: null, status: 'running', tokens: 5000, calls: 1, cost: {} }],
  topTasks: [],
};
const BOT_MEMORY = {
  scope: 'bot-a',
  notes: [{ id: 'n-1', text: 'Kada prefers short answers.', kind: 'preference', source: 'auto', at: Date.now() - DAY, updated: Date.now() - DAY }, { id: 'n-2', text: 'Never email on weekends.', kind: 'lesson', source: 'user', pinned: true, at: Date.now(), updated: Date.now() }],
  journal: [{ id: 'j-1', at: Date.now() - 3_600_000, bot: 'bot-a', title: 'Morning brief', summary: 'Sent the morning brief with three items.' }],
  topic: { sessionId: 'sess-a', startedAt: Date.now() - 7_200_000, tasks: 3, lastPrompt: 45_000 },
  topics: [{ sessionId: 'sess-old', startedAt: Date.now() - 3 * DAY, endedAt: Date.now() - 2 * DAY, tasks: 9, reason: 'idle', titles: ['Plan the launch', 'Weekly review'] }],
  model: null,
  settings: { auto: true, model: null, dream: true, dreamTime: '03:00' },
};
const PROJECT_MEMORY = { scope: 'pjopc00001', project: { id: 'pjopc00001', key: 'OPC', name: 'One-person company' }, notes: [{ id: 'p-1', text: 'Pricing is in USD only.', kind: 'fact', source: 'auto', at: 1, updated: 1 }], today: '2026-11-19' };
const SQUADS = [{ id: 'dev', name: { en: 'Software squad', zh: '研发小队' }, count: 1 }, { id: 'supply', name: { en: 'Supply chain', zh: 'Supply chain' }, count: 0 }];
const DEV_NOTE = { id: 's-dev', text: 'Ask a teammate for review.', kind: 'procedure', source: 'user', updated: 1 };
const TEAM_MEMORY = { scope: 'team', today: '2026-11-19', squads: SQUADS, projects: [{ id: 'pjopc00001', key: 'OPC', name: 'One-person company', count: 1 }, { id: 'pjweb00001', key: 'WEB', name: 'Website', count: 0 }], notes: [{ id: 't-1', text: 'The company is called Acme.', kind: 'fact', source: 'dream', at: 1, updated: 1 }, { id: 't-2', text: 'Family day on 1/1.', kind: 'fact', source: 'auto', until: '2999-01-01', at: 1, updated: 1 }, { id: 't-3', text: 'An old offer.', kind: 'fact', source: 'auto', until: '2001-01-01', at: 1, updated: 1 }], digests: [{ date: '2026-11-15', text: '## Done\nAda sent the brief.', at: 1 }], journal: BOT_MEMORY.journal, dream: { lastDate: '2026-11-16', lastAt: Date.now() - 5 * 3_600_000 }, settings: { auto: true, model: null, dream: true, dreamTime: '03:00' } };
const SOURCES = {
  writable: true,
  apis: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
  custom: [{ route: 'bots-local', name: 'Local', api: 'openai-completions', baseURL: 'http://127.0.0.1:1234/v1', models: [{ id: 'qwen' }], keyConfigured: true }],
  logins: [
    { id: 'codex', name: 'Codex CLI', product: 'ChatGPT', found: true, account: 'k@example.com', plan: 'pro', supported: true, route: 'openai-codex', connected: false, sync: false },
  ],
  // Agent programs that run a bot themselves: one installed, one not.
  agents: [
    { id: 'claude-code', name: 'Claude Code', product: 'Claude', route: 'claude-code', command: 'claude', supported: true, found: true, connected: false },
    { id: 'antigravity', name: 'Antigravity CLI', product: 'Antigravity', route: 'antigravity', command: 'agy', supported: true, found: false, connected: false },
  ],
};
const SETTINGS = { topics: { idleHours: 6, maxContextK: 128 }, memory: { auto: true, model: null, dream: true, dreamTime: '03:00' }, prices: {}, codex: { sync: false } };
const PRICES = { overrides: {}, list: { name: 'LiteLLM', count: 1800, fetchedAt: Date.now() }, models: [{ model: 'm', provider: 'p', price: { input: 1, output: 2, currency: 'USD', source: 'catalog' } }, { model: 'mystery-1', provider: 'q', price: null }] };

// Tasks (tickets in the Host), in the shapes of PLAN-0.8 §6.3.
const MIN = 60_000;
const ticketRow = (id, botId, stage, title, extra = {}) => ({ id, title, botId, stage, requester: { kind: 'bot', botId: 'bot-a' }, createdAt: Date.now() - 90 * MIN, updatedAt: Date.now() - 10 * MIN, ...extra });
const TICKETS = [
  ticketRow('tfailed01', 'bot-b', 'failed', 'Deploy the site', { updatedAt: Date.now() - 20 * MIN, lastReport: { status: 'blocked', preview: 'No access to the server' } }),
  ticketRow('tquestion', 'bot-b', 'question', 'Which logo do you prefer?', { via: 'telegram', updatedAt: Date.now() - 2 * MIN, lastReport: { status: 'question', preview: 'Blue or green?' } }),
  ticketRow('tstalled1', 'bot-c', 'stalled', 'Write the launch post', { requester: { kind: 'user' }, via: 'panel', updatedAt: Date.now() - 40 * MIN }),
  ticketRow('tworking1', 'bot-b', 'working', 'Fix the login bug', { via: 'slack', projectId: 'pjopc00001', updatedAt: Date.now() - 5 * MIN, lastReport: { status: 'progress', preview: 'Found the cause' } }),
  ticketRow('tqueued01', 'bot-c', 'queued', 'Translate the docs', { updatedAt: Date.now() - 1 * MIN }),
  ticketRow('tdone0001', 'bot-b', 'done', 'Weekly numbers', { projectId: 'pjopc00001', updatedAt: Date.now() - 60 * MIN, lastReport: { status: 'done', preview: 'Revenue up 12%' } }),
  ticketRow('tstopped1', 'bot-c', 'stopped', 'Old idea', { updatedAt: Date.now() - 300 * MIN }),
];
const TICKET_DETAIL = {
  tquestion: {
    text: 'Draw two logo options and ask Kada which one he prefers.',
    sessionId: 'ticket-tquestion',
    project: { id: 'pjopc00001', key: 'OPC', name: 'One-person company', dir: '/Users/me/opc', branch: 'main' },
    // The person's own additions on the task page: they join the reports timeline as "note" entries.
    supplements: [
      { at: Date.now() - 10 * MIN, text: 'Also make it square.' },
      { at: Date.now() - 5 * MIN, text: 'Blue, please — it matches our brand.' },
    ],
    origin: { threadKey: 'telegram:tg:42', via: 'telegram', who: 'Kada', label: 'Telegram · Kada' },
    threads: [{ key: 'telegram:tg:42', kind: 'telegram', label: 'Telegram · Kada' }],
    parentId: 'tworking1',
    children: ['tqueued01'],
    reports: [
      { at: Date.now() - 2 * MIN, status: 'question', text: '**Blue** or green?' },
      { at: Date.now() - 30 * MIN, status: 'progress', text: 'Drafted two options.' },
    ],
    runs: [{ id: 'r1', tokens: 12_000, cost: { USD: 0.02 } }, { id: 'r2', tokens: 3_000, cost: { USD: 0.005 } }],
    // The Host's totals include the task's memory summary, outside any run.
    usage: { tokens: 16_000, calls: 4, cost: { USD: 0.03 } },
  },
  tfailed01: {
    text: 'Deploy it.',
    sessionId: 'ticket-tfailed01',
    error: 'Connection refused (3 tries).',
    origin: { threadKey: 'panel:sess-a', who: 'the user' },
    threads: [{ key: 'panel:sess-a', kind: 'panel', label: 'Panel' }],
    reports: [],
    runs: [],
    ended: { at: Date.now() - 20 * MIN, by: 'system', outcome: 'failed' },
  },
  tstopped1: {
    // A person-paused task: it carries `ended`, so the page's `open` is false, as in the real Host.
    text: 'Old idea.',
    sessionId: 'ticket-tstopped1',
    origin: { threadKey: 'panel:sess-a', who: 'the user' },
    threads: [{ key: 'panel:sess-a', kind: 'panel', label: 'Panel' }],
    reports: [],
    runs: [],
    ended: { at: Date.now() - 300 * MIN, by: 'user', outcome: 'stopped' },
  },
  tworking1: {
    text: 'Fix it.',
    sessionId: 'ticket-tworking1',
    origin: { threadKey: 'slack:acme:C1', via: 'slack', who: 'Kada', label: 'Slack · Acme' },
    threads: [{ key: 'slack:acme:C1', kind: 'slack', label: 'Slack · Acme' }],
    reports: [],
    runs: [],
    activity: { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: Date.now() - 4000, stepAt: Date.now() - 1000, steps: 3 },
  },
};
const ticketView = (id) => {
  const row = TICKETS.find((r) => r.id === id);
  return row ? { ...row, reports: [], threads: [], runs: [], sessionId: `ticket-${id}`, ...(TICKET_DETAIL[id] ?? {}) } : null;
};
const TICKET_AFTER = { stop: 'stopped', cancel: 'canceled', retry: 'working', close: 'done' };
// What GET /tickets/:id/process answers while the task runs.
const TICKET_PROCESS = {
  tworking1: {
    ok: true,
    id: 'tworking1',
    items: [
      { kind: 'tool', name: 'bash', detail: 'npm test', args: '{"command":"npm test"}' },
      { kind: 'result', text: '12 passing' },
      { kind: 'assistant', text: 'All green.' },
    ],
    count: 3,
    truncated: false,
  },
};
// The person's requests (Bots 0.11), as GET /needs lists them.
const NEEDS = [
  { id: 'nwaiting1', title: 'A logo for the launch', status: 'waiting', done: 0, total: 1, waiting: ['tquestion'], bots: ['bot-b'], via: 'telegram', who: 'Kada', asked: 'Make us a logo', latest: { status: 'question', at: Date.now() - 2 * MIN, botId: 'bot-b', ticket: 'tquestion', preview: 'Blue or green?' }, createdAt: Date.now() - 50 * MIN, updatedAt: Date.now() - 2 * MIN },
  { id: 'nworking1', title: 'Q3 competitor pricing table', ref: 'OPC-1', projectId: 'pjopc00001', number: 1, status: 'working', done: 1, total: 3, failed: 1, bots: ['bot-b', 'bot-c'], via: 'panel', asked: 'Compare Q3 pricing', latest: { status: 'progress', at: Date.now() - 5 * MIN, botId: 'bot-c', ticket: 'tworking1', preview: 'Europe half done' }, createdAt: Date.now() - 90 * MIN, updatedAt: Date.now() - 5 * MIN },
  { id: 'ndone0001', title: 'Weekly numbers', status: 'done', done: 1, total: 1, bots: ['bot-b'], via: 'panel', createdAt: Date.now() - 200 * MIN, updatedAt: Date.now() - 60 * MIN, endedAt: Date.now() - 60 * MIN, latest: { status: 'done', at: Date.now() - 60 * MIN, botId: 'bot-b', ticket: 'tdone0001', preview: 'Revenue up 12%' } },
  { id: 'nstopped1', title: 'Old idea', status: 'stopped', done: 0, total: 1, bots: ['bot-c'], createdAt: Date.now() - 400 * MIN, updatedAt: Date.now() - 300 * MIN, closed: { at: Date.now() - 300 * MIN, by: 'user' } },
  // A card filed on the board for later (Bots 0.12), older than a week.
  { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2', projectId: 'pjopc00001', number: 2, status: 'todo', after: [{ id: 'nworking1', ref: 'OPC-1', title: 'Q3 competitor pricing table', status: 'working' }], done: 0, total: 0, bots: [], via: 'board', asked: 'Pricing page', createdAt: Date.now() - 9 * 24 * 60 * MIN, updatedAt: Date.now() - 9 * 24 * 60 * MIN },
];
// The projects cards are filed under (Bots 0.12), as GET /projects lists them.
const PROJECTS = [{ id: 'pjopc00001', key: 'OPC', name: 'One-person company', brief: 'Ship weekly.', dir: '/Users/me/opc', branch: 'main', next: 3, counts: { todo: 1, working: 1, waiting: 0, done: 0, stopped: 0 } }];
// An older installation's scan (issue #90): what GET /imports/scan answers for an old data folder.
const LEGACY_SCAN = {
  dataDir: '/old/linkbot/data',
  sessions: 12,
  bots: [
    { id: 'bot-old-1', name: '老刚', handle: 'builder', role: 'primary', bio: '老版本的开发', avatar: { kind: 'initials', text: '刚', color: '#7c5cff' }, notes: 3, journal: 2, sessions: 2, currentSession: 'session-old-1', sessionIds: ['session-old-1', 'session-old-2'] },
    { id: 'bot-old-2', name: '老敏', handle: 'tester', role: 'bot', bio: '老版本的测试', avatar: null, notes: 1, journal: 4, sessions: 1, currentSession: 'session-old-3', sessionIds: ['session-old-3'] },
  ],
};
const PRS = [
  { number: 41, title: 'Add the pricing page', url: 'https://github.com/acme/site/pull/41', author: 'forge', branch: 'feat/pricing', draft: false, merged: false, review: 'approved', closes: ['acme/site#41'], atlasApproved: true, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z', comments: 3 },
  { number: 42, title: 'Fix the login bug', url: 'https://github.com/acme/site/pull/42', author: 'scout', branch: 'fix/login', draft: false, merged: false, review: 'pending', closes: ['#42'], atlasApproved: false, createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z', comments: 1 },
  { number: 43, title: 'Tidy the README', url: 'https://github.com/acme/site/pull/43', author: 'forge', branch: 'docs/readme', draft: true, merged: false, review: 'changes-requested', closes: ['#43'], atlasApproved: true, createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', comments: 5 },
];
const NEED_DETAIL = {
  nwaiting1: {
    auto: true,
    asks: [{ id: 'm1', at: Date.now() - 50 * MIN, text: 'Make us a logo' }, { id: 'm2', at: Date.now() - 40 * MIN, text: 'Something calm, please' }],
    results: [],
    // A row names its task's conversation, for the page to open it.
    tickets: [{ ...TICKETS[1], sessionId: 'ticket-tquestion' }],
  },
  ndone0001: { asks: [{ at: Date.now() - 200 * MIN, text: 'How did we do this week?' }], results: [{ at: Date.now() - 60 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: 'Revenue up **12%**.' }], tickets: [TICKETS[5]] },
  nworking1: {
    asks: [{ at: Date.now() - 90 * MIN, text: 'Compare Q3 pricing' }],
    results: [],
    // 开发 / 测试 / 审查 各轮汇报（issue #69）.
    reports: [
      { at: Date.now() - 80 * MIN, botId: 'bot-b', ticket: 'tworking1', status: 'progress', text: '开发：初版抓取脚本已经写好。' },
      { at: Date.now() - 70 * MIN, botId: 'bot-c', ticket: 'tworking1', status: 'done', text: '测试：12 项全部通过。' },
    ],
    tickets: [TICKETS[0]],
  },
  ntodo0001: { description: 'Three tiers, yearly toggle.', asks: [{ at: Date.now() - 9 * 24 * 60 * MIN, text: 'Pricing page\n\nThree tiers, yearly toggle.', via: 'board' }], results: [], tickets: [] },
};
const needView = (id) => {
  const row = (STATE.needRows ?? NEEDS).find((r) => r.id === id);
  return row ? { asks: [], results: [], tickets: [], ...row, ...(NEED_DETAIL[id] ?? {}) } : null;
};
// Everything said about a request, oldest first (GET needs/<ref>/history).
const NEED_HISTORY = {
  nwaiting1: [
    { kind: 'ask', at: Date.now() - 50 * MIN, text: 'Make us a logo', via: 'telegram', who: 'Kada' },
    { kind: 'task', at: Date.now() - 49 * MIN, ticket: 'tquestion', botId: 'bot-b', title: 'Which logo do you prefer?', stage: 'question' },
    { kind: 'ask', at: Date.now() - 40 * MIN, text: 'Something calm, please' },
    { kind: 'report', at: Date.now() - 30 * MIN, ticket: 'tquestion', botId: 'bot-b', status: 'progress', text: 'Drafted two options.' },
    { kind: 'report', at: Date.now() - 2 * MIN, ticket: 'tquestion', botId: 'bot-b', status: 'question', text: '**Blue** or green?' },
  ],
};

// Issue #113: the `/` menu of the chat composer (GET /__dsh_bots/slash).
const SLASH = {
  ok: true,
  items: [
    { kind: 'command', name: 'goal', description: 'Set or view the goal for a long-running task', hint: '[<objective>]' },
    { kind: 'command', name: 'compact', description: 'Compact older conversation history' },
    { kind: 'command', name: 'new', description: '' },
    { kind: 'skill', name: 'deep-research', description: 'Research a topic' },
  ],
};

function mockFetch(posts = []) {
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (path.endsWith('/open')) return { ok: true, json: async () => ({ ok: true, sessionId: 'sess-a' }) };
      if (path.endsWith('/teams/create') || path.endsWith('/teams/update')) return { ok: true, json: async () => ({ ok: true, team: { id: body.id ?? 'supply-chain', name: { en: body.name, zh: body.name }, tagline: { en: body.tagline, zh: body.tagline }, color: body.color, custom: true, members: body.members ?? [], lead: body.lead ?? null } }) };
      if (path.endsWith('/teams/hire')) return { ok: true, json: async () => ({ ok: true, team: body.id, bots: [BOTS[1]], dispatcherId: 'bot-a', kickoff: 'Hi, introduce the team.', skipped: [{ bot: 'echo', kind: 'skill', name: 'morning' }] }) };
      if (path.endsWith('/skills/github')) return { ok: true, json: async () => GITHUB };
      if (path.endsWith('/skills/local')) return { ok: true, json: async () => LOCAL };
      if (path.endsWith('/skills/import')) return { ok: true, json: async () => ({ ok: true, bot: BOTS[1], added: body.items.map((i) => (i.path ?? i.local).split('/').pop()), updated: [], skipped: [], failed: [] }) };
      if (path.endsWith('/skills/write')) return { ok: true, json: async () => ({ ok: true, sessionId: 'sess-b' }) };
      if (path.endsWith('/apps/import')) return { ok: true, json: async () => ({ ok: true, added: body.names, apps: body.names.map((_, i) => `imp${i}`) }) };
      if (path.endsWith('/apps/save')) return { ok: true, json: async () => ({ ok: true, app: { ...body.app, id: body.app.id ?? 'app-new', usedBy: body.bots ?? [] } }) };
      if (path.endsWith('/projects/save')) return { ok: true, json: async () => ({ ok: true, project: { ...PROJECTS[0], ...body.project, id: body.project.id ?? 'pjnew00001' } }) };
      if (path === '/__dsh_bots/save') return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[0], ...body.bot, id: body.bot.id ?? 'bot-new' } }) };
      // Import from a Bots data folder (issue #90): a scan of the folder, then the import itself.
      if (path.endsWith('/imports/scan')) {
        if (body.path === '/old/empty') return { ok: true, json: async () => ({ ok: false, reason: 'this folder has no Bots data: expected /old/empty/cache/bots/bots.json' }) };
        const found = STATE.legacy ?? LEGACY_SCAN;
        return { ok: true, json: async () => ({ ok: true, ...found, dataDir: body.path }) };
      }
      if (path.endsWith('/imports/legacy')) {
        // A partial run (STATE.legacyPartial) answers ok:false with the bots that did get in, so the
        // panel has to show what worked and what did not rather than a clean success.
        if (STATE.legacyPartial) {
          return {
            ok: true,
            json: async () => ({
              ok: false,
              reason: '@tester: handle is taken',
              done: 1,
              items: [
                { id: 'bot-old-1', handle: 'builder', name: '老刚', ok: true, strategy: 'merge', notes: 2, journal: 1, sessions: { copied: 1, skipped: 0, failed: [] } },
                { handle: 'tester', ok: false, reason: 'handle is taken' },
              ],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            ok: true,
            items: body.bots.map((id, i) => ({ id: `bot-old-${i}`, handle: id, name: id, ok: true, strategy: body.strategy, notes: body.notes === false ? 0 : 2, journal: body.journal === false ? 0 : 1, sessions: { copied: body.sessions === false ? 0 : 1, skipped: 0, failed: [] } })),
            backup: 'bots.json.bak-legacy-1',
          }),
        };
      }
      if (path.endsWith('/needs/create')) return { ok: true, json: async () => ({ ok: true, ...needView('ntodo0001'), id: 'nnew00001', title: body.title, status: body.start ? 'working' : 'todo' }) };
      if (path.endsWith('/projects/delete')) return { ok: true, json: async () => ({ ok: true, cards: 2 }) };
      // A message on a card's page: to its one task at work (the request waiting for an answer), else to the dispatcher.
      const needMsg = /^\/__dsh_bots\/needs\/([^/]+)\/message$/.exec(path);
      if (needMsg) {
        const view = needView(decodeURIComponent(needMsg[1]));
        return { ok: true, json: async () => ({ ok: true, ...view, sentTo: view?.id === 'nwaiting1' ? { ticket: 'tquestion' } : { bot: 'bot-a' } }) };
      }
      const needAct = /^\/__dsh_bots\/needs\/([^/]+)\/(rename|drop|start|done|save)$/.exec(path);
      if (needAct) {
        const view = needView(decodeURIComponent(needAct[1]));
        const after = { drop: { status: 'stopped' }, rename: { title: body.title }, start: { status: 'working' }, done: { status: 'done' }, save: body };
        return { ok: true, json: async () => ({ ok: true, ...view, ...after[needAct[2]] }) };
      }
      const act = /^\/__dsh_bots\/tickets\/([^/]+)\/(stop|cancel|retry|close|message)$/.exec(path);
      if (act) {
        const view = ticketView(decodeURIComponent(act[1]));
        if (!view) return { ok: false, status: 404, json: async () => null };
        return { ok: true, json: async () => (act[2] === 'message' ? { ok: true } : { ...view, stage: TICKET_AFTER[act[2]] }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
    const history = /^\/__dsh_bots\/needs\/([^/?]+)\/history/.exec(path);
    if (history) return { ok: true, json: async () => ({ id: decodeURIComponent(history[1]), items: NEED_HISTORY[decodeURIComponent(history[1])] ?? [] }) };
    if (path.startsWith('/__dsh_bots/needs/')) {
      const view = needView(decodeURIComponent(path.slice('/__dsh_bots/needs/'.length).split('?')[0]));
      return view ? { ok: true, json: async () => view } : { ok: false, status: 404, json: async () => null };
    }
    if (path.startsWith('/__dsh_bots/needs')) return { ok: true, json: async () => ({ items: STATE.needRows ?? NEEDS, next_offset: null }) };
    if (path.startsWith('/__dsh_bots/projects')) return { ok: true, json: async () => ({ items: PROJECTS }) };
    // Issue #69: the projects panel's PR tab and the rail's 待审批 count. Tests can override via STATE.
    if (path.startsWith('/__dsh_bots/prs/pending')) return { ok: true, json: async () => ({ pending: STATE.prPending ?? 0, approved: STATE.prApproved ?? 0, byProject: STATE.prByProject ?? {} }) };
    if (path.startsWith('/__dsh_bots/prs')) {
      const q = new URL(path, 'http://x').searchParams;
      if (q.get('project') !== 'pjopc00001') return { ok: true, json: async () => ({ items: [], approved: 0, pending: 0, reason: 'no-project' }) };
      // Issue #173: a server reason/message or GitHub error explaining why the PR list cannot be read.
      if (STATE.prsUnavailable) return { ok: true, json: async () => ({ items: [], approved: 0, pending: 0, ...STATE.prsUnavailable }) };
      const items = STATE.prs ?? PRS;
      return { ok: true, json: async () => ({ items, approved: items.filter((r) => r.review === 'approved').length, pending: items.filter((r) => r.review !== 'approved').length }) };
    }
    if (path.startsWith('/__dsh_bots/tickets/')) {
      const proc = /^\/__dsh_bots\/tickets\/([^/]+)\/process$/.exec(path);
      if (proc) return { ok: true, json: async () => TICKET_PROCESS[decodeURIComponent(proc[1])] ?? { ok: true, items: [], count: 0 } };
      const view = ticketView(decodeURIComponent(path.slice('/__dsh_bots/tickets/'.length).split('?')[0]));
      return view ? { ok: true, json: async () => view } : { ok: false, status: 404, json: async () => null };
    }
    if (path.startsWith('/__dsh_bots/tickets')) {
      const q = new URL(path, 'http://x').searchParams;
      const project = q.get('project');
      let items = TICKETS.filter((r) => !q.get('bot') || r.botId === q.get('bot'));
      if (project) items = project === 'none' ? items.filter((r) => !r.projectId) : items.filter((r) => r.projectId === project);
      return { ok: true, json: async () => ({ items, next_offset: null }) };
    }
    if (path.startsWith('/__dsh_bots/chat/')) {
      // Issue #93: the run behind a chat's activity line. STATE.chatRun overrides it per bot id.
      const run = /^\/__dsh_bots\/chat\/([^/]+)\/process/.exec(path);
      const id = decodeURIComponent(run[1]);
      return { ok: true, json: async () => STATE.chatRun?.[id] ?? { ok: true, bot: id, running: false, facts: { steps: 0 }, items: [], count: 0 } };
    }
    if (path.startsWith('/__dsh_bots/state')) return { ok: true, json: async () => STATE };
    if (path.startsWith('/__dsh_bots/slash')) return { ok: true, json: async () => STATE.slash ?? SLASH };
    if (path.startsWith('/__dsh_bots/catalog')) return { ok: true, json: async () => CATALOG };
    if (path.startsWith('/__dsh_bots/computer-use')) return { ok: true, json: async () => COMPUTER_USE };
    if (path.startsWith('/__dsh_bots/messages')) return { ok: true, json: async () => ({ items: MESSAGES }) };
    if (path.startsWith('/__dsh_bots/schedules')) return { ok: true, json: async () => ({ items: TASKS }) };
    if (path.startsWith('/__dsh_bots/teams')) return { ok: true, json: async () => TEAMS };
    if (path.startsWith('/__dsh_bots/skills/local')) return { ok: true, json: async () => ({ places: [{ path: '/home/me/.claude/skills', label: '~/.claude/skills' }] }) };
    if (path.startsWith('/__dsh_bots/skills/magpie')) return { ok: true, json: async () => MAGPIE };
    if (path.startsWith('/__dsh_bots/skills/library')) return { ok: true, json: async () => LIBRARY };
    if (path.startsWith('/__dsh_bots/apps/external')) return { ok: true, json: async () => EXTERNAL };
    if (path.startsWith('/__dsh_bots/usage')) return { ok: true, json: async () => USAGE };
    if (path.startsWith('/__dsh_bots/memory')) {
      const scope = new URL(path, 'http://x').searchParams.get('bot');
      if (scope?.startsWith('squad:')) return { ok: true, json: async () => ({ scope, notes: scope === 'squad:dev' ? [DEV_NOTE] : [], today: TEAM_MEMORY.today, tz: 0 }) };
      return { ok: true, json: async () => (scope === 'team' ? TEAM_MEMORY : scope?.startsWith('pj') ? PROJECT_MEMORY : BOT_MEMORY) };
    }
    if (path.startsWith('/__dsh_bots/models/sources')) return { ok: true, json: async () => SOURCES };
    if (path.startsWith('/__dsh_bots/settings')) return { ok: true, json: async () => ({ settings: SETTINGS }) };
    if (path.startsWith('/__dsh_bots/prices')) return { ok: true, json: async () => PRICES };
    return { ok: false, status: 404, json: async () => null };
  };
  return posts;
}

/** Render the panel until its fetches settle. */
async function renderSettled(component, props, hooks) {
  hooks.reset();
  component(props);
  for (let i = 0; i < 4; i += 1) {
    await flush();
    hooks.rewind();
    component(props);
  }
  await flush();
  hooks.rewind();
  return component(props);
}

test('the client registers its tool views, the panel, the badges and /bots', async () => {
  const { exports } = await loadClient();
  assert.deepEqual(exports.inject, ['slots', 'locale']);
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const names = seen.slots.map((s) => [s.options.name, s.options.key ?? s.options.id]);
  assert.deepEqual(names, [
    ['tool.call.toolview', 'bot_send_message'],
    ['tool.call.toolview', 'bot_create'],
    ['tool.call.toolview', 'bot_update'],
    ['tool.call.toolview', 'bot_delete'],
    ['tool.call.toolview', 'bot_list'],
    ['tool.call.toolview', 'bot_schedule'],
    ['sidebar.panellist', 'bots'],
    ['main', 'bots'],
    // The task page's embedded Conversation (#41): the panel declares a session-scope child slot,
    // and that slot's body renders the host's conversation.content (the native composer included).
    ['bots.ticket.embed', undefined],
    ['conversation.session.header.utilities', 'bots'],
    ['sidebar.session.row.leading', 'bots'],
  ]);
  const panelEntry = seen.slots.find((s) => s.options.name === 'main');
  assert.deepEqual(panelEntry.options.children, { 'bots.ticket.embed': { kind: 'single', scope: 'session' } }, 'the panel asks for the session seat');
  // #111: no `conversation.composer` chain entry is registered, so the embedded Conversation keeps
  // Harness's own composer bar — the input box and the line under it (token speed, context, cache hit).
  assert.equal(seen.slots.find((s) => s.options.name === 'conversation.composer'), undefined);
  const embedBody = seen.slots.find((s) => s.options.name === 'bots.ticket.embed');
  assert.equal(typeof embedBody.component, 'function');
  const icon = seen.slots.find((s) => s.options.name === 'sidebar.panellist');
  assert.equal(icon.options.label(), 'Bots');
  assert.equal(icon.options.order, 31);
  assert.equal(icon.component({ size: 20, active: true }).props.width, 20);
  assert.equal(seen.locale.ns, 'bots');
  assert.deepEqual(Object.keys(seen.locale.dict.zh).sort(), Object.keys(seen.locale.dict.en).sort());
  assert.deepEqual(seen.injected, ['remote', 'remote.pluginManager', 'remoteAccess', 'layout', 'remote', 'remote.workspaceFiles', 'commandUi']);
  const [decoration] = seen.decorations;
  assert.equal(decoration.name, 'bots');
  assert.equal(decoration.available(), true);
  decoration.ui.run({});
  assert.deepEqual(seen.selected, ['bots']);
});

test('every literal t() key exists in both dictionaries', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const en = seen.locale.dict.en;
  const used = new Set([...source.matchAll(/\bt\('([A-Za-z_0-9]+)'/g)].map((m) => m[1]));
  for (const key of used) assert.ok(key in en, `missing ${key}`);
  for (const prefix of ['status_running', 'status_idle', 'status_offline', 'tab_chat', 'tab_apps', 'wd1', 'wd7', 'mode_cron', 'kind_reply', 'taskStatus_ended', 'personaText_coder']) assert.ok(prefix in en, prefix);
});

test('the panel lists bots, shows the dispatcher and the chat thread, and sends a message', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  const text = collect(tree).join(' ');
  assert.match(text, /Ada/);
  assert.match(text, /@bob/);
  assert.match(text, /Product Manager/);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-row']).length, 3);
  // The rail's head clears the window chrome Harness puts over the top-left corner when its sidebar is collapsed (#4).
  const [railHead] = findAll(tree, (n) => n.props['data-dsh-bots-rail-head']);
  assert.match(railHead.props.style.paddingTop, /var\(--dsh-frame-leading-clearance, 0px\)/);
  // The rail is the window's own sidebar: its fill and its edge, not the content base and the faint l1 line.
  const [rail] = findAll(tree, (n) => n.props['data-dsh-bots-rail']);
  assert.equal(rail.props.style.background, 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base))');
  assert.equal(rail.props.style.borderRight, '.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(127,127,127,.25)))');
  // Initials avatars: derived from the name, pinyin for a Chinese name; no emoji anywhere.
  const letters = findAll(tree, (n) => n.props['data-dsh-bots-initials']).map((n) => n.props['data-dsh-bots-initials']);
  assert.ok(letters.includes('AD'));
  assert.ok(letters.includes('YJ'));
  assert.doesNotMatch(collect(tree).join(' '), /\p{Extended_Pictographic}/u);
  // The primary bot is selected by default, on the Chat tab.
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length === 1);
  assert.match(text, /Plan the launch/);
  assert.match(text, /Please write the code/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-msg'] === 'dm').length >= 1);
  // Running status dot.
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-status'] === 'running').length >= 1);
  // Uploaded image avatar.
  assert.ok(findAll(tree, (n) => n.type === 'img' && n.props.src === '/__dsh_bots/avatar/bot-b?v=1').length >= 1);

  // Type and press Enter.
  const [composer] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
  composer.props.onChange({ target: { value: 'hello ada' } });
  hooks.rewind();
  const typed = panel({});
  const [box] = findAll(typed, (n) => n.props['data-dsh-bots-composer']);
  let prevented = false;
  box.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  await flush();
  assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: 'hello ada' });

  // Open conversation → POST open → uiWorkspace.openSession.
  hooks.rewind();
  const again = panel({});
  const [openBtn] = findAll(again, (n) => n.props['data-dsh-bots-open'] === 'bot-a');
  openBtn.props.onClick();
  await flush();
  await flush();
  assert.ok(posts.some((p) => p.path.endsWith('/open') && p.body.id === 'bot-a'));
  assert.deepEqual(seen.opened, ['sess-a']);
  hooks.runCleanups();
});

test('a session that fails to open (no model configured) shows a visible error in the chat window', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const reason = 'this bot has no model configured';
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/open') && init?.method === 'POST') {
      posts.push({ path: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: false, reason }) };
    }
    return base(url, init);
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [openBtn] = findAll(tree, (n) => n.props['data-dsh-bots-chat-open']);
    assert.ok(openBtn, 'the chat window needs a discoverable open-conversation button');
    openBtn.props.onClick();
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    // The failure is visible where the person was working, not a blank chat that silently opened an empty session.
    const errors = findAll(tree, (n) => n.props['data-dsh-bots-chat-error']);
    assert.equal(errors.length, 1, 'a failed open must show an error in the chat window');
    assert.match(collect(errors[0]).join(' '), /no model configured/);
    assert.deepEqual(seen.opened, [], 'a failed open must not silently open an empty session');
    const toasts = findAll(tree, (n) => n.props['data-dsh-bots-toast'] === 'error');
    assert.ok(toasts.length >= 1, 'the underlying reason is surfaced as an error toast too');
    assert.match(collect(toasts[0]).join(' '), /no model configured/);
  } finally {
    globalThis.fetch = base;
  }
});

test("the panel takes the main window's font and background scheme, and no washed-out grey text", () => {
  // The panel's palette (the first `const C`, the one the whole panel is styled from).
  const paletteStart = source.indexOf('const C = {');
  const paletteEnd = source.indexOf('const tint =');
  assert.ok(paletteStart !== -1, 'panel palette not found');
  assert.ok(paletteEnd > paletteStart, 'panel palette end not found');
  const palette = source.slice(paletteStart, paletteEnd);
  // Secondary text is the window's dimmed primary; the faintest text is that same colour at 82% (raised from
  // 68%, which read as washed-out grey on the task and need pages). Neither is the window's grey
  // secondary/tertiary (#61666b at 5.8:1 and #81858c at 3.7:1 on the light base).
  assert.match(palette, /muted: 'var\(--dsw-alias-label-primary-dimmed, var\(--dsw-alias-label-primary\)\)'/);
  assert.match(palette, /faint: 'color-mix\(in srgb, var\(--dsw-alias-label-primary-dimmed, var\(--dsw-alias-label-primary\)\) 82%, transparent\)'/);
  // What someone wrote (a report, a card's description) is body text, never the dimmed compact variant:
  // the task and need pages were the least readable pages of the panel because of it.
  assert.match(source, /function Clamp\(\{ t, text, lines = 6, style, light, variant = 'body', defaultOpen = false \}\)/);
  // A placeholder is a hint, not text: it keeps the window's own dimmed colour instead of the strengthened body text.
  assert.match(palette, /placeholder: 'var\(--dsw-alias-label-dimmed,/);
  // Only the body-text colours must not fall back to the window's grey secondary/tertiary. The placeholder's
  // fallback chain may use tertiary for old shells that lack the dimmed token.
  const bodyText = palette.match(/^\s*(muted|faint):.*$/gm)?.join('\n') ?? '';
  assert.ok(bodyText.includes('muted:') && bodyText.includes('faint:'), 'muted and faint rows not found');
  assert.doesNotMatch(bodyText, /--dsw-alias-label-(secondary|tertiary)/);
  // Font: the window's family, its content sizes (14 / 13, 12 for the smallest) and its 24px leading; code in its code font.
  assert.match(source, /const FAMILY = 'var\(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei"/);
  assert.match(source, /\.dshb\{font-family:\$\{FAMILY\};font-size:\$\{FONT\};color:\$\{C\.primary\};line-height:1\.45\}/);
  assert.match(source, /const FONT = 'var\(--dsh-content-font-size, 14px\)'/);
  assert.match(source, /const SMALL = 'var\(--dsh-content-font-size-secondary, 13px\)'/);
  assert.match(source, /const TINY = '12px'/);
  assert.match(source, /const LEADING = 'calc\(24px \+ var\(--dsh-content-font-delta, 0px\)\)'/);
  assert.match(source, /\.dshb-mono\{font-family:\$\{CODE_FAMILY\};/);
  assert.match(source, /\.dshb-mdf code\{font-family:\$\{CODE_FAMILY\};/);
  assert.match(source, /\.dshb-act-code\{font-family:\$\{CODE_FAMILY\};/);
  // No text size of the old, smaller scheme is left in the panel's styles.
  const cssStart = source.indexOf('const CSS = `');
  const styles = source.slice(cssStart, source.indexOf('\n`;', cssStart));
  assert.doesNotMatch(styles, /font-size:(13\.5|12\.5|11\.5)px/);
  // Background: the rail is the window's sidebar, the open row its open item.
  assert.match(palette, /sidebar: 'var\(--dsw-specific-sidebar-fill, var\(--dsw-alias-bg-base\)\)'/);
  assert.match(palette, /active: 'var\(--dsw-specific-sidebar-nav-item-active, /);
  assert.match(styles, /\.dshb-row\[data-active=true\]\{background:\$\{C\.active\}\}/);
  assert.doesNotMatch(styles, /\.dshb-row\[data-active=true\]\{background:\$\{tint\(/);
});

test('images (0.17): one attached is stored at once and the message names it; a message shows its images, which open large', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  // The Host stores the image and answers with its id; the page reads the file and previews it.
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ path: String(url), body });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000001', url: '/__dsh_bots/image/att000000001', width: 800, height: 600, name: body.name } }) };
    }
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  MESSAGES.push({ id: 'm9', from: 'user', to: 'bot-a', text: '', at: Date.now() - 5_000, kind: 'user', images: [{ id: 'att000000009', url: '/__dsh_bots/image/att000000009', width: 1200, height: 900, name: 'error.png' }] });
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    // A message of images alone shows them, without an empty bubble.
    const [thumb] = findAll(tree, (n) => n.props['data-dsh-bots-msg-image'] === 'att000000009');
    assert.ok(thumb, 'the image of the message');
    assert.equal(findAll(thumb, (n) => n.type === 'img')[0].props.src, '/__dsh_bots/image/att000000009');
    thumb.props.onClick({ stopPropagation() {} });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lightbox'] === 'att000000009').length, 1, 'opened large');

    // Attach one: it is stored at once; the send button takes it without words.
    const file = { name: 'shot.png', type: 'image/png' };
    const [input] = findAll(tree, (n) => n.props['data-dsh-bots-attach-input'] === 'chat');
    input.props.onChange({ target: { files: [file, { name: 'notes.txt', type: 'text/plain' }] } });
    for (let i = 0; i < 3; i += 1) await flush();
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    hooks.rewind();
    tree = panel({});
    const upload = posts.find((p) => p.path.endsWith('/images'));
    assert.deepEqual(upload.body, { mediaType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=', name: 'shot.png' });
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).length, 1, 'only the image');
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    const [sendBtn] = findAll(tree, (n) => n.props['data-dsh-bots-send']);
    assert.equal(sendBtn.props.disabled, false);
    sendBtn.props.onClick();
    await flush();
    assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: '', images: ['att000000001'] });
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-attached']).length, 0, 'the composer is clear again');

    // A pasted screenshot is attached too.
    const [box] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
    let prevented = false;
    box.props.onPaste({ clipboardData: { files: [{ name: 'image.png', type: 'image/png' }] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).at(-1).body.name, 'image.png');
    hooks.runCleanups();
  } finally {
    MESSAGES.pop();
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    globalThis.fetch = base;
  }
});

test('images (issue #102): a refused image says why in a toast and the console, not only the "Not sent" badge', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  const why = 'Could not load the "sharp" module using the win32-x64 runtime';
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images') && init?.method === 'POST') return { ok: true, json: async () => ({ ok: false, reason: why }) };
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  const warns = [];
  const savedWarn = console.warn;
  console.warn = (...args) => {
    warns.push(args.join(' '));
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [input] = findAll(tree, (n) => n.props['data-dsh-bots-attach-input'] === 'chat');
    input.props.onChange({ target: { files: [{ name: 'shot.png', type: 'image/png' }] } });
    for (let i = 0; i < 3; i += 1) await flush();
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['error']);
    const toasts = findAll(tree, (n) => n.props['data-dsh-bots-toast'] === 'error');
    assert.ok(toasts.length >= 1, 'a refused image must say why');
    assert.match(collect(toasts[0]).join(' '), /could not load the "sharp" module/i);
    assert.ok(warns.some((w) => /sharp/i.test(w)), 'the reason is left in the console too');
    hooks.runCleanups();
  } finally {
    console.warn = savedWarn;
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    globalThis.fetch = base;
  }
});

test('composer attachment icons (DB-19): the image and file buttons use the harness icon style — 16px grid, the native paperclip for files — and keep their title / aria-label and bindings', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  const one = (node, attr, value) => findAll(node, (n) => (value === undefined ? n.props[attr] : n.props[attr] === value))[0];
  const attach = one(tree, 'data-dsh-bots-attach', 'chat');
  const file = one(tree, 'data-dsh-bots-file-button', 'chat');
  assert.ok(attach && file, 'both composer attachment buttons render');
  // The accessible label (title / aria-label = title) is untouched.
  assert.equal(attach.props.title, 'Attach images (or paste / drop them here)');
  assert.equal(attach.props['aria-label'], 'Attach images (or paste / drop them here)');
  assert.equal(file.props.title, 'Reference a file');
  assert.equal(file.props['aria-label'], 'Reference a file');
  // Both icons sit on the native 16px grid at the native medium weight, so they match the harness set.
  const svgOf = (node) => findAll(node, (n) => n.type === 'svg')[0];
  const imgSvg = svgOf(attach);
  const fileSvg = svgOf(file);
  assert.equal(imgSvg.props.viewBox, '0 0 16 16');
  assert.equal(imgSvg.props.strokeWidth, 1.3);
  assert.equal(fileSvg.props.viewBox, '0 0 16 16');
  assert.equal(fileSvg.props.strokeWidth, 1.3);
  // The file button reuses the harness's own paperclip-outline path; the image button draws an image glyph.
  const filePaths = fileSvg.children.map((p) => p.props.d);
  assert.equal(filePaths.length, 1);
  assert.ok(filePaths[0].startsWith('M12.75 4.5V9.5C12.75'), 'file button = native paperclip-outline');
  assert.equal(imgSvg.children.length, 3, 'image button: frame + sun + mountain');
  // The click binding is unchanged: the file button still opens the picker.
  file.props.onClick();
  await flush();
  hooks.rewind();
  const after = panel({});
  assert.equal(findAll(after, (n) => n.props['data-dsh-bots-file-picker'] === 'chat').length, 1, 'the file button still opens the picker');
  hooks.runCleanups();
});

test('screenshot (issue #92): the composer button captures through /shot/api and attaches the picture', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  let stateAt = 1;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/shot/api/version')) return { ok: true, json: async () => ({ version: '2.1.4' }) };
    if (path.endsWith('/shot/api/state')) return { ok: true, json: async () => ({ at: stateAt, result: stateAt === 1 ? '' : 'ok' }) };
    if (path.endsWith('/shot/api/capture')) {
      stateAt = 2;
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (path.endsWith('/shot/api/last')) return { ok: true, json: async () => ({ data: Buffer.from('png').toString('base64'), name: 'screenshot.png' }) };
    if (path.endsWith('/images') && init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000777', url: '/__dsh_bots/image/att000000777', width: 10, height: 10, name: 'screenshot.png' } }) };
    }
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [shot] = findAll(tree, (n) => n.props['data-dsh-bots-shot'] === 'chat');
    assert.ok(shot, 'the screenshot button shows once /shot/api/version answers');
    shot.props.onClick();
    // The first poll sleeps 400ms before it reads the session outcome.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-attached-item'] === 'ready').length, 1, 'the captured picture is attached to the composer');
    assert.ok(posts.some((p) => p.path.endsWith('/images')), 'it went through the image store like any attachment');
    hooks.runCleanups();
  } finally {
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    globalThis.fetch = base;
  }
});

test('screenshot (issue #92): a failed screenshot read shows an explicit error toast and a console warning, not a silent click', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/shot/api/version')) return { ok: true, json: async () => ({ version: '2.1.4' }) };
    if (path.endsWith('/shot/api/state')) throw new Error('net::ERR_CONNECTION_REFUSED');
    return base(url, init);
  };
  const warns = [];
  const savedWarn = console.warn;
  console.warn = (...args) => {
    warns.push(args.join(' '));
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [shot] = findAll(tree, (n) => n.props['data-dsh-bots-shot'] === 'chat');
    assert.ok(shot, 'the button is there because the availability probe answered');
    shot.props.onClick();
    // shotState() retries the failed read once (after 150ms) before giving up with the message.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await flush();
    hooks.rewind();
    tree = panel({});
    const errors = findAll(tree, (n) => n.props['data-dsh-bots-toast'] === 'error');
    assert.ok(errors.length >= 1, 'a failed click must show an error');
    assert.match(collect(errors[0]).join(' '), /screenshot service did not answer/i);
    assert.ok(warns.some((w) => /screenshot/i.test(w)), 'the failure is left in the console too');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).length, 0, 'nothing is attached');
    hooks.runCleanups();
  } finally {
    console.warn = savedWarn;
    globalThis.fetch = base;
  }
});

test('screenshot (issue #92): a failed availability probe is asked again on a later mount instead of hiding the button for good', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  let probes = 0;
  let allowProbe = false;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/shot/api/version')) {
      probes += 1;
      if (!allowProbe) throw new Error('net::ERR_CONNECTION_REFUSED');
      return { ok: true, json: async () => ({ version: '2.1.4' }) };
    }
    return base(url, init);
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-shot']).length, 0, 'the failed probe hides the button for this mount');
    // ...but a failed probe is not remembered: the next mount asks again and the button shows.
    allowProbe = true;
    tree = await renderSettled(panel, {}, hooks);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-shot']).length, 1, 'the probe is retried on a later mount');
    assert.ok(probes >= 2);
    hooks.runCleanups();
  } finally {
    globalThis.fetch = base;
  }
});

test('files: one of the conversation\'s folder is picked in the composer, shown before sending and removable, and the message references it; images still drop in', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const asked = [];
  // The Host lists the files of the folder the conversation works in, and stores a dropped image.
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.startsWith('/__dsh_bots/files?')) {
      asked.push(path);
      const q = new URL(path, 'http://x').searchParams.get('q');
      const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
      const files = ['README.md', 'docs/plan.md', 'src/app.js'].filter((f) => words.every((w) => f.toLowerCase().includes(w)));
      return { ok: true, json: async () => ({ ok: true, root: '/Users/me/bots/workspace', files, truncated: false }) };
    }
    if (path.endsWith('/images') && init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000001', url: '/__dsh_bots/image/att000000001', width: 800, height: 600, name: 'shot.png' } }) };
    }
    return base(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  MESSAGES.push({ id: 'm8', from: 'user', to: 'bot-a', text: '', at: Date.now() - 5_000, kind: 'user', files: [{ path: '/Users/me/bots/workspace/docs/spec.md', name: 'docs/spec.md' }] });
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const again = async (ms = 0) => {
      await new Promise((r) => setTimeout(r, ms));
      await flush();
      hooks.rewind();
      panel({});
      await flush();
      hooks.rewind();
      return panel({});
    };
    let tree = await renderSettled(panel, {}, hooks);
    // A message of references alone shows them: the file's name, its full path behind it.
    const [shown] = findAll(tree, (n) => n.props['data-dsh-bots-msg-file'] === 'docs/spec.md');
    assert.equal(shown.props.title, '/Users/me/bots/workspace/docs/spec.md');
    assert.deepEqual(collect(shown), ['spec.md']);

    // The button opens the picker, which starts in the folder the bot's conversation works in.
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-picker']).length, 0);
    findAll(tree, (n) => n.props['data-dsh-bots-file-button'] === 'chat')[0].props.onClick();
    tree = await again();
    assert.equal(asked[0], '/__dsh_bots/files?bot=bot-a&q=');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-root'])[0].props['data-dsh-bots-file-root'], '/Users/me/bots/workspace');
    const options = (node) => findAll(node, (n) => n.props['data-dsh-bots-file-option']).map((n) => n.props['data-dsh-bots-file-option']);
    assert.deepEqual(options(tree), ['README.md', 'docs/plan.md', 'src/app.js']);
    // Typing searches by name or path.
    findAll(tree, (n) => n.props['data-dsh-bots-file-search'] === 'chat')[0].props.onChange({ target: { value: 'plan' } });
    hooks.rewind();
    panel({});
    tree = await again(230);
    assert.equal(asked.at(-1), '/__dsh_bots/files?bot=bot-a&q=plan');
    assert.deepEqual(options(tree), ['docs/plan.md']);

    // One click references the file: it shows above the box before sending, and can be removed.
    findAll(tree, (n) => n.props['data-dsh-bots-file-option'] === 'docs/plan.md')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    const chips = (node) => findAll(node, (n) => n.props['data-dsh-bots-file-ref']).map((n) => n.props['data-dsh-bots-file-ref']);
    assert.deepEqual(chips(tree), ['docs/plan.md']);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-option'] === 'docs/plan.md')[0].props.disabled, true, 'picked already');
    findAll(tree, (n) => n.props['data-dsh-bots-file-ref-remove'] === 'docs/plan.md')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), []);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-send'])[0].props.disabled, true, 'nothing to send');
    findAll(tree, (n) => n.props['data-dsh-bots-file-option'] === 'docs/plan.md')[0].props.onClick();
    hooks.rewind();
    tree = panel({});

    // References alone are a message: it names the file by its path in the conversation's folder.
    const [sendBtn] = findAll(tree, (n) => n.props['data-dsh-bots-send']);
    assert.equal(sendBtn.props.disabled, false);
    sendBtn.props.onClick();
    await flush();
    assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: '', files: ['docs/plan.md'] });
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), [], 'the composer is clear again');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-picker']).length, 0, 'and the picker closed');

    // An image dropped on the composer is still attached.
    const box = () => findAll(tree, (n) => n.props['data-dsh-bots-composer-box'])[0];
    const drop = (...files) => box().props.onDrop({ dataTransfer: { types: ['Files'], files }, preventDefault() {} });
    const search = () => findAll(tree, (n) => n.props['data-dsh-bots-file-search'] === 'chat')[0];
    drop({ name: 'shot.png', type: 'image/png' });
    tree = await again(5);
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).length, 1);
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    assert.doesNotMatch(collect(tree).join('\n'), /can't tell where/);
    // A file that is no image, of which the page does not learn the path, opens the picker on its name: one click references it.
    drop({ name: 'plan.md', type: 'text/markdown' });
    tree = await again();
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).length, 1, 'not uploaded');
    assert.match(collect(tree).join('\n'), /The panel can't tell where "plan\.md" is: click it in the list to reference it\./);
    assert.equal(search().props.value, 'plan.md');
    assert.equal(asked.at(-1), '/__dsh_bots/files?bot=bot-a&q=plan.md');
    assert.deepEqual(options(tree), ['docs/plan.md']);
    findAll(tree, (n) => n.props['data-dsh-bots-file-option'] === 'docs/plan.md')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), ['docs/plan.md']);
    // Closed, the picker opens again on an empty search.
    findAll(tree, (n) => n.props['data-dsh-bots-file-picker-close'] === 'chat')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-picker']).length, 0);
    findAll(tree, (n) => n.props['data-dsh-bots-file-button'] === 'chat')[0].props.onClick();
    tree = await again();
    assert.equal(search().props.value, '');
    findAll(tree, (n) => n.props['data-dsh-bots-file-picker-close'] === 'chat')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    // Images and files dropped together: the image is attached, and a file whose full path the desktop shell tells is referenced by it.
    drop({ name: 'chart.png', type: 'image/png' }, { name: 'report.pdf', type: 'application/pdf', path: '/Users/me/Desktop/report.pdf' });
    tree = await again(5);
    assert.equal(posts.filter((p) => p.path.endsWith('/images')).length, 2);
    assert.deepEqual(chips(tree), ['docs/plan.md', '/Users/me/Desktop/report.pdf']);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-picker']).length, 0, 'nothing to pick');
    // A message references ten files at most.
    drop(...Array.from({ length: 10 }, (_, i) => ({ name: `n${i}.txt`, type: 'text/plain', path: `/Users/me/notes/n${i}.txt` })));
    tree = await again();
    assert.equal(chips(tree).length, 10);
    assert.deepEqual(chips(tree).slice(0, 3), ['docs/plan.md', '/Users/me/Desktop/report.pdf', '/Users/me/notes/n0.txt']);
    assert.match(collect(tree).join('\n'), /A message references at most 10 files/);
    hooks.runCleanups();
  } finally {
    MESSAGES.pop();
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
    globalThis.fetch = base;
  }
});

test('files: a bot is not tied to its folder: a pasted full path or another folder is searched, and those files are referenced by their full paths', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const asked = [];
  // The Host answers for the conversation's folder, for a typed full path and for a chosen folder.
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (!path.startsWith('/__dsh_bots/files?')) return base(url, init);
    asked.push(path);
    const params = new URL(path, 'http://x').searchParams;
    const answer = params.get('q').startsWith('/')
      ? { root: '/Users/me/notes/', files: ['todo.md'], elsewhere: true }
      : params.get('dir')
        ? { root: params.get('dir'), files: ['docs/spec.md', 'README.md'], elsewhere: true }
        : { root: '/Users/me/bots/workspace', files: ['README.md'], elsewhere: false };
    return { ok: true, json: async () => ({ ok: true, truncated: false, ...answer }) };
  };
  let dialog = async () => '/Users/me/code/site';
  globalThis.__DSH_DIRECTORY_PICKER__ = { pick: () => dialog() };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const again = async (ms = 0) => {
      await new Promise((r) => setTimeout(r, ms));
      await flush();
      hooks.rewind();
      panel({});
      await flush();
      hooks.rewind();
      return panel({});
    };
    const one = (node, attr, value) => findAll(node, (n) => (value === undefined ? n.props[attr] : n.props[attr] === value))[0];
    const options = (node) => findAll(node, (n) => n.props['data-dsh-bots-file-option']).map((n) => n.props['data-dsh-bots-file-option']);
    const chips = (node) => findAll(node, (n) => n.props['data-dsh-bots-file-ref']).map((n) => n.props['data-dsh-bots-file-ref']);
    let tree = await renderSettled(panel, {}, hooks);
    one(tree, 'data-dsh-bots-file-button', 'chat').props.onClick();
    tree = await again();
    assert.equal(one(tree, 'data-dsh-bots-file-search', 'chat').props.placeholder, 'Search by file name, or paste a full path');
    assert.equal(one(tree, 'data-dsh-bots-file-root').props['data-elsewhere'], undefined);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-dir-reset']).length, 0, 'nothing to go back from');
    one(tree, 'data-dsh-bots-file-option', 'README.md').props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), ['README.md']);

    // A full path pasted in the search box: the Host looks where it leads, and the file is referenced by its full path.
    one(tree, 'data-dsh-bots-file-search', 'chat').props.onChange({ target: { value: '/Users/me/notes/todo' } });
    hooks.rewind();
    panel({});
    tree = await again(230);
    assert.equal(asked.at(-1), `/__dsh_bots/files?bot=bot-a&q=${encodeURIComponent('/Users/me/notes/todo')}`);
    assert.equal(one(tree, 'data-dsh-bots-file-root').props['data-dsh-bots-file-root'], '/Users/me/notes/');
    assert.equal(one(tree, 'data-dsh-bots-file-root').props['data-elsewhere'], true);
    assert.equal(one(tree, 'data-dsh-bots-file-option', 'todo.md').props.title, '/Users/me/notes/todo.md');
    one(tree, 'data-dsh-bots-file-option', 'todo.md').props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), ['README.md', '/Users/me/notes/todo.md']);
    assert.deepEqual(collect(one(tree, 'data-dsh-bots-file-ref', '/Users/me/notes/todo.md')), ['todo.md'], 'shown by its name, the full path behind it');
    assert.equal(one(tree, 'data-dsh-bots-file-option', 'todo.md').props.disabled, true, 'picked already');

    // "Another folder" opens the Host's folder dialog; the picker then searches that folder.
    one(tree, 'data-dsh-bots-file-dir', 'chat').props.onClick();
    tree = await again(5);
    assert.equal(asked.at(-1), `/__dsh_bots/files?bot=bot-a&q=&dir=${encodeURIComponent('/Users/me/code/site')}`);
    assert.equal(one(tree, 'data-dsh-bots-file-search', 'chat').props.value, '', 'the typed path is cleared');
    assert.deepEqual(options(tree), ['docs/spec.md', 'README.md']);
    assert.equal(one(tree, 'data-dsh-bots-file-option', 'README.md').props.disabled, false, 'another README than the one picked');
    one(tree, 'data-dsh-bots-file-option', 'docs/spec.md').props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.deepEqual(chips(tree), ['README.md', '/Users/me/notes/todo.md', '/Users/me/code/site/docs/spec.md']);
    // A dialog closed without a choice changes nothing; one that fails says so.
    dialog = async () => null;
    one(tree, 'data-dsh-bots-file-dir', 'chat').props.onClick();
    tree = await again(5);
    assert.equal(one(tree, 'data-dsh-bots-file-root').props['data-dsh-bots-file-root'], '/Users/me/code/site');
    dialog = async () => {
      throw new Error('no dialog');
    };
    one(tree, 'data-dsh-bots-file-dir', 'chat').props.onClick();
    tree = await again(5);
    assert.match(collect(tree).join('\n'), /The folder dialog is unavailable here; type or paste the path instead\./);
    // Back to the conversation's folder.
    const calls = asked.length;
    one(tree, 'data-dsh-bots-file-dir-reset', 'chat').props.onClick();
    tree = await again(5);
    assert.equal(asked.length, calls + 1);
    assert.equal(asked.at(-1), '/__dsh_bots/files?bot=bot-a&q=');
    assert.equal(one(tree, 'data-dsh-bots-file-root').props['data-dsh-bots-file-root'], '/Users/me/bots/workspace');
    assert.equal(one(tree, 'data-dsh-bots-file-option', 'README.md').props.disabled, true);

    one(tree, 'data-dsh-bots-send').props.onClick();
    await flush();
    assert.deepEqual(posts.find((p) => p.path.endsWith('/send'))?.body, { to: 'bot-a', text: '', files: ['README.md', '/Users/me/notes/todo.md', '/Users/me/code/site/docs/spec.md'] });

    // Without a folder dialog (a Host that has none) the button is not offered: a path can still be pasted.
    delete globalThis.__DSH_DIRECTORY_PICKER__;
    hooks.rewind();
    tree = panel({});
    one(tree, 'data-dsh-bots-file-button', 'chat').props.onClick();
    tree = await again();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-picker']).length, 1);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-dir']).length, 0);
    hooks.runCleanups();
  } finally {
    delete globalThis.__DSH_DIRECTORY_PICKER__;
    globalThis.fetch = base;
  }
});

test('each tab renders: profile, skills, schedules, connections, and the activity view', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const tabTo = async (id) => {
    const [tab] = findAll(tree, (n) => n.props['data-dsh-bots-tab'] === id);
    tab.props.onClick();
    for (let i = 0; i < 3; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return collect(tree).join(' ');
  };

  let text = await tabTo('profile');
  assert.match(text, /Persona/);
  assert.match(text, /Abilities/);
  assert.match(text, /Advanced: per tool \(1 of 2 allowed\)/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-avatar-editor']).length === 1);
  const boxes = findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].props.checked, false); // bash denied

  text = await tabTo('skills');
  assert.match(text, /weekly/);
  assert.match(text, /Add from Harness/);
  assert.match(text, /Import from GitHub/);
  assert.match(text, /Let the bot write it/);
  assert.match(text, /Write by hand/);

  text = await tabTo('schedules');
  assert.match(text, /Morning brief/);
  assert.match(text, /Every day 09:00 \(Asia\/Singapore\)/);
  assert.match(text, /Weekdays 10:30 \(UTC\)/);
  assert.match(text, /Next in 1 h/);
  // Create a new schedule: weekly.
  const [add] = findAll(tree, (n) => n.props['data-dsh-bots-add-schedule']);
  add.props.onClick();
  hooks.rewind();
  tree = panel({});
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-schedule-editor']).length === 1);

  text = await tabTo('connections');
  assert.match(text, /Connections \(0\/20\)/);
  assert.match(text, /Not connected to any app yet/);
  assert.match(text, /The team’s apps this bot uses/);
  assert.doesNotMatch(text, /App gallery/, 'the library is on the Apps view');

  // Activity.
  const [act] = findAll(tree, (n) => n.props['data-dsh-bots-activity']);
  act.props.onClick();
  for (let i = 0; i < 3; i += 1) {
    hooks.rewind();
    tree = panel({});
    await flush();
  }
  hooks.rewind();
  tree = panel({});
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-timeline']).length === 1);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-event']).length === 3);
  assert.equal(posts.length, 0);
  hooks.runCleanups();
});

test('tool views render with partial args, then with the result meta', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const view = (key) => seen.slots.find((s) => s.options.name === 'tool.call.toolview' && s.options.key === key).component;

  hooks.reset();
  let tree = view('bot_send_message')({ phase: 'preparing', block: { callId: 'c1', argsRaw: '{"to":"@bob","text":"Write the co' } });
  let text = collect(tree).join(' ');
  assert.match(text, /preparing/);
  assert.match(text, /Write the co/);

  hooks.reset();
  tree = view('bot_send_message')({
    phase: 'result',
    block: { callId: 'c1', call: { argsRaw: '{"to":"@bob","text":"Write the code"}' }, content: [{ type: 'text', text: 'Delivered' }], isError: false, meta: { to: { id: 'bot-b', name: 'Bob', handle: 'bob', avatar: BOTS[1].avatar }, from: { id: 'bot-a', name: 'Ada', handle: 'ada', avatar: BOTS[0].avatar } } },
  });
  text = collect(tree).join(' ');
  assert.match(text, /Bob/);
  assert.match(text, /Ada/);
  assert.match(text, /Delivered/);

  for (const key of ['bot_create', 'bot_update', 'bot_delete']) {
    hooks.reset();
    tree = view(key)({ phase: 'running', block: { callId: 'x', argsRaw: '{"name":"Cleo","initials":"CL","bot":"@ada","bio":"x"' } });
    assert.ok(collect(tree).join(' ').length > 0);
    hooks.reset();
    tree = view(key)({ phase: 'result', block: { callId: 'x', argsRaw: '{}', isError: false, content: [], meta: { bot: { id: 'bot-z', name: 'Cleo', handle: 'cleo', avatar: { kind: 'initials', color: '#f00' }, role: 'bot' } } } });
    assert.match(collect(tree).join(' '), /Cleo/);
  }
  hooks.reset();
  tree = view('bot_list')({ phase: 'result', block: { callId: 'l', content: [], meta: { bots: [{ id: 'q', name: 'Quinn', handle: 'quinn', avatar: null, role: 'primary' }] } } });
  assert.match(collect(tree).join(' '), /Quinn/);

  hooks.reset();
  tree = view('bot_schedule')({ phase: 'running', block: { callId: 's', argsRaw: '{"action":"create","title":"Brief","kind":"weekly","time":"08:15","weekdays":[6,7],"time_zone":"UTC"}' } });
  text = collect(tree).join(' ');
  assert.match(text, /Brief/);
  assert.match(text, /Sat, Sun 08:15 \(UTC\)/);
  hooks.reset();
  tree = view('bot_schedule')({ phase: 'result', block: { callId: 's', isError: true, content: [{ type: 'text', text: 'no such task' }] } });
  assert.match(collect(tree).join(' '), /no such task/);
  hooks.runCleanups();
});

test('the header badge and the session row show the bot of a bot conversation', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const badge = seen.slots.find((s) => s.options.name === 'conversation.session.header.utilities').component;
  const row = seen.slots.find((s) => s.options.name === 'sidebar.session.row.leading').component;
  hooks.reset();
  badge({ sessionId: 'sess-b' });
  await flush();
  await flush();
  hooks.rewind();
  const tree = badge({ sessionId: 'sess-b' });
  assert.ok(tree, 'a badge for a bot session');
  assert.equal(tree.props['data-dsh-bots-badge'], 'bot-b');
  assert.match(collect(tree).join(' '), /Bob/);
  tree.props.onClick();
  assert.deepEqual(seen.selected, ['bots']);
  hooks.reset();
  assert.equal(badge({ sessionId: 'other' }), null);
  hooks.reset();
  assert.equal(row({ sessionId: 'sess-a' }).props['data-dsh-bots-row-avatar'], 'bot-a');
  hooks.runCleanups();
});

test('the panel says so when the Host is unreachable', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => null });
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const tree = await renderSettled(panel, {}, hooks);
  assert.match(collect(tree).join(' '), /not reachable/);
  hooks.runCleanups();
});

test('the client derives initials exactly like the Host, including pinyin', async () => {
  const { initialsOf } = await import('../lib/store.mjs');
  const start = source.indexOf('const PINYIN_BOUNDS');
  const end = source.indexOf('/** The letters an avatar shows');
  const clientInitials = new Function(`${source.slice(start, end)}; return initialsOf;`)();
  for (const name of ['研究员', '数据侠', '文书', '小研', 'Atlas 调度员', 'Data Scout', 'Atlas', 'DataBot', 'ada lovelace', 'x', '', 'Ölaf', '7up']) {
    assert.equal(clientInitials(name), initialsOf(name), name);
  }
  assert.equal(clientInitials('研究员'), 'YJ');
  assert.equal(clientInitials('Atlas 调度员'), 'AD');
});

test('no emoji in the client source', () => {
  // The panel is drawn with the window's own icons; the only exception is the text arrow on external
  // links. The rail's count badges are coloured circles, not glyphs (DB-38, DB-42).
  const hits = [...source.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]).filter((c) => c !== '↗');
  assert.deepEqual(hits, []);
  assert.doesNotMatch(source, /EMOJIS|TEMPLATE_ICONS|kind: 'emoji'/);
});

/** Render the panel, pick a bot and open a tab. */
async function openTab(id, botId = 'bot-b', services = {}, primitives = undefined) {
  const { exports, hooks } = await loadClient({ primitives });
  const { ctx, seen } = fakeContext({ services });
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  findAll(tree, (n) => n.props['data-dsh-bots-row'] === botId)[0].props.onClick();
  await rerender();
  findAll(tree, (n) => n.props['data-dsh-bots-tab'] === id)[0].props.onClick();
  await rerender();
  return { hooks, posts, panel, seen, get tree() { return tree; }, rerender };
}

test('DB-11: clicking a bot in the rail opens that bot\'s chat, resetting a stale tab', async () => {
  const v = await mountPanel();
  const detailId = () => findAll(v.tree, (n) => n.props['data-dsh-bots-detail'])[0]?.props['data-dsh-bots-detail'];
  const activeTab = () => findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] && n.props['data-active'] === true).map((n) => n.props['data-dsh-bots-tab']);
  // Move the current bot off chat onto a stale tab.
  click(v.tree, 'data-dsh-bots-tab', 'profile');
  await v.rerender();
  assert.equal(detailId(), 'bot-a');
  assert.deepEqual(activeTab(), ['profile'], 'precondition: on a non-chat tab');
  // Clicking a different bot in the rail must land on that bot's chat.
  click(v.tree, 'data-dsh-bots-row', 'bot-b');
  await v.rerender();
  assert.equal(detailId(), 'bot-b', 'switched to the clicked bot');
  assert.deepEqual(activeTab(), ['chat'], 'the tab resets to chat');
  // Clicking the very same bot again changes nothing: still its chat, no flicker.
  click(v.tree, 'data-dsh-bots-row', 'bot-b');
  await v.rerender();
  assert.equal(detailId(), 'bot-b', 'same bot stays put');
  assert.deepEqual(activeTab(), ['chat'], 'still on chat');
  v.hooks.runCleanups();
});

test('DB-11: clicking a bot from a task detail leaves the task and resets a stale tab to chat', async () => {
  const v = await mountPanel();
  // Leave a stale tab showing, then go into a task detail.
  click(v.tree, 'data-dsh-bots-tab', 'profile');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-task', 'tfailed01');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-back']).length, 1, 'precondition: a task detail is open');
  // Clicking a bot while a task is open leaves the task and opens that bot's chat.
  click(v.tree, 'data-dsh-bots-row', 'bot-c');
  await v.rerender();
  const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-detail'])[0];
  assert.equal(detail?.props['data-dsh-bots-detail'], 'bot-c', 'left the task, opened the clicked bot');
  const active = findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] && n.props['data-active'] === true).map((n) => n.props['data-dsh-bots-tab']);
  assert.deepEqual(active, ['chat'], 'the stale tab resets to chat');
  v.hooks.runCleanups();
});

/** Mount the panel and open the team's Apps view from the rail. */
async function openApps() {
  const v = await mountPanel();
  findAll(v.tree, (n) => n.props['data-dsh-bots-apps-entry'])[0].props.onClick();
  await v.rerender();
  return v;
}

test('0.23: the Apps view lists the team\'s apps once, with who uses each, above the library', async () => {
  const v = await openApps();
  const text = collect(v.tree).join(' ');
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-apps-view']).length === 1);
  assert.match(text, /Shared by the whole team/);
  assert.match(text, /Added \(2\)/);
  assert.match(text, /mcp__tavily__\*/);
  assert.match(text, /Tavily Search needs: API key/);
  assert.match(text, /Used by Bob/);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-app-used'] !== undefined).map((n) => n.props['data-dsh-bots-app-used']), [1, 1]);
  // The library: Harness's Computer Use first, then Axline, then the featured apps and the categories.
  const [cu] = findAll(v.tree, (n) => n.props['data-dsh-bots-cu']);
  assert.equal(cu.props['data-dsh-bots-cu'], 'off');
  assert.match(collect(cu).join(' '), /Computer Use .*Not turned on/);
  const [ax] = findAll(v.tree, (n) => n.props['data-dsh-bots-axline']);
  const axText = collect(ax).join(' ');
  assert.match(axText, /Axline .*Featured .*Not installed/);
  assert.match(axText, /formerly Open Computer Use/);
  assert.match(axText, /Install Axline .*Install now/);
  assert.match(axText, /\/Users\/x\/\.local\/share\/axline\/axline/);
  assert.deepEqual(findAll(v.tree, (n) => n === cu || n === ax || n.props['data-dsh-bots-gallery-grid']).slice(0, 2), [cu, ax]);
  // Axline is not listed a second time among the featured apps or under its category.
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-template'] === 'open-computer-use').length, 1);
  assert.match(text, /App gallery/);
  assert.match(text, /Featured/);
  assert.match(text, /China/); // the region badge on Amap
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-cat'] === 'search').length === 1);
  // The team has Tavily: its card says so, and another one (another account) can still be added.
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-template-added'] === 'tavily').length >= 1);
  const [another] = findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'tavily');
  assert.equal(another.props.disabled, false);
  assert.match(collect(another).join(' '), /Add another/);
  // The rail tile reads how many there are, under its new name (issue #65).
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-apps-entry'])[0].props.title, 'Connectors · 2 added');
  v.hooks.runCleanups();
});

test('apps: installed rows show the setup issue; Configure opens a form built from fields, with the bots that use it', async () => {
  const v = await openApps();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-issue'] === 'app2').length === 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app2')[0].props.onClick();
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'tavily').length === 1);
  let [key] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'TAVILY_API_KEY');
  assert.equal(key.type, 'input');
  assert.equal(key.props.type, 'password');
  const text = collect(v.tree).join(' ');
  assert.match(text, /API key/);
  assert.match(text, /Connect to these bots/);
  assert.ok(findAll(v.tree, (n) => n.type === 'a' && n.props.href === 'https://app.tavily.com').length >= 1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.disabled, true);
  // Bob uses it; Ada is ticked too.
  const ticks = () => findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot']).map((n) => [n.props['data-dsh-bots-app-bot'], n.props['data-active']]);
  assert.deepEqual(ticks(), [['bot-a', false], ['bot-b', true], ['bot-c', false]]);
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot'] === 'bot-a')[0].props.onClick();
  await v.rerender(1);
  assert.deepEqual(ticks(), [['bot-a', true], ['bot-b', true], ['bot-c', false]]);
  findAll(v.tree, (n) => n.props['data-dsh-bots-eye'] === 'TAVILY_API_KEY')[0].props.onClick();
  await v.rerender(1);
  [key] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'TAVILY_API_KEY');
  assert.equal(key.props.type, 'text');
  key.props.onChange({ target: { value: ' tvly-123 ' } });
  await v.rerender(1);
  const save = findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0];
  assert.equal(save.props.disabled, false);
  save.props.onClick();
  await flush();
  const post = v.posts.find((p) => p.path.endsWith('/apps/save'));
  assert.ok(post, 'saved');
  assert.deepEqual(post.body, { app: { id: 'app2', name: 'Tavily Search', serverName: 'tavily', values: { TAVILY_API_KEY: 'tvly-123' } }, bots: ['bot-b', 'bot-a'] });
  assert.equal(v.posts.filter((p) => p.path === '/__dsh_bots/save').length, 0, 'the bot is not saved for its apps');
  v.hooks.runCleanups();
});

test('apps: adding opens the form with defaults and no bot ticked; a taken server name gets a number; search finds one', async () => {
  const v = await openApps();
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'fetch')[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'fetch').length === 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot'] === 'bot-c')[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/save')).body, { app: { template: 'fetch', name: 'Fetch', serverName: 'fetch', values: {} }, bots: ['bot-c'] });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'filesystem')[0].props.onClick();
  await v.rerender(1);
  const [dirs] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'dirs');
  assert.equal(dirs.type, 'textarea');
  assert.equal(dirs.props.value, '/Users/x/Documents');
  assert.match(collect(v.tree).join(' '), /Absolute paths\./);
  dirs.props.onChange({ target: { value: '/a\n\n /b ' } });
  await v.rerender(1);
  v.posts.length = 0;
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.onClick();
  await flush();
  const added = v.posts.find((p) => p.path.endsWith('/apps/save')).body;
  assert.equal(added.app.template, 'filesystem');
  assert.equal(added.app.serverName, 'files-2'); // "files" is the custom app's
  assert.deepEqual(added.app.values, { dirs: '/a\n/b' });
  assert.deepEqual(added.bots, []);
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: 'amap' } });
  await v.rerender(1);
  const cards = findAll(v.tree, (n) => n.props['data-dsh-bots-template']).map((n) => n.props['data-dsh-bots-template']);
  assert.deepEqual(cards, ['amap']);
  v.hooks.runCleanups();
});

test('0.23: a bot\'s Connections lists the team\'s apps it uses; connecting picks from the rest, or adds a new one', async () => {
  const v = await openTab('connections', 'bot-b');
  let text = collect(v.tree).join(' ');
  assert.match(text, /Connections \(2\/20\)/);
  assert.match(text, /Tavily Search needs: API key/);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-app']).map((n) => n.props['data-dsh-bots-app']), ['app1', 'app2']);
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app2')[0]).join(' '), /Fill in/);
  // Disconnecting an MCP app is one click.
  findAll(v.tree, (n) => n.props['data-dsh-bots-disconnect'] === 'app1')[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/connect')).body, { botId: 'bot-b', appId: 'app1', on: false });
  // Bob has every app of the team: the picker says so and offers a new one.
  findAll(v.tree, (n) => n.props['data-dsh-bots-connect-app'])[0].props.onClick();
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /This bot uses every app the team has/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-new-app'])[0].props.onClick();
  await v.rerender(1);
  text = collect(v.tree).join(' ');
  assert.match(text, /Add an app for Bob/);
  // Nothing to fill in: added and connected to Bob at once.
  v.posts.length = 0;
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'fetch')[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/save')).body, { app: { template: 'fetch', name: 'Fetch', serverName: 'fetch', values: {} }, bots: ['bot-b'] });
  v.hooks.runCleanups();

  // Ada uses none: the picker lists both, and connecting posts each.
  const w = await openTab('connections', 'bot-a');
  assert.ok(findAll(w.tree, (n) => n.props['data-dsh-bots-no-connections']).length === 1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-connect-app'])[0].props.onClick();
  await w.rerender(1);
  assert.deepEqual(findAll(w.tree, (n) => n.props['data-dsh-bots-connect-item']).map((n) => n.props['data-dsh-bots-connect-item']), ['app1', 'app2']);
  for (const id of ['app1', 'app2']) {
    findAll(findAll(w.tree, (n) => n.props['data-dsh-bots-connect-item'] === id)[0], (n) => n.type === 'input')[0].props.onChange();
    await w.rerender(1);
  }
  findAll(w.tree, (n) => n.props['data-dsh-bots-connect-go'])[0].props.onClick();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(w.posts.filter((p) => p.path.endsWith('/apps/connect')).map((p) => p.body), [{ botId: 'bot-a', appId: 'app1' }, { botId: 'bot-a', appId: 'app2' }]);
  w.hooks.runCleanups();
});

test('apps: a custom server keeps the raw editor, with the bots that use it', async () => {
  const v = await openApps();
  findAll(v.tree, (n) => n.props['data-dsh-bots-configure'] === 'app1')[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-editor']).length === 1);
  assert.match(collect(v.tree).join(' '), /Command/);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot'] && n.props['data-active']).map((n) => n.props['data-dsh-bots-app-bot']), ['bot-b']);
  v.hooks.runCleanups();
});

test('profile avatar: AI generation when imageGen, clearing an image, letters, and the hint without imageGen', async () => {
  let v = await openTab('profile');
  let text = collect(v.tree).join(' ');
  assert.match(text, /Upload image/);
  assert.match(text, /Generate with AI/);
  assert.match(text, /Use letters instead/);
  assert.doesNotMatch(text, /Install the Images plugin/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-clear'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/avatar/clear')).body, { id: 'bot-b' });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-avatar-generate'])[0].props.onClick();
  await v.rerender(1);
  const [form] = findAll(v.tree, (n) => n.props['data-dsh-bots-generate-form']);
  findAll(form, (n) => n.type === 'input')[0].props.onChange({ target: { value: 'pixel art' } });
  await v.rerender(1);
  let release;
  const gate = new Promise((r) => (release = r));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/avatar/generate')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      await gate;
      return { ok: true, json: async () => ({ ok: true, bot: { ...BOTS[1], avatar: { kind: 'image', url: '/__dsh_bots/avatar/bot-b?v=2', color: '#3b82f6', source: 'ai' } } }) };
    }
    return realFetch(url, init);
  };
  findAll(v.tree, (n) => n.props['data-dsh-bots-generate-go'])[0].props.onClick();
  await flush();
  v.hooks.rewind();
  const busy = v.panel({});
  assert.match(collect(busy).join(' '), /Generating… \(up to a minute\)/);
  assert.equal(findAll(busy, (n) => n.props['data-dsh-bots-avatar-upload'])[0].props.disabled, true);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/avatar/generate')).body, { id: 'bot-b', style: 'pixel art' });
  release();
  await v.rerender(2);
  assert.doesNotMatch(collect(v.tree).join(' '), /Generating…/);
  v.hooks.runCleanups();

  CATALOG.imageGen = false;
  try {
    v = await openTab('profile', 'bot-a');
    text = collect(v.tree).join(' ');
    assert.match(text, /Install the Images plugin to generate avatars with AI/);
    assert.doesNotMatch(text, /Generate with AI/);
    const [letters] = findAll(v.tree, (n) => n.props['data-dsh-bots-letters']);
    assert.equal(letters.props.placeholder, 'AD');
    letters.props.onChange({ target: { value: 'xq9' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-letters'])[0].props.value, 'XQ');
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.avatar, { kind: 'initials', text: 'XQ', color: '#7c5cff' });
    v.hooks.runCleanups();
  } finally {
    CATALOG.imageGen = true;
  }
});

test('the zh dictionary has the Chinese persona templates and the imageGen hint', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { zh } = seen.locale.dict;
  assert.equal(zh.lang, 'zh');
  assert.equal(zh.imageGenMissing, '安装「图片」插件后可用 AI 生成头像（「应用」页的推荐里可以一键安装）');
  for (const id of ['researcher', 'coder', 'writer', 'analyst', 'ops']) assert.match(zh[`personaText_${id}`], /^你是/);
  assert.equal(zh.regionCn, '中国');
});

test('the zh dictionary says 产品经理 where it used to say 调度者/调度员, and the dispatcher label is 产品经理', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { zh, en } = seen.locale.dict;
  const blob = JSON.stringify(zh);
  assert.equal(blob.includes('调度者'), false, 'no 调度者 left in the zh dictionary');
  assert.equal(blob.includes('调度员'), false, 'no 调度员 left in the zh dictionary');
  assert.equal(zh.dispatcher, '产品经理');
  assert.equal(en.dispatcher, 'Product Manager');
});

/** Render the panel with a different roster (restored afterwards). */
async function withRoster(bots, fn) {
  const saved = STATE.bots;
  const savedPrimary = STATE.primaryId;
  STATE.bots = bots;
  STATE.primaryId = bots.find((b) => b.role === 'primary')?.id ?? null;
  try {
    return await fn();
  } finally {
    STATE.bots = saved;
    STATE.primaryId = savedPrimary;
  }
}
async function mountPanel(options) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext(options);
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  return { hooks, posts, panel, get tree() { return tree; }, rerender };
}

test('the window can be moved by the top of every view; menus and dividers over it stay clickable', async () => {
  // Harness on macOS drags the window by the rows marked `data-window-drag`, and by nothing else.
  const v = await mountPanel();
  const rows = (tree) => findAll(tree, (n) => n.props['data-window-drag']);
  const main = () => findAll(v.tree, (n) => n.props.className === 'dshb-preview-main')[0];
  assert.ok(rows(v.tree).some((n) => n.props['data-dsh-bots-rail-head']));
  assert.ok(rows(v.tree).some((n) => n.props['data-dsh-bots-notices']));
  // The strip comes before the notices and the page: where they overlap, what those exclude wins.
  const [column] = findAll(v.tree, (n) => n.props.style?.container === 'dshb-content / inline-size');
  assert.ok(column.children[0].props['data-dsh-bots-drag-strip']);
  const header = () => rows(main());
  assert.equal(header().length, 1, 'bot');
  for (const [entry, title] of [['needs-entry', /Requests/], ['tasks-entry', /Tasks/], ['activity', /Activity/], ['usage-entry', /Usage/], ['memory-entry', /memory/i], ['apps-entry', /Apps/]]) {
    click(v.tree, `data-dsh-bots-${entry}`);
    await v.rerender();
    assert.equal(header().length, 1, entry);
    assert.match(collect(header()[0]).join(' '), title, entry);
  }
  for (const [entry, row, id] of [['needs-entry', 'data-dsh-bots-need', 'nwaiting1'], ['tasks-entry', 'data-dsh-bots-task', 'tquestion']]) {
    click(v.tree, `data-dsh-bots-${entry}`);
    await v.rerender();
    click(v.tree, row, id);
    await v.rerender();
    assert.deepEqual(header().map((n) => n.type), ['header'], id);
  }
  // The gallery scrolls under its own title, so only the strip moves the window there.
  click(v.tree, 'data-dsh-bots-teams-entry');
  await v.rerender();
  assert.deepEqual(header(), []);
  click(v.tree, 'data-dsh-bots-new');
  await v.rerender();
  const [menu] = findAll(v.tree, (n) => n.props.role === 'menu');
  assert.equal(menu.props['data-window-drag-exclude'], true);
  v.hooks.runCleanups();
});

test('teams: an (almost) empty roster shows the hero with team cards; details show skill chips and timing', async () => {
  await withRoster([BOTS[0]], async () => {
    const v = await mountPanel();
    let text = collect(v.tree).join(' ');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-teams'] === 'hero').length === 1);
    assert.match(text, /Build your bot team/);
    assert.match(text, /One-person company/);
    assert.match(text, /2 bots · 3 skills · 2 scheduled tasks/);
    assert.match(text, /Growth & content/);
    // A team has no lead: no member wears the crown.
    assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-team'] === 'opc')[0], (n) => n.props.title === 'Product Manager').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-detail'] === 'opc')[0].props.onClick();
    await v.rerender(1);
    text = collect(v.tree).join(' ');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-team-modal'] === 'opc').length === 1);
    // The dispatcher you have hands out the work and takes the routine.
    const desk = findAll(v.tree, (n) => n.props['data-dsh-bots-team-desk'] === 'bot-a')[0];
    assert.match(collect(desk).join(' '), /Ada .*Your Product Manager hands out this team's work.*Morning brief/);
    assert.match(text, /Weekdays 09:00/);
    assert.match(text, /Every Fri 17:30/);
    const morning = findAll(v.tree, (n) => n.props['data-dsh-bots-team-skill'] === 'morning')[0];
    assert.equal(morning.props['data-available'], false);
    assert.match(morning.props.title, /will be skipped/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-skill'] === 'webapp-testing')[0].props['data-source'], 'import');
    assert.match(text, /keys are filled in later/);
    v.hooks.runCleanups();
  });
});

test('teams: hiring posts {id, lang}, shows the result, and the kickoff goes to the dispatcher', async () => {
  await withRoster([{ ...BOTS[0], skills: [] }], async () => {
    const v = await mountPanel();
    findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
    await v.rerender(3);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/hire')).body, { id: 'opc', lang: 'en' });
    const text = collect(v.tree).join(' ');
    assert.match(text, /One-person company is ready/);
    assert.match(text, /Hi, introduce the team\./);
    assert.match(text, /Tavily Search/); // Bob's app needs a key
    assert.match(text, /Skipped 1 items/);
    const kick = findAll(v.tree, (n) => n.props['data-dsh-bots-kickoff'] === 'bot-a')[0];
    assert.match(collect(kick).join(' '), /Send the kickoff to Ada/);
    kick.props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/send')).body, { to: 'bot-a', text: 'Hi, introduce the team.' });
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length === 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'chat' && n.props['data-active'] === true).length === 1);
    v.hooks.runCleanups();
  });
});

test('0.23: an app the team has already reads as added on the template; after hiring, Fill in opens its form on the Apps view', async () => {
  const forge = TEAMS[0].bots.find((b) => b.key === 'builder');
  const savedApps = forge.apps;
  forge.apps = [{ id: 'tavily', available: true, added: true }];
  try {
    await withRoster([{ ...BOTS[0], skills: [] }], async () => {
      const v = await mountPanel();
      findAll(v.tree, (n) => n.props['data-dsh-bots-team-detail'] === 'opc')[0].props.onClick();
      await v.rerender(1);
      const [chip] = findAll(v.tree, (n) => n.props['data-dsh-bots-team-app'] === 'tavily');
      assert.equal(chip.props['data-added'], true);
      assert.match(chip.props.title, /The team has it/);
      assert.doesNotMatch(collect(v.tree).join(' '), /keys are filled in later/);
      v.hooks.runCleanups();
    });
  } finally {
    forge.apps = savedApps;
  }
  await withRoster([{ ...BOTS[0], skills: [] }], async () => {
    const v = await mountPanel();
    findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
    await v.rerender(3);
    // Each app that needs a key is listed once, with the bots it is connected to.
    const [fill] = findAll(v.tree, (n) => n.props['data-dsh-bots-fill-key'] === 'app2');
    assert.ok(fill, 'Tavily needs a key');
    fill.props.onClick();
    await v.rerender(3);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-apps-view']).length === 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'tavily').length === 1);
    v.hooks.runCleanups();
  });
});

test('teams: with a roster, the template list asks nothing about the dispatcher: the team joins the one you have', async () => {
  const v = await mountPanel();
  findAll(v.tree, (n) => n.props['data-dsh-bots-teams-entry'])[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-teams'] === 'list').length === 1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-hire'] === 'opc')[0].props.onClick();
  await v.rerender(1);
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-hire-go']).length === 1, 'a roster confirms first');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-hire-primary']).length, 0);
  findAll(v.tree, (n) => n.props['data-dsh-bots-hire-go'])[0].props.onClick();
  await v.rerender(3);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/hire')).body, { id: 'opc', lang: 'en' });
  // Rail groups by team once a bot has one.
  v.hooks.runCleanups();
  await withRoster([{ ...BOTS[0], team: 'opc' }, { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const w = await mountPanel();
    const groups = findAll(w.tree, (n) => n.props['data-dsh-bots-group']).map((n) => n.props['data-dsh-bots-group']);
    // The dispatcher sits on its own on top, even when it was hired with a team.
    assert.deepEqual(groups, ['desk', 'opc', 'other']);
    assert.match(collect(w.tree).join(' '), /One-person company/);
    w.hooks.runCleanups();
  });
});

test('0.16.1: a team folds to one line in the rail (its faces, who is at work, its questions); the bot you have open stays; this browser remembers', async () => {
  const kept = new Map();
  const shim = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)) };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: shim, configurable: true, writable: true });
  const dee = { ...BOTS[2], id: 'bot-d', name: 'Dee', handle: 'dee', team: 'squad', asking: 2 };
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, { ...BOTS[2], team: 'opc' }, dee], async () => {
      const v = await mountPanel();
      const rowIds = () => findAll(v.tree, (n) => n.props['data-dsh-bots-row']).map((n) => n.props['data-dsh-bots-row']);
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b', 'bot-c', 'bot-d']);
      // The dispatcher's group has no fold.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-group-toggle']).map((n) => n.props['data-dsh-bots-group-toggle']), ['opc', 'squad']);
      // Open Bob, then fold his team: he stays in sight, the rest of it folds into faces.
      click(v.tree, 'data-dsh-bots-row', 'bot-b');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-group-toggle', 'opc');
      await v.rerender();
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b', 'bot-d']);
      const opc = findAll(v.tree, (n) => n.props['data-dsh-bots-group'] === 'opc')[0];
      assert.equal(opc.props['data-folded'], true);
      assert.equal(findAll(opc, (n) => n.props['data-dsh-bots-group-faces'])[0].props['data-dsh-bots-group-faces'], 2);
      assert.equal(findAll(opc, (n) => n.props['aria-expanded'] === false).length, 1);
      // A folded team's questions show on its header.
      click(v.tree, 'data-dsh-bots-group-toggle', 'squad');
      await v.rerender();
      assert.deepEqual(rowIds(), ['bot-a', 'bot-b']);
      const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-group-asking'] !== undefined);
      assert.equal(badge.props['data-dsh-bots-group-asking'], 2);
      assert.deepEqual(JSON.parse(kept.get('dsh-bots:rail-folded')), ['opc', 'squad']);
      v.hooks.runCleanups();
      // Opened again, the panel keeps both folded; unfolding one brings its rows back.
      const w = await mountPanel();
      assert.deepEqual(findAll(w.tree, (n) => n.props['data-folded']).map((n) => n.props['data-dsh-bots-group']), ['opc', 'squad']);
      click(w.tree, 'data-dsh-bots-group-toggle', 'squad');
      await w.rerender();
      assert.ok(findAll(w.tree, (n) => n.props['data-dsh-bots-row'] === 'bot-d').length === 1);
      assert.deepEqual(JSON.parse(kept.get('dsh-bots:rail-folded')), ['opc']);
      w.hooks.runCleanups();
    });
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('0.17: teams of your own — the rail shows them in their colour with an edit button, the New menu makes one, the gallery lists them, one of yours is deleted', async () => {
  const savedTeams = STATE.teams;
  STATE.teams = [
    { id: 'opc', name: { en: 'Amazon US', zh: 'Amazon US' }, tagline: { en: 'Runs the store', zh: 'Runs the store' }, color: '#10b981', template: 'opc', renamed: true, members: ['bot-b'], lead: null },
    { id: 'supply', name: { en: 'Supply', zh: 'Supply' }, tagline: { en: '', zh: '' }, color: '#64748b', custom: true, members: [], lead: null },
  ];
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
      const v = await mountPanel();
      // The rail: your name over the template's, its colour, and a team of yours with no bots yet.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-group']).map((n) => n.props['data-dsh-bots-group']), ['desk', 'opc', 'supply', 'other']);
      const text = collect(v.tree).join(' ');
      assert.match(text, /Amazon US/);
      assert.doesNotMatch(text, /One-person company/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-group-color'] === '#10b981').length, 1);
      // Renamed from the rail; a hired team has no Delete.
      click(v.tree, 'data-dsh-bots-team-edit', 'opc');
      await v.rerender();
      const nameField = () => findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === 'team-name')[0];
      assert.equal(nameField().props.value, 'Amazon US');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-delete']).length, 0);
      nameField().props.onChange({ target: { value: 'Amazon US store' } });
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-save', 'opc');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/update')).body, { id: 'opc', name: 'Amazon US store', tagline: 'Runs the store', color: '#10b981' });
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-save']).length, 0, 'closed once saved');
      // A new team from the New menu: its name, a bot in it, and that bot as its lead.
      click(v.tree, 'data-dsh-bots-new');
      await v.rerender();
      findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('New team'))[0].props.onClick();
      await v.rerender();
      nameField().props.onChange({ target: { value: 'Supply chain' } });
      await v.rerender();
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member']).map((n) => n.props['data-dsh-bots-team-member']), ['bot-b', 'bot-c'], 'never the dispatcher');
      findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member'] === 'bot-c')[0], (n) => n.props.type === 'checkbox')[0].props.onChange();
      await v.rerender();
      findAll(v.tree, (n) => n.props['data-dsh-bots-team-lead'])[0].props.onChange({ target: { value: 'bot-c' } });
      click(v.tree, 'data-dsh-bots-team-color', '#ef4444');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-save', 'new');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/create')).body, { name: 'Supply chain', tagline: '', color: '#ef4444', members: ['bot-c'], lead: 'bot-c' });
      // The gallery lists your teams above the templates; one of yours is deleted after a confirmation.
      click(v.tree, 'data-dsh-bots-teams-entry');
      await v.rerender();
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-your-team']).map((n) => n.props['data-dsh-bots-your-team']), ['opc', 'supply']);
      click(v.tree, 'data-dsh-bots-your-team-edit', 'supply');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-team-delete', 'supply');
      await v.rerender();
      assert.match(collect(v.tree).join(' '), /squad notes will be deleted/);
      confirmButton(v.tree).props.onClick();
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/teams/delete')).body, { id: 'supply' });
      v.hooks.runCleanups();
    });
  } finally {
    STATE.teams = savedTeams;
  }
});

test('a new team that takes bots from other teams says which and from where first; cancelled, nothing moves and the form stays', async () => {
  const savedTeams = STATE.teams;
  STATE.teams = [{ id: 'opc', name: { en: 'Amazon US', zh: 'Amazon US' }, tagline: { en: '', zh: '' }, color: '#10b981', template: 'opc', renamed: true, members: ['bot-b'], lead: 'bot-b' }];
  try {
    await withRoster([BOTS[0], { ...BOTS[1], team: 'opc', lead: true }, BOTS[2]], async () => {
      const v = await mountPanel();
      click(v.tree, 'data-dsh-bots-new');
      await v.rerender();
      findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('New team'))[0].props.onClick();
      await v.rerender();
      findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === 'team-name')[0].props.onChange({ target: { value: 'Supply chain' } });
      const check = (id) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member'] === id)[0], (n) => n.props.type === 'checkbox')[0].props.onChange();
      check('bot-b');
      check('bot-c');
      await v.rerender();
      // Picked from another team: the row says it moves, and that its team loses its lead.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member-moves']).map((n) => n.props['data-dsh-bots-team-member-moves']), ['bot-b']);
      assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-team-member-moves'])[0]).join(''), /without a lead/);
      click(v.tree, 'data-dsh-bots-team-save', 'new');
      await v.rerender();
      // Nothing is created yet: the bots that move, and where from, are listed.
      assert.equal(v.posts.filter((p) => p.path.endsWith('/teams/create')).length, 0);
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-team-move']).map((n) => [n.props['data-dsh-bots-team-move'], n.props['data-lead']]), [['bot-b', true]]);
      const said = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-team-moves'])[0]).join(' ');
      assert.match(said, /Creating “Supply chain” moves them to it/);
      assert.match(said, /leads Amazon US now/);
      // Cancelled: back to the form as it was.
      findAll(v.tree, (n) => n.type === 'button' && collect(n).join('') === 'Cancel')[0].props.onClick();
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-moves']).length, 0);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-field'] === 'team-name')[0].props.value, 'Supply chain');
      assert.equal(v.posts.filter((p) => p.path.endsWith('/teams/create')).length, 0);
      // Confirmed: created with both.
      click(v.tree, 'data-dsh-bots-team-save', 'new');
      await v.rerender();
      confirmButton(v.tree).props.onClick();
      await v.rerender(6);
      const created = v.posts.find((p) => p.path.endsWith('/teams/create'));
      assert.ok(created, 'created once confirmed');
      assert.deepEqual(created.body, { name: 'Supply chain', tagline: '', color: created.body.color, members: ['bot-b', 'bot-c'] });
      v.hooks.runCleanups();
    });
  } finally {
    STATE.teams = savedTeams;
  }
});

test('0.16.1: the rail\'s views are one-line tiles, two to a line, with their words as tooltips', async () => {
  await withTaskState({ state: { attention: ATTENTION, needs: { waiting: 0, working: 2, total: 2 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    const nav = findAll(v.tree, (n) => n.props['data-dsh-bots-nav'])[0];
    assert.equal(nav.props.style.flexDirection, 'column');
    const pinned = findAll(nav, (n) => n.props['data-dsh-bots-nav-pinned'])[0];
    assert.equal(pinned.props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))');
    const tiles = findAll(pinned, (n) => n.type === 'button');
    // The four pinned views in the fixed order the person asked for (issue #27):
    // Projects → Requests → Tasks → Connectors (the Apps tile was renamed in issue #65).
    // Projects is now real (issue #26 landed).
    assert.deepEqual(tiles.map((n) => collect(n).join(' ').split(' ')[0]), ['Projects', 'Requests', 'Tasks', 'Connectors']);
    // Under way, not waiting for you: the green count badge, no red badge, nothing in To do.
    const requests = tiles[1];
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-needs-badge'] !== undefined).length, 0);
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-need-working-count'])[0].props['data-dsh-bots-need-working-count'], 2);
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-need-todo-count']).length, 0, 'nothing in To do');
    // No third number on the tile any more: the board's total is told in the tooltip only (issue #38).
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-nav-count']).length, 0);
    assert.equal(requests.props.title, 'Requests · 2 in progress · 2 cards');
    // Everything else lives in the folded section, still one tile each (none is dropped).
    const rest = findAll(nav, (n) => n.props['data-dsh-bots-nav-rest'])[0];
    assert.equal(rest.props.style.display, 'none', 'folded by default');
    assert.deepEqual(findAll(rest, (n) => n.type === 'button').map((n) => collect(n).join(' ').split(' ')[0]), ['Activity', 'Usage', 'Memory', 'Hire']);
    v.hooks.runCleanups();
  });
});

test('issue #65: the bottom-left rail tile is 连接器/Connectors; the view it opens keeps its apps content', async () => {
  // zh: the host's own Chinese dictionary, as the person's panel runs it.
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const zh = (key, vars) => (seen.locale?.dict?.zh ?? {})[key]?.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`)) ?? key;
  assert.equal(zh('navConnectors'), '连接器');
  assert.equal(seen.locale.dict.en.navConnectors, 'Connectors');
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const props = { t: zh };
  let tree = await renderSettled(panel, props, hooks);
  const tile = findAll(tree, (n) => n.props['data-dsh-bots-apps-entry'])[0];
  assert.equal(collect(tile).join(' ').split(' ')[0], '连接器');
  assert.equal(tile.props.title, '连接器 · 已添加 2 个');
  // The tile still opens the same view: 应用 header and the app library stay untouched.
  tile.props.onClick();
  for (let i = 0; i < 3; i += 1) {
    hooks.rewind();
    tree = panel(props);
    await flush();
  }
  hooks.rewind();
  tree = panel(props);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-apps-view']).length, 1);
  const text = collect(tree).join(' ');
  assert.match(text, /应用库/);
  assert.match(text, /已添加（2）/);
  hooks.runCleanups();
});

test('0.16.1: the Requests tile counts the board, To do cards included, and splits To do from under way (issue #38)', async () => {
  await withTaskState({ state: { needs: { waiting: 0, todo: 5, working: 0, total: 5 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    // Five To do cards, nothing under way or waiting: the To do chip shows five.
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-needs-badge'] !== undefined).length, 0, 'nothing waits for you');
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-need-todo-count'])[0].props['data-dsh-bots-need-todo-count'], 5);
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-need-working-count']).length, 0, 'nothing under way');
    assert.equal(entry.props.title, 'Requests · 5 to do · 5 cards');
    v.hooks.runCleanups();
  });
});

test('0.16.1: the Requests tile shows To do and under way side by side with their own counts (issue #38)', async () => {
  await withTaskState({ state: { needs: { waiting: 0, todo: 3, working: 2, total: 6 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    const todoChip = findAll(entry, (n) => n.props['data-dsh-bots-need-todo-count'])[0];
    const workingChip = findAll(entry, (n) => n.props['data-dsh-bots-need-working-count'])[0];
    assert.equal(todoChip.props['data-dsh-bots-need-todo-count'], 3);
    assert.equal(workingChip.props['data-dsh-bots-need-working-count'], 2);
    // Each says what it counts in Chinese, as a colour-coded badge: amber waits, green runs.
    assert.deepEqual([todoChip.props.title, workingChip.props.title], ['3 个待办', '2 个正在开发']);
    assert.equal(collect(todoChip).join(''), '3');
    assert.equal(collect(workingChip).join(''), '2');
    assert.match(todoChip.props.style.background, /state-warn-primary/);
    assert.match(workingChip.props.style.background, /state-success-primary/);
    assert.notEqual(todoChip.props.style.background, workingChip.props.style.background);
    assert.equal(entry.props.title, 'Requests · 3 to do · 2 in progress · 6 cards');
    v.hooks.runCleanups();
  });
});

test('DBOTS-61: every rail tile leads with its running badge, Requests included (issue #72)', async () => {
  await withTaskState({ state: { attention: [], needs: { waiting: 0, todo: 3, working: 2, total: 5 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    // findAll walks the tree in document order, so the chip order here is the badge order on screen.
    const orderOf = (entryAttr, runningAttr, queuedAttr) => {
      const entry = findAll(v.tree, (n) => n.props[entryAttr] !== undefined)[0];
      assert.ok(entry, `${entryAttr} exists`);
      const chips = findAll(entry, (n) => n.props[runningAttr] !== undefined || n.props[queuedAttr] !== undefined);
      return chips.map((c) => (c.props[runningAttr] !== undefined ? 'running' : 'queued'));
    };
    // Tasks sets the convention: the in-flight badge comes first. (The Projects tile no longer uses
    // needs count badges — issue #69 replaced them with the 待审核 PR badge, covered by its own tests.)
    assert.deepEqual(orderOf('data-dsh-bots-tasks-entry', 'data-dsh-bots-task-running-count', 'data-dsh-bots-task-queued-count'), ['running', 'queued']);
    // Requests must match: 正在开发 before 待办, in both languages (the order is language-independent).
    assert.deepEqual(orderOf('data-dsh-bots-needs-entry', 'data-dsh-bots-need-working-count', 'data-dsh-bots-need-todo-count'), ['running', 'queued'], 'the Requests tile leads with the running badge, like Projects and Tasks');
    v.hooks.runCleanups();
  });
});

test('0.16.1: the Tasks tile splits in-flight work into running and queued, each a colour-coded badge (issue #42)', async () => {
  // bot-b: working 1 + question 1 = 2 running; bot-c: stalled 1 running + queued 1 → running=3, queued=1.
  await withTaskState({ state: { attention: [], needs: { waiting: 0, todo: 3, working: 2, total: 6 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0];
    // Nothing needs you here: no red badge, just the two in-flight count badges.
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-tasks-badge'] !== undefined).length, 0);
    const running = findAll(entry, (n) => n.props['data-dsh-bots-task-running-count'])[0];
    const queued = findAll(entry, (n) => n.props['data-dsh-bots-task-queued-count'])[0];
    assert.equal(running.props['data-dsh-bots-task-running-count'], 3);
    assert.equal(queued.props['data-dsh-bots-task-queued-count'], 1);
    assert.equal(collect(running).join(''), '3');
    assert.equal(collect(queued).join(''), '1');
    // Tooltips are Chinese only (the person's correction), on the task tile and the requests tile alike.
    assert.equal(running.props.title, '3 个运行中');
    assert.equal(queued.props.title, '1 个排队');
    const requests = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-need-todo-count'])[0].props.title, '3 个待办');
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-need-working-count'])[0].props.title, '2 个正在开发');
    // Both tiles use the same colour-coded badges, and the tile keeps its half-row place (no `span`).
    assert.match(running.props.style.background, /state-success-primary/);
    assert.match(queued.props.style.background, /state-warn-primary/);
    const requestsRunning = findAll(requests, (n) => n.props['data-dsh-bots-need-working-count'])[0];
    assert.equal(running.props.style.background, requestsRunning.props.style.background, 'the running badge is the same colour on both tiles');
    assert.equal(entry.props.style, undefined, 'the task tile stays half-row');
    v.hooks.runCleanups();
  });
});

test('issue #103: the Tasks tile hides a count of 0 instead of drawing a 0 badge', async () => {
  const zero = { tickets: { working: 0, question: 0, stalled: 0, queued: 0 } };
  await withTaskState({ state: { attention: [] }, bots: [null, zero, zero] }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0];
    // No tasks at all: neither badge is drawn (no "0 个运行中", no "0 个排队").
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-task-running-count'] !== undefined).length, 0, 'the empty running bucket is not drawn');
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-task-queued-count'] !== undefined).length, 0, 'the empty queued bucket is not drawn');
    const requests = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    assert.equal(findAll(requests, (n) => n.props['data-dsh-bots-need-todo-count']).length, 0, 'a request bucket at 0 stays hidden');
    v.hooks.runCleanups();
  });
});

test('issue #103: the Tasks tile draws only the bucket that has tasks', async () => {
  const runningOnly = { bots: [null, { tickets: { working: 1, question: 0, stalled: 0, queued: 0 } }, { tickets: { working: 0, question: 0, stalled: 0, queued: 0 } }] };
  await withTaskState({ state: { attention: [] }, ...runningOnly }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0];
    const running = findAll(entry, (n) => n.props['data-dsh-bots-task-running-count'] !== undefined)[0];
    assert.equal(running.props['data-dsh-bots-task-running-count'], 1);
    assert.equal(running.props.title, '1 个运行中');
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-task-queued-count'] !== undefined).length, 0, 'the empty queued bucket is not drawn');
    v.hooks.runCleanups();
  });
  const queuedOnly = { bots: [null, { tickets: { working: 0, question: 0, stalled: 0, queued: 2 } }, { tickets: { working: 0, question: 0, stalled: 0, queued: 0 } }] };
  await withTaskState({ state: { attention: [] }, ...queuedOnly }, async () => {
    const v = await mountPanel();
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0];
    const queued = findAll(entry, (n) => n.props['data-dsh-bots-task-queued-count'] !== undefined)[0];
    assert.equal(queued.props['data-dsh-bots-task-queued-count'], 2);
    assert.equal(queued.props.title, '2 个排队');
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-task-running-count'] !== undefined).length, 0, 'the empty running bucket is not drawn');
    v.hooks.runCleanups();
  });
});

test('0.16.1: the rail badges keep air from the label and a steady gap between them — one line, never cut (issue #47)', async () => {
  await withTaskState({ state: { attention: [], needs: { waiting: 0, todo: 1, working: 2, total: 3 } }, ...TASK_COUNTS }, async () => {
    const v = await mountPanel();
    for (const attr of ['data-dsh-bots-needs-entry', 'data-dsh-bots-tasks-entry']) {
      const entry = findAll(v.tree, (n) => n.props[attr] !== undefined)[0];
      assert.ok(entry, `${attr} exists`);
      const counts = findAll(entry, (n) => n.props.className === 'dshb-navcounts')[0];
      assert.ok(counts, `${attr} draws its badges in one counts container`);
      assert.equal(counts.props.style.gap, 4, 'a steady 4px between badges');
      // The tile's own gap is 7px; pulling back 2 leaves 5px of air between the name and the first badge.
      assert.equal(counts.props.style.marginLeft, -2, 'the label keeps 5px of air (7px tile gap - 2px)');
      assert.equal(counts.props.style.flex, 'none', 'badges never shrink into slivers');
      const label = findAll(entry, (n) => n.props.style?.textOverflow === 'ellipsis')[0];
      assert.ok(label, 'the name stays a single line with an ellipsis, never wrapped');
      assert.equal(label.props.style.whiteSpace, 'nowrap');
      assert.equal(label.props.style.overflow, 'hidden', 'an over-long name is clipped to one line, never overflows the tile');
    }
    v.hooks.runCleanups();
  });
});

test('0.16.1: the Requests tile shows only the two counts; the board\'s total stays in its tooltip (issue #38)', async () => {
  await withTaskState({ state: { needs: { waiting: 0, todo: 3, working: 2, total: 6 } }, ...TASK_COUNTS }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({});
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    // The host's own t: the Chinese dictionary, as the person's panel runs it.
    const zh = (key, vars) => (seen.locale?.dict?.zh ?? {})[key]?.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`)) ?? key;
    const tree = await renderSettled(panel, { t: zh }, hooks);
    const entry = findAll(tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    // 「需求」 keeps its whole word beside the two counts, and no third number is drawn on the tile.
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-need-todo-count'])[0].props['data-dsh-bots-need-todo-count'], 3);
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-need-working-count'])[0].props['data-dsh-bots-need-working-count'], 2);
    assert.equal(findAll(entry, (n) => n.props['data-dsh-bots-nav-count']).length, 0, 'no total number on the tile');
    // The total is still told, in the tooltip.
    assert.equal(entry.props.title, '需求 · 3 个待办 · 2 个正在开发 · 6 张卡');
    hooks.runCleanups();
  });
});
test('DB-34: the four pinned views sit first; the rest fold under a chevron whose open state this browser remembers', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const kept = new Map();
  const shim = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
  Object.defineProperty(globalThis, 'localStorage', { value: shim, configurable: true, writable: true });
  try {
    let v = await mountPanel();
    let more = findAll(v.tree, (n) => n.props['data-dsh-bots-nav-more'])[0];
    // A real <button>: Tab reaches it, and Enter/Space fire its click (keyboard reachable).
    assert.equal(more.type, 'button');
    assert.equal(more.props['aria-expanded'], false);
    assert.equal(more.props.title, 'More');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-nav-rest'])[0].props.style.display, 'none');
    more.props.onClick();
    await v.rerender(1);
    more = findAll(v.tree, (n) => n.props['data-dsh-bots-nav-more'])[0];
    assert.equal(more.props['aria-expanded'], true);
    assert.equal(more.props.title, 'Show less');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-nav-rest'])[0].props.style.display, 'grid');
    assert.equal(kept.get('dsh-bots:nav-expanded'), '1', 'remembers it is open');
    v.hooks.runCleanups();
    // A fresh mount in the same browser is open again.
    v = await mountPanel();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-nav-rest'])[0].props.style.display, 'grid', 'stays open across reloads');
    findAll(v.tree, (n) => n.props['data-dsh-bots-nav-more'])[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-nav-rest'])[0].props.style.display, 'none');
    assert.equal(kept.get('dsh-bots:nav-expanded'), '0', 'remembers it is closed');
    v.hooks.runCleanups();
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('0.16: a new bot joins a hired team; on its Profile it moves, and the lead switch follows the team chosen', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc', lead: true }, BOTS[2]], async () => {
    const w = await mountPanel();
    findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
    await w.rerender(1);
    findAll(w.tree, (n) => n.props.role === 'menuitem')[0].props.onClick();
    await w.rerender(2);
    const pick = findAll(w.tree, (n) => n.props['data-dsh-bots-new-team'])[0];
    assert.deepEqual(findAll(pick, (n) => n.type === 'option').map((o) => [o.props.value, collect(o).join('')]), [['', 'No team'], ['opc', 'One-person company']]);
    findAll(w.tree, (n) => n.props['data-dsh-bots-field'] === 'new-name')[0].props.onChange({ target: { value: 'Pulse' } });
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-new-team'])[0].props.onChange({ target: { value: 'opc' } });
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-create'])[0].props.onClick();
    await flush();
    assert.equal(w.posts.find((p) => p.path.endsWith('/save')).body.bot.team, 'opc');
    w.hooks.runCleanups();

    // A bot of no team joins one on its Profile; Bob, its lead, moves out and no longer leads.
    let v = await openTab('profile', 'bot-c');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead']).length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.onChange({ target: { value: 'opc' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead'] === 'opc').length, 1);
    assert.match(collect(v.tree).join(' '), /Bob leads One-person company now/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    assert.deepEqual([v.posts.find((p) => p.path.endsWith('/save')).body.bot.team, v.posts.find((p) => p.path.endsWith('/save')).body.bot.lead], ['opc', false]);
    v.hooks.runCleanups();
    v = await openTab('profile', 'bot-b');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.value, 'opc');
    findAll(v.tree, (n) => n.props['data-dsh-bots-team-select'])[0].props.onChange({ target: { value: '' } });
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-lead']).length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await flush();
    const body = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
    assert.deepEqual([body.team, 'lead' in body], ['', false]);
    v.hooks.runCleanups();
    // The dispatcher has no team to pick.
    v = await openTab('profile', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-team-select']).length, 0);
    v.hooks.runCleanups();
  });
});

test('skills: the Harness picker adds dsh skills by name; the GitHub picker imports items', async () => {
  let v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
  await v.rerender(3);
  const weekly = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'weekly')[0];
  assert.equal(findAll(weekly, (n) => n.type === 'input')[0].props.disabled, true); // already added
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'deep-research')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === 'xlsx')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  const add = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0];
  assert.match(collect(add).join(' '), /Add 2/);
  add.props.onClick();
  await flush();
  const saved = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
  assert.equal(saved.id, 'bot-a');
  assert.deepEqual(saved.skills.slice(1), [
    { name: 'deep-research', source: 'dsh', enabled: true, description: 'Research a topic.' },
    { name: 'xlsx', source: 'dsh', enabled: true, description: 'Spreadsheets.' },
  ]);
  assert.equal(saved.skills[0].name, 'weekly');
  v.hooks.runCleanups();

  v = await openTab('skills', 'bot-b');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-github'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-skill-source-card'] === 'anthropics')[0].props.onClick();
  await v.rerender(3);
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/github')).body, { repo: 'anthropics/skills/skills' });
  assert.match(collect(v.tree).join(' '), /mcp-builder/);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-github-skill'] === 'skills/mcp-builder')[0], (n) => n.type === 'input')[0].props.onChange();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-github-import'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ repo: 'anthropics/skills', ref: 'main', path: 'skills/mcp-builder' }] });
  v.hooks.runCleanups();
});

test('skills: past the limit on, the switch refuses and new ones come in off; past the limit kept, adding is refused', async () => {
  const keep = { limits: STATE.limits, skills: BOTS[0].skills };
  STATE.limits = { skills: 3, skillsOn: 1 };
  BOTS[0].skills = [...keep.skills, { id: 's2', name: 'idle', description: 'Off for now', content: '# x', enabled: false }];
  try {
    const v = await openTab('skills', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-skills-on'] === 1).length, 1);
    assert.match(collect(v.tree).join(' '), /1\/1 on/);
    // One is on already: switching the other on is refused, nothing is saved.
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 's2')[0], (n) => n.props.role === 'switch')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error')[0]).join(' '), /At most 1 skills can be on/);

    // Two from Harness would make four, past three kept: refused.
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
    await v.rerender(3);
    const tick = (name) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-harness-skill'] === name)[0], (n) => n.type === 'input')[0].props.onChange();
    tick('deep-research');
    await v.rerender(1);
    tick('xlsx');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0].props.onClick();
    await flush();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
    // One fits, and comes in off.
    tick('xlsx');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-harness-add'])[0].props.onClick();
    await flush();
    const saved = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
    assert.deepEqual(saved.skills.at(-1), { name: 'deep-research', source: 'dsh', enabled: false, description: 'Research a topic.' });
    v.hooks.runCleanups();
  } finally {
    STATE.limits = keep.limits;
    BOTS[0].skills = keep.skills;
  }
});

test('skills: the Harness list scrolls by itself and its rows never shrink', async () => {
  const v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-harness'])[0].props.onClick();
  await v.rerender(3);
  const list = findAll(v.tree, (n) => n.props['data-dsh-bots-harness-list'])[0];
  assert.match(list.props.className, /dshb-scroll/);
  assert.notEqual(list.props.style.overflow, 'hidden');
  assert.match(source, /function PickRow[\s\S]{0,400}flex: 'none'/);
  v.hooks.runCleanups();
});

test('skills: the local picker scans a folder, marks conflicts and links by path', async () => {
  const saved = STATE.bots;
  STATE.bots = BOTS.map((b) => (b.id === 'bot-b' ? { ...b, skills: [
    { id: 'k1', name: 'notes', source: 'import', description: '', content: '', enabled: true, origin: '/home/me/skills/notes' },
    { id: 'k2', name: 'Report', source: 'own', description: '', content: '# r', enabled: true },
  ] } : b));
  try {
    const v = await openTab('skills', 'bot-b');
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-local'])[0].props.onClick();
    await v.rerender(3);
    // A known place scans in one click.
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-place'] === '/home/me/.claude/skills')[0].props.onClick();
    await v.rerender(3);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/local')).body, { path: '/home/me/.claude/skills' });
    const row = (path) => findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === path)[0];
    const box = (path) => findAll(row(path), (n) => n.type === 'input')[0];
    assert.equal(row('/home/me/skills/fresh').props['data-state'], 'new');
    assert.equal(row('/home/me/skills/notes').props['data-state'], 'linked'); // already linked: read live, nothing to add again
    assert.equal(row('/home/me/skills/report').props['data-state'], 'taken'); // same name (any case), another source
    assert.equal(box('/home/me/skills/report').props.disabled, true);
    assert.equal(box('/home/me/skills/notes').props.disabled, true);
    // A linked skill shows its folder and has no editor: it is edited where it lives.
    const card = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k1')[0];
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-skill-origin'] === '/home/me/skills/notes').length, 1);
    assert.equal(findAll(card, (n) => n.props.title === 'Edit').length, 0);
    box('/home/me/skills/fresh').props.onChange();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-import'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ local: '/home/me/skills/fresh' }] });
    v.hooks.runCleanups();
  } finally {
    STATE.bots = saved;
  }
});

const MAGPIE_LIB = '/home/me/.config/magpie/library/skills';
const MAGPIE = {
  ok: true,
  root: MAGPIE_LIB,
  truncated: false,
  skills: [
    { name: 'review', description: 'Review a diff.', path: `${MAGPIE_LIB}/review`, files: 1, agents: ['claude', 'codex'] },
    { name: 'tts', description: 'Text to speech.', path: `${MAGPIE_LIB}/tts`, files: 2, agents: [] },
  ],
};

test('skills: Magpie\'s library is offered when there is one, lists who Magpie gives each skill to, and links by path', async () => {
  const saved = STATE.bots;
  STATE.bots = BOTS.map((b) => (b.id === 'bot-b' ? { ...b, skills: [{ id: 'k9', name: 'review', source: 'import', from: 'magpie', description: 'Review a diff.', content: '', enabled: true, origin: `${MAGPIE_LIB}/review` }] } : b));
  try {
    // No library on this machine: no button.
    let v = await openTab('skills', 'bot-b');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie']).length, 0);
    v.hooks.runCleanups();
    CATALOG.magpie = { root: MAGPIE_LIB };
    v = await openTab('skills', 'bot-b');
    // A skill linked from Magpie says so, and is managed there.
    const card = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k9')[0];
    assert.match(collect(findAll(card, (n) => n.props['data-dsh-bots-skill-source'] === 'magpie')[0]).join(''), /Magpie/);
    assert.match(collect(findAll(card, (n) => n.props['data-dsh-bots-skill-origin'])[0]).join(''), /^Managed in Magpie$/);
    assert.equal(findAll(card, (n) => n.props.title === 'Edit').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-magpie'])[0].props.onClick();
    await v.rerender(3);
    // Listed at once, no folder to type; what Magpie gives each to; the one the bot has is linked already.
    assert.match(collect(v.tree).join(' '), /Add skills from Magpie/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-local-path']).length, 0);
    const row = (path) => findAll(v.tree, (n) => n.props['data-dsh-bots-local-skill'] === path)[0];
    assert.equal(row(`${MAGPIE_LIB}/review`).props['data-state'], 'linked');
    assert.match(collect(row(`${MAGPIE_LIB}/review`)).join(' '), /Magpie gives it to: claude, codex/);
    assert.match(collect(row(`${MAGPIE_LIB}/tts`)).join(' '), /Magpie gives it to no agent yet/);
    findAll(row(`${MAGPIE_LIB}/tts`), (n) => n.type === 'input')[0].props.onChange();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-local-import'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/import')).body, { botId: 'bot-b', items: [{ local: `${MAGPIE_LIB}/tts` }] });
    v.hooks.runCleanups();
  } finally {
    STATE.bots = saved;
    delete CATALOG.magpie;
  }
});

test('skills: a hand-written skill cannot take a name the bot already has', async () => {
  const v = await openTab('skills', 'bot-a');
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-skill'])[0].props.onClick();
  await v.rerender(1);
  const editor = () => findAll(v.tree, (n) => n.props['data-dsh-bots-skill-editor'])[0];
  findAll(editor(), (n) => n.type === 'input')[0].props.onChange({ target: { value: 'Weekly' } });
  await v.rerender(1);
  const before = v.posts.length;
  findAll(editor(), (n) => typeof n.props.onClick === 'function' && collect(n).join(' ').includes('Save'))[0].props.onClick();
  await flush();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/save')).length, 0);
  assert.equal(v.posts.length, before);
  v.hooks.runCleanups();
});

test('skills: sources are badged, Harness skills are not editable, and "let the bot write it" switches to chat', async () => {
  const saved = BOTS[1].skills;
  BOTS[1].skills = [
    { id: 'k1', name: 'deep-research', source: 'dsh', description: 'Research', content: '', enabled: true },
    { id: 'k2', name: 'pdf', source: 'import', description: 'PDFs', content: '# pdf', enabled: true, origin: 'https://github.com/anthropics/skills/tree/main/skills/pdf' },
    { id: 'k3', name: 'mine', source: 'own', description: 'Mine', content: '# mine', enabled: true },
  ];
  try {
    const v = await openTab('skills', 'bot-b');
    const text = collect(v.tree).join(' ');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-skill-source']).map((n) => n.props['data-dsh-bots-skill-source']), ['dsh', 'import', 'own']);
    assert.match(text, /Provided by the Harness, kept up to date/);
    assert.ok(findAll(v.tree, (n) => n.type === 'a' && n.props.href === 'https://github.com/anthropics/skills/tree/main/skills/pdf').length === 1);
    const dshCard = findAll(v.tree, (n) => n.props['data-dsh-bots-skill'] === 'k1')[0];
    assert.equal(findAll(dshCard, (n) => n.props.title === 'Edit').length, 0);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-write'])[0].props.onClick();
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-write-text'])[0].props.onChange({ target: { value: 'Weekly Stripe revenue table' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-write-send'])[0].props.onClick();
    await v.rerender(2);
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/skills/write')).body, { botId: 'bot-b', text: 'Weekly Stripe revenue table' });
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'chat' && n.props['data-active'] === true).length === 1);
    v.hooks.runCleanups();
  } finally {
    BOTS[1].skills = saved;
  }
});

test('#153: profile abilities list every toolkit, a tool-less one marked unavailable, and toggling rewrites the deny list', async () => {
  const v = await openTab('profile', 'bot-a'); // Ada denies bash
  const rows = findAll(v.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => [n.props['data-dsh-bots-ability'], n.props['data-on']]);
  assert.deepEqual(rows, [['web', true], ['code', false], ['images', false], ['plugins', true]]); // images has no tools here, and still shows
  assert.match(collect(v.tree).join(' '), /Use with care/);
  // The tool-less toolkit says why it is there and cannot be switched.
  const images = findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'images')[0];
  assert.equal(images.props['data-dsh-bots-ability-unavailable'], true);
  assert.equal(findAll(images, (n) => n.props['data-dsh-bots-ability-none'] === 'images').length, 1);
  assert.equal(findAll(images, (n) => n.props['data-dsh-bots-ability-switch'] === 'images')[0].props.disabled, true);
  assert.match(collect(images).join(' '), /Not installed/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-ability-switch'] === 'web')[0].props.onClick({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-ability-switch'] === 'code')[0].props.onClick({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools.deny, ['web_fetch', 'web_search']);
  v.hooks.runCleanups();
});

test('profile: approving tools automatically is off by default, warns when switched on, and is saved with the bot (#20)', async () => {
  const v = await openTab('profile', 'bot-a');
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-auto-approve'] !== undefined)[0];
  const note = () => collect(findAll(v.tree, (n) => n.props['data-dsh-bots-auto-approve-note'])[0]).join('');
  assert.equal(box().props['data-dsh-bots-auto-approve'], false);
  assert.match(note(), /^Off: each such tool call waits for you/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-auto-approve-switch'])[0].props.onClick({});
  await v.rerender(1);
  assert.equal(box().props['data-dsh-bots-auto-approve'], true);
  assert.match(note(), /runs without asking.*GitHub issues.*credentials/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
  await flush();
  assert.equal(v.posts.find((p) => p.path.endsWith('/save')).body.bot.autoApprove, true);
  v.hooks.runCleanups();
});

test('apps: MCP servers from other agents import into the team by from/name; taken ones are disabled', async () => {
  const v = await openApps();
  assert.match(collect(v.tree).join(' '), /Found 3 MCP servers \(Codex, Claude Code\)/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-external-open'])[0].props.onClick();
  await v.rerender(1);
  assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-external-group']).map((n) => n.props['data-dsh-bots-external-group']), ['Codex', 'Claude Code']);
  const taken = findAll(v.tree, (n) => n.props['data-dsh-bots-external-item'] === 'Codex/files')[0];
  assert.equal(findAll(taken, (n) => n.type === 'input')[0].props.disabled, true);
  assert.match(collect(v.tree).join(' '), /LOGSEQ_API_TOKEN=lsq…/);
  for (const key of ['Codex/mcp-logseq', 'Claude Code/gh']) {
    findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-external-item'] === key)[0], (n) => n.type === 'input')[0].props.onChange();
    await v.rerender(1);
  }
  findAll(v.tree, (n) => n.props['data-dsh-bots-external-import'])[0].props.onClick();
  await flush();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/import')).body, { names: ['Codex/mcp-logseq', 'Claude Code/gh'] });
  v.hooks.runCleanups();
});

test('chat: an empty thread shows the bio and suggestions that fill the composer', async () => {
  const saved = MESSAGES.splice(0);
  try {
    const v = await openTab('chat', 'bot-b');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-chat-empty']).length === 1);
    assert.match(collect(v.tree).join(' '), /Codes/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-suggestion'] === 'b1')[0].props.onClick();
    await v.rerender(1);
    assert.match(findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props.value, /^Introduce yourself/);
    v.hooks.runCleanups();
  } finally {
    MESSAGES.push(...saved);
  }
});

const TABLE_REPLY = [
  '现在一共 **2** 个 bot：',
  '',
  '| Bot | 角色 |',
  '|---|---|',
  '| **@atlas** Atlas | 拆周计划 |',
  '| `@forge` Forge | [GitHub](https://github.com) |',
  '',
  '- one',
  '- two',
  '',
  'Watch https://youtu.be/dQw4w9WgXcQ and https://x.com/jack/status/20.',
].join('\n');

async function chatWith(text, opts = {}) {
  const { exports, hooks } = await loadClient(opts);
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  const unfurled = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.startsWith('/__dsh_bots/messages')) return { ok: true, json: async () => ({ items: [{ id: 'r1', from: 'bot-a', to: 'user', text, at: Date.now(), kind: 'reply' }] }) };
    if (path.startsWith('/__dsh_bots/unfurl')) {
      const u = new URL(path, 'http://x').searchParams.get('url');
      unfurled.push(u);
      if (u.includes('youtu')) return { ok: true, json: async () => ({ ok: true, kind: 'youtube', url: u, videoId: 'dQw4w9WgXcQ', title: 'Never Gonna', author: 'Rick', image: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }) };
      if (u.includes('x.com')) return { ok: true, json: async () => ({ ok: true, kind: 'x', url: u, text: 'just setting up my twttr', author: { name: 'jack', handle: 'jack', avatar: '' }, media: [], likes: 3 }) };
      return { ok: true, json: async () => ({ ok: true, kind: 'page', url: u, title: 'GitHub', description: 'Code', site: 'GitHub', image: '' }) };
    }
    return base(url, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  for (let i = 0; i < 3; i += 1) {
    await flush();
    hooks.rewind();
    tree = panel({});
  }
  return { tree, unfurled, posts, hooks };
}

test('bot replies render Markdown: tables, bold, code, lists and links (built-in renderer)', async () => {
  const { tree } = await chatWith(TABLE_REPLY);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-md'] === 'builtin').length, 1);
  const [table] = findAll(tree, (n) => n.type === 'table');
  assert.ok(table, 'a table');
  assert.deepEqual(findAll(table, (n) => n.type === 'th').map((n) => collect(n).join('')), ['Bot', '角色']);
  assert.equal(findAll(table, (n) => n.type === 'tr').length, 3);
  assert.ok(findAll(table, (n) => n.type === 'strong' && collect(n).join('') === '@atlas').length === 1);
  assert.ok(findAll(table, (n) => n.type === 'code' && collect(n).join('') === '@forge').length === 1);
  assert.ok(findAll(table, (n) => n.type === 'a' && n.props.href === 'https://github.com').length === 1);
  assert.equal(findAll(tree, (n) => n.type === 'ul')[0]?.children.length, 2);
  const text = collect(tree).join('');
  assert.doesNotMatch(text, /\|---|\*\*@atlas\*\*/);
});

test('with the shell renderer available, bot replies use its MarkdownText', async () => {
  const seenProps = [];
  const MarkdownText = (props) => (seenProps.push(props), { type: 'md', props, children: [props.text] });
  const { tree } = await chatWith(TABLE_REPLY, { primitives: { MarkdownText } });
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-md'] === 'harness').length, 1);
  assert.equal(seenProps.at(-1).text, TABLE_REPLY);
  assert.equal(seenProps.at(-1).labels.code.copyLabel, 'Copy');
  // A reply to you reads as the main conversation does (its body text, not the muted compact one).
  assert.equal(seenProps.at(-1).variant, 'body');
  // One labels object across renders, so the renderer keeps its parse.
  assert.equal(new Set(seenProps.map((p) => p.labels)).size, 1);
});

test('amounts in a reply are not read as math by the shell renderer', async () => {
  const seenProps = [];
  const MarkdownText = (props) => (seenProps.push(props), { type: 'md', props, children: [props.text] });
  await chatWith('Ledger created the $9 monthly / $90 annual prices. Code stays: `$9`, and so does $x^2$.', { primitives: { MarkdownText } });
  assert.equal(seenProps.at(-1).text, 'Ledger created the \\$9 monthly / \\$90 annual prices. Code stays: `$9`, and so does $x^2$.');
});

test('links in a message get rich cards: a playable YouTube video and an X post', async () => {
  const { tree, unfurled } = await chatWith(TABLE_REPLY);
  assert.deepEqual(unfurled.sort(), ['https://github.com/', 'https://x.com/jack/status/20', 'https://youtu.be/dQw4w9WgXcQ'].sort());
  const [yt] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'youtube');
  assert.ok(yt);
  assert.match(collect(yt).join(' '), /Never Gonna/);
  assert.ok(findAll(yt, (n) => n.type === 'img' && /hqdefault/.test(n.props.src)).length === 1);
  assert.equal(findAll(yt, (n) => n.type === 'iframe').length, 0);
  const [x] = findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'x');
  assert.match(collect(x).join(' '), /just setting up my twttr/);
  assert.match(collect(x).join(' '), /@jack/);
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-card'] === 'page').length === 1);
});

test('the user bubble links its URLs and a pasted link previews above the composer', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const [composer] = findAll(tree, (n) => n.props['data-dsh-bots-composer']);
  composer.props.onChange({ target: { value: 'look https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
  hooks.rewind();
  panel({});
  await new Promise((r) => setTimeout(r, 450));
  hooks.rewind();
  tree = panel({});
  await flush();
  hooks.rewind();
  tree = panel({});
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-composer-preview']).length, 1);
});

test('the user bubble is filled with the window\'s own chat bubble colour, not a brand fill', async () => {
  const v = await openTab('chat', 'bot-a');
  const mine = findAll(v.tree, (n) => n.props['data-dsh-bots-msg'] === 'user')[0];
  assert.ok(mine, 'the chat shows the person\'s own message');
  const bubble = findAll(
    mine,
    (n) => n.props.style && typeof n.props.style.background === 'string' && n.props.style.background.includes('--dsw-specific-bubble'),
  )[0];
  assert.ok(bubble, 'the message is a bubble filled with --dsw-specific-bubble');
  assert.equal(bubble.props.style.background, 'var(--dsw-specific-bubble, var(--dsw-alias-bg-layer-2))');
  assert.equal(bubble.props.style.color, 'var(--dsw-alias-label-primary)');
  // Not the near-black brand fill (`--dsw-alias-brand-primary`, #0f1115 in the light theme) that used to
  // paint every message as a dark block and flatten the hierarchy.
  assert.doesNotMatch(bubble.props.style.background, /brand-primary/);
  assert.doesNotMatch(String(bubble.props.style.color), /^#fff/);
  v.hooks.runCleanups();
});

// --- chat channels ---------------------------------------------------------------------------

const TG_ENTRY = {
  id: 'telegram', kind: 'channel', channel: 'telegram', name: { en: 'Telegram', zh: 'Telegram' }, description: { en: 'Message your bot team from Telegram.', zh: '在 Telegram 里给 Bot 团队发消息。' },
  category: 'computer', icon: 'TG', color: '#229ED9', serverName: 'telegram', homepage: 'https://core.telegram.org/bots', keyUrl: 'https://t.me/BotFather', featured: true,
  fields: [{ key: 'token', kind: 'secret', required: true, label: { en: 'Bot token', zh: 'Bot Token' }, help: { en: 'Message @BotFather, send /newbot.', zh: '找 @BotFather，发送 /newbot。' } }],
};
const DC_ENTRY = { ...TG_ENTRY, id: 'discord', channel: 'discord', name: { en: 'Discord', zh: 'Discord' }, icon: 'DC', color: '#5865F2', serverName: 'discord', keyUrl: 'https://discord.com/developers/applications', featured: false };

/** Run `fn` with the shared fixtures changed, then put them back. */
async function withFixtures(change, fn) {
  const saved = { templates: CATALOG.templates.slice(), apps: BOTS.map((b) => b.apps), channels: BOTS.map((b) => b.channels), messages: MESSAGES.slice(), team: STATE.apps };
  change();
  try {
    await fn();
  } finally {
    CATALOG.templates.splice(0, CATALOG.templates.length, ...saved.templates);
    BOTS.forEach((b, i) => {
      b.apps = saved.apps[i];
      if (saved.channels[i] === undefined) delete b.channels;
      else b.channels = saved.channels[i];
    });
    MESSAGES.splice(0, MESSAGES.length, ...saved.messages);
    STATE.apps = saved.team;
  }
}

const IMAGES_ENTRY = {
  id: 'dsh-images', package: '@kadaliao/dsh-images', ability: 'images', tool: 'generate_image', name: { en: 'Images', zh: '图片 AI 作图' }, description: { en: 'Draw pictures and posters.', zh: '画图、海报。' },
  category: 'search', icon: 'IM', color: '#db2777', runtime: 'plugin', homepage: 'https://github.com/kadaliao/dsh-images', featured: true,
  installed: false, enabled: false, ready: false, version: '', canInstall: true,
};

/** A bot's Connections, then the library from its picker ("Add a new app"). */
async function openBotGallery(botId) {
  const v = await openTab('connections', botId);
  findAll(v.tree, (n) => n.props['data-dsh-bots-connect-app'])[0].props.onClick();
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-add-new-app'])[0].props.onClick();
  await v.rerender(1);
  return v;
}

test('apps: Computer Use of Harness is featured first; its card says what is missing, turns it on and asks macOS for a permission', async () => {
  const fetchWas = globalThis.fetch;
  const card = (v) => findAll(v.tree, (n) => n.props['data-dsh-bots-cu'])[0];
  const show = async (state) => {
    COMPUTER_USE = { ...COMPUTER_USE_ENTRY, ...state };
    const v = await openApps();
    return v;
  };
  try {
    // In this Harness and switched off: one click asks the Host to turn it on. It is no app to add.
    let v = await openApps();
    assert.equal(card(v).props['data-dsh-bots-cu'], 'off');
    let text = collect(card(v)).join(' ');
    assert.match(text, /Featured/);
    assert.match(text, /Harness plugin/);
    assert.match(text, /Turn on Computer Use in Harness/);
    assert.match(text, /downloads nothing/);
    assert.match(text, /DSH Computer Use\.app two things: Accessibility and Screen Recording/);
    assert.equal(findAll(card(v), (n) => n.props['data-dsh-bots-add-app']).length, 0);
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/computer-use/enable')) {
        v.posts.push({ path: String(url), body: JSON.parse(init.body) });
        COMPUTER_USE = { ...COMPUTER_USE_ENTRY, enabled: true, loaded: true, permissions: { accessibility: true, screenRecording: false } };
        return { ok: true, json: async () => ({ ok: true, application: 'applied' }) };
      }
      if (init?.method === 'POST' && String(url).endsWith('/computer-use/permission')) {
        v.posts.push({ path: String(url), body: JSON.parse(init.body) });
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return inner(url, init);
    };
    findAll(card(v), (n) => n.props['data-dsh-bots-cu-enable'])[0].props.onClick();
    await flush();
    await v.rerender();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/computer-use/enable')).length, 1);
    // On, and macOS has not allowed the helper one of its two permissions: the card names it and asks for it.
    assert.equal(card(v).props['data-dsh-bots-cu'], 'permissions');
    text = collect(card(v)).join(' ');
    assert.match(text, /Needs permission/);
    assert.match(text, /Switch on DSH Computer Use\.app in the privacy settings of macOS/);
    assert.match(text, /Accessibility .*Allowed/);
    assert.match(text, /Screen Recording .*Not allowed/);
    assert.deepEqual(findAll(card(v), (n) => n.props['data-dsh-bots-cu-ask']).map((n) => n.props['data-dsh-bots-cu-ask']), ['screenRecording']);
    findAll(card(v), (n) => n.props['data-dsh-bots-cu-ask'])[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/computer-use/permission')).body, { permission: 'screenRecording', lang: 'en' });
    // Searching finds it like any app: by its name, its package or the helper's name.
    for (const [q, found] of [['computer use', true], ['dsh-cua-bundle', true], ['DSH Computer Use.app', true], ['电脑操控', true], ['tavily', false]]) {
      findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: q } });
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-cu']).length, found ? 1 : 0, q);
    }
    // Axline is found by its name and by its former one, beside Computer Use.
    for (const q of ['axline', 'open computer', 'ocu']) {
      findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: q } });
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-axline']).length, 1, q);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-template'] === 'open-computer-use').length, 1, q);
    }
    v.hooks.runCleanups();
    globalThis.fetch = inner;

    // The permissions could not be read: both are asked about, as unknown.
    v = await show({ enabled: true, loaded: true, permissions: null });
    assert.equal(card(v).props['data-dsh-bots-cu'], 'permissions');
    assert.match(collect(card(v)).join(' '), /could not be read/);
    assert.equal(findAll(card(v), (n) => n.props['data-dsh-bots-cu-ask']).length, 2);
    v.hooks.runCleanups();
    // Switched on in a Harness that loads plugins only at its start.
    v = await show({ enabled: true, loaded: false });
    assert.equal(card(v).props['data-dsh-bots-cu'], 'restart');
    assert.match(collect(card(v)).join(' '), /Restart DeepSeek Harness to load it/);
    v.hooks.runCleanups();
    // Everything granted, and new conversations start in another mode than the one that has it.
    const granted = { enabled: true, loaded: true, permissions: { accessibility: true, screenRecording: true } };
    v = await show({ ...granted, mode: 'standard' });
    assert.equal(card(v).props['data-dsh-bots-cu'], 'mode');
    text = collect(card(v)).join(' ');
    assert.match(text, /Needs PTC mode/);
    assert.match(text, /New conversations start in “standard” mode; Computer Use works only in PTC mode/);
    assert.match(text, /Set to PTC/);
    v.hooks.runCleanups();
    v = await show({ ...granted, mode: 'ptc' });
    assert.equal(card(v).props['data-dsh-bots-cu'], 'ready');
    assert.match(collect(card(v)).join(' '), /Ready .*DSH Computer Use\.app has both permissions/);
    v.hooks.runCleanups();
    // A Harness without it says so; one that is no Mac shows no card. No plugin manager: the card says where to turn it on.
    v = await show({ offered: false });
    assert.equal(card(v).props['data-dsh-bots-cu'], 'missing');
    assert.match(collect(card(v)).join(' '), /update Harness/);
    v.hooks.runCleanups();
    for (const offered of [true, false]) {
      v = await show({ offered, canEnable: false });
      assert.equal(card(v).props['data-dsh-bots-cu'], 'off');
      assert.equal(findAll(card(v), (n) => n.props['data-dsh-bots-cu-enable']).length, 0);
      assert.match(collect(card(v)).join(' '), /No plugin manager is at hand here\. In Harness, open Plugins → More → Experimental/);
      v.hooks.runCleanups();
    }
    v = await show({ supported: false });
    assert.equal(card(v), undefined);
    v.hooks.runCleanups();
    // It is in a bot's library too, with nothing to add there either.
    COMPUTER_USE = { ...COMPUTER_USE_ENTRY };
    v = await openBotGallery('bot-b');
    assert.equal(card(v).props['data-dsh-bots-cu'], 'off');
    v.hooks.runCleanups();
  } finally {
    COMPUTER_USE = { ...COMPUTER_USE_ENTRY };
    globalThis.fetch = fetchWas;
  }
});

test('apps: Axline installs in one click; an app added as Open Computer Use reads as Axline, with no warning', async () => {
  const appsWas = STATE.apps;
  const fetchWas = globalThis.fetch;
  try {
    STATE.apps = [...TEAM_APPS, { id: 'app-ocu', template: 'open-computer-use', name: '', serverName: 'ocu', values: {}, issue: '', usedBy: ['bot-b'] }];
    let v = await openApps();
    const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-app'] === 'app-ocu');
    assert.match(collect(row).join(' '), /Axline .*mcp__ocu__\*/);
    // Added already: its card says the program is still missing.
    let [ax] = findAll(v.tree, (n) => n.props['data-dsh-bots-axline']);
    assert.match(collect(ax).join(' '), /Added, but the program is not installed yet/);
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/axline/install')) {
        v.posts.push({ path: String(url), body: JSON.parse(init.body) });
        CATALOG.axline = { installed: true, path: '/Users/x/.local/share/axline/axline' };
        return { ok: true, json: async () => ({ ok: true, version: 'v0.9.1', path: CATALOG.axline.path }) };
      }
      return inner(url, init);
    };
    findAll(ax, (n) => n.props['data-dsh-bots-axline-install'])[0].props.onClick();
    await flush();
    await v.rerender();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/axline/install')).length, 1);
    [ax] = findAll(v.tree, (n) => n.props['data-dsh-bots-axline']);
    assert.match(collect(ax).join(' '), /Installed at \/Users\/x\/\.local\/share\/axline\/axline/);
    v.hooks.runCleanups();
  } finally {
    STATE.apps = appsWas;
    CATALOG.axline = { installed: false, path: '/Users/x/.local/share/axline/axline' };
    globalThis.fetch = fetchWas;
  }
});

test('apps: Images is featured beside Computer Use and Axline, installs in one click, and Add turns drawing on for a bot', async () => {
  const savedTools = BOTS[1].tools;
  const fetchWas = globalThis.fetch;
  try {
    // Not in this Harness yet: the card offers the install, and no Add.
    CATALOG.images = { ...IMAGES_ENTRY };
    let v = await openApps();
    let [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    assert.equal(card.props['data-dsh-bots-images'], 'missing');
    // It stands right after the Computer Use and Axline cards, above the other featured apps.
    const [cu] = findAll(v.tree, (n) => n.props['data-dsh-bots-cu']);
    const [ax] = findAll(v.tree, (n) => n.props['data-dsh-bots-axline']);
    const order = findAll(v.tree, (n) => n === cu || n === ax || n === card || n.props['data-dsh-bots-gallery-grid']);
    assert.deepEqual(order.slice(0, 3), [cu, ax, card]);
    let text = collect(card).join(' ');
    assert.match(text, /Images/);
    assert.match(text, /Featured/);
    assert.match(text, /Not installed/);
    assert.match(text, /Harness plugin/);
    assert.match(text, /Harness plugin @kadaliao\/dsh-images: one install serves every bot/);
    assert.match(text, /@kadaliao\/dsh-images/);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-add-app'] === 'dsh-images').length, 0);
    // One click asks the Host, which installs it through Harness's plugin manager.
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/images/install')) {
        v.posts.push({ path: String(url), body: JSON.parse(init.body) });
        CATALOG.images = { ...IMAGES_ENTRY, installed: true, enabled: true, ready: true, version: '0.6.1' };
        return { ok: true, json: async () => ({ ok: true, application: 'applied', version: '0.6.1' }) };
      }
      return inner(url, init);
    };
    findAll(card, (n) => n.props['data-dsh-bots-images-install'])[0].props.onClick();
    await flush();
    await v.rerender();
    assert.equal(v.posts.filter((p) => p.path.endsWith('/images/install')).length, 1);
    [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    assert.equal(card.props['data-dsh-bots-images'], 'ready');
    text = collect(card).join(' ');
    assert.match(text, /Installed/);
    assert.match(text, /Every bot can draw now/);
    // Drawing is each bot's: the team's view has no Add.
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-add-app'] === 'dsh-images').length, 0);
    // Searching finds it like any app, by its name or its package.
    for (const [q, found] of [['dsh-images', true], ['图片', true], ['tavily', false]]) {
      findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: q } });
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-images']).length, found ? 1 : 0, q);
    }
    v.hooks.runCleanups();

    // On for a bot that does not deny its tool: nothing to add.
    v = await openBotGallery('bot-b');
    [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    let [add] = findAll(card, (n) => n.props['data-dsh-bots-add-app'] === 'dsh-images');
    assert.equal(add.props.disabled, true);
    assert.match(collect(add).join(' '), /Added/);
    v.hooks.runCleanups();

    // A bot with drawing turned off: Add takes the tool off its deny list.
    BOTS[1].tools = { deny: ['bash', 'generate_image'] };
    v = await openBotGallery('bot-b');
    [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    assert.match(collect(card).join(' '), /drawing is off for this bot/);
    [add] = findAll(card, (n) => n.props['data-dsh-bots-add-app'] === 'dsh-images');
    assert.equal(add.props.disabled, false);
    add.props.onClick();
    await flush();
    const saved = v.posts.find((p) => p.path.endsWith('/save')).body.bot;
    assert.equal(saved.id, 'bot-b');
    assert.deepEqual(saved.tools, { deny: ['bash'], routerAllow: [] });
    v.hooks.runCleanups();

    // Installed but switched off in Harness, or waiting for a restart.
    CATALOG.images = { ...IMAGES_ENTRY, installed: true, enabled: false };
    v = await openApps();
    [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    assert.equal(card.props['data-dsh-bots-images'], 'off');
    assert.match(collect(card).join(' '), /Turn on/);
    v.hooks.runCleanups();
    CATALOG.images = { ...IMAGES_ENTRY, installed: true, enabled: true };
    v = await openApps();
    [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-images']);
    assert.equal(card.props['data-dsh-bots-images'], 'restart');
    assert.match(collect(card).join(' '), /Restart DeepSeek Harness to load it/);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-images-install']).length, 0);
    v.hooks.runCleanups();
  } finally {
    delete CATALOG.images;
    BOTS[1].tools = savedTools;
    globalThis.fetch = fetchWas;
  }
});

test('channels: the gallery offers Telegram as a chat app; its form has the token, no server name, and one bot', async () => {
  await withFixtures(() => CATALOG.templates.push(TG_ENTRY), async () => {
    const v = await openApps();
    const [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-template'] === 'telegram');
    assert.ok(card, 'a Telegram card');
    const cardText = collect(card).join(' ');
    assert.match(cardText, /chat app/);
    assert.match(cardText, /Create a bot/);
    assert.ok(findAll(card, (n) => n.type === 'a' && n.props.href === 'https://t.me/BotFather').length === 1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-add-app'] === 'telegram')[0].props.onClick();
    await v.rerender(1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-app-form'] === 'telegram').length === 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-channel-how'] === 'telegram').length === 1);
    const text = collect(v.tree).join(' ');
    assert.doesNotMatch(text, /Server name/);
    assert.match(text, /It goes online as soon as you save/);
    assert.match(text, /BotFather, send \/newbot/);
    assert.match(text, /Connect to this bot \(a chat app is one bot\)/);
    // Ticking another bot moves it there: one bot at a time.
    for (const id of ['bot-a', 'bot-b']) {
      findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot'] === id)[0].props.onClick();
      await v.rerender(1);
    }
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-app-bot'] && n.props['data-active']).map((n) => n.props['data-dsh-bots-app-bot']), ['bot-b']);
    const [token] = findAll(v.tree, (n) => n.props['data-dsh-bots-app-field'] === 'token');
    assert.equal(token.props.type, 'password');
    token.props.onChange({ target: { value: ' 123456:AAtoken ' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-app-save'])[0].props.onClick();
    await flush();
    const added = v.posts.find((p) => p.path.endsWith('/apps/save')).body;
    assert.equal(added.app.template, 'telegram');
    assert.equal(added.app.serverName, 'telegram');
    assert.deepEqual(added.app.values, { token: '123456:AAtoken' });
    assert.deepEqual(added.bots, ['bot-b']);
    v.hooks.runCleanups();
  });
});

test('channels: a connected chat app shows it online, the pairing code and paired people; disconnecting asks first', async () => {
  const view = {
    kind: 'telegram', state: 'connected', account: { username: 'acme_team_bot', name: 'Acme' },
    paired: [{ id: '42', name: 'Kada', at: Date.now() - 86_400_000, direct: true }],
    code: { code: 'ABC234', expiresAt: Date.now() + 9 * 60_000 }, link: 'https://t.me/acme_team_bot?start=ABC234',
    scheduleReplies: true, ignored: { count: 2, lastName: 'Mallory' },
  };
  await withFixtures(() => {
    CATALOG.templates.push(TG_ENTRY, DC_ENTRY);
    BOTS[0].apps = [{ id: 'tg1', template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: '••••••••' }, config: {} }];
    BOTS[0].channels = { tg1: view };
    STATE.apps = [...TEAM_APPS, { ...BOTS[0].apps[0], enabled: undefined, issue: '', usedBy: ['bot-a'] }];
  }, async () => {
    const v = await openTab('connections', 'bot-a');
    const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'tg1');
    assert.ok(panel, 'the channel panel');
    const text = collect(panel).join(' ');
    assert.match(text, /Online as @acme_team_bot/);
    assert.match(text, /Paired people \(1\)/);
    assert.match(text, /Kada/);
    assert.match(text, /gets scheduled reports/);
    assert.match(text, /expires in 9 min/);
    assert.match(text, /Ignored 2 messages from people who are not paired \(last: Mallory\)/);
    assert.match(text, /Only paired people reach the team/);
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-pair-code'])[0].props['data-dsh-bots-pair-code'], 'ABC234');
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-pair-link'])[0].props.href, 'https://t.me/acme_team_bot?start=ABC234');
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-app'] === 'tg1')[0];
    assert.match(collect(row).join(' '), /chat app/);
    assert.doesNotMatch(collect(row).join(' '), /mcp__telegram__/);

    findAll(panel, (n) => n.props['data-dsh-bots-new-code'] === 'tg1')[0].props.onClick();
    await flush();
    findAll(panel, (n) => n.props['data-dsh-bots-unpair'] === '42')[0].props.onClick();
    await flush();
    findAll(panel, (n) => n.props['data-dsh-bots-channel-schedules'] === 'tg1')[0].props.onClick({});
    await flush();
    const bodies = Object.fromEntries(v.posts.filter((p) => p.path.includes('/channels/')).map((p) => [p.path.split('/__dsh_bots/')[1], p.body]));
    assert.deepEqual(bodies['channels/code'], { botId: 'bot-a', appId: 'tg1' });
    assert.deepEqual(bodies['channels/unpair'], { botId: 'bot-a', appId: 'tg1', userId: '42' });
    assert.deepEqual(bodies['channels/options'], { botId: 'bot-a', appId: 'tg1', scheduleReplies: false });
    // Disconnecting a chat app ends its pairings: it asks first; the app and its token stay the team's.
    findAll(v.tree, (n) => n.props['data-dsh-bots-disconnect'] === 'tg1')[0].props.onClick();
    await v.rerender(1);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/apps/connect')).length, 0);
    assert.match(collect(v.tree).join(' '), /When it is connected again, people pair again/);
    confirmButton(v.tree).props.onClick();
    for (let i = 0; i < 3; i += 1) await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/apps/connect')).body, { botId: 'bot-a', appId: 'tg1', on: false });
    v.hooks.runCleanups();
  });
});

test('channels: a Discord error reads as what to do; nobody paired offers to pair once connected', async () => {
  await withFixtures(() => {
    CATALOG.templates.push(TG_ENTRY, DC_ENTRY);
    BOTS[0].apps = [
      { id: 'dc1', template: 'discord', name: 'Discord', serverName: 'discord', enabled: true, values: { token: '••••••••' }, config: {} },
      { id: 'tg1', template: 'telegram', name: 'Telegram', serverName: 'telegram', enabled: true, values: { token: '••••••••' }, config: {} },
    ];
    BOTS[0].channels = {
      dc1: { kind: 'discord', state: 'error', hint: 'intent', detail: 'Discord refused the Message Content intent (close 4014).', fatal: true, account: null, paired: [], code: null, link: null, invite: null, scheduleReplies: true, ignored: { count: 0 } },
      tg1: { kind: 'telegram', state: 'connected', account: { username: 'acme_team_bot' }, paired: [], code: null, link: null, scheduleReplies: true, ignored: { count: 0 } },
    };
  }, async () => {
    const v = await openTab('connections', 'bot-a');
    const [dc] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'dc1');
    const dcText = collect(dc).join(' ');
    assert.match(dcText, /Turn on Message Content Intent/);
    assert.match(dcText, /close 4014/);
    findAll(dc, (n) => n.props['data-dsh-bots-channel-reconnect'] === 'dc1')[0].props.onClick();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/channels/reconnect')).body, { botId: 'bot-a', appId: 'dc1' });
    const [tg] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'tg1');
    assert.match(collect(tg).join(' '), /Nobody yet/);
    const [pair] = findAll(tg, (n) => n.props['data-dsh-bots-new-code'] === 'tg1');
    assert.match(collect(pair).join(' '), /Pair yourself/);
    assert.equal(pair.props.disabled, false);
    v.hooks.runCleanups();
  });
});

test('channels: messages from and to a chat app are marked in the thread and the activity view', async () => {
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm4', from: 'user', to: 'bot-a', text: 'From my phone', at: Date.now() - 5_000, kind: 'user', via: 'telegram', who: 'Kada' },
      { id: 'm5', from: 'bot-a', to: 'user', text: 'On it.', at: Date.now() - 1_000, kind: 'reply', via: 'telegram' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    const marks = findAll(v.tree, (n) => n.props['data-dsh-bots-via'] === 'telegram').map((n) => collect(n).join(''));
    assert.deepEqual(marks, ['Telegram · Kada', '→ Telegram']);
    v.hooks.runCleanups();
  });
  const { exports, seen } = await (async () => {
    const loaded = await loadClient();
    const c = fakeContext();
    loaded.exports.apply(c.ctx);
    return { ...loaded, seen: c.seen };
  })();
  void exports;
  const en = seen.locale.dict.en;
  const zh = seen.locale.dict.zh;
  for (const hint of ['token', 'intent', 'conflict', 'duplicate']) assert.ok(en[`channelHint_${hint}`] && zh[`channelHint_${hint}`], hint);
});


// --- usage, memory, topics, settings, model sources ------------------------------------------

async function openView(attr, services = {}) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services });
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  findAll(tree, (n) => n.props[attr])[0].props.onClick();
  await rerender();
  return { hooks, posts, panel, seen, get tree() { return tree; }, rerender };
}

test('usage: tiles, a stacked chart with legend and hover, tables by bot, model, kind, schedule and recent tasks', async () => {
  const v = await openView('data-dsh-bots-usage-entry');
  const text = collect(v.tree).join(' ');
  assert.match(text, /1\.3M/);
  assert.match(text, /95% of input from cache/);
  assert.match(text, /\$1\.23/);
  assert.match(text, /3\.0K tokens have no price/);
  assert.match(text, /\+25% vs the period before/);
  assert.match(text, /Tokens by bot/);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-col'] !== undefined).length, 7);
  assert.match(text, /Conversations/);
  assert.match(text, /Memory summaries/);
  assert.match(text, /Morning brief/);
  assert.match(text, /From Telegram/);
  assert.match(text, /Running/);
  assert.match(text, /Set price/, 'an unpriced model offers to set a price');
  // Hovering a column shows its breakdown.
  findAll(v.tree, (n) => n.props['data-dsh-bots-usage-col'] === 6)[0].props.onMouseEnter();
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-tip']).length, 1);
  // The range switch asks the Host again.
  findAll(v.tree, (n) => n.props['data-dsh-bots-range'] === '30d')[0].props.onClick();
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-range'] === '30d')[0].props['aria-selected']);
  // Prices.
  findAll(v.tree, (n) => n.props['data-dsh-bots-prices'])[0].props.onClick();
  await v.rerender();
  const prices = collect(v.tree).join(' ');
  assert.match(prices, /Model prices/);
  assert.match(prices, /LiteLLM’s public price list \(1800 models/);
  assert.match(prices, /No price/);
  v.hooks.runCleanups();
});

test('memory tab: notes with pin and delete, recent work, topics and a new-topic button', async () => {
  const v = await openTab('memory', 'bot-a');
  const text = collect(v.tree).join(' ');
  assert.match(text, /What Ada remembers/);
  assert.match(text, /Kada prefers short answers/);
  assert.match(text, /after a task/);
  assert.match(text, /Sent the morning brief with three items/);
  assert.match(text, /runs: 3/);
  assert.match(text, /after a quiet spell/);
  assert.match(text, /Plan the launch · Weekly review/);
  assert.match(text, /Memory work runs on each bot’s own model/);
  // Pinned notes sort first.
  const notes = findAll(v.tree, (n) => n.props['data-dsh-bots-note']).map((n) => n.props['data-dsh-bots-note']);
  assert.deepEqual(notes, ['n-2', 'n-1']);
  findAll(v.tree, (n) => n.props['data-dsh-bots-note-pin'] === 'n-1')[0].props.onClick();
  findAll(v.tree, (n) => n.props['data-dsh-bots-note-delete'] === 'n-2')[0].props.onClick();
  findAll(v.tree, (n) => n.props['data-dsh-bots-new-topic'] === 'memory')[0].props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/put')).body, { scope: 'bot-a', note: { id: 'n-1', pinned: true } });
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/delete')).body, { scope: 'bot-a', id: 'n-2' });
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/topic/new')).body, { id: 'bot-a' });
  v.hooks.runCleanups();
});

test('team memory: shared notes, digests, journal, and consolidating now', async () => {
  const v = await openView('data-dsh-bots-memory-entry');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Team memory/);
  // 0.16: a note's last day, and the projects' memory with their own notes.
  assert.match(text, /until 2999-01-01/);
  assert.match(text, /past its day \(2001-01-01\)/);
  assert.match(text, /Project memory/);
  const pick = findAll(v.tree, (n) => n.props['data-dsh-bots-project-memory-pick'])[0];
  assert.deepEqual(findAll(pick, (n) => n.type === 'option').map((o) => collect(o).join('')), ['OPC · One-person company (1)', 'WEB · Website']);
  assert.match(text, /Pricing is in USD only/);
  assert.match(text, /Global shared notes/);
  const notes = findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0];
  findAll(notes, (n) => n.props['data-dsh-bots-note-input'])[0].props.onChange({ target: { value: 'Launch is on 12/1.' } });
  await v.rerender(1);
  const notes2 = findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0];
  findAll(notes2, (n) => n.props['data-dsh-bots-note-until'])[0].props.onChange({ target: { value: '2026-12-01' } });
  await v.rerender(1);
  findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === 'pjopc00001')[0], (n) => n.props['data-dsh-bots-note-add'])[0].props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/memory/put')).body, { scope: 'pjopc00001', note: { text: 'Launch is on 12/1.', kind: 'fact', until: '2026-12-01' } });
  assert.match(text, /The company is called Acme/);
  assert.match(text, /2026-11-15/);
  assert.match(text, /Last consolidated/);
  assert.match(text, /every day at 03:00/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-dream'])[0].props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/memory/dream')));
  v.hooks.runCleanups();
});

test('squad memory edits the selected template or custom team and isolates drafts and late reads', async () => {
  const v = await openView('data-dsh-bots-memory-entry');
  const picker = () => findAll(v.tree, (n) => n.props['data-dsh-bots-squad-memory-pick'])[0];
  const editor = (scope) => findAll(v.tree, (n) => n.props['data-dsh-bots-notes'] === scope)[0];
  const input = (scope) => findAll(editor(scope), (n) => n.props['data-dsh-bots-note-input'])[0];
  const change = (node, value) => node.props.onChange({ target: { value } });
  const dev = 'squad:dev';
  const supply = 'squad:supply';
  assert.deepEqual(findAll(picker(), (n) => n.type === 'option').map((n) => collect(n).join('')), ['Software squad (1)', 'Supply chain']);
  change(input('team'), 'A global draft');
  change(input(dev), 'A development draft');
  findAll(editor(dev), (n) => n.type === 'span' && n.children.includes(DEV_NOTE.text))[0].props.onClick();
  await v.rerender(1);
  change(findAll(editor(dev), (n) => n.type === 'input' && n.props.value === DEV_NOTE.text)[0], 'Review before release.');
  await v.rerender(1);
  click(editor(dev), 'data-dsh-bots-note-save', DEV_NOTE.id);
  await v.rerender();

  // Leave the reload after pinning pending until the custom team has its own draft.
  const fetch = globalThis.fetch;
  let finishRead;
  globalThis.fetch = (url, init) => String(url).endsWith(`bot=${encodeURIComponent(dev)}`)
    ? new Promise((resolve) => { finishRead = () => resolve(fetch(url, init)); })
    : fetch(url, init);
  click(editor(dev), 'data-dsh-bots-note-pin', DEV_NOTE.id);
  await flush();
  assert.ok(finishRead);
  change(picker(), 'supply');
  await v.rerender();
  assert.equal(input(supply).props.value, '');
  assert.equal(input('team').props.value, 'A global draft');
  assert.equal(editor(dev), undefined);
  change(input(supply), 'Check shipping times.');
  finishRead();
  globalThis.fetch = fetch;
  await v.rerender();
  assert.equal(input(supply).props.value, 'Check shipping times.');
  assert.doesNotMatch(collect(editor(supply)).join(' '), /Ask a teammate/);
  // An add that finishes after switching back must not clear the next editor's input.
  let finishAdd;
  globalThis.fetch = (url, init) => String(url).endsWith('/memory/put')
    ? new Promise((resolve) => { finishAdd = () => resolve(fetch(url, init)); })
    : fetch(url, init);
  click(editor(supply), 'data-dsh-bots-note-add');
  change(picker(), 'dev');
  await v.rerender();
  assert.equal(input(dev).props.value, '');
  change(input(dev), 'A new development draft');
  finishAdd();
  globalThis.fetch = fetch;
  await v.rerender();
  assert.equal(input(dev).props.value, 'A new development draft');
  assert.match(collect(v.tree).join(' '), /Supply chain · Note saved/);
  click(editor(dev), 'data-dsh-bots-note-delete', DEV_NOTE.id);
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.includes('/memory/')).map((p) => p.body), [
    { scope: dev, note: { id: DEV_NOTE.id, text: 'Review before release.', until: '' } },
    { scope: dev, note: { id: DEV_NOTE.id, pinned: true } },
    { scope: supply, note: { text: 'Check shipping times.', kind: 'fact' } },
    { scope: dev, id: DEV_NOTE.id },
  ]);
});

test('team memory without squads still shows global and project notes', async () => {
  const squads = TEAM_MEMORY.squads;
  try {
    delete TEAM_MEMORY.squads;
    const v = await openView('data-dsh-bots-memory-entry');
    assert.match(collect(v.tree).join(' '), /Hire a team or create one/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-squad-memory-pick']).length, 0);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-notes']).map((n) => n.props['data-dsh-bots-notes']), ['team', PROJECT_MEMORY.scope]);
  } finally {
    TEAM_MEMORY.squads = squads;
  }
});

test('settings: topics and memory controls save as one patch', async () => {
  const v = await openView('data-dsh-bots-settings');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Bots settings/);
  assert.match(text, /New topic after this many quiet hours/);
  assert.match(text, /Model for memory work/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === 'idleHours')[0].props.onChange({ target: { value: '3' } });
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-settings-save'])[0].props.onClick();
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.topics, { idleHours: 3, maxContextK: 128 });
  assert.equal(post.body.patch.memory.dreamTime, '03:00');
  v.hooks.runCleanups();
});

test('issue #119: Bots settings no longer carries the export / import section', async () => {
  const v = await openView('data-dsh-bots-settings');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Bots settings/);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-export-bot']).length, 0);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-export']).length, 0);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-file']).length, 0);
  assert.doesNotMatch(text, /Export \/ import/);
  v.hooks.runCleanups();
});

test('issue #119: the dispatcher group header menu carries export / import, and export downloads the chosen bot', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-desk-menu']).length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-desk-menu'])[0].props.style.opacity, 1, 'the menu button stays visible (not hover-only)');
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    const items = findAll(v.tree, (n) => n.props.role === 'menuitem');
    assert.deepEqual(items.map((n) => collect(n).join(' ')), ['Export bot…', 'Import bot…']);
    items[0].props.onClick();
    await v.rerender(3);
    // The dialog carries the controls that used to sit in Bots settings.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-export-bot']).length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-file']).length, 1);
    const exportBtn = () => findAll(v.tree, (n) => n.props['data-dsh-bots-export'])[0];
    assert.equal(exportBtn().props.disabled, true, 'no bot chosen, no export');
    findAll(v.tree, (n) => n.props['data-dsh-bots-export-bot'])[0].props.onChange({ target: { value: 'bot-b' } });
    await v.rerender(1);
    tickBox(v.tree, 'data-dsh-bots-export-data', 'projects');
    await v.rerender(1);
    const plain = globalThis.fetch;
    const gets = [];
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path.startsWith('/__dsh_bots/export?')) { gets.push(path); return { ok: true, json: async () => ({ ok: true, bot: { handle: 'bot-b', name: 'Bob' } }) }; }
      return plain(url, init);
    };
    const savedDoc = globalThis.document;
    const savedUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    const clicked = [];
    globalThis.document = { createElement: () => ({ click() { clicked.push(this.download); }, remove() {} }), body: { appendChild() {} } };
    URL.createObjectURL = () => 'blob:export';
    URL.revokeObjectURL = () => {};
    try {
      exportBtn().props.onClick();
      await flush();
      await flush();
      assert.deepEqual(gets, ['/__dsh_bots/export?bot=bot-b&projects=1']);
      assert.deepEqual(clicked, ['bot-b-bot.json']);
    } finally {
      globalThis.fetch = plain;
      if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
      URL.createObjectURL = savedUrl.create;
      URL.revokeObjectURL = savedUrl.revoke;
    }
    v.hooks.runCleanups();
  });
});

test('issue #119: the dispatcher group header menu also opens the import dialog and posts the package', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const importBtn = () => findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0];
    assert.equal(importBtn().props.disabled, true);
    const pkg = { v: 1, bot: { handle: 'newbie', name: 'Newbie' } };
    const file = { name: 'newbie-bot.json', text: async () => JSON.stringify(pkg) };
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
    await v.rerender(1);
    assert.equal(importBtn().props.disabled, false);
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-strategy'])[0].props.onChange({ target: { value: 'copy' } });
    await v.rerender(1);
    importBtn().props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg, strategy: 'copy', conflict: 'skip',
      data: { projects: false, needs: false, tickets: false, connectors: false, memory: false },
    });
    v.hooks.runCleanups();
  });
});

test('issue #143: the export dialog asks kind by kind, and says so in the request', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Export bot'))[0].props.onClick();
    await v.rerender(3);
    const text = collect(v.tree).join(' ');
    for (const kind of ['Projects', 'Requests', 'Tasks', 'Connectors', 'Shared memory']) {
      assert.match(text, new RegExp(`\\b${kind}\\b`), `the ${kind} switch is there`);
    }
    assert.match(text, /What comes along/, 'one row of kinds, as in the folder import dialog');
    const kindSwitch = (key) => findAll(v.tree, (n) => n.props['data-dsh-bots-export-data'] === key)[0];
    for (const key of ['projects', 'needs', 'tickets', 'connectors', 'memory']) {
      assert.equal(kindSwitch(key).props.checked, false, `${key} off by default`);
    }
    findAll(v.tree, (n) => n.props['data-dsh-bots-export-bot'])[0].props.onChange({ target: { value: 'bot-b' } });
    await v.rerender(1);
    const plain = globalThis.fetch;
    const gets = [];
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path.startsWith('/__dsh_bots/export?')) { gets.push(path); return { ok: true, json: async () => ({ ok: true, bot: { handle: 'bot-b', name: 'Bob' } }) }; }
      return plain(url, init);
    };
    const savedDoc = globalThis.document;
    const savedUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    globalThis.document = { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } };
    URL.createObjectURL = () => 'blob:export';
    URL.revokeObjectURL = () => {};
    try {
      findAll(v.tree, (n) => n.props['data-dsh-bots-export'])[0].props.onClick();
      await flush();
      await flush();
      assert.deepEqual(gets, ['/__dsh_bots/export?bot=bot-b'], 'the bot alone when no switch is on');
      tickBox(v.tree, 'data-dsh-bots-export-data', 'projects');
      await v.rerender(1);
      assert.equal(kindSwitch('projects').props.checked, true);
      findAll(v.tree, (n) => n.props['data-dsh-bots-export'])[0].props.onClick();
      await flush();
      await flush();
      assert.equal(gets[1], '/__dsh_bots/export?bot=bot-b&projects=1', 'only the kind switched on');
      // Every kind has its own switch and its own request parameter.
      tickBox(v.tree, 'data-dsh-bots-export-data', 'memory');
      await v.rerender(1);
      tickBox(v.tree, 'data-dsh-bots-export-data', 'connectors');
      await v.rerender(1);
      findAll(v.tree, (n) => n.props['data-dsh-bots-export'])[0].props.onClick();
      await flush();
      await flush();
      assert.equal(gets[2], '/__dsh_bots/export?bot=bot-b&projects=1&connectors=1&memory=1', 'the two kinds just switched on');
    } finally {
      globalThis.fetch = plain;
      if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
      URL.createObjectURL = savedUrl.create;
      URL.revokeObjectURL = savedUrl.revoke;
    }
    v.hooks.runCleanups();
  });
});

test('issue #143: choosing a package shows what it carries, and each switch decides what goes in', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const pkg = {
      v: 1, bot: { handle: 'newbie', name: 'Newbie' },
      projects: [{ id: 'pjaaaaaaaa', key: 'OPC', name: 'One-person company' }],
      needs: [{ id: 'naaaaaaaa', title: 'A card' }],
      tickets: [{ id: 'taaaaaaaa', title: 'A task', botId: 'bot-x' }],
    };
    const file = { name: 'newbie-bot.json', text: async () => JSON.stringify(pkg) };
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
    await v.rerender(1);
    await flush();
    await v.rerender(1);
    const text = collect(v.tree).join(' ');
    assert.match(text, /1 project\(s\), 1 request card\(s\), 1 task\(s\), 0 connector\(s\) and 0 shared note\(s\)/, 'the counts are shown before anything is written');
    const kindSwitch = (key) => findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === key)[0];
    assert.equal(kindSwitch('projects').props.checked, true, 'on by default when the package carries it');
    assert.equal(kindSwitch('needs').props.checked, true);
    assert.equal(kindSwitch('tickets').props.checked, true);
    assert.equal(kindSwitch('connectors').props.checked, false, 'off when the package carries none');
    findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg, strategy: 'merge', conflict: 'skip',
      data: { projects: true, needs: true, tickets: true, connectors: false, memory: false },
    }, 'the carried kinds come in when their switches are on');

    // Turned off: the import says so, and the bot alone comes in.
    v.posts.length = 0;
    // The import closes the dialog: open it again, as the person would.
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
    await v.rerender(1);
    await flush();
    await v.rerender(1);
    tickBox(v.tree, 'data-dsh-bots-import-data', 'projects');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === 'projects')[0].props.checked, false);
    findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg, strategy: 'merge', conflict: 'skip',
      data: { projects: false, needs: true, tickets: true, connectors: false, memory: false },
    }, 'the kind turned off does not come in');
    v.hooks.runCleanups();
  });
});

test('issue #143: a package with nothing of the board says so, and imports the bot alone', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const pkg = { v: 1, bot: { handle: 'plain', name: 'Plain' } };
    const file = { name: 'plain-bot.json', text: async () => JSON.stringify(pkg) };
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
    await v.rerender(1);
    await flush();
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /0 project\(s\), 0 request card\(s\), 0 task\(s\), 0 connector\(s\) and 0 shared note\(s\)/, 'it says the package has none');
    // The switches are there but all off: nothing is brought in.
    for (const key of ['projects', 'needs', 'tickets', 'connectors', 'memory']) {
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === key)[0].props.checked, false);
    }
    findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg, strategy: 'merge', conflict: 'skip',
      data: { projects: false, needs: false, tickets: false, connectors: false, memory: false },
    });
    v.hooks.runCleanups();
  });
});

test('issue #143: choosing a different package resets the switches instead of carrying the last choice', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const plain = { v: 1, bot: { handle: 'plain', name: 'Plain' } };
    const withBoard = { v: 1, bot: { handle: 'boarded', name: 'Boarded' }, needs: [{ id: 'nboarded1', title: 'A card' }] };
    const pick = async (pkg) => {
      const file = { name: `${pkg.bot.handle}-bot.json`, text: async () => JSON.stringify(pkg) };
      findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
      await v.rerender(1);
      await flush();
      await v.rerender(1);
    };
    // A package with no board turns the switches off; a package with one must turn them back on.
    await pick(plain);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === 'needs')[0].props.checked, false);
    await pick(withBoard);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === 'needs')[0].props.checked, true, 'a package with a card brings it in');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === 'projects')[0].props.checked, false, 'and only the kinds it carries');
    findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg: withBoard, strategy: 'merge', conflict: 'skip',
      data: { projects: false, needs: true, tickets: false, connectors: false, memory: false },
    }, 'the board is not dropped silently');
    v.hooks.runCleanups();
  });
});

test('issue #149: the import dialog offers a conflict strategy, and every kind is switched on its own', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const text = collect(v.tree).join(' ');
    assert.match(text, /Leave it alone/, 'the conflict strategy is offered');
    assert.match(text, /Fill in what is missing/);
    assert.match(text, /Take the package’s/);
    const pkg = {
      v: 1, bot: { handle: 'full', name: 'Full' },
      projects: [{ id: 'pjaaaaaaaa', key: 'OPC', name: 'A project' }],
      connectors: [{ id: 'app-old', template: 'github-issues', name: 'GitHub', serverName: 'github' }],
      teamNotes: [{ id: 'nteam', text: 'A team note.' }],
    };
    const file = { name: 'full-bot.json', text: async () => JSON.stringify(pkg) };
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
    await v.rerender(1);
    await flush();
    await v.rerender(1);
    const kindSwitch = (key) => findAll(v.tree, (n) => n.props['data-dsh-bots-import-data'] === key)[0];
    assert.equal(kindSwitch('projects').props.checked, true);
    assert.equal(kindSwitch('connectors').props.checked, true, 'the connector came in the package');
    assert.equal(kindSwitch('memory').props.checked, true, 'the team note came in the package');
    assert.equal(kindSwitch('tickets').props.checked, false, 'the task did not');
    findAll(v.tree, (n) => n.props['data-dsh-bots-import-conflict'])[0].props.onChange({ target: { value: 'overwrite' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/import')).body, {
      pkg, strategy: 'merge', conflict: 'overwrite',
      data: { projects: true, needs: false, tickets: false, connectors: true, memory: true },
    }, 'the kind switches and the conflict strategy reach the server');
    v.hooks.runCleanups();
  });
});

test('issue #143: rows already here are reported in a toast, not silently skipped', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const pkg = { v: 1, bot: { handle: 'dup', name: 'Dup' }, needs: [{ id: 'ndup00001', title: 'Here already' }] };
    const file = { name: 'dup-bot.json', text: async () => JSON.stringify(pkg) };
    const plain = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/__dsh_bots/import')) {
        return { ok: true, json: async () => ({ ok: true, bot: { id: 'bot-dup', name: 'Dup' }, board: { projects: { added: 0, skipped: 0 }, needs: { added: 0, skipped: 1 }, tickets: { added: 0, skipped: 0 }, conflicts: ['ndup00001'] } }) };
      }
      return plain(url, init);
    };
    try {
      findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
      await v.rerender(1);
      await flush();
      await v.rerender(1);
      findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
      await flush();
      await flush();
      await v.rerender(1);
      const toast = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']);
      assert.equal(toast.length, 1, 'the person is told');
      assert.match(collect(toast[0]).join(' '), /already here and were left as they are/, 'and what was left alone');
      assert.match(collect(toast[0]).join(' '), /ndup00001/);
    } finally {
      globalThis.fetch = plain;
    }
    v.hooks.runCleanups();
  });
});

test('issue #149: a connector conflict is shown in a toast, not silently dropped', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const pkg = { v: 1, bot: { handle: 'warn', name: 'Warn' }, connectors: [{ id: 'app-old', template: 'github-issues', name: 'GitHub', serverName: 'github' }] };
    const file = { name: 'warn-bot.json', text: async () => JSON.stringify(pkg) };
    const plain = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/__dsh_bots/import')) {
        return {
          ok: true,
          json: async () => ({
            ok: true, bot: { id: 'bot-warn', name: 'Warn' },
            connectors: { added: 0, reused: 0, skipped: 1, conflicts: ['GitHub (connector): at most 200 apps'] },
          }),
        };
      }
      return plain(url, init);
    };
    try {
      findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
      await v.rerender(1);
      await flush();
      await v.rerender(1);
      findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
      await flush();
      await flush();
      await v.rerender(1);
      const texts = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']).map((n) => collect(n).join(' '));
      assert.ok(texts.some((x) => /already here and were left as they are/.test(x) && /GitHub \(connector\)/.test(x)), `the connector conflict is shown: ${JSON.stringify(texts)}`);
    } finally {
      globalThis.fetch = plain;
    }
    v.hooks.runCleanups();
  });
});

test('issue #149: a team that did not travel is reported in a toast', async () => {
  await withRoster([BOTS[0], { ...BOTS[1], team: 'opc' }, BOTS[2]], async () => {
    const v = await mountPanel();
    click(v.tree, 'data-dsh-bots-desk-menu');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).join(' ').includes('Import bot'))[0].props.onClick();
    await v.rerender(3);
    const pkg = { v: 1, bot: { handle: 'warn', name: 'Warn' } };
    const file = { name: 'warn-bot.json', text: async () => JSON.stringify(pkg) };
    const plain = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/__dsh_bots/import')) {
        return {
          ok: true,
          json: async () => ({
            ok: true, bot: { id: 'bot-warn', name: 'Warn' },
            warnings: ['the team mine is not here; the bot joined no team'],
          }),
        };
      }
      return plain(url, init);
    };
    try {
      findAll(v.tree, (n) => n.props['data-dsh-bots-import-file'])[0].props.onChange({ target: { files: [file] } });
      await v.rerender(1);
      await flush();
      await v.rerender(1);
      findAll(v.tree, (n) => n.props['data-dsh-bots-import'])[0].props.onClick();
      await flush();
      await flush();
      await v.rerender(1);
      const texts = findAll(v.tree, (n) => n.props['data-dsh-bots-toast']).map((n) => collect(n).join(' '));
      assert.ok(texts.some((x) => /joined no team/.test(x)), `the team warning is shown: ${JSON.stringify(texts)}`);
    } finally {
      globalThis.fetch = plain;
    }
    v.hooks.runCleanups();
  });
});

test('chat: a topic divider and a new-topic button; the profile groups models and offers model sources', async () => {
  MESSAGES.push({ id: 'm4', from: 'system', to: 'bot-a', text: 'context', at: Date.now(), kind: 'topic' });
  BOTS[0].topic = { startedAt: Date.now() - 60_000, tasks: 2, context: 12_000 };
  try {
    const v = await openTab('chat', 'bot-a');
    let text = collect(v.tree).join(' ');
    assert.match(text, /New topic · the conversation grew large/);
    // The thread keeps itself at the bottom: it follows its own scrolling and holds what it observes.
    const [box] = findAll(v.tree, (n) => n.props['data-dsh-bots-thread'] === 'bot-a');
    assert.equal(typeof box.props.onScroll, 'function');
    assert.ok(box.props.ref && box.children[0].props.ref, 'the box and its content are both referenced');
    assert.match(text, /This topic: 12K context · runs: 2/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-new-topic'] === 'chat')[0].props.disabled, true, 'not while the bot is running');
    const p = await openTab('profile', 'bot-b');
    text = collect(p.tree).join(' ');
    assert.match(text, /Model sources/);
    findAll(p.tree, (n) => n.props['data-dsh-bots-model-sources'])[0].props.onClick();
    await p.rerender();
    text = collect(p.tree).join(' ');
    assert.match(text, /Your endpoints/);
    assert.match(text, /Local/);
    assert.match(text, /Codex CLI · ChatGPT/);
    assert.match(text, /k@example\.com · pro/);
    // Claude Code is one card, among the agents: its login is not also listed as one that is not lent.
    assert.equal(findAll(p.tree, (n) => n.props['data-dsh-bots-login'] === 'claude-code').length, 0);
    assert.equal(findAll(p.tree, (n) => n.props['data-dsh-bots-agent'] === 'claude-code').length, 1);
    // Agent programs on this computer: the installed one can be turned on, the other says what is missing.
    assert.match(text, /Agents on this computer/);
    assert.match(text, /Claude Code itself runs the bot/);
    assert.match(text, /Not installed: no “agy” command was found/);
    assert.equal(findAll(p.tree, (n) => n.props['data-dsh-bots-agent-connect'] === 'antigravity').length, 0);
    findAll(p.tree, (n) => n.props['data-dsh-bots-agent-connect'] === 'claude-code')[0].props.onClick();
    assert.deepEqual(p.posts.find((x) => x.path.endsWith('/models/cli/connect')).body, { id: 'claude-code' });
    findAll(p.tree, (n) => n.props['data-dsh-bots-login-connect'] === 'codex')[0].props.onClick();
    findAll(p.tree, (n) => n.props['data-dsh-bots-add-endpoint'])[0].props.onClick();
    await p.rerender();
    assert.equal(findAll(p.tree, (n) => n.props['data-dsh-bots-endpoint-form'] === 'new').length, 1);
    assert.deepEqual(p.posts.find((x) => x.path.endsWith('/models/login/connect')).body, { id: 'codex' });
    p.hooks.runCleanups();
    v.hooks.runCleanups();
  } finally {
    MESSAGES.pop();
    delete BOTS[0].topic;
  }
});

test('the model picker groups by provider and shows the thinking levels of the chosen model', async () => {
  const saved = CATALOG.models;
  CATALOG.models = [
    { provider: 'p', model: 'm', label: 'P · M', group: 'P', name: 'M', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high', context: 1_000_000 },
    { provider: 'bots-local', model: 'qwen', label: 'Local · qwen', group: 'Local', name: 'qwen', source: 'custom' },
  ];
  CATALOG.defaultModel = { provider: 'p', model: 'm' };
  try {
    const v = await openTab('profile', 'bot-b');
    const groups = findAll(v.tree, (n) => n.type === 'optgroup').map((n) => n.props.label);
    assert.deepEqual(groups, ['P', 'Local · your endpoint']);
    const text = collect(v.tree).join(' ');
    assert.match(text, /Harness default \(m\)/);
    assert.match(text, /P · context window 1\.0M tokens/);
    const effort = findAll(v.tree, (n) => n.props['data-dsh-bots-effort'])[0];
    assert.ok(effort);
    effort.props.onChange({ target: { value: 'low' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-save'])[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.find((x) => x.path.endsWith('/save')).body.bot.model, { provider: 'p', model: 'm', reasoningEffort: 'low' });
    v.hooks.runCleanups();
  } finally {
    CATALOG.models = saved;
    delete CATALOG.defaultModel;
  }
});

test('issue #132: the model list follows Harness’s catalog while the panel stays open', async () => {
  const saved = CATALOG.models;
  const handlers = new Map();
  const remote = {
    $on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
  };
  CATALOG.models = [{ provider: 'magpie', model: 'old', label: 'Magpie · old', group: 'Magpie', name: 'old' }];
  try {
    const v = await openTab('profile', 'bot-b', { remote });
    assert.deepEqual(findAll(v.tree, (n) => n.type === 'optgroup').map((n) => n.props.label), ['Magpie']);
    // Harness adds a provider after the page cached its catalog: its own model picker refreshes,
    // and this panel has to show the same list without a reload.
    CATALOG.models = [
      { provider: 'magpie', model: 'old', label: 'Magpie · old', group: 'Magpie', name: 'old' },
      { provider: 'moma', model: 'DeepSeek-V4.1-Flash', label: 'MOMA · DeepSeek-V4.1-Flash', group: 'MOMA', name: 'DeepSeek-V4.1-Flash' },
    ];
    assert.equal(handlers.get('llm/models-updated')?.length, 1);
    for (const fn of handlers.get('llm/models-updated') ?? []) fn('moma');
    await new Promise((r) => setTimeout(r, 400));
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.type === 'optgroup').map((n) => n.props.label), ['Magpie', 'MOMA']);
    v.hooks.runCleanups();
  } finally {
    CATALOG.models = saved;
  }
});

// --- tasks, the dispatcher's mode, the router notice ------------------------------------------

/** Run `fn` with extra fields on the shared fixtures, put back afterwards. */
async function withTaskState(patch, fn) {
  const saved = { state: { ...STATE }, bots: BOTS.map((b) => ({ tickets: b.tickets, tools: b.tools })) };
  Object.assign(STATE, patch.state ?? {});
  (patch.bots ?? []).forEach((p, i) => p && Object.assign(BOTS[i], p));
  try {
    await fn();
  } finally {
    for (const k of Object.keys(STATE)) if (!(k in saved.state)) delete STATE[k];
    Object.assign(STATE, saved.state);
    BOTS.forEach((b, i) => {
      if (saved.bots[i].tickets === undefined) delete b.tickets;
      else b.tickets = saved.bots[i].tickets;
      b.tools = saved.bots[i].tools;
    });
  }
}
const ATTENTION = TICKETS.filter((r) => ['question', 'failed', 'stalled'].includes(r.stage));
const TASK_COUNTS = { bots: [null, { tickets: { working: 1, question: 1, stalled: 0, queued: 0 } }, { tickets: { working: 0, question: 0, stalled: 1, queued: 1 } }] };
/** Tick or untick a checkbox found by one of its data attributes. */
const tickBox = (tree, attr, value) => {
  const [node] = findAll(tree, (n) => n.props[attr] === value);
  assert.ok(node, `${attr}=${value}`);
  node.props.onChange?.({ target: { checked: !node.props.checked } });
};
const click = (tree, attr, value = true) => {
  const [node] = findAll(tree, (n) => (value === true ? Boolean(n.props[attr]) : n.props[attr] === value));
  assert.ok(node, `${attr}=${value}`);
  node.props.onClick?.({ stopPropagation() {} });
};
const confirmButton = (tree) => findAll(tree, (n) => n.type === 'button' && n.props.className === 'dshb-btn dshb-btn-primary dshb-btn-danger')[0];

test('tasks: one whose trouble the bot that asked deals with is in progress, and says so (#68)', async () => {
  const rows = [ticketRow('ttriage01', 'bot-b', 'failed', 'Deploy the site', { triage: true })];
  await withTaskState({ state: { attention: rows } }, async () => {
    const v = await openView('data-dsh-bots-tasks-entry');
    const inGroup = (id) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-task-group'] === id)[0], (n) => n.props['data-dsh-bots-task'] === 'ttriage01').length;
    assert.deepEqual([inGroup('needs'), inGroup('progress')], [0, 1]);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-triage'] === 'ttriage01')[0]).join(''), /Bot on it/);
  });
});

test('tasks: one that failed for a request that is over is listed with the finished ones, as failed (#78)', async () => {
  const rows = [ticketRow('tmoot0001', 'bot-b', 'failed', 'Deploy the site', { moot: true, updatedAt: Date.now() })];
  TICKETS.push(...rows);
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    const inGroup = (id) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-task-group'] === id)[0], (n) => n.props['data-dsh-bots-task'] === 'tmoot0001');
    assert.deepEqual([inGroup('needs').length, inGroup('progress').length, inGroup('done').length], [0, 0, 1]);
    assert.match(collect(inGroup('done')[0]).join(' '), /Failed/);
  } finally {
    TICKETS.splice(TICKETS.length - rows.length);
  }
});

test('tasks: the rail badge counts what needs you; the view groups needs you, in progress and recently done', async () => {
  await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
    const v = await openView('data-dsh-bots-tasks-entry');
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-badge'] !== undefined);
    assert.equal(badge.props['data-dsh-bots-tasks-badge'], 3);
    assert.equal(collect(badge).join(''), '3');
    assert.equal(badge.props['aria-label'], '3 need you');
    const groups = findAll(v.tree, (n) => n.props['data-dsh-bots-task-group']).map((n) => [n.props['data-dsh-bots-task-group'], findAll(n, (x) => x.props['data-dsh-bots-task']).map((x) => x.props['data-dsh-bots-task'])]);
    assert.deepEqual(groups, [
      ['needs', ['tquestion', 'tfailed01', 'tstalled1']],
      // A paused task stays among the moving ones (it can go on), not in "recently done".
      ['progress', ['tqueued01', 'tworking1', 'tstopped1']],
      ['done', ['tdone0001']],
    ]);
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === 'tquestion')[0];
    const text = collect(row).join(' ');
    assert.match(text, /Which logo do you prefer\?/);
    assert.match(text, /Needs your answer/);
    assert.match(text, /Bob/);
    assert.match(text, /asked by Ada/);
    assert.match(text, /Telegram/);
    assert.match(text, /2 min ago/);
    assert.match(text, /Blue or green\?/);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === 'tstalled1')[0]).join(' '), /asked by you .*Panel/);
    // Filtering by bot asks the Host for that bot's tasks.
    const fetched = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (url, init) => (fetched.push(String(url)), inner(url, init));
    findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-bot'])[0].props.onChange({ target: { value: 'bot-c' } });
    await v.rerender();
    assert.ok(fetched.includes('/__dsh_bots/tickets?limit=200&bot=bot-c'), fetched.join(', '));
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']), ['tstalled1', 'tqueued01', 'tstopped1']);
    v.hooks.runCleanups();
  });
  // No tasks at all: one empty state; per-section words when only some are empty.
  const saved = TICKETS.splice(0);
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    const text = collect(v.tree).join(' ');
    assert.match(text, /No tasks yet/);
    assert.match(text, /hands work to a teammate/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-badge'] !== undefined).length, 0);
    // The rail's tile says it in its tooltip (0.16.1).
    assert.match(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-entry'])[0].props.title, /Work handed to your bots/);
    v.hooks.runCleanups();
    TICKETS.push(saved.find((r) => r.id === 'tdone0001'));
    const w = await openView('data-dsh-bots-tasks-entry');
    const words = collect(w.tree).join(' ');
    assert.match(words, /Nothing needs you right now\./);
    assert.match(words, /Nothing is in progress\./);
    assert.match(words, /Weekly numbers/);
    w.hooks.runCleanups();
  } finally {
    TICKETS.splice(0, TICKETS.length, ...saved);
  }
});

test('tasks: a status filter splits every task into 运行中 / 排队 / 暂停 / 取消 / 已完成 beside 全部, counts them, and shows only that bucket', async () => {
  const saved = TICKETS.slice();
  // A canceled task has a bucket of its own: it is not filed under 已完成 any more.
  TICKETS.push(ticketRow('tcancel01', 'bot-b', 'canceled', 'Shelved idea', { updatedAt: Date.now() - 15 * MIN }));
  try {
    await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
      const v = await openView('data-dsh-bots-tasks-entry');
      const ids = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']);
      const chips = () => findAll(v.tree, (n) => n.props['data-dsh-bots-task-filter']).map((n) => [n.props['data-dsh-bots-task-filter'], n.props['data-active'], collect(n).join(' ')]);
      // 全部 counts all 8; every stage falls in exactly one bucket, so nothing is only reachable under 全部:
      // running = working + question + stalled, queued = queued, paused = stopped, canceled = canceled,
      // failed = failed, done = done (DB-45 gave failed its own chip).
      assert.deepEqual(chips(), [
        ['all', true, 'All 8'],
        ['running', false, 'Running 3'],
        ['queued', false, 'Queued 1'],
        ['paused', false, 'Paused 1'],
        ['canceled', false, 'Canceled 1'],
        ['failed', false, 'Failed 1'],
        ['done', false, 'Done 1'],
      ]);
      // 排队: only the queued task.
      click(v.tree, 'data-dsh-bots-task-filter', 'queued');
      await v.rerender(1);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered'] === 'queued').length, 1);
      assert.deepEqual(ids(v.tree), ['tqueued01']);
      assert.equal(chips().find((c) => c[0] === 'queued')[1], true, 'the picked chip is active');
      // 运行中: working, question and stalled, newest first.
      click(v.tree, 'data-dsh-bots-task-filter', 'running');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tquestion', 'tworking1', 'tstalled1']);
      // 暂停: the stopped task, on its own; it is not counted as running any more.
      click(v.tree, 'data-dsh-bots-task-filter', 'paused');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tstopped1']);
      // 取消: the canceled task, on its own; it is not counted as done any more.
      click(v.tree, 'data-dsh-bots-task-filter', 'canceled');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tcancel01']);
      // 失败: the failed task on its own (DB-45).
      click(v.tree, 'data-dsh-bots-task-filter', 'failed');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tfailed01']);
      // 已完成: done only — failed now has its own chip.
      click(v.tree, 'data-dsh-bots-task-filter', 'done');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tdone0001']);
      // 全部: back to everything, grouped as before.
      click(v.tree, 'data-dsh-bots-task-filter', 'all');
      await v.rerender(1);
      assert.deepEqual(ids(v.tree), ['tquestion', 'tfailed01', 'tstalled1', 'tqueued01', 'tworking1', 'tstopped1', 'tcancel01', 'tdone0001']);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered']).length, 0);
      // The numbers follow a refresh: bot-c has one task in running, queued and paused.
      findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-bot'])[0].props.onChange({ target: { value: 'bot-c' } });
      await v.rerender();
      assert.deepEqual(chips(), [
        ['all', true, 'All 3'],
        ['running', false, 'Running 1'],
        ['queued', false, 'Queued 1'],
        ['paused', false, 'Paused 1'],
        ['canceled', false, 'Canceled 0'],
        ['failed', false, 'Failed 0'],
        ['done', false, 'Done 0'],
      ]);
      v.hooks.runCleanups();
    });
  } finally {
    TICKETS.splice(0, TICKETS.length, ...saved);
  }
});

test('tasks: a Failed chip isolates failed tasks, and the buckets still partition everything (DB-45)', async () => {
  const extra = [ticketRow('tcancel01', 'bot-c', 'canceled', 'Shelved idea', { updatedAt: Date.now() - 15 * MIN })];
  TICKETS.push(...extra);
  try {
    await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
      const v = await openView('data-dsh-bots-tasks-entry');
      const chips = () => findAll(v.tree, (n) => n.props['data-dsh-bots-task-filter']).map((n) => [n.props['data-dsh-bots-task-filter'], collect(n).join(' ')]);
      const picked = () => findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered'] !== undefined)
        .flatMap((n) => findAll(n, (x) => x.props['data-dsh-bots-task']).map((x) => x.props['data-dsh-bots-task']))
        .sort();
      // The new chip sits between 取消 and 已完成, worded 失败 / Failed, with its own count.
      assert.deepEqual(chips(), [
        ['all', 'All 8'],
        ['running', 'Running 3'],
        ['queued', 'Queued 1'],
        ['paused', 'Paused 1'],
        ['canceled', 'Canceled 1'],
        ['failed', 'Failed 1'],
        ['done', 'Done 1'],
      ]);
      // The six real buckets add up to 全部 exactly: no task hidden or counted twice.
      const counts = chips().map(([, label]) => Number(label.split(' ').pop()));
      assert.equal(counts.slice(1).reduce((a, b) => a + b, 0), counts[0]);
      // 失败: only the failed task, and the view marks which chip is on.
      click(v.tree, 'data-dsh-bots-task-filter', 'failed');
      await v.rerender(1);
      assert.deepEqual(picked(), ['tfailed01']);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered'] === 'failed').length, 1);
      // 已完成: done only — failed is no longer filed there.
      click(v.tree, 'data-dsh-bots-task-filter', 'done');
      await v.rerender(1);
      assert.deepEqual(picked(), ['tdone0001']);
      // The settled buckets keep their own tasks and never leak a failed one.
      for (const [bucket, id] of [['canceled', 'tcancel01'], ['paused', 'tstopped1'], ['queued', 'tqueued01']]) {
        click(v.tree, 'data-dsh-bots-task-filter', bucket);
        await v.rerender(1);
        assert.deepEqual(picked(), [id], `${bucket} isolates ${id}`);
      }
      // 卡住 stays in 运行中 and never in the new 失败 bucket.
      click(v.tree, 'data-dsh-bots-task-filter', 'running');
      await v.rerender(1);
      assert.deepEqual(picked(), ['tquestion', 'tstalled1', 'tworking1']);
      // The failed bucket and the grouped views agree: a failed task left 已完成 but stays visible under 全部.
      click(v.tree, 'data-dsh-bots-task-filter', 'all');
      await v.rerender(1);
      assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-task'] === 'tfailed01').length, 'failed stays visible under 全部');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered']).length, 0, '全部 is the grouped view again');
      v.hooks.runCleanups();
    });
  } finally {
    TICKETS.splice(TICKETS.length - extra.length, extra.length);
  }
});

test('tasks: an unlisted stage falls into 运行中, so the buckets still cover every task once (DB-45)', async () => {
  const extra = [ticketRow('tbrandnew', 'bot-b', 'brandnew', 'A stage we have not seen', { updatedAt: Date.now() - 3 * MIN })];
  TICKETS.push(...extra);
  try {
    await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
      const v = await openView('data-dsh-bots-tasks-entry');
      const groups = {};
      for (const bucket of ['running', 'queued', 'paused', 'canceled', 'failed', 'done']) {
        click(v.tree, 'data-dsh-bots-task-filter', bucket);
        await v.rerender(1);
        groups[bucket] = findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered'] !== undefined)
          .flatMap((n) => findAll(n, (x) => x.props['data-dsh-bots-task']).map((x) => x.props['data-dsh-bots-task']));
      }
      assert.ok(groups.running.includes('tbrandnew'), 'an unlisted stage is still reachable, under 运行中');
      const flat = Object.values(groups).flat();
      assert.equal(new Set(flat).size, flat.length, 'no task shows up in two buckets');
      assert.equal(flat.length, 8, 'every task shows up in exactly one bucket');
      v.hooks.runCleanups();
    });
  } finally {
    TICKETS.splice(TICKETS.length - extra.length, extra.length);
  }
});

test('tasks: the running/queued/failed chips agree with the same per-stage split the rail badges use (DB-45)', async () => {
  // Issue #42/#47 define the two in-flight badges as running = working/question/stalled, queued = queued;
  // done/stopped/canceled/failed are settled and in neither. The filter chips must use that same split.
  // The rail badges themselves are built from the host's per-bot counts, not the task list, so verify the
  // shared stage sets here against the filter; a task of each stage lands in exactly one matching chip.
  const RUNNING_STAGES = ['working', 'question', 'stalled'];
  const QUEUED_STAGES = ['queued'];
  const SETTLED_STAGES = ['done', 'stopped', 'canceled', 'failed'];
  const rows = [
    ...RUNNING_STAGES.map((s) => ticketRow(`t-run-${s}`, 'bot-b', s, s)),
    ...QUEUED_STAGES.map((s) => ticketRow(`t-q-${s}`, 'bot-b', s, s)),
    ...SETTLED_STAGES.map((s) => ticketRow(`t-set-${s}`, 'bot-b', s, s)),
  ];
  const saved = TICKETS.slice();
  TICKETS.splice(0, TICKETS.length, ...rows);
  try {
    await withTaskState({ state: { attention: [] } }, async () => {
      const v = await openView('data-dsh-bots-tasks-entry');
      const ids = async (bucket) => {
        click(v.tree, 'data-dsh-bots-task-filter', bucket);
        await v.rerender(1);
        return findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-filtered'] !== undefined)
          .flatMap((n) => findAll(n, (x) => x.props['data-dsh-bots-task']).map((x) => x.props['data-dsh-bots-task']))
          .sort();
      };
      assert.deepEqual(await ids('running'), RUNNING_STAGES.map((s) => `t-run-${s}`).sort());
      assert.deepEqual(await ids('queued'), QUEUED_STAGES.map((s) => `t-q-${s}`).sort());
      assert.deepEqual(await ids('failed'), ['t-set-failed'], 'failed is its own chip, not lumped into done or running');
      assert.deepEqual(await ids('done'), ['t-set-done']);
      assert.deepEqual(await ids('paused'), ['t-set-stopped']);
      assert.deepEqual(await ids('canceled'), ['t-set-canceled']);
      v.hooks.runCleanups();
    });
  } finally {
    TICKETS.splice(0, TICKETS.length, ...saved);
  }
});

test('tasks: a task row can be canceled from the list, asking first and posting to its cancel route', async () => {
  await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
    const v = await openView('data-dsh-bots-tasks-entry');
    // An open task's row has a Cancel button; a settled one does not.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-cancel'] === 'tworking1').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-cancel'] === 'tdone0001').length, 0, 'a done task has no cancel button');
    // Pause sits beside Cancel on the same open row, and a settled row has neither.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-pause'] === 'tworking1').length, 1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-pause'] === 'tdone0001').length, 0, 'a done task cannot be paused');
    click(v.tree, 'data-dsh-bots-task-pause', 'tworking1');
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /Pause “Fix the login bug”\?/);
    assert.equal(v.posts.length, 0, 'nothing posted before confirming');
    confirmButton(v.tree).props.onClick();
    await v.rerender();
    assert.ok(v.posts.some((p) => p.path === '/__dsh_bots/tickets/tworking1/stop'), 'pause goes through the stop route');
    click(v.tree, 'data-dsh-bots-task-cancel', 'tworking1');
    await v.rerender(1);
    assert.match(collect(v.tree).join(' '), /Cancel “Fix the login bug”\?/);
    assert.equal(v.posts.length, 1, 'nothing more posted before confirming');
    // The dialog's dismiss button must not read "Cancel" as well: it says the task is kept.
    const dialogBtns = findAll(v.tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.includes('dshb-btn') && n.props.className.includes('dshb-btn-danger'));
    assert.equal(dialogBtns.length, 1, 'one danger button in the dialog');
    const footerTexts = findAll(v.tree, (n) => n.type === 'button' && n.props.className === 'dshb-btn').map((n) => collect(n).join('').trim());
    assert.ok(footerTexts.includes('Keep it'), 'the dismiss button says the task is kept');
    assert.ok(!footerTexts.includes('Cancel'), 'no plain "Cancel" beside the Cancel action');
    confirmButton(v.tree).props.onClick();
    await v.rerender();
    assert.ok(v.posts.some((p) => p.path === '/__dsh_bots/tickets/tworking1/cancel'));
    v.hooks.runCleanups();
  });
});

test('tasks: paused and failed task rows offer Cancel (but no Pause), warning it cannot come back on its own', async () => {
  await withTaskState({ state: { attention: ATTENTION }, ...TASK_COUNTS }, async () => {
    const v = await openView('data-dsh-bots-tasks-entry');
    // A paused row and a failed row both get a Cancel button; neither gets a Pause button.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-cancel'] === 'tstopped1').length, 1, 'paused task has a cancel button');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-pause'] === 'tstopped1').length, 0, 'paused task is not paused again');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-cancel'] === 'tfailed01').length, 1, 'failed task has a cancel button');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-pause'] === 'tfailed01').length, 0, 'failed task is not paused');
    // A done task still has neither (no regression).
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-cancel'] === 'tdone0001').length, 0, 'done task has no cancel button');
    // Cancelling a paused task: the second confirmation warns it is final, then posts to `cancel`.
    click(v.tree, 'data-dsh-bots-task-cancel', 'tstopped1');
    await v.rerender(1);
    const dialog = collect(v.tree).join(' ');
    assert.match(dialog, /Cancel “Old idea”\?/);
    assert.match(dialog, /won.t come back on its own|only you can retry it/i, 'the body says it cannot auto-recover');
    assert.equal(v.posts.length, 0, 'nothing posted before confirming');
    confirmButton(v.tree).props.onClick();
    await v.rerender();
    assert.ok(v.posts.some((p) => p.path === '/__dsh_bots/tickets/tstopped1/cancel'), 'paused cancel posts to the cancel route');
    v.hooks.runCleanups();
  });
});

test('tasks: a paused task page shows Continue beside Cancel; a failed page can be canceled; both ask first', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  // A paused task: Continue (retry) and Cancel side by side, Cancel after Continue in the DOM.
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tstopped1');
  await rerender();
  const acts = findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry'] === 'tstopped1' || n.props['data-dsh-bots-ticket-cancel'] === 'tstopped1');
  assert.equal(acts.length, 2, 'paused page shows both Continue and Cancel');
  assert.ok(acts[0].props['data-dsh-bots-ticket-retry'], 'Continue comes before Cancel');
  assert.ok(acts[1].props['data-dsh-bots-ticket-cancel'], 'Cancel is the second action');
  // Cancel a paused task from its page: the warning is final; it posts to `cancel`, not `stop`.
  click(tree, 'data-dsh-bots-ticket-cancel', 'tstopped1');
  await rerender(1);
  assert.match(collect(tree).join(' '), /won.t come back on its own|only you can retry it/i, 'page dialog warns it is final');
  assert.equal(posts.length, 0, 'nothing posted before confirming');
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tstopped1/cancel'), 'paused page cancel posts to cancel route');
  assert.ok(!posts.some((p) => p.path === '/__dsh_bots/tickets/tstopped1/stop'), 'not through the stop route');
  // Back to a failed task: it can be canceled from its page, and Retry is still there.
  click(tree, 'data-dsh-bots-tasks-back');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tfailed01');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-cancel'] === 'tfailed01').length, 1, 'failed page has a cancel button');
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry'] === 'tfailed01').length, 1, 'failed page still has Retry');
  click(tree, 'data-dsh-bots-ticket-cancel', 'tfailed01');
  await rerender(1);
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tfailed01/cancel'), 'failed page cancel posts to cancel route');
  hooks.runCleanups();
});

test('tasks: an already-canceled task page has no Cancel button (only Retry)', async () => {
  const saved = TICKETS.slice();
  const savedDetail = { ...TICKET_DETAIL };
  TICKETS.push(ticketRow('tcancel02', 'bot-b', 'canceled', 'Given up', { updatedAt: Date.now() - 15 * MIN }));
  TICKET_DETAIL.tcancel02 = { text: 'Given up.', reports: [], runs: [], ended: { at: Date.now() - 15 * MIN, by: 'user', outcome: 'canceled' } };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) { hooks.rewind(); tree = panel({}); await flush(); }
      hooks.rewind(); tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tcancel02');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-cancel'] === 'tcancel02').length, 0, 'a canceled task has no Cancel button');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry'] === 'tcancel02').length, 1, 'but Retry is still there');
    hooks.runCleanups();
  } finally {
    TICKETS.splice(0, TICKETS.length, ...saved);
    for (const k of Object.keys(TICKET_DETAIL)) if (!(k in savedDetail)) delete TICKET_DETAIL[k];
  }
});

test('tasks: the detail shows who, where from, the reports and usage; each action posts to its route', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tquestion');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
  let text = collect(tree).join(' ');
  assert.match(text, /Which logo do you prefer\?/);
  assert.match(text, /Needs your answer/);
  const fact = (name) => collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === name)[0]).join(' ');
  assert.match(fact('bot'), /Bob/);
  assert.match(fact('requester'), /Ada/);
  // The source row is gone (the person asked for it twice): the chat a task came in from is not shown here.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'from').length, 0, 'no source row');
  assert.doesNotMatch(collect(tree).join(' '), /Telegram · Kada/, 'nor its words');
  assert.match(text, /Draw two logo options/);
  // One time-ordered timeline, newest first: the person's additions ("note") sit between the reports.
  assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-report-item']).map((n) => n.props['data-dsh-bots-report-item']), ['question', 'note', 'note', 'progress']);
  assert.ok(findAll(tree, (n) => n.type === 'strong' && collect(n).join('') === 'Blue').length === 1);
  // Usage: the Host's totals, and the number of runs.
  const tile = (attr) => collect(findAll(tree, (n) => n.props['data-dsh-bots-tile'] === attr)[0]).join(' ');
  assert.match(tile('ticket-tokens'), /Tokens 16K/);
  assert.match(tile('ticket-cost'), /\$0\.030/);
  assert.match(tile('ticket-runs'), /Runs 2/);
  // The parent and the sub-task show as cards with their own titles.
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-parent'] === 'tworking1')[0]).join(' '), /Fix the login bug/);
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-children'] === 1)[0]).join(' '), /Translate the docs .*Queued/);
  // A question asks for an answer; no Retry for an open question.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'])[0].props.placeholder, 'Answer Bob…');
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry']).length, 0);

  // Open conversation: the task's own Harness session.
  click(tree, 'data-dsh-bots-ticket-open', 'tquestion');
  assert.deepEqual(seen.opened, ['ticket-tquestion']);

  // Pause and Cancel sit side by side on an open task; each asks first, and Pause posts to `stop`.
  click(tree, 'data-dsh-bots-ticket-pause', 'tquestion');
  await rerender(1);
  assert.match(collect(tree).join(' '), /Pause “Which logo do you prefer\?”\?/);
  assert.equal(posts.length, 0, 'nothing posted before confirming');
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tquestion/stop'), 'pause goes through the stop route');
  assert.match(collect(tree).join(' '), /Task paused\./);
  click(tree, 'data-dsh-bots-ticket-cancel', 'tquestion');
  await rerender(1);
  assert.match(collect(tree).join(' '), /Cancel “Which logo do you prefer\?”\?/);
  assert.equal(posts.length, 1, 'nothing more posted before confirming');
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tquestion/cancel'));
  assert.match(collect(tree).join(' '), /Task canceled\./);
  click(tree, 'data-dsh-bots-ticket-close', 'tquestion');
  await rerender(1);
  assert.match(collect(tree).join(' '), /Mark “Which logo do you prefer\?” done\?/);
  confirmButton(tree).props.onClick();
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tquestion/close'));

  // A message to the task: Enter sends it.
  const [box] = findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion');
  box.props.onChange({ target: { value: 'Blue, please' } });
  await rerender(1);
  let prevented = false;
  findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion')[0].props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => (prevented = true) });
  await rerender();
  assert.equal(prevented, true);
  assert.deepEqual(posts.find((p) => p.path === '/__dsh_bots/tickets/tquestion/message').body, { text: 'Blue, please' });
  // A file is referenced from the folder the task works in: the picker asks for the task's files.
  const gets = [];
  const plain = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('/__dsh_bots/files?')) return plain(url, init);
    gets.push(String(url));
    return { ok: true, json: async () => ({ ok: true, root: '/Users/me/opc', files: ['docs/plan.md'], truncated: false }) };
  };
  click(tree, 'data-dsh-bots-file-button', 'ticket');
  await rerender();
  assert.deepEqual(gets, ['/__dsh_bots/files?ticket=tquestion&q=']);
  click(tree, 'data-dsh-bots-file-option', 'docs/plan.md');
  await rerender(1);
  click(tree, 'data-dsh-bots-ticket-send', 'tquestion');
  await rerender();
  assert.deepEqual(posts.filter((p) => p.path === '/__dsh_bots/tickets/tquestion/message').at(-1).body, { text: '', files: ['docs/plan.md'] });
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-file-ref']).length, 0, 'sent: the composer is clear');
  globalThis.fetch = plain;

  // Back to the list, then a failed task: its error, and Retry without asking.
  click(tree, 'data-dsh-bots-tasks-back');
  await rerender();
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-tasks']).length === 1);
  click(tree, 'data-dsh-bots-task', 'tfailed01');
  await rerender();
  text = collect(tree).join(' ');
  assert.match(text, /Connection refused \(3 tries\)\./);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'from').length, 0, 'no 来源 label for a panel task');
  assert.doesNotMatch(text, /the user/);
  assert.match(text, /No model calls yet\./);
  assert.match(text, /No report yet\. Bob reports when it is done, stuck, or has a question\./);
  // A failed task that ended can still be canceled for good (DB-49), and retried explicitly.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-cancel'] === 'tfailed01').length, 1, 'a failed task can be canceled');
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-retry'] === 'tfailed01').length, 1, 'a failed task can be retried too');
  click(tree, 'data-dsh-bots-ticket-retry', 'tfailed01');
  await rerender();
  assert.ok(posts.some((p) => p.path === '/__dsh_bots/tickets/tfailed01/retry'));
  hooks.runCleanups();
});

test('tasks: the detail shows the project, the person\'s additions in the timeline, and a process that unfolds', async () => {
  const { exports, hooks } = await loadClient({ primitives: nativePrimitives() });
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tquestion');
  await rerender();
  // The project block: its name, real folder and checked-out branch.
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-ticket-project'] === 'OPC').length === 1, 'project block');
  const projectFact = (name) => collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === name)[0]).join(' ').trim();
  assert.match(projectFact('project-name'), /One-person company/);
  assert.match(projectFact('project-dir'), /\/Users\/me\/opc/);
  assert.match(projectFact('project-branch'), /main/);
  // The reports timeline is newest first; the person's additions appear as "note" entries, the one
  // that led to the question sitting just below it. The newest entry is first and marked latest.
  const items = findAll(tree, (n) => n.props['data-dsh-bots-report-item']);
  assert.deepEqual(items.map((n) => n.props['data-dsh-bots-report-item']), ['question', 'note', 'note', 'progress']);
  assert.equal(items[0].props['data-latest'], 'true');
  assert.match(collect(tree).join(' '), /Also make it square\./);
  assert.match(collect(tree).join(' '), /Blue, please/);
  // Neither the old "your message" block nor a separate "supplements" block is rendered.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-user-message']).length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-supplements']).length, 0);

  // A working task: its process is folded, then unfolds with the real steps, then folds again.
  click(tree, 'data-dsh-bots-tasks-back');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-process']).length, 0, 'folded at first');
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-report-item'] === 'note').length, 0, 'no note entries when the person added nothing');
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  const [box] = findAll(tree, (n) => n.props['data-dsh-bots-process'] === 'tworking1');
  assert.ok(box, 'the process unfolded');
  assert.deepEqual(findAll(box, (n) => n.props['data-dsh-bots-process-step']).map((n) => n.props['data-dsh-bots-process-step']), ['tool', 'result', 'assistant']);
  // Rendered with the native components: a DisclosureRow per tool/output step, the summary in its collapsed row.
  assert.ok(findAll(box, (n) => n.props['data-native-disclosure']).length >= 2, 'native DisclosureRow rows');
  assert.match(collect(box).join(' '), /npm test/);
  // Unfold the tool row: its arguments render through the native CodeBlock.
  const [toolRow] = findAll(box, (n) => n.props['data-dsh-bots-process-step'] === 'tool');
  toolRow.props.onToggle();
  await rerender();
  const [box2] = findAll(tree, (n) => n.props['data-dsh-bots-process'] === 'tworking1');
  assert.ok(findAll(box2, (n) => n.props['data-native-code']).length >= 1, 'native CodeBlock body');
  assert.match(collect(box2).join(' '), /command/);
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-process']).length, 0, 'folded again');
  hooks.runCleanups();
});

/** A Session Controller stand-in for the task page's embed: records the hold, and can refuse one. */
function fakeSessionController({ retainThrows = null } = {}) {
  const calls = [];
  const counts = new Map();
  /** sessionId → facet name → how many references retain it (DSH 0.3's retainInfo.retainedFacets). */
  const facets = new Map();
  return {
    calls,
    retain(sessionId, options) {
      calls.push({ kind: 'retain', sessionId, source: options?.source, facets: options?.facets });
      if (retainThrows) throw retainThrows;
      const by = counts.get(sessionId) ?? {};
      by[options.source] = (by[options.source] ?? 0) + 1;
      counts.set(sessionId, by);
      const held = facets.get(sessionId) ?? {};
      for (const [name, on] of Object.entries(options?.facets ?? {})) if (on === true) held[name] = (held[name] ?? 0) + 1;
      facets.set(sessionId, held);
      return {
        sessionId,
        release() {
          calls.push({ kind: 'release', sessionId });
          const own = counts.get(sessionId) ?? {};
          own[options.source] = Math.max(0, (own[options.source] ?? 0) - 1);
          if (own[options.source] === 0) delete own[options.source];
          counts.set(sessionId, own);
          const still = facets.get(sessionId) ?? {};
          for (const [name, on] of Object.entries(options?.facets ?? {})) {
            if (on !== true) continue;
            still[name] = Math.max(0, (still[name] ?? 0) - 1);
            if (still[name] === 0) delete still[name];
          }
          facets.set(sessionId, still);
        },
      };
    },
    retainInfo(sessionId) {
      return {
        getSnapshot() {
          const by = { ...(counts.get(sessionId) ?? {}) };
          const held = { ...(facets.get(sessionId) ?? {}) };
          return {
            referenceCount: Object.values(by).reduce((n, x) => n + x, 0),
            retainedBy: by,
            ...(Object.keys(held).length ? { retainedFacets: held } : {}),
          };
        },
      };
    },
  };
}

/**
 * The seats a host hands the panel when it declares a session-scope child slot: SessionProvider,
 * a renderSlot for it, and the embed body the outlet renders. Records what each one was given.
 */
function embedSeats(seen, { session = { blank: false, running: true } } = {}) {
  const calls = { slots: [], factory: [], providers: [] };
  const body = seen.slots.find((s) => s.options.name === 'bots.ticket.embed').component;
  const props = {
    SessionProvider: (p) => {
      calls.providers.push(p.session);
      return { type: 'fake-session-provider', props: { 'data-fake-provider': p.session?.sessionId }, children: [p.children].flat().filter(Boolean) };
    },
    renderSlot: (key) => {
      calls.slots.push(key);
      return {
        type: 'fake-slot',
        props: { 'data-fake-slot': key },
        children: [
          body({
            t: (k) => k,
            useSession: (sel) => sel(session),
            renderFactorySlot: (name, input, options) => {
              calls.factory.push({ name, input, options });
              return { type: 'fake-factory', props: { 'data-fake-factory': name }, children: [] };
            },
          }),
        ],
      };
    },
  };
  return { props, calls };
}

test('tasks: 展开过程 embeds the task\'s own conversation with the native composer when the host hands the panel its seats', async () => {
  const sessions = fakeSessionController();
  // The panel is the panel on screen (that is when an embedded view can exist at all).
  const shownPanelId = 'bots';
  const layout = { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: shownPanelId }) } };
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { sessions, layout } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const { props: seats, calls } = embedSeats(seen);
  let tree = await renderSettled(panel, seats, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel(seats);
      await flush();
    }
    hooks.rewind();
    tree = panel(seats);
    return tree;
  };
  // Nothing is retained before the view is opened.
  assert.deepEqual(sessions.calls, []);
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  // Folded at first: no embed, no step timeline either.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-embed']).length, 0);
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  const [embed] = findAll(tree, (n) => n.props['data-dsh-bots-embed'] === 'ticket-tworking1');
  assert.ok(embed, 'the conversation is embedded');
  // The hold is its own reference source, beside the views that already hold the Session, and it
  // retains the `conversation` facet: DSH 0.3 assembles the Session's rows only while that is held
  // (issue #155 — without it the native view showed an empty transcript and just 「深度求索中」).
  assert.deepEqual(sessions.calls, [{ kind: 'retain', sessionId: 'ticket-tworking1', source: 'botsTaskView', facets: { conversation: true } }]);
  // The host seat was used: the provider got the retained reference, and the slot it renders is ours.
  assert.equal(calls.providers.at(-1).sessionId, 'ticket-tworking1');
  assert.deepEqual([...new Set(calls.slots)], ['bots.ticket.embed']);
  // The body renders the host's Factory with exactly the input shape we rely on, and a fixed Chat view.
  const built = calls.factory.at(-1);
  assert.equal(built.name, 'conversation.content');
  assert.deepEqual(built.input, { variant: 'embedded', phase: 'active', hero: false });
  assert.equal(typeof built.options.slots.views, 'function');
  // The step timeline gave way to the live view (not shown beside it).
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-process']).length, 0);
  // No `conversation.composer` chain entry (#111): the embedded Conversation keeps the host's
  // native composer bar, so the line under its input (token speed, context, cache hit) renders too.
  assert.equal(seen.slots.find((s) => s.options.name === 'conversation.composer'), undefined);
  // Closing the view releases the hold.
  hooks.runCleanups();
  assert.deepEqual(sessions.calls.map((c) => c.kind), ['retain', 'release']);
});

test('tasks: 展开过程 can fill the current window and restore, keeping the conversation mounted (#144)', async () => {
  const sessions = fakeSessionController();
  const layout = { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: 'bots' }) } };
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { sessions, layout } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const { props: seats } = embedSeats(seen);
  let tree = await renderSettled(panel, seats, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel(seats);
      await flush();
    }
    hooks.rewind();
    tree = panel(seats);
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  // The fill entry only exists once the process is unfolded.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-process-fill']).length, 0, 'no fill entry while folded');
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  const fillBtn = () => findAll(tree, (n) => n.props['data-dsh-bots-process-fill'] === 'tworking1')[0];
  assert.ok(fillBtn(), 'the fill entry appears once unfolded');
  let [live] = findAll(tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tworking1');
  assert.equal(live.props['data-dsh-bots-live-fill'], undefined, 'not filled by default');
  assert.equal(fillBtn().props['aria-pressed'], false);
  // The embed is the normal, bounded one before filling.
  let [embed] = findAll(tree, (n) => n.props['data-dsh-bots-embed'] === 'ticket-tworking1');
  assert.equal(embed.props['data-fill'], undefined, 'the conversation is not filling yet');
  // Fill: the very same card becomes a full-window overlay and the conversation grows to fill it.
  fillBtn().props.onClick();
  await rerender();
  [live] = findAll(tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tworking1');
  assert.equal(live.props['data-dsh-bots-live-fill'], 'true', 'the card fills the window');
  assert.equal(live.props.style.position, 'fixed', 'it is pinned to the current window');
  assert.equal(live.props.style.inset, 0, 'it covers the whole window');
  [embed] = findAll(tree, (n) => n.props['data-dsh-bots-embed'] === 'ticket-tworking1');
  assert.equal(embed.props['data-fill'], 'true', 'the conversation fills the card');
  assert.equal(fillBtn().props['aria-pressed'], true);
  // Filling changed only the layout: the Session hold was kept, so the conversation never remounted
  // and keeps its scroll position (no second retain, no release).
  assert.deepEqual(sessions.calls, [{ kind: 'retain', sessionId: 'ticket-tworking1', source: 'botsTaskView', facets: { conversation: true } }], 'no remount while filling');
  // Exit: back to the pre-fill layout, the conversation still mounted.
  fillBtn().props.onClick();
  await rerender();
  [live] = findAll(tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tworking1');
  assert.equal(live.props['data-dsh-bots-live-fill'], undefined, 'restored to the unfolded layout');
  assert.equal(live.props.style.position, undefined, 'no longer pinned');
  [embed] = findAll(tree, (n) => n.props['data-dsh-bots-embed'] === 'ticket-tworking1');
  assert.equal(embed.props['data-fill'], undefined);
  assert.deepEqual(sessions.calls, [{ kind: 'retain', sessionId: 'ticket-tworking1', source: 'botsTaskView', facets: { conversation: true } }], 'still the one hold');
  // Folding the process after filling also drops the fill state, so nothing lingers fullscreen.
  fillBtn().props.onClick();
  await rerender();
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tworking1' && n.props['data-dsh-bots-live-fill']).length, 0, 'folding clears the fill');
  hooks.runCleanups();
  assert.deepEqual(sessions.calls.map((c) => c.kind), ['retain', 'release']);
});

test('tasks: 展开过程 holds the Session\'s conversation facet so the embedded view has rows (#155)', async () => {
  // DSH 0.3's ui-conversation follows a Session's feed only while some reference retains the
  // `conversation` facet; otherwise it publishes an empty transcript, which on screen is a huge
  // blank area under 「深度求索中」. The embed must therefore retain that facet, and give it back.
  const sessions = fakeSessionController();
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { sessions } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const { props: seats } = embedSeats(seen);
  let tree = await renderSettled(panel, seats, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel(seats);
      await flush();
    }
    hooks.rewind();
    tree = panel(seats);
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  const held = () => sessions.retainInfo('ticket-tworking1').getSnapshot().retainedFacets?.conversation ?? 0;
  assert.equal(held(), 1, 'the unfold retains the conversation facet');
  hooks.runCleanups();
  assert.equal(held(), 0, 'folding gives the facet back');
  assert.deepEqual(sessions.calls.map((c) => c.kind), ['retain', 'release']);
});

test('tasks: 展开过程 falls back to the step timeline when the host cannot retain the Session', async () => {
  const sessions = fakeSessionController({ retainThrows: new Error('Session Controller is disposed') });
  const { exports, hooks } = await loadClient({ primitives: nativePrimitives() });
  const { ctx, seen } = fakeContext({ services: { sessions } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const { props: seats } = embedSeats(seen);
  let tree = await renderSettled(panel, seats, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel(seats);
      await flush();
    }
    hooks.rewind();
    tree = panel(seats);
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  // No embed container this time; the timeline is back, says why, and carries the real steps.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-embed']).length, 0);
  const [note] = findAll(tree, (n) => n.props['data-dsh-bots-embed-fallback']);
  assert.equal(note.props['data-dsh-bots-embed-fallback'], 'retain-failed');
  const [box] = findAll(tree, (n) => n.props['data-dsh-bots-process'] === 'tworking1');
  assert.ok(box, 'the step timeline is shown');
  assert.deepEqual(findAll(box, (n) => n.props['data-dsh-bots-process-step']).map((n) => n.props['data-dsh-bots-process-step']), ['tool', 'result', 'assistant']);
  assert.match(collect(note).join(' '), /cannot embed the conversation/);
});

test('tasks: a host without the session seats keeps the step timeline (no embed, no retain)', async () => {
  const sessions = fakeSessionController();
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { sessions } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tworking1');
  await rerender();
  click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-embed']).length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-embed-fallback']).length, 0, 'no fallback note when the host simply has no seats');
  assert.ok(findAll(tree, (n) => n.props['data-dsh-bots-process'] === 'tworking1').length === 1);
  assert.deepEqual(sessions.calls, [], 'nothing is retained on such a host');
});

test('the embedded conversation shim: a blank Session reads as hero, an opening one as settling', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const body = seen.slots.find((s) => s.options.name === 'bots.ticket.embed').component;
  const run = (session) => {
    let input = null;
    body({
      t: (k) => k,
      useSession: (sel) => sel(session),
      renderFactorySlot: (name, args) => {
        input = args;
        return null;
      },
    });
    return input;
  };
  assert.deepEqual(run({ blank: false, running: true }), { variant: 'embedded', phase: 'active', hero: false });
  assert.deepEqual(run({ blank: true, openState: 'open' }), { variant: 'embedded', phase: 'hero', hero: true });
  assert.deepEqual(run({ blank: true, openState: 'loading' }), { variant: 'embedded', phase: 'settling', hero: false });
  // A host without the Factory renderer says so instead of rendering nothing.
  const missing = body({ t: (k) => k, useSession: (sel) => sel({ blank: false }) });
  assert.equal(missing.props['data-dsh-bots-embed-unavailable'], true);
});

test('#111: the embedded view no longer hides the composer — the native composer bar renders in it', () => {
  const start = source.indexOf('const CSS = `');
  const css = source.slice(start, source.indexOf('\n`,', start));
  // No rule hides a composer bar: the embedded Conversation shows Harness's own composer.
  const hiding = css.split('\n').filter((line) => /conversation\.composer|chain-overlay-fallback/.test(line) && /display\s*:\s*none/.test(line));
  assert.equal(hiding.length, 0);
  // And the old read-only stand-in is gone from the client source.
  assert.doesNotMatch(source, /data-dsh-bots-embed-readonly/);
  assert.doesNotMatch(source, /taskEmbedReadonly/);
});

test('tasks: a task without a Session offers no process entry (there is nothing to unfold)', async () => {
  const sessions = fakeSessionController();
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services: { sessions, layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: 'bots' }) } } } });
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const { props: seats } = embedSeats(seen);
  const original = TICKET_DETAIL.tworking1;
  TICKET_DETAIL.tworking1 = { ...original, sessionId: '' };
  try {
    let tree = await renderSettled(panel, seats, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel(seats);
        await flush();
      }
      hooks.rewind();
      tree = panel(seats);
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tworking1');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-live'] === 'tworking1').length, 1, 'the live block is still there');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-process-toggle']).length, 0, 'no toggle without a Session');
    assert.deepEqual(sessions.calls, []);
  } finally {
    TICKET_DETAIL.tworking1 = original;
  }
});

test('tasks: the project block shows the isolated worktree (path, branch, base, dirty, commits ahead)', async () => {
  const original = TICKET_DETAIL.tquestion.project;
  TICKET_DETAIL.tquestion.project = { ...original, worktree: { isolated: true, path: '/Users/me/opc/.worktrees/tquestion', branch: 'task/tquestion', base: { ref: 'main', sha: 'abc1234' }, dirty: true, ahead: 2 } };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    const projectFact = (name) => collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === name)[0]).join(' ').trim();
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-worktree'] === 'yes').length, 1, 'worktree block');
    // 工作目录 is the project's folder only; 工作树 is the task's worktree — two separate rows, not a
    // combined "Working tree:" line that repeats the folder when a project has no registered dir.
    assert.match(projectFact('project-dir'), /^Folder\s+\/Users\/me\/opc$/, 'workdir is the project folder only');
    const wtRow = findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'project-worktree');
    assert.equal(wtRow.length, 1, 'worktree is its own row');
    assert.match(collect(wtRow[0]).join(' '), /Worktree\s+\/Users\/me\/opc\/\.worktrees[\\/]tquestion/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-worktree-line'] === 'yes').length, 1, 'worktree path still has its test hook');
    // The branch is its own row under the worktree, and it names the branch, not a commit id.
    assert.match(projectFact('project-branch'), /^Branch\s+task\/tquestion$/);
    assert.doesNotMatch(projectFact('project-branch'), /[0-9a-f]{7,40}/, 'no commit id in the branch row');
    assert.match(projectFact('worktree-base'), /main @ abc1234/);
    assert.match(projectFact('worktree-dirty'), /Yes/);
    assert.match(projectFact('worktree-ahead'), /2/);
    hooks.runCleanups();
  } finally {
    TICKET_DETAIL.tquestion.project = original;
  }
});

test('tasks: the branch row shows the recorded branch name, not a sha from a detached HEAD', async () => {
  const original = TICKET_DETAIL.tquestion.project;
  // The worktree's live branch is a short commit id (detached HEAD), but the server also sends the
  // authoritative recorded branch name; that is what the row must show.
  TICKET_DETAIL.tquestion.project = { ...original, branch: '351ea1e', branchName: 'task/tquestion', worktree: { isolated: true, path: '/Users/me/opc/.worktrees/tquestion', branch: '351ea1e', base: { ref: 'main', sha: 'abc1234' }, dirty: false, ahead: 0 } };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    const branch = collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'project-branch')[0]).join(' ').trim();
    assert.match(branch, /^Branch\s+task\/tquestion$/, 'the recorded branch name is shown');
    assert.doesNotMatch(branch, /351ea1e/, 'no commit sha in the branch row');
    const base = collect(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'worktree-base')[0]).join(' ').trim();
    assert.match(base, /abc1234/, 'the sha stays in the base row');
    hooks.runCleanups();
  } finally {
    TICKET_DETAIL.tquestion.project = original;
  }
});

test('tasks: a project folder that is no git repository shows as not isolated, without worktree facts', async () => {
  const original = TICKET_DETAIL.tquestion.project;
  TICKET_DETAIL.tquestion.project = { ...original, worktree: { isolated: false, path: '/Users/me/opc', reason: 'not-a-git-repo' } };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-worktree'] === 'none').length, 1, 'not isolated');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-worktree-note'] === 'not-isolated').length, 1);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'worktree-base').length, 0, 'no base row');
    // No worktree line: a task that is not isolated shows only the folder, with the "not isolated" note.
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-worktree-line'] === 'yes').length, 0, 'no worktree line when not isolated');
    const dirFact = findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact'] === 'project-dir')[0];
    assert.match(collect(dirFact).join(' '), /\/Users\/me\/opc/);
    hooks.runCleanups();
  } finally {
    TICKET_DETAIL.tquestion.project = original;
  }
});

test('tasks: one information card holds who runs the task, the project and the requirement, in two columns', async () => {
  const original = TICKET_DETAIL.tquestion.need;
  const originalProject = TICKET_DETAIL.tquestion.project;
  TICKET_DETAIL.tquestion.need = { id: 'nworking1', title: 'Q3 competitor pricing table', ref: 'OPC-1' };
  TICKET_DETAIL.tquestion.project = { ...originalProject, worktree: { isolated: true, path: '/Users/me/opc/.worktrees/tquestion', branch: 'task/tquestion', base: { ref: 'main', sha: 'abc1234' }, dirty: false, ahead: 1 } };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    // One card only: the rows that used to stand on their own above it are inside it now.
    const cards = findAll(tree, (n) => n.props.className === 'dshb-card dshb-facts');
    assert.equal(cards.length, 1, 'one information card');
    const [card] = cards;
    const factsIn = findAll(card, (n) => n.props['data-dsh-bots-ticket-fact']).map((n) => n.props['data-dsh-bots-ticket-fact']);
    for (const name of ['bot', 'requester', 'updated', 'project-name', 'project-branch', 'project-dir', 'project-worktree', 'need']) {
      assert.ok(factsIn.includes(name), `${name} inside the card`);
    }
    // No task field is left outside it.
    const outside = findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact']).filter((n) => !findAll(card, (x) => x === n).length);
    assert.equal(outside.length, 0, 'nothing left outside the information card');
    // Field order: folder and worktree are separate rows, branch follows them, last update ends the card.
    const order = findAll(card, (n) => n.props['data-dsh-bots-ticket-fact']).map((n) => n.props['data-dsh-bots-ticket-fact']);
    assert.equal(order.at(-1), 'updated', 'last update is the last field');
    assert.ok(order.indexOf('project-dir') < order.indexOf('project-worktree'), 'the worktree is its own row after the folder');
    assert.ok(order.indexOf('project-worktree') < order.indexOf('project-branch'), 'the branch follows the worktree');
    assert.ok(order.indexOf('need') < order.indexOf('bot'), 'the requirement comes before the task fields');
    // The source row is not rendered (its data is still computed and its dictionary keys still exist).
    assert.equal(order.includes('from'), false, 'no source row rendered');
    assert.match(source, /const origin = v\.origin && typeof v\.origin === 'object'/);
    assert.match(source, /const fromValue = where/);
    assert.match(source, /taskFactFrom: 'From'/);
    assert.match(source, /taskFactFrom: '来源'/);
    assert.match(source, /fromPanel: 'The Bots panel'/);
    assert.match(source, /fromPanel: 'Bots 面板'/);
    // Two columns, the long values taking a whole row.
    assert.equal(card.props['data-dsh-bots-ticket-facts'], '2');
    const wide = findAll(card, (n) => n.props['data-wide'] === 'true').map((n) => n.props['data-dsh-bots-ticket-fact']).filter(Boolean);
    assert.deepEqual(wide.sort(), ['need', 'project-dir', 'project-worktree'], 'the folder, worktree and requirement span their rows');
    // The grid, and how it drops to one column when the panel is dragged narrow.
    assert.match(source, /\.dshb-facts\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(300px,1fr\)\)/);
    assert.match(source, /\.dshb-facts > \[data-wide=true\]\{grid-column:1\/-1\}/);
    // The requirement is still a link inside the card, and the folder keeps its tooltip for the whole path.
    const link = findAll(card, (n) => n.props['data-dsh-bots-ticket-need'] === 'nworking1')[0];
    assert.equal(collect(link).join(' ').trim(), 'OPC-1 Q3 competitor pricing table');
    const dirFact = findAll(card, (n) => n.props['data-dsh-bots-ticket-fact'] === 'project-dir')[0];
    const dirPath = findAll(dirFact, (n) => n.props.title === '/Users/me/opc')[0];
    assert.ok(dirPath, 'the whole folder path is the tooltip');
    assert.match(dirPath.props.className, /dshb-mono/);
    hooks.runCleanups();
  } finally {
    if (original === undefined) delete TICKET_DETAIL.tquestion.need;
    else TICKET_DETAIL.tquestion.need = original;
    TICKET_DETAIL.tquestion.project = originalProject;
  }
});

test('tasks: the project card shows the linked requirement (number + title) as a clickable row', async () => {
  const original = TICKET_DETAIL.tquestion.need;
  TICKET_DETAIL.tquestion.need = { id: 'nworking1', title: 'Q3 competitor pricing table', ref: 'OPC-1' };
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    // The requirement row lives in the same card as the project information (not its own block).
    const projectCard = findAll(tree, (n) => n.props['data-dsh-bots-ticket-project'] === 'OPC')[0];
    const needFact = findAll(projectCard, (n) => n.props['data-dsh-bots-ticket-fact'] === 'need');
    assert.equal(needFact.length, 1, 'requirement row inside the project card');
    assert.match(collect(needFact[0]).join(' '), /Requirement/);
    // Number and title are the link's own text, in one line: no hint words, no icon, no button shell.
    const link = findAll(tree, (n) => n.props['data-dsh-bots-ticket-need'] === 'nworking1')[0];
    assert.ok(link, 'the requirement is a link');
    assert.equal(link.type, 'button');
    assert.equal(collect(link).join(' ').trim(), 'OPC-1 Q3 competitor pricing table');
    // It reads as a link at rest: the underlined link class, nothing else in the row.
    assert.match(link.props.className, /dshb-link/);
    assert.match(link.props.className, /dshb-needlink/);
    // Underlined at rest, like a web link; the hover only makes the line thicker.
    assert.match(source, /\.dshb-needlink\{text-decoration:underline/);
    assert.match(source, /\.dshb-needlink:hover\{text-decoration-thickness:2px\}/);
    assert.equal(needFact[0].children.length, 2, 'a label and the link only');
    // The whole row jumps to the requirement's page.
    link.props.onClick();
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1').length, 1, 'opens the requirement page');
    hooks.runCleanups();
  } finally {
    if (original === undefined) delete TICKET_DETAIL.tquestion.need;
    else TICKET_DETAIL.tquestion.need = original;
  }
});

test('tasks: a task with no linked requirement says "No requirement" in the project card', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tquestion');
  await rerender();
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-need']).length, 0, 'no requirement link');
  const none = findAll(tree, (n) => n.props['data-dsh-bots-ticket-need-none'] === true);
  assert.equal(none.length, 1, 'the empty-state row');
  assert.match(collect(none[0]).join(' '), /No requirement/);
  // Still inside the one information card, on a whole row.
  const card = findAll(tree, (n) => n.props.className === 'dshb-card dshb-facts')[0];
  assert.ok(card, 'one information card');
  assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ticket-need-none'] === true).length, 1, 'the empty state is in the card');
  assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ticket-fact'] === 'need')[0].props['data-wide'], 'true', 'the row spans the card');
  hooks.runCleanups();
});

test('tasks: a task filed under no project still gets the one two-column card, with its fields and requirement', async () => {
  // tfailed01 is the fixture with no project: the card keeps the "no project" line and the task's own fields.
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', 'tfailed01');
  await rerender();
  const card = findAll(tree, (n) => n.props['data-dsh-bots-ticket-project'] === 'none')[0];
  assert.ok(card, 'the card says it has no project');
  assert.equal(card.props.className, 'dshb-card dshb-facts', 'the same two-column card');
  assert.equal(card.props['data-dsh-bots-ticket-facts'], '2');
  const facts = findAll(card, (n) => n.props['data-dsh-bots-ticket-fact']).map((n) => n.props['data-dsh-bots-ticket-fact']);
  for (const name of ['bot', 'requester', 'updated', 'need', 'project-dir']) assert.ok(facts.includes(name), `${name} in the card`);
  // 工作目录 shows "无项目" for a task with no project, on the whole row.
  assert.match(collect(findAll(card, (n) => n.props['data-dsh-bots-ticket-fact'] === 'project-dir')[0]).join(' '), /Workdir\s+No project|Folder\s+No project/);
  // The fields that need a project are absent rather than empty.
  for (const name of ['project-name', 'project-branch', 'project-worktree', 'worktree-base']) assert.equal(facts.includes(name), false, `no ${name}`);
  // Nothing outside the card either.
  const outside = findAll(tree, (n) => n.props['data-dsh-bots-ticket-fact']).filter((n) => !findAll(card, (x) => x === n).length);
  assert.equal(outside.length, 0, 'nothing left outside the card');
  // Same field order as the project card: last update ends it, and there is no source row.
  assert.deepEqual(facts, ['project-dir', 'need', 'bot', 'requester', 'updated']);
  assert.equal(facts.at(-1), 'updated', 'last update is the last field');
  assert.equal(facts.includes('from'), false, 'no source row');
  hooks.runCleanups();
});

test('tasks: a bot page lists its open tasks and links to all of them', async () => {
  await withTaskState(TASK_COUNTS, async () => {
    const v = await openTab('tasks', 'bot-b');
    const tab = findAll(v.tree, (n) => n.props['data-dsh-bots-tab'] === 'tasks')[0];
    assert.match(collect(tab).join(' '), /Tasks 2/);
    const [list] = findAll(v.tree, (n) => n.props['data-dsh-bots-bot-tasks'] === 'bot-b');
    const ids = findAll(list, (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']);
    assert.deepEqual(ids, ['tquestion', 'tworking1', 'tfailed01', 'tdone0001']);
    assert.match(collect(list).join(' '), /What Bob is working on/);
    findAll(v.tree, (n) => n.props['data-dsh-bots-bot-tasks-all'] === 'bot-b')[0].props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks-bot'])[0].props.value, 'bot-b');
    // A row opens its task.
    click(v.tree, 'data-dsh-bots-task', 'tworking1');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
    v.hooks.runCleanups();
  });
});

test('requests: the rail counts what waits for you; the board groups the person\'s requests and keeps dropped ones folded', async () => {
  await withTaskState({ state: { needs: { waiting: 1, todo: 1, working: 1, total: 4 } } }, async () => {
    const v = await openView('data-dsh-bots-needs-entry');
    const entry = findAll(v.tree, (n) => n.props['data-dsh-bots-needs-entry'])[0];
    // A one-line tile: its name and the red count; the words are its tooltip (0.16.1).
    assert.equal(entry.props.title, 'Requests · 1 waiting for you');
    assert.match(collect(entry).join(' '), /Requests .*1/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs-badge'] !== undefined)[0].props['data-dsh-bots-needs-badge'], 1);
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-needs']).length === 1, 'the board is shown');
    const groups = findAll(v.tree, (n) => n.props['data-dsh-bots-need-group']).map((n) => [n.props['data-dsh-bots-need-group'], findAll(n, (x) => x.props['data-dsh-bots-need']).map((x) => x.props['data-dsh-bots-need'])]);
    assert.deepEqual(groups, [
      ['todo', ['ntodo0001']],
      ['working', ['nworking1']],
      ['needs', ['nwaiting1']],
      ['done', ['ndone0001']],
      ['stopped', []],
    ]);
    const text = collect(v.tree).join(' ');
    assert.equal(collect(findAll(v.tree, (n) => n.props["data-dsh-bots-needs-week"])[0]).join(""), "This week: 4 requests · 1 done · 1 in progress · 1 waiting for you");
    const waiting = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nwaiting1')[0]).join(' ');
    assert.match(waiting, /A logo for the launch/);
    assert.match(waiting, /Waiting for you/);
    assert.match(waiting, /Telegram · Kada/);
    assert.match(waiting, /Blue or green\?/);
    const working = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0]).join(' ');
    assert.match(working, /1\/3 done/);
    assert.match(working, /^OPC-1 1\/3 done Q3 competitor pricing table/, 'a card leads with its reference');
    assert.match(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0], (n) => n.props['data-dsh-bots-need-bots'] === 2)[0].props.title, /^Bob、/);
    assert.match(working, /1 of its tasks did not get done/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-stalled'] !== undefined).length, 0, 'nothing stuck here');
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ndone0001')[0]).join(' '), /delivered 1 h ago/);
    // Dropped ones fold away until asked for.
    click(v.tree, 'data-dsh-bots-needs-stopped');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nstopped1').length, 1);
    // The tasks stay one click away.
    click(v.tree, 'data-dsh-bots-needs-tasks');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-tasks']).length, 1);
    v.hooks.runCleanups();
  });
});

test('requests: a card whose PR awaits your 通过审核 (待审核) waits in 等你处理, not 已完成 (issue #125)', async () => {
  const rows = [...NEEDS, { ...NEEDS[2], id: 'npending1', title: 'Ready for your review', pendingReview: true }];
  await withTaskState({ state: { needRows: rows } }, async () => {
    const v = await openView('data-dsh-bots-needs-entry');
    const groups = Object.fromEntries(
      findAll(v.tree, (n) => n.props['data-dsh-bots-need-group']).map((n) => [n.props['data-dsh-bots-need-group'], findAll(n, (x) => x.props['data-dsh-bots-need']).map((x) => x.props['data-dsh-bots-need'])]),
    );
    assert.ok(groups.needs.includes('npending1'), 'the 待审核 card is in 等你处理');
    assert.equal(groups.done.includes('npending1'), false, 'not in 已完成');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'needs')[0].props['data-count'], 2, 'the column counts it too');
    v.hooks.runCleanups();
  });
});

test('board: "Show progress" leaves the line with the latest report out of every card but those that wait for you, and this browser remembers it (#91)', async (t) => {
  const kept = withStorage(t);
  const word = (status, preview) => ({ latest: { status, at: Date.now() - MIN, botId: 'bot-b', ticket: 'tworking1', preview } });
  const card = (id, status, over) => ({ id, title: `Card ${id}`, status, done: 0, total: 1, bots: ['bot-b'], createdAt: Date.now() - 60 * MIN, updatedAt: Date.now() - MIN, ...over });
  const board = [
    card('nwork0001', 'working', { ...word('progress', 'Half way'), done: 1, total: 3, failed: 1, stalled: 1 }),
    card('nwait0001', 'waiting', word('question', 'Blue or green?')),
    card('nfail0001', 'failed', word('failed', 'No access to the site')),
    card('nread0001', 'done', { ...word('done', 'Plugin upgraded'), review: true, completion: 1 }),
    card('ndone0009', 'done', word('done', 'Report sent')),
    card('nstop0001', 'stopped', word('progress', 'Barely begun')),
  ];
  const answer = (url) => (url.pathname === '/__dsh_bots/needs' ? { items: url.searchParams.get('archived') ? board.filter((r) => r.status === 'done') : board, next_offset: null } : null);
  // The list is read again once this test answers for it.
  const open = async () => {
    const { v } = await openBoard(answer);
    click(v.tree, 'data-dsh-bots-board-period', 'month');
    await v.rerender();
    click(v.tree, 'data-dsh-bots-needs-stopped');
    await v.rerender(1);
    return v;
  };
  const lines = (v) => Object.fromEntries(findAll(v.tree, (n) => n.props['data-dsh-bots-need']).filter((n) => attrs(n, 'data-dsh-bots-need-latest').length).map((n) => [n.props['data-dsh-bots-need'], collect(findAll(n, (x) => x.props['data-dsh-bots-need-latest'])[0]).at(-1)]));
  const on = (v) => findAll(v.tree, (n) => n.props['data-dsh-bots-board-progress'])[0].props['aria-checked'];
  const asked = { nwait0001: 'Blue or green?', nfail0001: 'No access to the site' };
  let v = await open();
  assert.equal(on(v), true, 'shown until switched off');
  assert.deepEqual(lines(v), { ...asked, nwork0001: 'Half way', nread0001: 'Plugin upgraded', ndone0009: 'Report sent', nstop0001: 'Barely begun' });
  click(v.tree, 'data-dsh-bots-board-progress');
  await v.rerender(1);
  assert.equal(on(v), false);
  assert.deepEqual(lines(v), asked, 'the question and the reason stay');
  // How far it got and what went wrong in it are no part of that line.
  const [working] = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nwork0001');
  assert.match(collect(working).join(' '), /1\/3 done .*1 of its tasks did not get done .*1 of its tasks got stuck/);
  // Not a filter: Clear leaves it off, and so do the archive and the next visit.
  click(v.tree, 'data-dsh-bots-board-clear');
  await v.rerender();
  assert.equal(on(v), false);
  click(v.tree, 'data-dsh-bots-board-archived', 'off');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need']).length, 2);
  assert.deepEqual(lines(v), {});
  v.hooks.runCleanups();
  assert.equal(kept.get('dsh-bots:board-progress'), '0');
  v = await open();
  assert.equal(on(v), false);
  assert.deepEqual(lines(v), asked);
  click(v.tree, 'data-dsh-bots-board-progress');
  await v.rerender(1);
  assert.equal(kept.get('dsh-bots:board-progress'), '1');
  assert.equal(Object.keys(lines(v)).length, 6);
  v.hooks.runCleanups();
});

test('board: a browser that keeps nothing shows the progress, and still hides it while the page is open (#91)', async (t) => {
  withStorage(t, { broken: true });
  const v = await openView('data-dsh-bots-needs-entry');
  const latest = () => attrs(v.tree, 'data-dsh-bots-need-latest');
  assert.deepEqual(latest(), ['progress', 'question', 'done']);
  click(v.tree, 'data-dsh-bots-board-progress');
  await v.rerender(1);
  assert.deepEqual(latest(), ['question']);
  v.hooks.runCleanups();
});

test('board: only a card to review has Mark read; it marks the result it shows without opening the card, which moves to Done (#91)', async () => {
  const card = (id, over) => ({ ...needView('ndone0001'), id, title: `Card ${id}`, review: true, completion: 2, ...over });
  let board = [card('nread0001', { ref: 'OPC-7' }), card('nread0002'), card('nseen0001', { review: undefined, completion: undefined }), needView('nwaiting1'), needView('nworking1')];
  const { v, gets } = await openBoard((url) => (url.pathname === '/__dsh_bots/needs' ? { items: board, next_offset: null } : null));
  // The host's answer to `viewed`, held until the test lets it go.
  const base = globalThis.fetch;
  let reply;
  globalThis.fetch = (url, init) => {
    if (!String(url).endsWith('/viewed')) return base(url, init);
    v.posts.push({ path: String(url), body: JSON.parse(init.body) });
    return new Promise((resolve) => (reply = (r) => resolve(typeof r === 'number' ? { ok: false, status: r } : { ok: true, json: async () => r })));
  };
  const group = (id) => attrs(findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === id), 'data-dsh-bots-need');
  const button = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-mark-read'] === id)[0];
  const text = () => collect(v.tree).join(' ');
  const answered = async (r) => {
    const from = gets.length;
    reply(r);
    await v.rerender();
    return gets.slice(from).map((u) => new URL(u, 'http://x').pathname);
  };
  click(v.tree, 'data-dsh-bots-board-period', 'month');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-mark-read'), ['nread0001', 'nread0002'], 'only on the results to review');
  assert.equal(button('nread0001').props.title, 'Mark OPC-7 · Card nread0001 as read');
  assert.deepEqual(collect(button('nread0001')), ['Mark read']);
  // Neither the click nor a key on the button reaches the card, which would open.
  const [slot] = findAll(v.tree, (n) => typeof n.props.onKeyDown === 'function' && !n.props['data-dsh-bots-need'] && n.children[0] === button('nread0001'));
  let stopped = 0;
  const event = { key: 'Enter', stopPropagation: () => (stopped += 1) };
  slot.props.onKeyDown(event);
  slot.props.onClick(event);
  button('nread0001').props.onClick(event);
  assert.equal(stopped, 3);
  await v.rerender(1);
  assert.deepEqual(v.posts, [{ path: '/__dsh_bots/needs/nread0001/viewed', body: { completion: 2 } }]);
  assert.equal(button('nread0001').props.disabled, true, 'one request at a time');
  assert.ok(!button('nread0002').props.disabled);
  // Read: the list and the counts in the sidebar are asked for again, and the card is under Done.
  board = board.map((r) => (r.id === 'nread0001' ? { ...r, review: undefined, completion: undefined } : r));
  const asked = await answered({ ok: true, review: false });
  assert.ok(asked.includes('/__dsh_bots/needs') && asked.includes('/__dsh_bots/state'), asked.join(', '));
  assert.match(text(), /Marked as read\./);
  assert.deepEqual([group('review'), group('done').includes('nread0001')], [['nread0002'], true]);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] !== undefined).length, 0, 'the card is not opened');
  v.hooks.runCleanups();
});

test('board: Mark read on a result that is no longer the latest leaves the card to review, and a failure says why (#91)', async () => {
  let row = { ...needView('ndone0001'), review: true, completion: 2 };
  const { v, gets } = await openBoard((url) => (url.pathname === '/__dsh_bots/needs' ? { items: [row], next_offset: null } : null));
  const base = globalThis.fetch;
  let answer;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/viewed')) return base(url, init);
    v.posts.push({ path: String(url), body: JSON.parse(init.body) });
    return answer();
  };
  click(v.tree, 'data-dsh-bots-board-period', 'month');
  await v.rerender();
  const button = () => findAll(v.tree, (n) => n.props['data-dsh-bots-mark-read'] === 'ndone0001')[0];
  const press = async () => {
    const from = gets.length;
    button().props.onClick({ stopPropagation() {} });
    await v.rerender();
    return gets.slice(from).filter((u) => u.startsWith('/__dsh_bots/needs?')).length;
  };
  // Refused: why, and the button is there to try again.
  answer = () => ({ ok: false, status: 500 });
  await press();
  assert.match(collect(v.tree).join(' '), /HTTP 500/);
  assert.ok(!button().props.disabled);
  // It was done again since the list was read: no word of success, and the new result is there to mark.
  answer = () => {
    row = { ...row, completion: 3 };
    return { ok: true, json: async () => ({ ok: true, review: true }) };
  };
  assert.ok((await press()) > 0, 'the list is read again');
  assert.doesNotMatch(collect(v.tree).join(' '), /Marked as read\./);
  assert.equal(button().props['data-completion'], 3);
  assert.ok(!button().props.disabled);
  answer = () => {
    row = { ...row, review: undefined, completion: undefined };
    return { ok: true, json: async () => ({ ok: true, review: false }) };
  };
  await press();
  assert.deepEqual(v.posts.map((p) => p.body), [{ completion: 2 }, { completion: 2 }, { completion: 3 }]);
  assert.match(collect(v.tree).join(' '), /Marked as read\./);
  assert.equal(button(), undefined);
  v.hooks.runCleanups();
});

test('the words of the board\'s progress switch: English and Chinese, in the client and in locale/ (#91)', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const files = Object.fromEntries(['en', 'zh'].map((l) => [l, JSON.parse(readFileSync(join(root, 'locale', `${l}.json`), 'utf8'))]));
  for (const k of ['boardProgress', 'boardProgressHint']) {
    assert.ok(en[k] && zh[k] && en[k] !== zh[k], k);
    assert.equal(files.en[k], en[k], `locale/en.json ${k}`);
    assert.equal(files.zh[k], zh[k], `locale/zh.json ${k}`);
  }
});


test('projects view: a 待审核 card is counted and listed under 等你处理 in the need list status filter (issue #125)', async () => {
  const rows = [{ ...NEEDS[1], pendingReview: true }, NEEDS[2]];
  await withTaskState({ state: { needRows: rows } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const count = (id) => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-project-need-status'] === id)[0], (n) => n.props['data-dsh-bots-project-need-status-count'] !== undefined)[0].props['data-dsh-bots-project-need-status-count'];
    assert.equal(count('needs'), 1, 'the 等你处理 chip counts the 待审核 card');
    assert.equal(count('done'), 0, 'and 已完成 does not');
    click(v.tree, 'data-dsh-bots-project-need-status', 'needs');
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-project-need']).map((n) => n.props['data-dsh-bots-project-need']), ['nworking1']);
    v.hooks.runCleanups();
  });
});

test('requests: one request shows your words, the question waiting for you, what was delivered and its tasks; rename and drop post to their routes', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', 'nwaiting1');
  await v.rerender();
  const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1')[0];
  assert.ok(detail());
  const text = collect(detail()).join(' ');
  assert.match(text, /A logo for the launch/);
  assert.match(text, /Titled with your own words/);
  assert.match(text, /What you said .*Make us a logo .*Something calm, please/);
  assert.match(text, /Bob asks:/);
  assert.match(text, /Nothing delivered yet\./);
  // Tasks behind it open in a floating popover anchored to the header.
  assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'nwaiting1').length, 0);
  click(v.tree, 'data-dsh-bots-need-tasks-toggle', 'nwaiting1');
  await v.rerender(1);
  const tasksPop = findAll(detail(), (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'nwaiting1')[0];
  assert.ok(tasksPop);
  assert.match(collect(tasksPop).join(' '), /The tasks behind it \(1\)/);
  assert.equal(findAll(tasksPop, (n) => n.props['data-dsh-bots-task'] === 'tquestion').length, 1);
  click(v.tree, 'data-dsh-bots-need-tasks-close', 'nwaiting1');
  await v.rerender(1);
  assert.equal(findAll(detail(), (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'nwaiting1').length, 0);
  // Rename: an input, then the route.
  click(v.tree, 'data-dsh-bots-need-rename', 'nwaiting1');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-title-input'])[0].props.onChange({ target: { value: 'Launch logo, calm colours' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-title-save');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/nwaiting1/rename')).body, { title: 'Launch logo, calm colours' });
  // Drop: confirmed first.
  click(v.tree, 'data-dsh-bots-need-drop', 'nwaiting1');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Drop “A logo for the launch”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nwaiting1/drop')));
  // Answer: to the task that asks, in the Tasks view.
  click(v.tree, 'data-dsh-bots-need-answer', 'tquestion');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
  v.hooks.runCleanups();
  // A delivered one shows the result.
  const w = await openView('data-dsh-bots-needs-entry');
  click(w.tree, 'data-dsh-bots-need', 'ndone0001');
  await w.rerender();
  assert.match(collect(w.tree).join(' '), /What was delivered .*Bob/);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-results'] === 1).length, 1);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-drop'] !== undefined).length, 0, 'nothing to drop once delivered');
  w.hooks.runCleanups();
});

/** A `localStorage` for one test; `broken` throws on every use, as a browser that blocks it does. */
function withStorage(t, { broken = false } = {}) {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const kept = new Map();
  const use = (fn) => (...args) => {
    if (broken) throw new Error('blocked');
    return fn(...args);
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: use((k) => kept.get(k) ?? null), setItem: use((k, v) => void kept.set(k, String(v))), removeItem: use((k) => void kept.delete(k)) } });
  t.after(() => (old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage));
  return kept;
}

/** The request `nworking1` with two tasks of its own and sub-tasks two levels down, one of them with a parent that is gone. */
function withSubtasks(t, subtasks = [
  { ...TICKETS[4], parentId: 'tworking1' },
  { ...TICKETS[0], parentId: 'tgone0001' },
  { ...TICKETS[2], parentId: 'tqueued01' },
]) {
  const old = NEED_DETAIL.nworking1;
  NEED_DETAIL.nworking1 = { tickets: [TICKETS[3], TICKETS[5]], ...(subtasks ? { subtasks } : {}) };
  t.after(() => (old ? (NEED_DETAIL.nworking1 = old) : delete NEED_DETAIL.nworking1));
}
async function openNeedTasks(id) {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', id);
  await v.rerender();
  click(v.tree, 'data-dsh-bots-need-tasks-toggle', id);
  await v.rerender(1);
  // Not measured, as on a narrow page: the card floating over it.
  return { v, card: () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-popover'] === id)[0] };
}

test('requests: the list of tasks shows every sub-task after the task that handed it on, named with it (#80)', async (t) => {
  withStorage(t);
  withSubtasks(t);
  const { v, card } = await openNeedTasks('nworking1');
  assert.match(collect(card()).join(' '), /The tasks behind it \(5\)/);
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-toggle'] === 'nworking1')[0]).join(' '), /Tasks 5/);
  const rows = findAll(card(), (n) => n.props['data-dsh-bots-task']);
  assert.deepEqual(rows.map((n) => n.props['data-dsh-bots-task']), ['tworking1', 'tqueued01', 'tstalled1', 'tdone0001', 'tfailed01']);
  assert.deepEqual(
    rows.map((n) => findAll(n, (x) => x.props['data-dsh-bots-task-parent']).map((x) => collect(x).join(''))[0]),
    [undefined, 'Sub-task of “Fix the login bug”', 'Sub-task of “Translate the docs”', undefined, undefined],
  );
  click(v.tree, 'data-dsh-bots-task', 'tstalled1');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tstalled1').length, 1);
  v.hooks.runCleanups();
});

test('requests: the tasks also show as a tree of who handed what to whom, remembered in this browser; a node opens its task (#80)', async (t) => {
  const kept = withStorage(t);
  withSubtasks(t);
  let { v, card } = await openNeedTasks('nworking1');
  const active = () => findAll(card(), (n) => n.props['data-dsh-bots-tasks-view'] && n.props['aria-checked']).map((n) => n.props['data-dsh-bots-tasks-view']);
  assert.deepEqual(active(), ['list']);
  click(v.tree, 'data-dsh-bots-tasks-view', 'tree');
  await v.rerender(1);
  assert.deepEqual(active(), ['tree']);
  assert.equal(kept.get('dsh-bots:need-tasks-view'), 'tree');
  assert.equal(findAll(card(), (n) => n.props['data-dsh-bots-task']).length, 0, 'the tree in place of the list');
  // The request on top, each sub-task inside the task that handed it on, one whose parent is gone beside the request's own.
  const [tree] = findAll(card(), (n) => n.props['data-dsh-bots-task-tree'] === 'nworking1');
  assert.match(collect(tree).join(' '), /^OPC-1 · Q3 competitor pricing table .*Lines show who handed work to whom, not the order it runs in\.$/);
  const branch = (ul) => ul.children.map((li) => [li.children[0].props['data-dsh-bots-task-node'], ...li.children.slice(1).map(branch)]);
  assert.deepEqual(branch(tree.children.find((n) => n.type === 'ul')), [['tworking1', [['tqueued01', [['tstalled1']]]]], ['tdone0001'], ['tfailed01']]);
  const node = findAll(tree, (n) => n.props['data-dsh-bots-task-node'] === 'tqueued01')[0];
  assert.match(collect(node).join(' '), /Translate the docs .*Queued/);
  // From the card floating over a narrow page, opening a task leaves for its page.
  node.props.onClick();
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tqueued01').length, 1);
  v.hooks.runCleanups();
  // The next request opens as it was left; the list is one click away again.
  ({ v, card } = await openNeedTasks('nwaiting1'));
  assert.deepEqual(active(), ['tree']);
  assert.equal(findAll(card(), (n) => n.props['data-dsh-bots-task-node']).length, 1, 'without sub-tasks: the request and its task');
  click(v.tree, 'data-dsh-bots-tasks-view', 'list');
  await v.rerender(1);
  assert.equal(kept.get('dsh-bots:need-tasks-view'), 'list');
  assert.equal(findAll(card(), (n) => n.props['data-dsh-bots-task'] === 'tquestion').length, 1);
  v.hooks.runCleanups();
});

test('requests: a Host that sends no sub-tasks, a browser that keeps nothing and a request without tasks all still show their tasks (#80)', async (t) => {
  withStorage(t, { broken: true });
  withSubtasks(t, null);
  const { v, card } = await openNeedTasks('nworking1');
  assert.deepEqual(findAll(card(), (n) => n.props['data-dsh-bots-task']).map((n) => n.props['data-dsh-bots-task']), ['tworking1', 'tdone0001'], 'the list');
  click(v.tree, 'data-dsh-bots-tasks-view', 'tree');
  await v.rerender(1);
  assert.equal(findAll(card(), (n) => n.props['data-dsh-bots-task-node']).length, 2, 'the tree, for as long as the page is open');
  v.hooks.runCleanups();
  const none = await openNeedTasks('ntodo0001');
  assert.ok(none.card());
  assert.equal(findAll(none.card(), (n) => n.props['data-dsh-bots-tasks-view']).length, 0, 'nothing to show either way');
  none.v.hooks.runCleanups();
});

test('the words of a request\'s list and tree of tasks: English and Chinese, in the client and in locale/ (#80)', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const files = Object.fromEntries(['en', 'zh'].map((l) => [l, JSON.parse(readFileSync(join(root, 'locale', `${l}.json`), 'utf8'))]));
  for (const k of ['tasksView', 'tasksView_list', 'tasksView_tree', 'tasksTreeHint', 'subtaskOf']) {
    assert.ok(en[k] && zh[k] && en[k] !== zh[k], k);
    assert.equal(files.en[k], en[k], `locale/en.json ${k}`);
    assert.equal(files.zh[k], zh[k], `locale/zh.json ${k}`);
  }
});

test('requests: everything said about a request shows beside its page, oldest first; a message about it goes to its route; its tasks open their own conversations', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', 'nwaiting1');
  await v.rerender();
  // A task row inside the floating tasks popover opens the task's own conversation, and the page stays.
  click(v.tree, 'data-dsh-bots-need-tasks-toggle', 'nwaiting1');
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-task-open', 'tquestion');
  assert.deepEqual(v.seen.opened, ['ticket-tquestion']);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1').length, 1);
  click(v.tree, 'data-dsh-bots-need-tasks-close', 'nwaiting1');
  await v.rerender(1);
  // The history: opened from the header, beside the page.
  const pane = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-history'] === 'nwaiting1')[0];
  assert.equal(pane(), undefined, 'closed at first');
  const gets = [];
  const base = globalThis.fetch;
  globalThis.fetch = (url, init) => (init?.method !== 'POST' && gets.push(String(url)), base(url, init));
  click(v.tree, 'data-dsh-bots-need-history-toggle', 'nwaiting1');
  await v.rerender();
  assert.ok(gets.includes('/__dsh_bots/needs/nwaiting1/history'), gets.join(', '));
  assert.deepEqual(findAll(pane(), (n) => n.props['data-dsh-bots-need-history-item']).map((n) => n.props['data-dsh-bots-need-history-item']), ['ask', 'task', 'ask', 'report', 'report']);
  const text = collect(pane()).join(' ');
  assert.match(text, /^History A logo for the launch/);
  assert.match(text, /Telegram · Kada .*Make us a logo .*Bob took on “Which logo do you prefer\?” .*Something calm, please .*Bob Progress .*Drafted two options\. .*Bob Question/);
  assert.ok(findAll(pane(), (n) => n.type === 'strong' && collect(n).join('') === 'Blue').length === 1, 'reports read as Markdown');
  // A message about it: posted to the card's route; the toast says where it went, and the history loads again.
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-composer'] === 'nwaiting1')[0];
  assert.equal(box().props.placeholder, 'Add to this request…');
  assert.equal(box().props['aria-label'], 'Message about this request');
  assert.match(collect(v.tree).join(' '), /While one task works on it, it goes straight to that task; otherwise Ada takes it\. Either way it shows in Ada’s chat/);
  box().props.onChange({ target: { value: 'Make it round' } });
  await v.rerender(1);
  const before = gets.filter((u) => u.endsWith('/history')).length;
  click(v.tree, 'data-dsh-bots-need-send', 'nwaiting1');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path === '/__dsh_bots/needs/nwaiting1/message').body, { text: 'Make it round' });
  assert.match(collect(v.tree).join(' '), /Sent to Bob’s task\./);
  assert.equal(box().props.value, '', 'sent: the composer is clear');
  assert.ok(gets.filter((u) => u.endsWith('/history')).length > before, 'the history loads again');
  // A task's line in it opens that task; closed, it leaves the page as it was.
  click(v.tree, 'data-dsh-bots-need-history-close', 'nwaiting1');
  await v.rerender(1);
  assert.equal(pane(), undefined);
  click(v.tree, 'data-dsh-bots-need-history-toggle', 'nwaiting1');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-need-history-task', 'tquestion');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
  globalThis.fetch = base;
  v.hooks.runCleanups();
  // With no task at work it goes to the dispatcher; a card in To do takes no message until it starts.
  const w = await openView('data-dsh-bots-needs-entry');
  click(w.tree, 'data-dsh-bots-need', 'ndone0001');
  await w.rerender();
  findAll(w.tree, (n) => n.props['data-dsh-bots-need-composer'] === 'ndone0001')[0].props.onChange({ target: { value: 'And last week?' } });
  await w.rerender(1);
  click(w.tree, 'data-dsh-bots-need-send', 'ndone0001');
  await w.rerender();
  assert.match(collect(w.tree).join(' '), /Sent to Ada\./);
  click(w.tree, 'data-dsh-bots-needs-back');
  await w.rerender();
  click(w.tree, 'data-dsh-bots-need', 'ntodo0001');
  await w.rerender();
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-composer'] !== undefined).length, 0);
  assert.equal(collect(findAll(w.tree, (n) => n.props['data-dsh-bots-need-message-todo'] === 'ntodo0001')[0]).join(''), 'This card is in To do: start it, then add to it here.');
  w.hooks.runCleanups();
});

test('tasks: the timeline reads newest first, the newest report reads in full and older ones fold; related tasks open their own conversations; a card\'s task keeps the message in the dispatcher\'s chat', async () => {
  const saved = TICKET_DETAIL.tquestion;
  const lines = (word) => Array.from({ length: 20 }, (_, i) => `${word} ${i + 1}`).join('\n');
  TICKET_DETAIL.tquestion = {
    ...saved,
    need: { id: 'nwaiting1', title: 'A logo for the launch' },
    supplements: [],
    reports: [
      { at: Date.now() - 30 * MIN, status: 'progress', text: lines('Older step') },
      { at: Date.now() - 2 * MIN, status: 'question', text: lines('Latest line') },
    ],
  };
  try {
    const v = await openView('data-dsh-bots-tasks-entry');
    click(v.tree, 'data-dsh-bots-task', 'tquestion');
    await v.rerender();
    const items = findAll(v.tree, (n) => n.props['data-dsh-bots-report-item']);
    assert.deepEqual(items.map((n) => [n.props['data-dsh-bots-report-item'], n.props['data-latest']]), [['question', 'true'], ['progress', undefined]]);
    const folded = (n) => findAll(n, (x) => x.props['data-dsh-bots-folded'] === 'true').length;
    assert.equal(folded(items[0]), 0, 'the newest reads in full');
    assert.match(collect(items[0]).join(' '), /Latest line 20 Show less/);
    assert.equal(folded(items[1]), 1, 'an older one folds');
    assert.match(collect(items[1]).join(' '), /Show more/);
    // The parent and the sub-task: each opens its own conversation from beside its card.
    click(v.tree, 'data-dsh-bots-task-open', 'tworking1');
    click(v.tree, 'data-dsh-bots-task-open', 'tqueued01');
    assert.deepEqual(v.seen.opened, ['ticket-tworking1', 'ticket-tqueued01']);
    assert.match(collect(v.tree).join(' '), /Bob reads it in the task’s own conversation; it is also kept in the Product Manager’s chat · Enter to send/);
    v.hooks.runCleanups();
  } finally {
    TICKET_DETAIL.tquestion = saved;
  }
});

/** The board, with every GET kept: `asked()` is the query of the last list of cards the host was asked for. */
async function openBoard(answer = () => null) {
  const v = await openView('data-dsh-bots-needs-entry');
  const base = globalThis.fetch;
  const gets = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method !== 'POST') {
      gets.push(String(url));
      const mine = answer(new URL(String(url), 'http://x'));
      if (mine) return { ok: true, json: async () => mine };
    }
    return base(url, init);
  };
  const asked = () => Object.fromEntries(new URL(gets.filter((u) => u.startsWith('/__dsh_bots/needs?')).at(-1), 'http://x').searchParams);
  return { v, gets, asked };
}

test('board filters: a period is whole days of your calendar, days picked by hand count the last one whole, words wait for the input method; Clear puts the board back', async () => {
  const day = (y, m, d) => String(new Date(y, m - 1, d).getTime());
  const realNow = Date.now;
  const { v, asked } = await openBoard();
  const period = async (id) => {
    click(v.tree, 'data-dsh-bots-board-period', id);
    await v.rerender();
    return asked();
  };
  try {
    // Sunday 1 November 2026, in the afternoon: the week began on Monday 26 October, and the month today.
    Date.now = () => new Date(2026, 10, 1, 15, 30).getTime();
    assert.deepEqual(await period('today'), { limit: '300', from: day(2026, 11, 1), to: day(2026, 11, 2) });
    assert.deepEqual(await period('week'), { limit: '300', from: day(2026, 10, 26), to: day(2026, 11, 2) });
    assert.deepEqual(await period('month'), { limit: '300', from: day(2026, 11, 1), to: day(2026, 12, 1) });
    assert.deepEqual(await period('lastMonth'), { limit: '300', from: day(2026, 10, 1), to: day(2026, 11, 1) });
    // In January, last month is December of the year before.
    Date.now = () => new Date(2027, 0, 15, 9).getTime();
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300', from: day(2026, 12, 1), to: day(2027, 1, 1) });
    // Narrowed: how many cards that leaves, in place of the week's summary.
    assert.equal(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-board-matches'] !== undefined)[0]).join(''), 'Matching cards: 5');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs-week'] !== undefined).length, 0);
    // Days picked by hand: nothing is narrowed until one is picked; the last day counts whole.
    const date = (key) => findAll(v.tree, (n) => n.props['data-dsh-bots-board-date'] === key)[0];
    assert.equal(date('from'), undefined);
    assert.deepEqual(await period('custom'), { limit: '300' });
    date('from').props.onChange({ target: { value: '2026-11-01' } });
    date('to').props.onChange({ target: { value: '2026-11-26' } });
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300', from: day(2026, 11, 1), to: day(2026, 11, 27) });
    // The wrong way round is the same days; one end may stay open.
    date('from').props.onChange({ target: { value: '2026-11-26' } });
    date('to').props.onChange({ target: { value: '2026-11-01' } });
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300', from: day(2026, 11, 1), to: day(2026, 11, 27) });
    date('from').props.onChange({ target: { value: '' } });
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300', to: day(2026, 11, 2) });
    // Words go to the host with the days; text an input method has not finished is not searched for.
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0];
    box().props.onChange({ target: { value: ' 报价 ' } });
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300', to: day(2026, 11, 2), q: '报价' });
    box().props.onChange({ target: { value: 'baobiao' }, nativeEvent: { isComposing: true } });
    await v.rerender();
    assert.deepEqual([box().props.value, asked().q], ['baobiao', '报价']);
    box().props.onCompositionEnd({ target: { value: '报表' } });
    await v.rerender();
    assert.equal(asked().q, '报表');
    // A project chip picks among what came back; Clear drops the project, the days and the words.
    click(v.tree, 'data-dsh-bots-board-filter', 'pjopc00001');
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board-matches'] !== undefined)[0].props['data-dsh-bots-board-matches'], 2);
    Date.now = realNow;
    click(v.tree, 'data-dsh-bots-board-clear');
    await v.rerender();
    assert.deepEqual(asked(), { limit: '300' });
    assert.equal(box().props.value, '');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board-clear']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board-filter'] === 'all')[0].props['data-active'], true);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-needs-week'] !== undefined).length, 1);
  } finally {
    Date.now = realNow;
    v.hooks.runCleanups();
  }
});

test('board status filter: one column at a time, combined with the words, and the count matches the list', async () => {
  const { v, asked } = await openBoard((url) => {
    if (url.pathname !== '/__dsh_bots/needs') return null;
    let items = NEEDS;
    const want = (url.searchParams.get('status') ?? '').split(',').filter(Boolean);
    if (want.length) items = items.filter((r) => want.includes(r.status));
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    if (q) items = items.filter((r) => `${r.ref ?? ''} ${r.title}`.toLowerCase().includes(q));
    return { items, next_offset: null };
  });
  const chip = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-board-status'] === id)[0];
  const groups = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-group']).map((n) => n.props['data-dsh-bots-need-group']);
  const matchCount = () => findAll(v.tree, (n) => n.props['data-dsh-bots-board-matches'] !== undefined)[0].props['data-dsh-bots-board-matches'];
  assert.equal(chip('all').props['data-active'], true, 'no status picked at first');
  assert.deepEqual(groups(), ['todo', 'working', 'needs', 'done', 'stopped']);
  // Pick In progress: the host narrows to working, only that column is shown, and the number equals the cards there.
  click(v.tree, 'data-dsh-bots-board-status', 'working');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', status: 'working' });
  assert.deepEqual(groups(), ['working']);
  assert.equal(matchCount(), 1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1').length, 1);
  // Words combine with the status: both reach the host together.
  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'pricing' } });
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'pricing', status: 'working' });
  assert.equal(matchCount(), 1);
  // Waiting for you maps to the host's waiting + failed cards.
  click(v.tree, 'data-dsh-bots-board-status', 'needs');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'pricing', status: 'waiting,failed' });
  // Paused, canceled and dropped share the folded group.
  click(v.tree, 'data-dsh-bots-board-status', 'stopped');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'pricing', status: 'stopped,canceled,paused' });
  // Clear drops the status and the words together.
  click(v.tree, 'data-dsh-bots-board-clear');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300' });
  assert.equal(chip('all').props['data-active'], true);
  v.hooks.runCleanups();
});

test('board count: the number beside the filters follows the cards actually listed through search and status', async () => {
  const { v, asked } = await openBoard((url) => {
    if (url.pathname !== '/__dsh_bots/needs') return null;
    let items = NEEDS;
    const want = (url.searchParams.get('status') ?? '').split(',').filter(Boolean);
    if (want.length) items = items.filter((r) => want.includes(r.status));
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    if (q) items = items.filter((r) => `${r.ref ?? ''} ${r.title}`.toLowerCase().includes(q));
    return { items, next_offset: null };
  });
  const count = () => findAll(v.tree, (n) => n.props['data-dsh-bots-board-count'] !== undefined)[0].props['data-dsh-bots-board-count'];
  const shown = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need'] !== undefined).length;
  assert.equal(count(), NEEDS.length, 'every card counts with no filter');
  // The one paused card is folded away, so four sit on the columns; the total still counts it.
  assert.equal(shown(), NEEDS.length - 1);
  // Words narrow both the list and the number.
  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'pricing' } });
  await v.rerender();
  assert.equal(count(), 2, 'two cards have pricing in the title');
  assert.equal(shown(), count(), 'the number equals the cards actually listed');
  // A status combines, and the number follows again.
  click(v.tree, 'data-dsh-bots-board-status', 'working');
  await v.rerender();
  assert.equal(count(), 1);
  assert.equal(shown(), count());
  assert.deepEqual(asked(), { limit: '300', q: 'pricing', status: 'working' });
  v.hooks.runCleanups();
});

test('board archive: Archived lists the cards put away, page by page, searched like the board; Restore and the card\'s page post to their routes', async () => {
  const now = Date.now(); // One clock for every card: they tie on time, so a millisecond passing in between must not reorder them.
  const card = (id, title, over = {}) => ({ id, title, status: 'done', done: 1, total: 1, bots: ['bot-b'], createdAt: now - 40 * 24 * 60 * MIN, updatedAt: now - 30 * 24 * 60 * MIN, archivedAt: now - 20 * 24 * 60 * MIN, ...over });
  const shelf = [card('narchive01', 'Quote for Berlin'), card('narchive02', 'Old logo', { status: 'stopped' }), card('narchive03', 'Spring newsletter')];
  const { v, asked } = await openBoard((url) => {
    if (url.pathname === '/__dsh_bots/needs/narchive01') return { asks: [], results: [], tickets: [], ...shelf[0] };
    if (url.pathname !== '/__dsh_bots/needs' || url.searchParams.get('archived') !== '1') return null;
    // Two cards a page; the second page repeats one (a card changed in between).
    return url.searchParams.get('offset') ? { items: shelf.slice(1), next_offset: null } : { items: shelf.slice(0, 2), next_offset: 2 };
  });
  const listed = () => findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-board-archive'] !== undefined)[0], (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']);
  click(v.tree, 'data-dsh-bots-board-archived', 'off');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', archived: '1' });
  assert.deepEqual(listed(), ['narchive01', 'narchive02']);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board']).length, 0, 'one list, no columns');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] && n.props.draggable).length, 0);
  assert.match(collect(v.tree).join(' '), /Archived cards: 2/);
  // The next page, on request.
  click(v.tree, 'data-dsh-bots-board-more', 2);
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', archived: '1', offset: '2' });
  assert.deepEqual(listed(), ['narchive01', 'narchive02', 'narchive03']);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board-more'] !== undefined).length, 0);
  // Words search the archive.
  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'quote' } });
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'quote', archived: '1' });
  // Restore, from the list: the card is not opened.
  click(v.tree, 'data-dsh-bots-need-restore', 'narchive02');
  await v.rerender();
  assert.deepEqual(v.posts.at(-1), { path: '/__dsh_bots/needs/narchive02/unarchive', body: {} });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] !== undefined).length, 0);
  // Its page says it is archived, and restores it too; back, the archive and its search are as they were.
  click(v.tree, 'data-dsh-bots-need', 'narchive01');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-archived'] === 'narchive01').length, 1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-archive'] !== undefined).length, 0);
  click(v.tree, 'data-dsh-bots-need-unarchive', 'narchive01');
  await v.rerender();
  assert.deepEqual(v.posts.at(-1), { path: '/__dsh_bots/needs/narchive01/unarchive', body: {} });
  click(v.tree, 'data-dsh-bots-needs-back');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'quote', archived: '1' });
  // Back to the board: the cards not archived, still narrowed by the words.
  click(v.tree, 'data-dsh-bots-board-archived', 'on');
  await v.rerender();
  assert.deepEqual(asked(), { limit: '300', q: 'quote' });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-board']).length, 1);
  // A card that is done (or dropped) is archived from its page; one under way is not.
  click(v.tree, 'data-dsh-bots-need', 'ndone0001');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-need-archive', 'ndone0001');
  await v.rerender();
  assert.deepEqual(v.posts.at(-1), { path: '/__dsh_bots/needs/ndone0001/archive', body: {} });
  click(v.tree, 'data-dsh-bots-needs-back');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-need', 'nworking1');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-archive'] !== undefined || n.props['data-dsh-bots-need-unarchive'] !== undefined).length, 0);
  v.hooks.runCleanups();
});

test('board: unread results have their own column and filter, and wait for a visible detail', async (t) => {
  await withTaskState({ state: { needs: { waiting: 1, review: 2 } } }, async () => {
    const screen = receiptScreen(t);
    const old = { ...needView('ndone0001'), review: true, completion: 2, finishedAt: 100, updatedAt: 300 };
    const recent = { ...old, id: 'nrecent01', finishedAt: 200, updatedAt: 200 };
    let detail = { ok: false };
    const { v, asked } = await openBoard((url) => {
      if (url.pathname === '/__dsh_bots/needs') return { items: [old, recent] };
      if (url.pathname === `/__dsh_bots/needs/${old.id}`) return detail;
    });
    assert.deepEqual(attrs(v.tree, 'data-dsh-bots-needs-badge'), [1]);
    click(v.tree, 'data-dsh-bots-board-review');
    await v.rerender();
    assert.equal(asked().review, '1');
    const [column] = findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'review');
    // The board keeps the card-number order the person asked for (issue #67), not finish time.
    assert.deepEqual(attrs(column, 'data-dsh-bots-need'), [old.id, recent.id]);
    click(v.tree, 'data-dsh-bots-need', old.id);
    await v.rerender();
    assert.deepEqual(v.posts, [], 'the board and a failed detail load leave it unread');
    detail = { ...old, review: false };
    screen.poll(5000);
    await v.rerender();
    const [page] = findAll((v.tree), (n) => n.props['data-dsh-bots-need-detail'] === old.id);
    screen.attach(page);
    detail = old;
    screen.poll(5000);
    await v.rerender();
    screen.hidden(true);
    screen.poll(3000);
    assert.deepEqual(v.posts, []);
    screen.hidden(false);
    screen.poll(3000);
    screen.poll(3000);
    assert.deepEqual(v.posts, [{ path: `/__dsh_bots/needs/${old.id}/viewed`, body: { completion: 2 } }]);
    v.hooks.runCleanups();
  });
});

test('board order: every column and Archived list cards by number, then by when they were filed', async () => {
  const ago = (min) => Date.now() - min * MIN;
  const card = (id, status, number, over = {}) => ({
    id, title: `Card ${id}`,
    ...(number ? { ref: `OPC-${number}`, number, projectId: 'pjopc00001' } : {}),
    status, done: 0, total: 1, bots: ['bot-b'],
    createdAt: ago(600 - (number ?? 0)), updatedAt: ago(number ?? 0),
    ...over,
  });
  const board = [
    card('ndoneold1', 'done', 3, { endedAt: ago(300), finishedAt: ago(300) }),
    card('ndonenew1', 'done', 1, { endedAt: ago(30), finishedAt: ago(30) }),
    card('ndonetold', 'done', 2, { closed: { at: ago(100), by: 'dispatcher', outcome: 'done' }, finishedAt: ago(100) }),
    card('nstopold1', 'stopped', 2, { closed: { at: ago(200), by: 'user' }, finishedAt: ago(200) }),
    card('nstopnew1', 'stopped', 1, { closed: { at: ago(50), by: 'user' }, finishedAt: ago(50) }),
    card('nworkold1', 'working', 2),
    card('nworknew1', 'working', 1),
  ];
  const { v } = await openBoard((url) => (url.pathname === '/__dsh_bots/needs' ? { items: url.searchParams.get('archived') ? board.filter((r) => r.status !== 'working') : board, next_offset: null } : null));
  // Read again (the words narrow nothing here).
  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'card' } });
  await v.rerender();
  const cards = (root) => findAll(root, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']);
  const group = (id) => cards(findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === id)[0]);
  assert.deepEqual(group('done'), ['ndonenew1', 'ndonetold', 'ndoneold1'], 'done cards go by number 1, 2, 3');
  assert.deepEqual(group('working'), ['nworknew1', 'nworkold1'], 'so do the live ones');
  click(v.tree, 'data-dsh-bots-needs-stopped');
  await v.rerender();
  assert.deepEqual(group('stopped'), ['nstopnew1', 'nstopold1'], 'and the dropped ones');
  // Cards with no number go by when they were filed, not by their last change.
  board.splice(0, board.length,
    card('nolddone1', 'done', null, { createdAt: ago(300), updatedAt: ago(1), endedAt: ago(300), finishedAt: ago(300) }),
    card('nolddone2', 'done', null, { createdAt: ago(200), updatedAt: ago(30), endedAt: ago(30), finishedAt: ago(30) }),
    card('nolddone3', 'done', null, { createdAt: ago(100), updatedAt: ago(10) }),
  );
  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'cards' } });
  await v.rerender();
  assert.deepEqual(group('done'), ['nolddone1', 'nolddone2', 'nolddone3'], 'filed first, first shown');
  // Archived: the same order, by number.
  board.splice(0, board.length,
    card('narchold1', 'done', 2, { finishedAt: ago(300), archivedAt: ago(5) }),
    card('narchnew1', 'stopped', 1, { finishedAt: ago(20), archivedAt: ago(10) }),
  );
  click(v.tree, 'data-dsh-bots-board-archived', 'off');
  await v.rerender();
  assert.deepEqual(cards(findAll(v.tree, (n) => n.props['data-dsh-bots-board-archive'] !== undefined)[0]), ['narchnew1', 'narchold1'], 'OPC-1 before OPC-2');
  v.hooks.runCleanups();
});

test('the dispatcher has no mode to pick (0.11): its profile shows the light-model hint, and nothing to switch', async () => {
  const v = await openTab('profile', 'bot-a');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-dispatcher-modes'] !== undefined || n.props['data-dsh-bots-dispatcher-mode'] !== undefined).length, 0);
  assert.doesNotMatch(collect(v.tree).join(' '), /How it works|Hands-on|Router mode/);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 1);
  assert.match(collect(v.tree).join(' '), /It only understands, hands out and reports, so a light, fast model is enough/);
  v.hooks.runCleanups();
  // Only the dispatcher has the hint.
  const b = await openTab('profile', 'bot-b');
  assert.equal(findAll(b.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 0);
  b.hooks.runCleanups();
});

test('a team: sub-agents are off for the dispatcher, shown as such and not switchable; the other bots keep the switch', async () => {
  const saved = { abilities: CATALOG.abilities, teamDeny: CATALOG.teamDeny };
  CATALOG.abilities = [
    ...saved.abilities,
    { id: 'delegate', name: { en: 'Sub-agents & workflows', zh: '子代理与工作流' }, description: { en: 'Split big jobs.', zh: '拆给子代理。' }, tools: ['subagent', 'wait_agent'], available: ['subagent', 'wait_agent'] },
  ];
  CATALOG.teamDeny = ['subagent', 'wait_agent'];
  try {
    const v = await openTab('profile', 'bot-a');
    const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'delegate');
    assert.equal(row.props['data-on'], false);
    assert.equal(collect(findAll(row, (n) => n.props['data-dsh-bots-team-off'] === 'delegate')[0]).join(''), 'Off for the Product Manager');
    assert.equal(findAll(row, (n) => n.props['data-dsh-bots-router-off'] !== undefined).length, 0, 'one reason is enough');
    const [sw] = findAll(row, (n) => n.props['data-dsh-bots-ability-switch'] === 'delegate');
    assert.equal(sw.props.disabled, true);
    v.hooks.runCleanups();
    const b = await openTab('profile', 'bot-b');
    const [own] = findAll(b.tree, (n) => n.props['data-dsh-bots-ability'] === 'delegate');
    assert.equal(own.props['data-on'], true);
    assert.equal(findAll(own, (n) => n.props['data-dsh-bots-team-off'] !== undefined).length, 0);
    assert.notEqual(findAll(own, (n) => n.props['data-dsh-bots-ability-switch'] === 'delegate')[0].props.disabled, true);
    b.hooks.runCleanups();
  } finally {
    CATALOG.abilities = saved.abilities;
    if (saved.teamDeny === undefined) delete CATALOG.teamDeny;
    else CATALOG.teamDeny = saved.teamDeny;
  }
});

test('router mode: abilities a router goes without are marked, and each comes back through routerAllow', async () => {
  const saved = CATALOG.abilities;
  CATALOG.abilities = [
    ...saved,
    { id: 'files', name: { en: 'Files', zh: '读写文件' }, description: { en: 'Read and write files.', zh: '读写文件。' }, tools: ['read', 'write', 'edit'], available: ['read', 'write', 'edit'] },
  ];
  try {
    await withTaskState({ bots: [{ tools: { deny: [] } }] }, async () => {
      const v = await openTab('profile', 'bot-a');
      const rows = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => [n.props['data-dsh-bots-ability'], n.props['data-on']]);
      // `images` has no tools in this Harness: it is listed as unavailable (#153), the rest as before.
      assert.deepEqual(rows(), [['web', true], ['code', false], ['images', false], ['plugins', true], ['files', true]]);
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => [n.props['data-dsh-bots-router-off'], collect(n).join('')]), [['code', 'Off for dispatching'], ['files', 'Partly off for dispatching']]);
      assert.match(collect(v.tree).join(' '), /As the Product Manager it does not search the web, run commands/);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-tool'] === 'bash').length, 1, 'the per-tool list marks it too');
      // Commands back on: through routerAllow; writing files back on: its own link.
      click(v.tree, 'data-dsh-bots-ability-switch', 'code');
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-router-allow', 'files');
      await v.rerender(1);
      assert.deepEqual(rows(), [['web', true], ['code', true], ['images', false], ['plugins', true], ['files', true]]);
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-allowed']).map((n) => n.props['data-dsh-bots-router-allowed']), ['code', 'files']);
      click(v.tree, 'data-dsh-bots-save');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools, { deny: [], routerAllow: ['bash', 'edit', 'write'] });
      v.hooks.runCleanups();
    });
    // Allowed back already: switching it off again only drops it from routerAllow (working alone keeps it).
    await withTaskState({ bots: [{ tools: { deny: [], routerAllow: ['bash'] } }] }, async () => {
      const v = await openTab('profile', 'bot-a');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'code')[0].props['data-on'], true);
      click(v.tree, 'data-dsh-bots-ability-switch', 'code');
      await v.rerender(1);
      click(v.tree, 'data-dsh-bots-save');
      await v.rerender();
      assert.deepEqual(v.posts.find((p) => p.path.endsWith('/save')).body.bot.tools, { deny: [], routerAllow: [] });
      v.hooks.runCleanups();
    });
    // Every other bot sees the abilities as before.
    const b = await openTab('profile', 'bot-b');
    assert.equal(findAll(b.tree, (n) => n.props['data-dsh-bots-router-off'] || n.props['data-dsh-bots-router-allowed']).length, 0);
    assert.deepEqual(findAll(b.tree, (n) => n.props['data-dsh-bots-ability']).map((n) => n.props['data-on']), [true, true, false, true, true]);
    b.hooks.runCleanups();
    // The Host's own list wins when the catalog has one.
    CATALOG.routerDeny = ['bash'];
    try {
      await withTaskState({ bots: [{ tools: { deny: [] } }] }, async () => {
        const v = await openTab('profile', 'bot-a');
        assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => n.props['data-dsh-bots-router-off']), ['code']);
        v.hooks.runCleanups();
      });
    } finally {
      delete CATALOG.routerDeny;
    }
  } finally {
    CATALOG.abilities = saved;
  }
});

test('settings: concurrent tasks, minutes before stuck and hours before archiving save with the rest', async () => {
  const v = await openView('data-dsh-bots-settings');
  const text = collect(v.tree).join(' ');
  assert.match(text, /Tasks worked on at once/);
  assert.match(text, /Minutes before a quiet task counts as stuck/);
  assert.match(text, /Hours before a finished task’s conversation is archived/);
  const field = (name) => findAll(v.tree, (n) => n.props['data-dsh-bots-setting'] === name)[0];
  assert.deepEqual(['maxWorking', 'stallMinutes', 'archiveHours'].map((k) => field(k).props.value), [4, 20, 24], 'the Host defaults when settings have none');
  field('maxWorking').props.onChange({ target: { value: '6' } });
  field('stallMinutes').props.onChange({ target: { value: '' } });
  field('archiveHours').props.onChange({ target: { value: '0' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-settings-save');
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.tickets, { maxWorking: 6, stallMinutes: 20, archiveHours: 0 });
  assert.deepEqual(post.body.patch.topics, { idleHours: 6, maxContextK: 128 });
  assert.equal('dispatcher' in post.body.patch, false, 'there is no dispatcher mode to save');
  v.hooks.runCleanups();
});

test('0.26.1: a dispatcher still in its default words of another language is asked for the panel language, once', async () => {
  for (const [deskLangs, asks] of [[['zh'], true], [['mixed'], true], [['en'], false], [[], false]]) {
    await withTaskState({ state: { deskLangs } }, async () => {
      const { exports, hooks } = await loadClient();
      const { ctx, seen } = fakeContext();
      exports.apply(ctx);
      const posts = mockFetch();
      const panel = seen.slots.find((s) => s.options.name === 'main').component;
      await renderSettled(panel, {}, hooks);
      const sent = posts.filter((p) => p.path === '/__dsh_bots/desk/language');
      assert.equal(sent.length, asks ? 1 : 0, JSON.stringify(deskLangs));
      if (asks) assert.deepEqual(sent[0].body, { lang: 'en' });
      hooks.runCleanups();
    });
  }
});

test('the router notice shows once, opens the dispatcher, and is dismissed through its route', async () => {
  await withTaskState({ state: { routerNoticePending: true } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-router-notice']);
    assert.ok(notice);
    const words = collect(notice).join(' ');
    assert.match(words, /Your Product Manager now hands out the work/);
    assert.match(words, /turn that ability on under Abilities on its profile/);
    // Two sentences: what changed, and where to switch back.
    for (const lang of ['en', 'zh']) assert.equal(seen.locale.dict[lang].routerNoticeBody.split(/(?<=[.。])\s*/).filter(Boolean).length, 2, lang);
    click(tree, 'data-dsh-bots-router-notice-open');
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-tab'] === 'profile')[0].props['data-active'], true);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-detail'] === 'bot-a').length, 1);
    click(tree, 'data-dsh-bots-router-notice-dismiss');
    await flush();
    hooks.rewind();
    tree = panel({});
    assert.ok(posts.some((p) => p.path === '/__dsh_bots/router-notice/dismiss'));
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0);
    hooks.runCleanups();
  });
  // Without the flag: no notice.
  const v = await openView('data-dsh-bots-usage-entry');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0);
  v.hooks.runCleanups();
});

test('a team hired before its lead existed is offered it once: Add hires it, No thanks dismisses it', async () => {
  const offer = { team: 'opc', name: { en: 'One-person company', zh: '一人公司' }, lead: { key: 'ops', handle: 'compass', name: { en: 'Compass', zh: 'Compass 运营' }, bio: { en: 'Operations lead: keeps the plan.', zh: '运营负责人：定计划。' }, color: '#7c5cff', tasks: [{ en: 'Inbox sweep', zh: '收件箱巡检' }, { en: 'Weekly numbers', zh: '每周数据' }] } };
  for (const [button, path, body] of [
    ['data-dsh-bots-lead-offer-add', '/__dsh_bots/teams/add-lead', { team: 'opc', lang: 'en' }],
    ['data-dsh-bots-lead-offer-dismiss', '/__dsh_bots/teams/add-lead/dismiss', { team: 'opc' }],
  ]) {
    await withTaskState({ state: { leadOffers: [offer] } }, async () => {
      const { exports, hooks } = await loadClient();
      const { ctx, seen } = fakeContext();
      exports.apply(ctx);
      const posts = mockFetch();
      const panel = seen.slots.find((s) => s.options.name === 'main').component;
      let tree = await renderSettled(panel, {}, hooks);
      const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-lead-offer'] === 'opc');
      assert.match(collect(notice).join(' '), /One-person company now has a lead/);
      assert.match(collect(notice).join(' '), /Compass: Operations lead: keeps the plan\. It runs the team's routines \(Inbox sweep, Weekly numbers\) in place of the Product Manager/);
      click(tree, button, 'opc');
      await flush();
      await flush();
      hooks.rewind();
      tree = panel({});
      assert.deepEqual(posts.find((p) => p.path === path)?.body, body);
      assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-lead-offer']).length, 0, 'gone at once');
      hooks.runCleanups();
    });
  }
});

test('the old-leads notice names the leads, and Remove deletes them before it is dismissed', async () => {
  await withTaskState({ state: { oldLeads: [{ id: 'bot-b', name: 'Bob', handle: 'bob', team: 'opc' }] } }, async () => {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const [notice] = findAll(tree, (n) => n.props['data-dsh-bots-old-leads']);
    assert.match(collect(notice).join(' '), /Ada hands out the work of every team, so Bob \(@bob\), hired as a team lead/);
    click(tree, 'data-dsh-bots-old-leads-remove');
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    const sent = posts.map((p) => p.path);
    assert.ok(sent.indexOf('/__dsh_bots/delete') >= 0 && sent.indexOf('/__dsh_bots/delete') < sent.indexOf('/__dsh_bots/lead-notice/dismiss'));
    assert.deepEqual(posts.find((p) => p.path === '/__dsh_bots/delete').body, { id: 'bot-b' });
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-old-leads']).length, 0);
    hooks.runCleanups();
  });
});

test('usage: a by-task table, and the old task counts read as runs', async () => {
  USAGE.tickets = [{ id: 'tquestion', title: 'Which logo do you prefer?', bot: 'bot-b', stage: 'question', runs: 2, tokens: 15_000, cost: { USD: 0.025 } }];
  USAGE.tasks[1].ticket = 'tworking1';
  try {
    const v = await openView('data-dsh-bots-usage-entry');
    const text = collect(v.tree).join(' ');
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-tile'] === 'runs')[0]).join(' '), /Runs 7/);
    assert.match(text, /Recent runs/);
    assert.match(text, /By task/);
    assert.doesNotMatch(text, /Recent tasks/);
    const bots = findAll(v.tree, (n) => n.props['data-dsh-bots-usage-bots'])[0];
    assert.match(collect(bots.children.find((c) => c.type === 'thead')).join(' '), /Bot Runs Tokens Cost/);
    const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-usage-ticket'] === 'tquestion');
    assert.match(collect(row).join(' '), /Which logo do you prefer\? Needs your answer Bob 2 15K \$0\.025/);
    // A run that belongs to a task links to it; a task row opens it.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-usage-run-task'] === 'tworking1').length, 1);
    row.props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    v.hooks.runCleanups();
  } finally {
    delete USAGE.tickets;
    delete USAGE.tasks[1].ticket;
  }
  // zh: runs are 回合, by task is 按任务.
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const zh = seen.locale.dict.zh;
  assert.equal(zh.tileRuns, '回合');
  assert.equal(zh.recentRuns, '最近的回合');
  assert.equal(zh.byTask, '按任务');
  assert.equal(zh.tasks, '任务');
});

test('chat: a delegation is one line that opens its task; a report shows its status', async () => {
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm6', from: 'bot-a', to: 'bot-b', text: 'Draw two logos and ask Kada', at: Date.now() - 4_000, kind: 'dm', ticket: 'tquestion' },
      { id: 'm7', from: 'bot-b', to: 'bot-a', text: 'Blue or green?', at: Date.now() - 2_000, kind: 'dm', ticket: 'tquestion', status: 'question' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    const [card] = findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tquestion');
    assert.ok(card, 'the delegation is a row that links to its task');
    const words = collect(card).join(' ');
    assert.match(words, /^Bob Which logo do you prefer\? Needs your answer \d/, 'the other bot, the title from the Host, its stage, the time');
    assert.doesNotMatch(words, /Ada/, 'the current bot name is left out');
    assert.equal(card.type, 'button');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['question']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).length, 1, 'a report is not a second card');
    card.props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    // The activity view marks the same two messages.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-event-task']).map((n) => n.props['data-dsh-bots-event-task']), ['tquestion', 'tquestion']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-report'] === 'question').length, 1);
    v.hooks.runCleanups();
  });
});

test('the conversation: bot_send_message shows the task it opened, a report its status; a task conversation’s badge opens the task', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview' && s.options.key === 'bot_send_message').component;
  const meta = { to: { id: 'bot-b', name: 'Bob', handle: 'bob', avatar: BOTS[1].avatar }, from: { id: 'bot-a', name: 'Ada', handle: 'ada', avatar: BOTS[0].avatar }, ticket: { id: 'tqueued01', title: 'Translate the docs' }, stage: 'queued' };
  hooks.reset();
  let tree = view({ phase: 'result', block: { callId: 'c2', call: { argsRaw: '{"to":"@bob","text":"Translate the docs into German"}' }, content: [{ type: 'text', text: 'Task tqueued01 opened' }], isError: false, meta } });
  const [card] = findAll(tree, (n) => n.props['data-dsh-bots-task-card'] === 'tqueued01');
  assert.match(collect(card).join(' '), /Translate the docs .*Task · Bob .*Queued/);
  card.props.onClick({ stopPropagation() {} });
  assert.deepEqual(seen.selected, ['bots'], 'it opens the panel on the task');
  // A status the tool ignored makes no report of it.
  hooks.reset();
  tree = view({ phase: 'result', block: { callId: 'c4', call: { argsRaw: '{"to":"@bob","text":"Translate the docs into German","status":"progress"}' }, content: [], isError: false, meta: { ...meta, statusIgnored: true } } });
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-report']).length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-task-card'] === 'tqueued01').length, 1);
  hooks.reset();
  tree = view({ phase: 'result', block: { callId: 'c3', call: { argsRaw: '{"status":"done","text":"All translated."}' }, content: [], isError: false, meta: { from: meta.to, ticket: 'tqueued01' } } });
  assert.match(collect(tree).join(' '), /Report/);
  assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['done']);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-task-card']).length, 0);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-report-task'] === 'tqueued01').length, 1);

  const badge = seen.slots.find((s) => s.options.name === 'conversation.session.header.utilities').component;
  hooks.reset();
  badge({ sessionId: 'ticket-tquestion' });
  await flush();
  await flush();
  hooks.rewind();
  const b = badge({ sessionId: 'ticket-tquestion' });
  assert.equal(b.props['data-dsh-bots-badge'], 'bot-b', 'the bot from the task when the session map lacks it');
  assert.equal(b.props['data-dsh-bots-badge-task'], 'tquestion');
  assert.match(b.props.title, /A task of Bob: Which logo do you prefer\?/);
  b.props.onClick();
  assert.deepEqual(seen.selected, ['bots', 'bots']);
  hooks.runCleanups();
});

// --- what the Host emits since the Thread routing (PLAN-0.8 §13) -------------------------------

test('a dispatcher alone works by itself: no router-only tools or notice until the team has a teammate', async () => {
  await withTaskState({ state: { routerActive: false, routerNoticePending: true }, bots: [{ tools: { deny: [] } }] }, async () => {
    const v = await openTab('profile', 'bot-a');
    // Alone, it keeps every tool: nothing is marked off for a router, and no light-model hint.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off'] || n.props['data-dsh-bots-router-allowed'] || n.props['data-dsh-bots-router-tool']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ability'] === 'code')[0].props['data-on'], true);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 0);
    assert.doesNotMatch(collect(v.tree).join(' '), /As the Product Manager it does not search the web, run commands/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 0, 'the notice waits until it applies');
    v.hooks.runCleanups();
  });
  // With a teammate it routes: the router's view of its tools, and the notice.
  await withTaskState({ state: { routerActive: true, routerNoticePending: true }, bots: [{ tools: { deny: [] } }] }, async () => {
    const v = await openTab('profile', 'bot-a');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-model-hint']).length, 1);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-router-off']).map((n) => n.props['data-dsh-bots-router-off']), ['code']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-router-notice']).length, 1);
    v.hooks.runCleanups();
  });
});

const TG1 = 'telegram:bot-a/tg1:42';
const TG2 = 'telegram:bot-a/tg1:77';
const SL = 'slack:bot-a/sl1:C042:1700000000.0001';
const DC = 'discord:bot-a/dc1:998877';

test('chat: with several chats in a turn, the plain reply says it reached none of them and each bot_reply names its chat', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm10', from: 'user', to: 'bot-a', text: 'Book the flights', at: now - 9_000, kind: 'user', via: 'telegram', who: 'Kada', thread: TG1 },
      { id: 'm11', from: 'user', to: 'bot-a', text: 'Book the hotel', at: now - 8_500, kind: 'user', via: 'telegram', who: 'Lin', thread: TG2 },
      { id: 'm12', from: 'user', to: 'bot-a', text: 'And the car', at: now - 8_000, kind: 'user', via: 'slack', who: 'Bob', thread: SL },
      { id: 'm13', from: 'bot-a', to: 'user', text: 'All three are on their way.', at: now - 7_000, kind: 'reply', thread: 'panel:sess-a', notSent: true, choices: [TG1, TG2, SL, DC] },
      { id: 'm14', from: 'bot-a', to: 'user', text: 'Flights booked.', at: now - 6_000, kind: 'reply', via: 'telegram', thread: TG1 },
      { id: 'm15', from: 'bot-a', to: 'user', text: 'Hotel booked.', at: now - 5_500, kind: 'reply', via: 'telegram', thread: TG2 },
      { id: 'm16', from: 'bot-a', to: 'user', text: 'Car booked.', at: now - 5_000, kind: 'reply', via: 'slack', thread: SL },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    // Two chats of the same app keep their own headers, so every answer shows where it went.
    const marks = findAll(v.tree, (n) => n.props['data-dsh-bots-via']).map((n) => collect(n).join(''));
    assert.deepEqual(marks, ['Telegram · Kada', 'Telegram · Lin', 'Slack · Bob', '→ Telegram · Kada', '→ Telegram · Lin', '→ Slack · Bob · thread']);
    const notSent = findAll(v.tree, (n) => n.props['data-dsh-bots-not-sent']);
    assert.equal(notSent.length, 1);
    // A chat nobody in the timeline wrote from reads by its id.
    assert.equal(collect(notSent[0]).join(''), 'Not sent to any chat: this turn involved several (Telegram · Kada, Telegram · Lin, Slack · Bob · thread, Discord · 998877).');
    // The activity view marks the same.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-not-sent']);
    assert.equal(collect(badge).join(''), 'Not sent');
    assert.equal(badge.props.title, 'Telegram · Kada, Telegram · Lin, Slack · Bob · thread, Discord · 998877');
    const sent = findAll(v.tree, (n) => n.props['data-dsh-bots-event'] === 'reply' && findAll(n, (x) => x.props['data-dsh-bots-via']).length).map((n) => collect(findAll(n, (x) => x.props['data-dsh-bots-via'])[0]).join(''));
    assert.deepEqual(sent, ['Slack · Bob · thread', 'Telegram · Lin', 'Telegram · Kada']);
    v.hooks.runCleanups();
  });
});

test('chat: a turn the model could not finish shows the Host’s notice in the error colour, and the activity view marks it failed (0.16.1)', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm17', from: 'user', to: 'bot-a', text: 'Plan the release', at: now - 9_000, kind: 'user', thread: 'panel:sess-a' },
      { id: 'm18', from: 'bot-a', to: 'user', chat: 'bot-a', text: "Couldn't reply: the model call failed (Connection error.). Send it again in a moment.", at: now - 8_000, kind: 'reply', error: 'Connection error.', thread: 'panel:sess-a' },
      { id: 'm19', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Here is the plan.', at: now - 7_000, kind: 'reply', thread: 'panel:sess-a' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-a');
    const failed = findAll(v.tree, (n) => n.props['data-dsh-bots-turn-failed']);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].props['data-dsh-bots-turn-failed'], 'm18');
    assert.match(collect(failed[0]).join(''), /Connection error\./);
    // The notice is no Markdown answer; an ordinary answer keeps its body.
    const row = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-msg-id'] === id)[0];
    assert.equal(findAll(row('m18'), (n) => n.props['data-dsh-bots-reply-text']).length, 0);
    assert.equal(findAll(row('m19'), (n) => n.props['data-dsh-bots-reply-text']).length, 1);
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-turn-failed']);
    assert.equal(collect(badge).join(''), 'Failed');
    assert.equal(badge.props.title, 'Connection error.');
    v.hooks.runCleanups();
  });
});

test('chat: a follow-up that went straight to a task links to it; a stuck or failed notice shows the task’s stage', async () => {
  const now = Date.now();
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'm20', from: 'user', to: 'bot-b', text: 'Green, please', at: now - 6_000, kind: 'user', via: 'telegram', who: 'Kada', thread: TG1, ticket: 'tquestion' },
      { id: 'm21', from: 'bot-b', to: 'bot-a', text: 'Task tworking1 stalled: no report after a status check.', at: now - 4_000, kind: 'dm', ticket: 'tworking1', status: 'stalled' },
      { id: 'm22', from: 'bot-b', to: 'bot-a', text: 'Task tfailed01 failed: Connection refused (3 tries).', at: now - 3_000, kind: 'dm', ticket: 'tfailed01', status: 'failed' },
      // A task you asked for yourself: the notice is to you.
      { id: 'm23', from: 'bot-c', to: 'user', text: 'Task tstalled1 stalled: no report after a status check.', at: now - 2_000, kind: 'dm', ticket: 'tstalled1', status: 'stalled' },
    );
  }, async () => {
    const v = await openTab('chat', 'bot-b');
    await v.rerender();
    const [link] = findAll(v.tree, (n) => n.props['data-dsh-bots-report-task'] === 'tquestion');
    assert.equal(collect(link).join(''), 'Went to its task');
    assert.match(link.props.title, /goes straight to that task/);
    // Notices: the stage of a task and a link to it, not a delegation card or a report.
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-stage']).map((n) => [n.props['data-dsh-bots-stage'], collect(n).join('')]), [['stalled', 'Stuck'], ['failed', 'Failed'], ['stalled', 'Stuck']]);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).length, 0);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report-task']).map((n) => n.props['data-dsh-bots-report-task']), ['tquestion', 'tworking1', 'tfailed01', 'tstalled1']);
    link.props.onClick();
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tquestion').length, 1);
    // The activity view shows the stages too.
    click(v.tree, 'data-dsh-bots-activity');
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-stage']).map((n) => n.props['data-dsh-bots-stage']), ['stalled', 'failed', 'stalled']);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-event-task']).map((n) => n.props['data-dsh-bots-event-task']), ['tstalled1', 'tfailed01', 'tworking1', 'tquestion']);
    v.hooks.runCleanups();
  });
});

// --- bot-to-bot detail, replies, live status -----------------------------------------------------

/** Patch the fixtures' state and bots for one test, then put them back. */
async function withLive(patch, fn) {
  const saved = { state: { ...STATE }, bots: BOTS.map((b) => ({ ...b })) };
  Object.assign(STATE, patch.state ?? {});
  (patch.bots ?? []).forEach((p, i) => p && Object.assign(BOTS[i], p));
  try {
    await fn();
  } finally {
    for (const k of Object.keys(STATE)) if (!(k in saved.state)) delete STATE[k];
    Object.assign(STATE, saved.state);
    BOTS.forEach((b, i) => {
      for (const k of Object.keys(b)) if (!(k in saved.bots[i])) delete b[k];
      Object.assign(b, saved.bots[i]);
    });
  }
}
const DELEGATIONS = () => {
  const now = Date.now();
  MESSAGES.push(
    { id: 'm30', from: 'bot-a', to: 'bot-b', text: 'Fix the login bug\nIt fails on Safari only; the cookie may lack SameSite.\nDeploy when green.', at: now - 5_000, kind: 'dm', ticket: 'tworking1' },
    { id: 'm31', from: 'bot-a', to: 'bot-c', text: 'Translate the docs into German.', at: now - 4_000, kind: 'dm', ticket: 'tqueued01' },
    { id: 'm32', from: 'bot-b', to: 'bot-a', text: 'Found the cause. The cookie had no SameSite flag.', at: now - 3_000, kind: 'dm', ticket: 'tworking1', status: 'progress' },
    { id: 'm33', from: 'bot-a', to: 'user', text: 'Two tasks are out: **Bob** fixes the login bug, 研究员 translates the docs.', at: now - 2_000, kind: 'reply' },
  );
};

test('chat: what bots say to each other runs as one compact group; Short adds two lines, Full the whole message and its task card', async () => {
  await withFixtures(DELEGATIONS, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    // One line (the default): consecutive messages between bots are one group of rows, no nested task cards.
    let groups = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic']);
    assert.deepEqual(groups.map((g) => [g.props['data-dsh-bots-traffic'], g.props['data-level']]), [[1, 'line'], [3, 'line']]);
    const rows = findAll(groups[1], (n) => n.props.className === 'dshb-tline');
    assert.deepEqual(rows.map((r) => collect(findAll(r, (n) => n.props['data-dsh-bots-subject'])[0]).join('')), ['Fix the login bug', 'Translate the docs', 'Found the cause.']);
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-short']).length, 0);
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-task-card']).length, 2, 'the rows themselves link to the tasks');
    assert.equal(findAll(groups[1], (n) => n.props['data-dsh-bots-task-card'] && n.type !== 'button').length, 0);
    assert.deepEqual(findAll(groups[1], (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['progress']);
    // The time shows once for a run in the same minute.
    assert.ok(findAll(groups[1], (n) => n.props.className === 'dshb-ttime').filter((n) => collect(n).join('') !== '').length <= 2);
    // A DM without a task unfolds where it is.
    const dm = findAll(groups[0], (n) => n.props['data-dsh-bots-expand'])[0];
    dm.props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[0]).join(' '), /Please write the code/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[0].children[0].props['data-level'], 'full');
    // The reply to you is no box: full-strength text, as in the main conversation.
    const [reply] = findAll(v.tree, (n) => n.props['data-dsh-bots-reply-text']);
    assert.equal(reply.props.className, 'dshb-reply');
    assert.equal(reply.props.style, undefined);
    assert.match(source, /\.dshb-reply\{font-size:\$\{FONT\};line-height:\$\{LEADING\};color:\$\{C\.primary\}/);
    v.hooks.runCleanups();
  });
  await withLive({ state: { display: { botMessages: 'short' } } }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[1];
      assert.equal(group.props['data-level'], 'short');
      // The text's first lines under each row; the row names a title only when the text does not start with it.
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-short']).map((n) => collect(n).join('').slice(0, 30)), ['Fix the login bug\nIt fails on ', 'Translate the docs into German', 'Found the cause. The cookie ha']);
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-subject']).map((n) => collect(n).join('')), ['', '', '']);
      v.hooks.runCleanups();
    }),
  );
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[1];
      assert.equal(group.props['data-level'], 'full');
      // The task card is back for a delegation, and the whole text; a report links to its task.
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-task-card']).map((n) => n.props['data-dsh-bots-task-card']), ['tworking1', 'tqueued01']);
      assert.match(collect(group).join(' '), /Deploy when green/);
      assert.deepEqual(findAll(group, (n) => n.props['data-dsh-bots-report-task']).map((n) => n.props['data-dsh-bots-report-task']), ['tworking1']);
      v.hooks.runCleanups();
    }),
  );
});

test('chat: a bot-to-bot row shows only the other bot and a direction arrow, keeps its avatar, and the hover keeps every detail', async () => {
  const WITH_SYSTEM = () => {
    DELEGATIONS();
    MESSAGES.push({ id: 'm50', from: 'schedule', to: 'bot-a', text: 'Run the morning brief', at: Date.now() - 1_000, kind: 'system' });
  };
  await withFixtures(WITH_SYSTEM, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'] === 3)[0];
    assert.ok(group, 'the three delegations are one group');
    const roots = findAll(group, (n) => typeof n.props.className === 'string' && n.props.className.includes('dshb-titem'));
    assert.equal(roots.length, 3);
    // Ada is the chat being read: the two it sent point out, Bob's one points in.
    assert.deepEqual(roots.map((r) => r.props['data-dsh-bots-dir']), ['out', 'out', 'in']);
    // Only the other bot's name shows (the viewer's own name is gone); the arrow carries the direction.
    assert.deepEqual(
      roots.map((r) => findAll(r, (n) => n.props.className === 'dshb-tname').map((n) => collect(n).join(''))),
      [['Bob'], ['研究员'], ['Bob']],
    );
    assert.deepEqual(roots.map((r) => findAll(r, (n) => n.props['data-dsh-dir']).map((n) => n.props['data-dsh-dir'])), [['out'], ['out'], ['in']]);
    // The name comes first and the arrow after it (「Bob →」 / 「Bob ←」), never the arrow in front.
    const order = roots.map((r) =>
      findAll(r, (n) => n.props.className === 'dshb-tname' || n.props['data-dsh-dir'] !== undefined).map((n) =>
        n.props.className === 'dshb-tname' ? 'name' : 'arrow',
      ),
    );
    assert.deepEqual(order, [['name', 'arrow'], ['name', 'arrow'], ['name', 'arrow']]);
    // The arrow is a real direction: sent is →, received is ←.
    const arrowPaths = roots.map((r) => {
      const span = findAll(r, (n) => n.props['data-dsh-dir'] !== undefined)[0];
      return findAll(span, (n) => n.type === 'path').map((n) => n.props.d);
    });
    assert.deepEqual(arrowPaths[0], ['M19 12H5', 'M11 6l-6 6 6 6'], 'a sent message points ←');
    assert.deepEqual(arrowPaths[2], ['M5 12h14', 'M13 6l6 6-6 6'], 'a received message points →');
    // One avatar per row: the other bot's, kept so it is still clear who it is.
    assert.deepEqual(roots.map((r) => findAll(r, (n) => n.props['data-dsh-bots-avatar']).length), [1, 1, 1]);
    // Hovering still tells the whole story: both names and the full date and time.
    const titles = roots.map((r) => findAll(r, (n) => n.props.className === 'dshb-tline')[0].props.title);
    assert.match(titles[0], /Ada → Bob/);
    assert.match(titles[1], /Ada → 研究员/);
    assert.match(titles[2], /Bob → Ada/);
    for (const title of titles) assert.match(title, /\d{1,2}:\d{2}/u);
    // A scheduled (system) message is not bot-to-bot: both ends stay, no direction arrow.
    const sysRoot = findAll(v.tree, (n) => n.props['data-dsh-bots-msg'] === 'system')[0];
    assert.ok(sysRoot);
    assert.equal(sysRoot.props['data-dsh-bots-dir'], undefined);
    const sysNames = findAll(sysRoot, (n) => n.props.className === 'dshb-tname').map((n) => collect(n).join(''));
    assert.equal(sysNames.length, 2);
    assert.ok(sysNames.includes('Ada'));
    // Your own message is untouched: a plain user bubble, none of this traffic treatment.
    const mine = findAll(v.tree, (n) => n.props['data-dsh-bots-msg'] === 'user')[0];
    assert.ok(mine);
    assert.match(collect(mine).join(' '), /Plan the launch/);
    assert.equal(mine.props['data-dsh-bots-dir'], undefined);
    v.hooks.runCleanups();
  });
  // Full level: the header keeps the same rule and its hover has both names.
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const group = findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'] === 3)[0];
      const roots = findAll(group, (n) => n.props['data-level'] === 'full' && typeof n.props.className === 'string' && n.props.className.includes('dshb-titem'));
      assert.equal(roots.length, 3);
      assert.deepEqual(roots.map((r) => r.props['data-dsh-bots-dir']), ['out', 'out', 'in']);
      assert.deepEqual(
        roots.map((r) => findAll(r, (n) => n.props.className === 'dshb-tname').map((n) => collect(n).join(''))),
        [['Bob'], ['研究员'], ['Bob']],
      );
      // The full header keeps the same order: name first, then the direction arrow.
      const order = roots.map((r) =>
        findAll(r, (n) => n.props.className === 'dshb-tname' || n.props['data-dsh-dir'] !== undefined).map((n) =>
          n.props.className === 'dshb-tname' ? 'name' : 'arrow',
        ),
      );
      assert.deepEqual(order, [['name', 'arrow'], ['name', 'arrow'], ['name', 'arrow']]);
      assert.match(findAll(roots[0], (n) => n.props.className === 'dshb-tline')[0].props.title, /Ada → Bob/);
      v.hooks.runCleanups();
    }),
  );
});

test('chat: a message added to a task opened earlier shows its own words, marked Added, not the task a second time', async () => {
  const ADDITIONS = () => {
    const now = Date.now();
    MESSAGES.push(
      { id: 'm40', from: 'bot-a', to: 'bot-b', text: 'Fix the login bug\nIt fails on Safari only.', at: now - 5_000, kind: 'dm', ticket: 'tworking1' },
      // Logged before the Host marked additions: told apart by coming after the task's opening.
      { id: 'm41', from: 'bot-a', to: 'bot-b', text: 'Check Firefox too. It may be the same cookie.', at: now - 4_000, kind: 'dm', ticket: 'tworking1' },
      { id: 'm42', from: 'bot-a', to: 'bot-b', text: 'The person says it is urgent.', at: now - 3_000, kind: 'dm', ticket: 'tworking1', added: true },
      { id: 'm43', from: 'bot-b', to: 'bot-a', text: 'Found the cause.', at: now - 2_000, kind: 'dm', ticket: 'tworking1', status: 'progress' },
    );
  };
  await withFixtures(ADDITIONS, async () => {
    const v = await openTab('chat', 'bot-a');
    await v.rerender();
    // One row is the task; the two additions name what was added, and the report stays a report.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card'] === 'tworking1').length, 1);
    const adds = findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] === 'tworking1');
    assert.deepEqual(adds.map((r) => collect(findAll(r, (n) => n.props['data-dsh-bots-subject'])[0]).join('')), ['Check Firefox too.', 'The person says it is urgent.']);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-added'] === 'tworking1').map((n) => collect(n).join('')), ['Added', 'Added']);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] && findAll(n, (c) => c.props['data-dsh-bots-live'] || c.props['data-dsh-bots-stage']).length > 0).length, 0, 'an addition carries no stage of its own');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-report']).map((n) => n.props['data-dsh-bots-report']), ['progress']);
    // It opens its task.
    adds[0].props.onClick({ stopPropagation() {} });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
    v.hooks.runCleanups();
  });
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(ADDITIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      // In full: the task card once, the added words in whole, and a link to the task.
      assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-task-card']).map((n) => n.props['data-dsh-bots-task-card']), ['tworking1']);
      assert.match(collect(v.tree).join(' '), /It may be the same cookie\./);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-added-task'] === 'tworking1' && n.type === 'button').length, 2);
      v.hooks.runCleanups();
    }),
  );
});

test('chat: a task waiting for the person says it asks them, before what it last ran', async () => {
  const now = Date.now();
  const task = { kind: 'tool', tool: 'write', detail: 'SKILL.md', startedAt: now - 60_000, stepAt: now - 55_000, steps: 4, botId: 'bot-b', title: 'Fix the login bug' };
  const row = TICKETS.find((r) => r.id === 'tworking1');
  row.asking = true;
  try {
    for (const level of ['line', 'full']) {
      await withLive({ state: { at: now, taskActivity: { tworking1: task }, display: { botMessages: level } } }, () =>
        withFixtures(DELEGATIONS, async () => {
          const v = await openTab('chat', 'bot-a');
          await v.rerender();
          const [line] = findAll(v.tree, (n) => n.props.className === 'dshb-tline' && findAll(n, (c) => c.props['data-dsh-bots-task-asking'] === 'tworking1').length > 0);
          assert.ok(line, `${level}: the row says the task asks you`);
          assert.equal(findAll(line, (n) => n.props['data-dsh-bots-live'] === 'chip').length, 0, `${level}: not that it is still writing`);
          v.hooks.runCleanups();
        }),
      );
    }
  } finally {
    delete row.asking;
  }
});

test('settings: messages between bots take one of three levels and save with the rest', async () => {
  const v = await openView('data-dsh-bots-settings');
  assert.match(collect(v.tree).join(' '), /Messages between bots/);
  const choice = () => findAll(v.tree, (n) => n.props['data-dsh-bots-bot-messages']).map((n) => [n.props['data-dsh-bots-bot-messages'], n.props['data-active'], collect(n).join('')]);
  assert.deepEqual(choice(), [['line', true, 'One line'], ['short', false, 'Short'], ['full', false, 'Full']], 'one line when the Host has none');
  click(v.tree, 'data-dsh-bots-bot-messages', 'short');
  await v.rerender(1);
  assert.deepEqual(choice().map((c) => c[1]), [false, true, false]);
  assert.match(collect(v.tree).join(' '), /first two lines/);
  click(v.tree, 'data-dsh-bots-settings-save');
  await v.rerender();
  const post = v.posts.find((p) => p.path.endsWith('/settings'));
  assert.deepEqual(post.body.patch.display, { botMessages: 'short' });
  v.hooks.runCleanups();
});

test('live status: the working row, the list, the tasks and a delegation say what runs now, and its time ticks', async () => {
  const now = Date.now();
  const home = { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: now - 65_000, stepAt: now - 42_000, steps: 3 };
  const task = { kind: 'thinking', startedAt: now - 20_000, stepAt: now - 5_000, steps: 2, botId: 'bot-b', title: 'Fix the login bug' };
  await withLive({ state: { at: now, taskActivity: { tworking1: task } }, bots: [{ status: 'running', activity: home }, { status: 'idle', avatarPending: true }] }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      // The chat's working row: who, what it runs (the command set off as code), for how long, then the step and the turn's time.
      const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-working'] === 'bot-a');
      assert.ok(row);
      const words = collect(row).join('');
      assert.match(words, /^ADAdaRunning npm test · 4[23]s/);
      assert.match(words, /step 3 · 1m 0[56]s so far$/);
      assert.equal(collect(findAll(row, (n) => n.props.className === 'dshb-act-code')[0]).join(''), 'npm test');
      // The list: a bot at work says what it does; one working on a task says what the task does; a picture being drawn turns on its avatar.
      const rail = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-row'] === id)[0];
      assert.match(collect(findAll(rail('bot-a'), (n) => n.props['data-dsh-bots-row-live'] === 'home')[0]).join(''), /^Running npm test· 4[23]s$/);
      assert.match(collect(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-row-live'] === 'task')[0]).join(''), /^Thinking· [56]s$/);
      assert.equal(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-avatar-pending']).length, 1);
      assert.equal(findAll(rail('bot-b'), (n) => n.props['data-dsh-bots-status'] === 'running').length, 1, 'working on a task is working');
      // The delegation's stage is alive while its task runs.
      const [chip] = findAll(v.tree, (n) => n.props['data-dsh-bots-live'] === 'chip');
      assert.match(collect(chip).join(''), /^Thinking[56]s$/);
      // The Tasks view: the working task's last line.
      click(v.tree, 'data-dsh-bots-tasks-entry');
      await v.rerender();
      assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-live'] === 'tworking1')[0]).join(''), /^Thinking· [56]s$/);
      v.hooks.runCleanups();
    }),
  );
});

test('live status recognizes memory tools in new and older sessions', async () => {
  for (const prefix of ['bots_', '']) {
    for (const [name, label] of [['memory_search', 'act_memory'], ['memory_save', 'act_remember'], ['memory_forget', 'act_remember']]) {
      const tool = prefix + name;
      await withLive({ bots: [{ status: 'running', activity: { kind: 'tool', tool, detail: 'review day' } }] }, async () => {
        const v = await openTab('chat', 'bot-a');
        assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-act'] === label).length, tool);
        v.hooks.runCleanups();
      });
    }
  }
});

test('live words: each kind of tool reads as what it does, in English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const acts = Object.keys(en).filter((k) => k.startsWith('act_'));
  assert.ok(acts.length >= 30);
  for (const k of [...acts, 'workingPlain', 'liveTotal', 'liveStepsShow', 'liveStepsHide', 'liveStepsEmpty', 'liveStepsEnded', 'liveStepsFailed', 'liveStepsTruncated', 'elapsedSubS', 'elapsedS', 'elapsedM', 'elapsedH', 'avatarDrawing', 'setChat', 'setBotMessages', 'botMessages_line', 'botMessages_short', 'botMessages_full', 'setBotMessagesHint_line', 'setBotMessagesHint_short', 'setBotMessagesHint_full']) {
    assert.ok(zh[k] && zh[k] !== en[k], `zh ${k}`);
    if (/\{detail\}/.test(en[k])) assert.match(zh[k], /\{detail\}/, `zh ${k} keeps the detail`);
  }
  const enLocale = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'));
  const zhLocale = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'));
  for (const k of ['liveStepsShow', 'liveStepsHide', 'liveStepsEmpty', 'liveStepsEnded', 'liveStepsFailed', 'liveStepsTruncated', 'elapsedSubS', 'needAsksShow', 'needAsksHide', 'needTasksClose', 'taskBackToNeed', 'openNeed', 'markDeliveryRead', 'markDeliveryReadHint', 'deliveryMarkedRead', 'jumpToLatest', 'questionChoicesHint']) {
    assert.equal(enLocale[k], en[k], `locale/en.json ${k}`);
    assert.equal(zhLocale[k], zh[k], `locale/zh.json ${k}`);
  }
  // Every kind of tool the client names has its words.
  for (const id of ['run', 'read', 'edit', 'write', 'find', 'search', 'fetch', 'helper', 'skill', 'memory', 'recall']) assert.ok(en[`act_${id}`] && en[`act_${id}_bare`], id);
  for (const id of ['delegate', 'followup', 'report', 'ask', 'draw', 'remember', 'reply', 'team', 'schedule', 'plan', 'job', 'office', 'tool', 'thinking', 'writing']) assert.ok(en[`act_${id}`], id);
});

test('task words: every stage, report status and action has English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const keys = [
    ...['question', 'failed', 'stalled', 'queued', 'working', 'done', 'stopped', 'canceled'].map((s) => `stage_${s}`),
    ...['progress', 'done', 'blocked', 'question'].map((s) => `report_${s}`),
    ...['cancel', 'pause', 'stop', 'retry', 'close'].map((a) => `taskDid_${a}`),
    // The status filter's seven chips, the pause/cancel confirmations, and the two actions' buttons.
    ...['all', 'running', 'queued', 'paused', 'canceled', 'failed', 'done'].map((s) => `tasksFilter_${s}`),
    ...['taskPause', 'taskCancel', 'taskResume', 'taskRetry', 'taskClose', 'taskPauseTitle', 'taskPauseBody', 'taskCancelTitle', 'taskCancelBody', 'keepTask'],
    'kind_report',
    ...['notSent', 'notSentChats', 'threadPart', 'threadTopic', 'followUpTask', 'followUpHint'],
    'taskWorktreePath',
    'taskWorktree',
    'taskWorktreeBranchNote',
  ];
  for (const k of keys) {
    assert.ok(en[k], `en ${k}`);
    assert.ok(zh[k] && zh[k] !== en[k], `zh ${k}`);
  }
  // A person's stop is shown as "Paused": the stored outcome stays `stopped`, the panel's word does not.
  assert.equal(en.stage_stopped, 'Paused');
  assert.equal(zh.stage_stopped, '已暂停');
  // The screen says task, never ticket.
  for (const [k, v] of Object.entries(en)) assert.doesNotMatch(String(v), /ticket/i, k);
  for (const [k, v] of Object.entries(zh)) assert.doesNotMatch(String(v), /ticket|工单/i, k);
  // The cancel confirmation makes the finality explicit in both languages (a paused / failed task can be canceled).
  assert.match(en.taskCancelBody, /won.t come back on its own/i, 'English cancel body warns it cannot auto-recover');
  assert.match(en.taskCancelBody, /only you can retry it/i, 'English cancel body says a manual retry is the only way back');
  assert.match(zh.taskCancelBody, /不会自动恢复/, 'Chinese cancel body warns it cannot auto-recover');
  assert.match(zh.taskCancelBody, /手动重试/, 'Chinese cancel body says a manual retry is the only way back');
});

// --- questions a bot asks (ask_user_question) -------------------------------------------------------

const DB_ASK = { id: 'ask-1', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(), questions: [{ id: 'db', question: 'Which database?', header: 'Storage', detail: 'For the launch site.', options: [{ label: 'Postgres', description: 'A server.' }, { label: 'SQLite' }] }] };
/** The panel with some questions waiting (state `asks`), and what it posted; `answer` replies to the answer route. */
async function withAsks({ asks, rows = {}, answer = () => ({ ok: true }) }, fn) {
  const saved = { asks: STATE.asks, asking: BOTS.map((b) => b.asking), rows: TICKETS.map((r) => r.asking) };
  STATE.asks = asks;
  BOTS.forEach((b) => (b.asking = asks.filter((a) => a.botId === b.id && !a.ticketId).length));
  TICKETS.forEach((r) => (r.asking = rows[r.id]));
  try {
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    const posts = mockFetch();
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (/\/asks\/[^/]+\/answer$/.test(String(url)) ? (posts.push({ path: String(url), body: JSON.parse(init.body) }), { ok: true, json: async () => answer() }) : inner(url, init));
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const v = { hooks, posts, seen, tree: await renderSettled(panel, {}, hooks) };
    v.rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        v.tree = panel({});
        await flush();
      }
      hooks.rewind();
      v.tree = panel({});
      return v.tree;
    };
    await fn(v);
    hooks.runCleanups();
  } finally {
    STATE.asks = saved.asks;
    if (saved.asks === undefined) delete STATE.asks;
    BOTS.forEach((b, i) => (saved.asking[i] === undefined ? delete b.asking : (b.asking = saved.asking[i])));
    TICKETS.forEach((r, i) => (saved.rows[i] === undefined ? delete r.asking : (r.asking = saved.rows[i])));
  }
}
const askCard = (tree, id) => findAll(tree, (n) => n.props['data-dsh-bots-ask'] === id)[0];
const askOption = (tree, label) => findAll(tree, (n) => n.props['data-dsh-bots-ask-option'] === label)[0];

test('questions: the bot\'s chat shows its question, one click answers it, and it leaves with the next state', async () => {
  await withAsks({ asks: [DB_ASK] }, async (v) => {
    const [badge] = findAll(v.tree, (n) => n.props['data-dsh-bots-row-asking'] !== undefined);
    assert.equal(badge.props['data-dsh-bots-row-asking'], 1);
    assert.equal(badge.props['aria-label'], '1 waiting for your answer');
    const card = askCard(v.tree, 'ask-1');
    const text = collect(card).join(' ');
    for (const s of ['Ada is asking you', 'Storage', 'Which database?', 'For the launch site.', 'Postgres', 'A server.', 'SQLite']) assert.ok(text.includes(s), s);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ask-submit']).length, 0, 'one single choice needs no Submit');
    assert.equal(askOption(card, 'SQLite').props.role, undefined);
    askOption(v.tree, 'Postgres').props.onClick();
    await v.rerender(0);
    assert.equal(askOption(v.tree, 'Postgres').props.disabled, true, 'disabled while posting');
    delete STATE.asks;
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.includes('/asks/')), [{ path: '/__dsh_bots/asks/ask-1/answer', body: { answers: [{ id: 'db', selected: ['Postgres'] }] } }]);
    assert.equal(askCard(v.tree, 'ask-1'), undefined, 'answered: gone');
  });
  // Your own words go as `custom`; a refusal shows its reason and the card stays.
  await withAsks({ asks: [DB_ASK], answer: () => ({ ok: false, reason: 'the question is no longer waiting for an answer' }) }, async (v) => {
    const [other] = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'db');
    assert.equal(other.props.placeholder, 'Or type your own answer');
    other.props.onChange({ target: { value: ' DuckDB ' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-ask-send'] === 'db')[0].props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.at(-1).body, { answers: [{ id: 'db', selected: [], custom: 'DuckDB' }] });
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-ask-error'])[0]).join(''), /no longer waiting/);
    assert.ok(askCard(v.tree, 'ask-1'));
  });
});

test('approvals: a tool waiting for approval says so on its task, and is allowed once or rejected from the panel', async () => {
  const approval = { id: 'ask-9', botId: 'bot-b', sessionId: 'ticket-tworking1', ticketId: 'tworking1', at: Date.now(), native: true, approval: { tool: 'write', callId: 'c1', display: { en: 'Write SKILL.md outside the workspace', zh: '在工作区外写入 SKILL.md' } }, questions: [{ id: 'c1', question: 'Write SKILL.md outside the workspace' }] };
  const row = TICKETS.find((r) => r.id === 'tworking1');
  row.askingApproval = true;
  try {
    await withAsks({ asks: [approval], rows: { tworking1: true } }, async (v) => {
      click(v.tree, 'data-dsh-bots-tasks-entry');
      await v.rerender();
      assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-asking'] === 'tworking1')[0]).join(''), /Needs your approval/);
      click(v.tree, 'data-dsh-bots-task', 'tworking1');
      await v.rerender();
      const card = askCard(v.tree, 'ask-9');
      assert.match(collect(card).join(' '), /Bob is waiting for your approval .*Write SKILL\.md outside the workspace .*Tool: write .*Allowing it lets this one call go ahead/);
      assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ask-option'] !== undefined || n.props['data-dsh-bots-ask-other'] !== undefined).length, 0, 'no options or free text');
      click(v.tree, 'data-dsh-bots-approval-allow', 'ask-9');
      await v.rerender(1);
      assert.match(v.posts.at(-1).path, /\/asks\/ask-9\/answer$/);
      assert.deepEqual(v.posts.at(-1).body, { outcome: 'allowed-once' });
      click(v.tree, 'data-dsh-bots-approval-reject', 'ask-9');
      await v.rerender(1);
      assert.deepEqual(v.posts.at(-1).body, { outcome: 'rejected' });
    });
  } finally {
    delete row.askingApproval;
  }
});

const CUA_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
test('a Computer Use question: the panel renders the native card (application, risk, remember toggle, reject, allow) and decides it only as Harness does', async () => {
  const cua = ({ questionId = 'cua-app-access', ...extra } = {}) => ({
    id: 'ask-77', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(),
    approval: {
      kind: 'approval',
      approve: 'Allow for this session', reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
      approveText: { en: 'Allow for this session', zh: '本会话允许' },
      subject: { name: 'Notepad', icon: CUA_ICON },
      question: { en: 'Allow agent to control this application via computer use?', zh: '允许智能体自动操作此应用吗？' },
      detail: { en: 'Once allowed, the agent can view and operate this app.', zh: '允许后可以查看并操作。' },
      ...extra,
    },
    questions: [{ id: questionId, question: 'Allow computer use to launch if needed, read, capture, and control Notepad?' }],
  });
  await withAsks({ asks: [cua()] }, async (v) => {
    const card = askCard(v.tree, 'ask-77');
    const text = collect(card).join(' ');
    // The native card's own words, in its own order (ApprovalCard.tsx:85-113).
    for (const s of ['Waiting for approval', 'Notepad', 'Allow agent to control this application via computer use?', 'Risks', 'The agent can access only apps you approve', 'Once allowed, the agent can view', 'Remember my choice for this app', 'Reject', 'Allow for this session']) assert.ok(text.includes(s), s);
    // The application's own icon, drawn at the native 40×40 (ApprovalCard.tsx:86).
    const picture = findAll(card, (n) => n.type === 'img' && n.props.src === CUA_ICON)[0];
    assert.deepEqual([picture?.props.width, picture?.props.height], [40, 40]);
    // The native order: application block, headline, risk notice, scope paragraph, actions (ApprovalCard.tsx:85-113).
    const order = ['Notepad', 'Allow agent to control this application', 'Risks', 'Once allowed, the agent can view', 'Remember my choice for this app'].map((s) => text.indexOf(s));
    assert.deepEqual([...order].sort((a, b) => a - b), order, `in the native order: ${text}`);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-ask-option'] !== undefined || n.props['data-dsh-bots-ask-other'] !== undefined).length, 0, 'no generic options');
    const allow = findAll(card, (n) => n.props['data-dsh-bots-approval-allow'] === 'ask-77')[0];
    assert.equal(collect(allow).join(''), 'Allow for this session', 'the allow button keeps the native label, not a switched one');
    assert.equal(collect(findAll(card, (n) => n.props['data-dsh-bots-approval-reject'] === 'ask-77')[0]).join(''), 'Reject');
    click(v.tree, 'data-dsh-bots-approval-allow', 'ask-77');
    await v.rerender(1);
    assert.deepEqual(v.posts.at(-1).body, { outcome: 'allowed-once' });
    click(v.tree, 'data-dsh-bots-approval-reject', 'ask-77');
    await v.rerender(1);
    assert.deepEqual(v.posts.at(-1).body, { outcome: 'rejected' });
  });
  // The native remember toggle switches which action a click runs; the labels stay as they are.
  await withAsks({ asks: [cua()] }, async (v) => {
    findAll(v.tree, (n) => n.props['data-dsh-bots-approval-remember'] === 'ask-77')[0].props.onChange({ target: { checked: true } });
    await v.rerender(1);
    const card = askCard(v.tree, 'ask-77');
    const text = collect(card).join(' ');
    assert.ok(text.includes('Remember my choice for this app'), text);
    assert.equal(collect(findAll(card, (n) => n.props['data-dsh-bots-approval-allow'] === 'ask-77')[0]).join(''), 'Allow for this session', 'the native card never relabels its buttons');
    assert.equal(collect(findAll(card, (n) => n.props['data-dsh-bots-approval-reject'] === 'ask-77')[0]).join(''), 'Reject');
    click(v.tree, 'data-dsh-bots-approval-allow', 'ask-77');
    await v.rerender(1);
    assert.deepEqual(v.posts.at(-1).body, { outcome: 'allowed-always' });
    click(v.tree, 'data-dsh-bots-approval-reject', 'ask-77');
    await v.rerender(1);
    assert.deepEqual(v.posts.at(-1).body, { outcome: 'rejected-always' });
  });
  // No persistent grant offered: no remember box, and only the session pair is sent.
  await withAsks({ asks: [cua({ remember: undefined })] }, async (v) => {
    const card = askCard(v.tree, 'ask-77');
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-approval-remember'] !== undefined).length, 0);
    const text = collect(card).join(' ');
    assert.doesNotMatch(text, /Remember my choice/, 'no toggle to widen a grant Harness does not offer');
    assert.ok(text.includes('Reject') && text.includes('Allow for this session'), text);
    click(v.tree, 'data-dsh-bots-approval-allow', 'ask-77');
    await v.rerender(1);
    assert.deepEqual(v.posts.at(-1).body, { outcome: 'allowed-once' });
  });
  // Harness sends no display word for the allow action: the native fallbacks take over ('Allow' with the toggle,
  // 'Allow once' without it), which is where ApprovalCard.tsx:111 falls back too.
  const allowWord = async (id, extra, expected) => {
    await withAsks({ asks: [{ ...cua(extra), id }] }, async (v) => {
      const card = askCard(v.tree, id);
      assert.equal(collect(findAll(card, (n) => n.props['data-dsh-bots-approval-allow'] === id)[0]).join(''), expected);
    });
  };
  await allowWord('ask-78', { approveText: undefined }, 'Allow');
  await allowWord('ask-79', { approveText: undefined, remember: undefined }, 'Allow once');
  // The system-input question has no application subject and draws no risk notice.
  // The real system-input shape: no subject, no remember, but a display word for allowing (`system-input.ts:42-46`).
  await withAsks({ asks: [cua({ questionId: 'cua-system-input', subject: undefined, remember: undefined })] }, async (v) => {
    const card = askCard(v.tree, 'ask-77');
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-approval-app'] !== undefined).length, 0);
    assert.equal(findAll(card, (n) => n.props['data-dsh-bots-approval-risk'] !== undefined).length, 0);
    assert.match(collect(card).join(' '), /Waiting for approval .*Allow agent to control this application/);
  });
});

test('questions: a task\'s question puts it under Needs you; several questions are ticked and submitted; an approval opens the conversation', async () => {
  const taskAsk = { id: 'ask-2', botId: 'bot-b', sessionId: 'ticket-tworking1', ticketId: 'tworking1', at: Date.now(), continued: true, questions: [{ id: 'tools', question: 'Which checks?', multiSelect: true, options: [{ label: 'Lint' }, { label: 'Test' }] }, { id: 'name', question: 'Name the release?' }] };
  const approval = { id: 'ask-3', botId: 'bot-a', sessionId: 'sess-a', at: Date.now(), native: true, questions: [{ id: 'perm', question: 'Allow rm -rf build?' }] };
  await withAsks({ asks: [taskAsk, approval], rows: { tworking1: true } }, async (v) => {
    // The home's approval: answered in the conversation.
    const native = askCard(v.tree, 'ask-3');
    assert.match(collect(native).join(' '), /Ada is waiting for you in the conversation .*Allow rm -rf build\? .*Answer this one in the conversation\./);
    assert.equal(findAll(native, (n) => n.props['data-dsh-bots-ask-option'] !== undefined || n.props['data-dsh-bots-ask-other'] !== undefined).length, 0);
    click(v.tree, 'data-dsh-bots-ask-open', 'sess-a');
    assert.deepEqual(v.seen.opened, ['sess-a']);
    assert.equal(askCard(v.tree, 'ask-2'), undefined, 'a task\'s question is not in the home chat');
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-row-asking'] !== undefined).map((n) => n.props['data-dsh-bots-row-asking']), [1], 'only Ada\'s row: Bob\'s question is a task\'s');
    // The task needs you, and says why.
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender();
    const needs = findAll(v.tree, (n) => n.props['data-dsh-bots-task-group'] === 'needs')[0];
    assert.ok(findAll(needs, (n) => n.props['data-dsh-bots-task'] === 'tworking1').length === 1);
    assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-task-asking'] === 'tworking1')[0]).join(''), /Asks you/);
    click(v.tree, 'data-dsh-bots-task', 'tworking1');
    await v.rerender();
    const card = askCard(v.tree, 'ask-2');
    assert.match(collect(card).join(' '), /Bob is asking you .*Choose all that apply/);
    assert.match(collect(card).join(' '), /Bob went on with other work; your answer still reaches it\./);
    const submit = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ask-submit'] === 'ask-2')[0];
    assert.equal(submit().props.disabled, true, 'every question needs an answer');
    assert.equal(askOption(v.tree, 'Lint').props.role, 'checkbox');
    askOption(v.tree, 'Lint').props.onClick();
    await v.rerender(1);
    askOption(v.tree, 'Test').props.onClick();
    await v.rerender(1);
    assert.equal(askOption(v.tree, 'Test').props['aria-checked'], true);
    const [free] = findAll(v.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'name');
    assert.equal(free.props.placeholder, 'Type your answer');
    free.props.onChange({ target: { value: 'Apollo' } });
    await v.rerender(1);
    assert.equal(submit().props.disabled, false);
    submit().props.onClick();
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.includes('/asks/')), [{ path: '/__dsh_bots/asks/ask-2/answer', body: { answers: [{ id: 'tools', selected: ['Lint', 'Test'] }, { id: 'name', selected: [], custom: 'Apollo' }] } }]);
  });
});

// --- threads (PLAN-0.10 §2.2, §7) --------------------------------------------------------------

const T0 = Date.now() - 20 * MIN;
const SEARCHING = { kind: 'tool', tool: 'web_search', detail: 'Shanghai hukou 2026', startedAt: Date.now() - 30_000, stepAt: Date.now() - 8_000, steps: 2 };
const BOB_ANSWER = 'Beijing permit: three conditions.\nA degree and a contract.\nSocial insurance in Beijing.';
/** The replies in the thread under the Beijing message: yours, then Bob's answer from his task, each with the message it quotes. */
const beijingReplies = () => [
  { id: 'pq1haidia', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Does Haidian differ?', at: T0 + 2 * MIN, kind: 'user', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', quote: { id: 'pbeijing1', from: 'user', text: 'Look up the Beijing work residence permit' } },
  { id: 'r2', from: 'bot-b', to: 'user', chat: 'bot-a', text: BOB_ANSWER, at: T0 + 5 * MIN, kind: 'reply', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', ticket: 'tdone0001', status: 'done', quote: { id: 'pq1haidia', from: 'user', text: 'Does Haidian differ?' } },
];
/** Ada's chat as the Host lists it: as it was said, the bots' answers and the thread's replies among the rest. */
const mainItems = () => [
  { id: 'm-old', from: 'user', to: 'bot-a', text: 'Plan the launch', at: T0 - 5 * MIN, kind: 'user' },
  { id: 'pbeijing1', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Look up the Beijing work residence permit', at: T0, kind: 'user', thread: 'panel:sess-a' },
  { id: 'r1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'On it: I opened a task for Bob.', at: T0 + 20_000, kind: 'reply', thread: 'panel:sess-a' },
  ...beijingReplies(),
  { id: 'general', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Morning, all quiet otherwise.', at: T0 + 7 * MIN, kind: 'reply', thread: 'panel:sess-a' },
];
const CHAT_IDS = ['m-old', 'pbeijing1', 'r1', 'pq1haidia', 'r2', 'general'];
const threadSummaries = () => ({
  pbeijing1: { key: 'panel:sess-a:pbeijing1', count: 2, lastAt: T0 + 5 * MIN, last: { from: 'bot-b', text: BOB_ANSWER }, unread: 1, running: false, tickets: [ticketRow('tdone0001', 'bot-b', 'done', 'Beijing work residence permit')] },
  r1: { key: 'panel:sess-a:r1', count: 0, lastAt: 0, last: null, unread: 0, running: true, tickets: [ticketRow('tworking1', 'bot-b', 'working', 'Shanghai hukou rules', { activity: SEARCHING })] },
});
/**
 * Ada's chat served as the Host of PLAN-0.10 does: `?bot=` the chat as said and the thread summaries,
 * `&topic=` a thread (its root and replies); POST /send answers with the Host's copy (queued), and
 * POST /threads/seen marks the thread read. `send` overrides the answer to /send.
 */
async function threadsChat({ items = mainItems(), replies = { pbeijing1: beijingReplies() }, threads = threadSummaries(), send, services, state, voice } = {}) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext({ services });
  exports.apply(ctx);
  // DBOTS-146: a host voice entry in the composer, registering after the panel so the live slot shows it.
  if (voice) {
    ctx.slots.entriesOfSlot = (key) => (key === 'conversation.input.activity' ? [voice] : []);
    ctx.slots.subscribe = () => () => {};
  }
  const posts = mockFetch();
  const base = globalThis.fetch;
  const gets = [];
  const host = { items, replies, threads, state };
  let n = 0;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST' && path.endsWith('/send')) {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      n += 1;
      const inThreadOf = (id) => Object.entries(host.replies).find(([, list]) => list.some((m) => m.id === id))?.[0];
      const topic = body.replyTo ? inThreadOf(body.replyTo) || body.replyTo : '';
      const message = { id: `psent000${n}`, from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: body.text, at: Date.now(), ...(topic ? { topic } : {}), ...(body.replyTo && body.replyTo !== topic ? { replyTo: body.replyTo } : {}), pending: true };
      const r = send ? send(body) : { ok: true, sessionId: 'sess-a', message };
      return { ok: true, json: async () => r };
    }
    if (init?.method === 'POST' && path.endsWith('/messages/seen')) return base(url, init);
    if (init?.method === 'POST' && path.endsWith('/threads/seen')) {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (host.threads[body.root]) host.threads = { ...host.threads, [body.root]: { ...host.threads[body.root], unread: 0 } };
      return { ok: true, json: async () => ({ ok: true, unread: 0 }) };
    }
    if (path.startsWith('/__dsh_bots/state') && host.state) return { ok: true, json: async () => ({ ...STATE, ...host.state }) };
    if (path.startsWith('/__dsh_bots/messages')) {
      gets.push(path);
      const topic = new URL(path, 'http://x').searchParams.get('topic');
      const list = topic ? [...host.items.filter((m) => m.id === topic), ...(host.replies[topic] ?? []).map(({ quote, ...m }) => m)] : host.items;
      const threads = topic ? (host.threads[topic] ? { [topic]: host.threads[topic] } : {}) : host.threads;
      return { ok: true, json: async () => ({ items: list, threads, firstUnread: list.find((m) => m.unread)?.id }) };
    }
    return base(url, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (k = 3) => {
    for (let i = 0; i < k; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  await rerender();
  return { hooks, posts, gets, host, seen, get tree() { return tree; }, rerender };
}
const attrs = (tree, attr) => findAll(tree, (n) => n.props[attr] !== undefined).map((n) => n.props[attr]);
const pane = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-thread-pane'] !== undefined)[0];
const mainOf = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-thread'] === 'bot-a')[0];

for (const [kind, attr, initial, compact] of [
  ['rail', 'data-dsh-bots-rail', 264, 760],
  ['thread', 'data-dsh-bots-thread-pane', 420, 860],
  ['preview', 'data-dsh-bots-preview-pane', 660, 680], // 44% of 1500
]) {
  test(`resizing the ${kind} pane remembers its own width, not a temporary layout constraint`, async (t) => {
    const saved = new Map([['dsh-bots:width:rail', 'invalid']]);
    const shim = (key, value) => {
      const old = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    };
    shim('localStorage', { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v) });
    shim('ResizeObserver', class {
      constructor(measure) { this.measure = measure; }
      observe(row) {
        row.resize = () => this.measure([{ contentRect: { width: row.clientWidth } }]);
        row.resize();
      }
      disconnect() {}
    });
    const file = { name: 'plan.txt', path: '/work/plan.txt', sessionId: 'sess-a', seq: 2, index: 0 };
    const v = await threadsChat({
      items: [...mainItems(), { ...mainItems()[2], id: 'file', delivered: [file] }],
      services: { remote: { workspaceFiles: { readBytes: async () => ({ ok: true, value: { data: new Uint8Array(), eof: true } }) } } },
    });
    const row = { clientWidth: 1500 };
    const aside = () => findAll(v.tree, (n) => n.props[attr] !== undefined)[0];
    const divider = () => findAll(v.tree, (n) => n.props['data-dsh-bots-resize'] === kind)[0]?.props;
    const open = async () => {
      if (kind === 'thread') click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
      if (kind === 'preview') click(v.tree, 'data-dsh-bots-delivered-preview', file.name);
      await v.rerender();
      aside().props.ref({ parentElement: row });
      await v.rerender();
    };
    await open();
    assert.equal(divider().role, 'separator');
    assert.equal(divider()['aria-controls'], aside().props.id);
    assert.equal(divider()['aria-valuenow'], initial);
    const sign = kind === 'rail' ? 1 : -1;
    const pointer = (x) => ({ pointerId: 1, isPrimary: true, button: 0, clientX: x, currentTarget: { setPointerCapture() {} } });
    divider().onPointerDown(pointer(500));
    divider().onPointerMove(pointer(500 + sign * 200));
    await v.rerender(1);
    assert.equal(aside().props.style['--dshb-pane-width'], `${initial + 200}px`);
    divider().onPointerUp(pointer(500 + sign * 200));
    await v.rerender(1);
    divider().onKeyDown({ key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} });
    await v.rerender(1);
    const wanted = initial + 200 - sign * 16;
    const key = `dsh-bots:width:${kind}`;
    assert.equal(saved.get(key), String(wanted));
    const resize = async (width) => { row.clientWidth = width; row.resize(); await v.rerender(1); };
    await resize(compact + 1);
    assert.equal(divider()['aria-valuenow'], compact + 1 - 360, 'leaves room for the composer');
    await resize(compact);
    assert.equal(divider(), undefined, 'no horizontal resizing in compact layout');
    assert.equal(aside().props.style['--dshb-pane-width'], undefined);
    assert.equal(saved.get(key), String(wanted));
    await resize(1500);
    assert.equal(divider()['aria-valuenow'], wanted);
    if (kind !== 'rail') {
      click(v.tree, `data-dsh-bots-${kind}-close`, kind === 'thread' ? 'pbeijing1' : true);
      await v.rerender();
      assert.equal(aside(), undefined);
      await open();
      assert.equal(divider()['aria-valuenow'], wanted);
      assert.equal(saved.get('dsh-bots:width:rail'), 'invalid', 'resizing the right pane does not write the rail width');
    }
  });
}

test('the chat column widens by both edges at once, is remembered, and a double click goes back to the default (#44)', async (t) => {
  const key = 'dsh-bots:width:chat';
  const saved = new Map([['dsh-bots:width:thread', '500']]);
  const shim = (name, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  };
  shim('localStorage', { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) });
  shim('ResizeObserver', class {
    constructor(measure) { this.measure = measure; }
    observe(el) {
      el.resize = () => this.measure([{ contentRect: { width: el.clientWidth } }]);
      el.resize();
    }
    disconnect() {}
  });
  const v = await threadsChat();
  const column = () => findAll(v.tree, (n) => n.props.id === 'dshb-chat-column')[0];
  const edge = (side) => findAll(v.tree, (n) => n.props['data-dsh-bots-chat-edge'] === side)[0]?.props;
  const width = () => column().props.style?.['--dshb-chat-width'];
  // Not measured yet: no edges, and the column keeps the default.
  assert.equal(edge('right'), undefined);
  assert.equal(width(), undefined);
  const el = { clientWidth: 1600 };
  column().props.ref(el);
  await v.rerender();
  // The messages, a bot's words, the working row and the composer all follow the column; the thread does not.
  const CHAT = 'var(--dshb-chat-width, 880px)';
  const within = (attr) => findAll(column(), (n) => n.props.style?.maxWidth === CHAT && findAll(n, (c) => c.props[attr] !== undefined).length > 0).length;
  assert.ok(within('data-dsh-bots-msg') > 0, 'the message list');
  assert.ok(within('data-dsh-bots-composer') > 0, 'the composer');
  assert.ok(findAll(column(), (n) => n.props.style?.maxWidth === `calc(${CHAT} - 120px)`).length > 0, 'a bot message keeps 760 of the default 880');
  assert.equal(findAll(column(), (n) => n.props.style?.maxWidth === 880 || n.props.style?.maxWidth === 760).length, 0);

  const right = edge('right');
  assert.equal(right.role, 'separator');
  assert.equal(right.tabIndex, 0);
  assert.equal(right['aria-controls'], column().props.id);
  assert.equal(right['aria-valuenow'], 880);
  assert.equal(right['aria-valuemax'], 1600 - 48, 'as wide as the chat but for its padding');
  assert.equal(edge('left')['aria-hidden'], 'true', 'one separator for the keyboard');
  assert.equal(edge('left').tabIndex, undefined);
  assert.equal(width(), '880px');

  const pointer = (x) => ({ pointerId: 1, isPrimary: true, button: 0, clientX: x, currentTarget: { setPointerCapture() {} } });
  edge('right').onPointerDown(pointer(1200));
  edge('right').onPointerMove(pointer(1300));
  await v.rerender(1);
  assert.equal(width(), '1080px', 'the column stays centred: both edges move');
  edge('right').onPointerUp(pointer(1300));
  await v.rerender(1);
  assert.equal(saved.get(key), '1080');
  edge('left').onPointerDown(pointer(300));
  edge('left').onPointerMove(pointer(250));
  edge('left').onPointerUp(pointer(250));
  await v.rerender(1);
  assert.equal(width(), '1180px', 'the left edge widens it outward too');
  assert.equal(saved.get(key), '1180');
  edge('right').onPointerDown(pointer(500));
  edge('right').onPointerUp(pointer(500));
  edge('right').onPointerDown(pointer(500));
  edge('right').onPointerMove(pointer(-500));
  edge('right').onPointerUp(pointer(-500));
  await v.rerender(1);
  assert.equal(width(), '640px', 'never narrower than 640');

  const keys = (key) => edge('right').onKeyDown({ key, preventDefault() {}, stopPropagation() {} });
  keys('End');
  await v.rerender(1);
  assert.equal(width(), '1552px');
  keys('ArrowLeft');
  await v.rerender(1);
  assert.equal(saved.get(key), '1520');
  keys('Home');
  await v.rerender(1);
  assert.equal(width(), '640px');
  keys('ArrowRight');
  await v.rerender(1);
  assert.equal(saved.get(key), '672');
  keys('End');
  await v.rerender(1);

  // A narrower chat clamps the width for now, and keeps what you chose for when it is wide again.
  const resize = async (px) => { el.clientWidth = px; el.resize(); await v.rerender(1); };
  await resize(1000);
  assert.equal(width(), '952px');
  assert.equal(saved.get(key), '1552');
  await resize(688);
  assert.equal(edge('right'), undefined, 'no edges without room to change it');
  assert.equal(width(), undefined);
  await resize(1600);
  assert.equal(width(), '1552px');

  // The edges lie over the chat's padding: a wheel there scrolls the chat.
  const box = { scrollTop: 100, clientHeight: 400 };
  mainOf(v.tree).props.ref.current = box;
  edge('left').onWheel({ deltaY: 30, deltaMode: 0 });
  edge('right').onWheel({ deltaY: 2, deltaMode: 1 });
  assert.equal(box.scrollTop, 162);
  mainOf(v.tree).props.ref.current = null;

  edge('right').onDoubleClick();
  await v.rerender(1);
  assert.equal(width(), '880px');
  assert.equal(saved.has(key), false);
  assert.equal(saved.get('dsh-bots:width:thread'), '500', 'the panes keep their own widths');
});

test('the Tasks and Needs content column is the chat column width and follows a drag of its edge (#120)', async (t) => {
  const key = 'dsh-bots:width:chat';
  const saved = new Map();
  const shim = (name, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  };
  shim('localStorage', { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) });
  shim('ResizeObserver', class {
    constructor(measure) { this.measure = measure; }
    observe(el) { el.resize = () => this.measure([{ contentRect: { width: el.clientWidth } }]); el.resize(); }
    disconnect() {}
  });
  const v = await threadsChat();
  const CHAT = 'var(--dshb-chat-width, 880px)';
  const content = (attr) => findAll(v.tree, (n) => n.props[attr] !== undefined)[0];
  const column = () => findAll(v.tree, (n) => n.props.id === 'dshb-chat-column')[0];

  // Default: both pages use the chat column's default width.
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender();
  assert.equal(content('data-dsh-bots-tasks-col').props.style.maxWidth, CHAT);
  click(v.tree, 'data-dsh-bots-needs-entry');
  await v.rerender();
  assert.equal(content('data-dsh-bots-needs-col').props.style.maxWidth, CHAT);

  // Drag the chat's edge: both pages follow the width the chat was set to.
  click(v.tree, 'data-dsh-bots-row', 'bot-a');
  await v.rerender();
  column().props.ref({ clientWidth: 1600 });
  await v.rerender();
  const pointer = (x) => ({ pointerId: 1, isPrimary: true, button: 0, clientX: x, currentTarget: { setPointerCapture() {} } });
  const right = () => findAll(v.tree, (n) => n.props['data-dsh-bots-chat-edge'] === 'right')[0].props;
  right().onPointerDown(pointer(1200));
  right().onPointerMove(pointer(1300));
  await v.rerender(1);
  right().onPointerUp(pointer(1300));
  await v.rerender(1);
  assert.equal(saved.get(key), '1080');
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender();
  assert.equal(content('data-dsh-bots-tasks-col').props.style.maxWidth, '1080px');
  click(v.tree, 'data-dsh-bots-needs-entry');
  await v.rerender();
  assert.equal(content('data-dsh-bots-needs-col').props.style.maxWidth, '1080px');
  v.hooks.runCleanups();
});

test('a task and a need detail page also take the chat column width (#120)', async (t) => {
  const saved = new Map([['dsh-bots:width:chat', '1080']]);
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) },
  });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage);

  const v = await openView('data-dsh-bots-tasks-entry');
  click(v.tree, 'data-dsh-bots-task', 'tquestion');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-col'] !== undefined)[0].props.style.maxWidth, '1080px');
  v.hooks.runCleanups();

  const w = await openView('data-dsh-bots-needs-entry');
  click(w.tree, 'data-dsh-bots-need', 'nwaiting1');
  await w.rerender();
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-col'] !== undefined)[0].props.style.maxWidth, '1080px');
  w.hooks.runCleanups();
});

test('task and need detail pages resize directly on their own drag edges and persist the shared width (DBOTS-130, #176)', async (t) => {
  const key = 'dsh-bots:width:chat';
  const saved = new Map();
  const shim = (name, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  };
  shim('localStorage', { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) });
  shim('ResizeObserver', class {
    constructor(measure) { this.measure = measure; }
    // The scrolling host carries 24px of side padding, so its content box is 48px narrower than its client width:
    // a fix that reads the content box instead of the client width must show up here as 48px less room.
    observe(el) { el.resize = () => this.measure([{ target: el, contentRect: { width: el.clientWidth - 48 } }]); el.resize(); }
    disconnect() {}
  });
  const pointer = (x) => ({ pointerId: 1, isPrimary: true, button: 0, clientX: x, currentTarget: { setPointerCapture() {} } });

  const v = await openView('data-dsh-bots-tasks-entry');
  // The Tasks page itself has drag edges before opening a task.
  const root = () => findAll(v.tree, (n) => n.props['data-dsh-bots-tasks'] !== undefined)[0];
  root().props.ref?.({ clientWidth: 1600 });
  const taskEdge = (side) => findAll(v.tree, (n) => n.props['data-dsh-bots-col-edge'] === side)[0].props;
  // Simulate the parent scroll container measurement via the content column ref's parentElement.
  const colNode = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-col'] !== undefined || n.props['data-dsh-bots-need-col'] !== undefined || n.props['data-dsh-bots-tasks-col'] !== undefined)[0];
  colNode().props.ref({ clientWidth: 880, parentElement: { clientWidth: 1600 } });
  await v.rerender();
  assert.equal(taskEdge('right').role, 'separator');
  assert.equal(taskEdge('right')['aria-valuenow'], 880);
  // These edges sit inside the scrolling box, so the wheel is left to it: a manual scrollTop would double it.
  assert.equal(taskEdge('right').onWheel, undefined, 'no wheel handler on a page edge');
  assert.equal(taskEdge('left').onWheel, undefined, 'no wheel handler on a page edge');
  taskEdge('right').onPointerDown(pointer(1200));
  taskEdge('right').onPointerMove(pointer(1280));
  await v.rerender(1);
  assert.equal(colNode().props.style.maxWidth, '1040px', 'the column widens live during the drag');
  taskEdge('right').onPointerUp(pointer(1280));
  await v.rerender(1);
  assert.equal(saved.get(key), '1040', 'remembered under the shared chat width key');

  // The host's padding is not the column's loss: at 700px the column still has 652px to use, above the 640px floor,
  // so the edges stay (counting the content box instead hid them 48px too early).
  colNode().props.ref({ clientWidth: 880, parentElement: { clientWidth: 700 } });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-col-edge'] !== undefined).length, 2, 'the edges stay on a 700px page');
  colNode().props.ref({ clientWidth: 640, parentElement: { clientWidth: 679 } });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-col-edge'] !== undefined).length, 0, 'the edges go once the column cannot beat its floor');
  colNode().props.ref({ clientWidth: 880, parentElement: { clientWidth: 1600 } });
  await v.rerender(1);

  // Open a task detail and drag its left edge directly on the detail page.
  click(v.tree, 'data-dsh-bots-task', 'tquestion');
  await v.rerender();
  colNode().props.ref({ clientWidth: 1040, parentElement: { clientWidth: 1600 } });
  await v.rerender();
  const dEdge = (side) => findAll(v.tree, (n) => n.props['data-dsh-bots-col-edge'] === side)[0].props;
  assert.equal(dEdge('right')['aria-valuenow'], 1040);
  dEdge('left').onPointerDown(pointer(400));
  dEdge('left').onPointerMove(pointer(350));
  dEdge('left').onPointerUp(pointer(350));
  await v.rerender(1);
  assert.equal(colNode().props.style.maxWidth, '1140px');
  assert.equal(saved.get(key), '1140');

  // Keyboard on the right edge and double-click reset.
  dEdge('right').onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  await v.rerender(1);
  assert.equal(saved.get(key), '1172');
  dEdge('right').onDoubleClick();
  await v.rerender(1);
  assert.equal(colNode().props.style.maxWidth, 'var(--dshb-chat-width, 880px)', 'back to the default column');
  assert.equal(saved.has(key), false);
  v.hooks.runCleanups();

  // Need detail page has its own edges too.
  const w = await openView('data-dsh-bots-needs-entry');
  click(w.tree, 'data-dsh-bots-need', 'nwaiting1');
  await w.rerender();
  const needCol = findAll(w.tree, (n) => n.props['data-dsh-bots-need-col'] !== undefined)[0];
  needCol.props.ref({ clientWidth: 880, parentElement: { clientWidth: 1600 } });
  await w.rerender();
  const nEdge = findAll(w.tree, (n) => n.props['data-dsh-bots-col-edge'] === 'right')[0].props;
  nEdge.onPointerDown(pointer(1100));
  nEdge.onPointerMove(pointer(1200));
  nEdge.onPointerUp(pointer(1200));
  await w.rerender(1);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-need-col'] !== undefined)[0].props.style.maxWidth, '1080px');
  assert.equal(saved.get(key), '1080');
  w.hooks.runCleanups();
});

for (const area of ['chat', 'thread', 'ticket']) {
  test(`IME in ${area}: editing only updates the composer and Enter sends the committed text once`, async () => {
    const v = await threadsChat();
    if (area === 'ticket') {
      click(v.tree, 'data-dsh-bots-tasks-entry');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-task', 'tquestion');
    } else if (area === 'thread') {
      click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
    }
    await v.rerender();
    const prefix = area === 'chat' ? 'data-dsh-bots-' : `data-dsh-bots-${area}-`;
    const box = () => findAll(v.tree, (n) => n.props[`${prefix}composer`])[0].props;
    const sends = () => v.posts.filter((p) => p.path.endsWith(area === 'ticket' ? '/message' : '/send'));
    const updates = [];
    for (const value of ['n', 'ni', 'nihao']) {
      v.hooks.onStateChange = (owner) => updates.push(owner);
      box().onChange({ target: { value } });
      delete v.hooks.onStateChange;
      await v.rerender(1);
      assert.equal(box().value, value);
    }
    assert.ok(updates.length > 0);
    assert.deepEqual(updates.filter((owner) => ['ChatTab', 'ThreadPane', 'TicketDetail'].includes(owner)), []);
    const nativeEnter = { key: 'Enter', preventDefault: () => assert.fail('the browser handles this Enter') };
    box().onKeyDown({ ...nativeEnter, nativeEvent: { isComposing: true } });
    box().onKeyDown({ ...nativeEnter, isComposing: true });
    box().onChange({ target: { value: '你好' } });
    await v.rerender(1);
    box().onKeyDown({ ...nativeEnter, shiftKey: true });
    assert.equal(sends().length, 0);
    box().onChange({ target: { value: '你好\n世界' } });
    await v.rerender(1);
    assert.equal(box().rows, 2);
    box().onKeyDown({ key: 'Enter', preventDefault() {} });
    await v.rerender();
    assert.deepEqual(sends().map((p) => p.body.text), ['你好\n世界']);
    assert.equal(box().value, '');
    assert.equal(box().rows, 1);
  });
}

test('a file-only thread reply leaves the draft in the main chat alone', async () => {
  const v = await threadsChat();
  const chat = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
  chat().onChange({ target: { value: '稍后发送' } });
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const file = { name: 'notes.txt', path: '/tmp/notes.txt', type: 'text/plain' };
  findAll(pane(v.tree), (n) => n.props.className === 'dshb-composer')[0].props.onDrop({ dataTransfer: { types: ['Files'], files: [file] } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-thread-send', 'pbeijing1');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body), [{ to: 'bot-a', replyTo: 'pbeijing1', text: '', files: ['/tmp/notes.txt'] }]);
  assert.equal(chat().value, '稍后发送');
});

test('a task keeps the draft until the host accepts the message', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-task', 'tquestion');
  await v.rerender();
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer'])[0].props;
  const send = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-send'])[0].props;
  const base = globalThis.fetch;
  let reply;
  const pending = new Promise((resolve) => { reply = resolve; });
  globalThis.fetch = (url, init) => String(url).endsWith('/message') ? pending : base(url, init);
  box().onChange({ target: { value: '选蓝色' } });
  await v.rerender(1);
  send().onClick();
  await v.rerender(1);
  assert.equal(send().disabled, true);
  assert.equal(box().value, '选蓝色');
  reply({ ok: true, json: async () => ({ ok: false, reason: 'Not sent' }) });
  await v.rerender();
  assert.equal(send().disabled, false);
  assert.equal(box().value, '选蓝色');
  globalThis.fetch = base;
  send().onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/message')).body, { text: '选蓝色' });
  assert.equal(box().value, '');
});

test('issue #124: an unsent chat draft survives leaving the view and coming back', async () => {
  const v = await threadsChat();
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0]?.props;
  box().onChange({ target: { value: '还没写完的草稿' } });
  await v.rerender(1);
  assert.equal(box().value, '还没写完的草稿');

  // Another tab of the same bot, then back to chat.
  click(v.tree, 'data-dsh-bots-tab', 'profile');
  await v.rerender();
  assert.equal(box(), undefined, 'the chat tab is unmounted');
  click(v.tree, 'data-dsh-bots-tab', 'chat');
  await v.rerender();
  assert.equal(box().value, '还没写完的草稿', 'the draft is back after a tab switch');

  // Another bot's chat has no draft of its own; this bot's draft is still there when coming back.
  click(v.tree, 'data-dsh-bots-row', 'bot-b');
  await v.rerender();
  assert.equal(box().value, '', "another bot's chat starts empty");
  click(v.tree, 'data-dsh-bots-row', 'bot-a');
  await v.rerender();
  assert.equal(box().value, '还没写完的草稿', 'the draft is back after switching bots');

  // Another view (the tasks list) and back.
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender();
  assert.equal(box(), undefined);
  click(v.tree, 'data-dsh-bots-row', 'bot-a');
  await v.rerender();
  assert.equal(box().value, '还没写完的草稿', 'the draft is back after another view');

  // Sending clears the draft for good: it does not come back after the chat is mounted again.
  box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.equal(box().value, '');
  click(v.tree, 'data-dsh-bots-tab', 'profile');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-tab', 'chat');
  await v.rerender();
  assert.equal(box().value, '', 'a sent draft stays gone');
  v.hooks.runCleanups();
});

test('issue #124: a task composer draft also survives leaving its detail and reopening it', async () => {
  const v = await mountTaskDetail('tquestion');
  try {
    await v.rerender();
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion')[0]?.props;
    box().onChange({ target: { value: '先想好的回答' } });
    await v.rerender(1);
    assert.equal(box().value, '先想好的回答');
    click(v.tree, 'data-dsh-bots-tasks-back');
    await v.rerender();
    assert.equal(box(), undefined, 'the task detail is closed');
    click(v.tree, 'data-dsh-bots-task', 'tquestion');
    await v.rerender();
    assert.equal(box().value, '先想好的回答', 'the draft is back');
  } finally {
    v.restore();
    v.hooks.runCleanups();
  }
});

test('threads: the chat lists a reply where it was said, quoting what it answers unless that is just above; a message with a thread gets a link', async () => {
  // Bob's answer later in the thread, after the chat moved on: it quotes again.
  const late = { id: 'r3', from: 'bot-b', to: 'user', chat: 'bot-a', text: 'Chaoyang is the same.', at: T0 + 9 * MIN, kind: 'reply', topic: 'pbeijing1', thread: 'panel:sess-a:pbeijing1', quote: { id: 'pq1haidia', from: 'user', text: 'Does Haidian differ?' } };
  const v = await threadsChat({ items: [...mainItems(), late] });
  const main = mainOf(v.tree);
  assert.deepEqual(attrs(main, 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'r3']);
  // Your reply quotes the Beijing message; Bob's answer right under it goes without; his later one quotes you.
  assert.deepEqual(attrs(main, 'data-dsh-bots-quoted'), ['pbeijing1', 'pq1haidia']);
  const quoted = (id) => collect(findAll(main, (n) => n.props['data-dsh-bots-quoted'] === id)[0]).join('');
  assert.equal(quoted('pbeijing1'), 'You: Look up the Beijing work residence permit');
  assert.equal(quoted('pq1haidia'), 'You: Does Haidian differ?');
  const [mine] = findAll(main, (n) => n.props['data-dsh-bots-msg-id'] === 'pq1haidia');
  assert.match(collect(mine).join(' '), /Look up the Beijing work residence permit .*Does Haidian differ\?/);
  const [bob] = findAll(main, (n) => n.props['data-dsh-bots-msg-id'] === 'r3');
  assert.match(collect(bob).join(' '), /Bob .*Does Haidian differ\? .*Chaoyang is the same\./);
  // A link under a message with a thread: how many replies; one with no reply yet whose task works says it is replying.
  assert.deepEqual(attrs(main, 'data-dsh-bots-thread-bar'), ['pbeijing1', 'r1']);
  const bar = (id) => collect(findAll(main, (n) => n.props['data-dsh-bots-thread-bar'] === id)[0]).join(' ');
  assert.equal(bar('pbeijing1'), '3 replies');
  assert.equal(bar('r1'), 'Thread Replying…');
  assert.deepEqual(attrs(main, 'data-dsh-bots-thread-running'), ['r1']);
  // A quote opens its thread.
  click(v.tree, 'data-dsh-bots-quoted', 'pq1haidia');
  await v.rerender();
  assert.equal(pane(v.tree)?.props['data-dsh-bots-thread-pane'], 'pbeijing1');
  v.hooks.runCleanups();
});

test('threads: Reply quotes the message above the composer; what is sent shows at the end of the chat quoting it, and the next message goes to the chat', async () => {
  const v = await threadsChat();
  // Every message offers Reply (yours, the bots', a thread's).
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-reply-to'), CHAT_IDS);
  click(v.tree, 'data-dsh-bots-reply-to', 'general');
  await v.rerender(1);
  assert.equal(pane(v.tree), undefined);
  const quoteBar = () => findAll(v.tree, (n) => n.props['data-dsh-bots-quote'] !== undefined);
  assert.match(collect(quoteBar()[0]).join(' '), /Replying to Ada .*Morning, all quiet otherwise\./);
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
  assert.equal(box().props.placeholder, 'Message @ada');
  box().props.onChange({ target: { value: 'Tell me tomorrow too' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Tell me tomorrow too', replyTo: 'general' });
  assert.equal(quoteBar().length, 0);
  // At the end of the chat, queued, quoting Ada's message.
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'psent0001']);
  const [sent] = findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0001');
  assert.match(collect(sent).join(' '), /Ada: .*Morning, all quiet otherwise\. .*Tell me tomorrow too .*Queued/);
  // The next message goes to the chat itself.
  box().props.onChange({ target: { value: 'Something else' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Something else' });
  assert.equal(findAll(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0002')[0], (n) => n.props['data-dsh-bots-quoted'] !== undefined).length, 0);
  // Escape drops a quote.
  click(v.tree, 'data-dsh-bots-reply-to', 'r1');
  await v.rerender(1);
  assert.equal(quoteBar().length, 1);
  box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
  await v.rerender(1);
  assert.equal(quoteBar().length, 0);
  v.hooks.runCleanups();
});

test('threads: a link opens the thread on its own; its composer answers the root or a message picked inside, and both show in the chat too', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const p = pane(v.tree);
  assert.ok(p, 'the thread pane');
  assert.ok(v.gets.some((g) => /messages\?limit=500&bot=bot-a&topic=pbeijing1$/.test(g)), 'it polls its thread');
  // Root, a divider with the count, the replies in order; Bob's answer in full; the thread's task; no quote of the root.
  assert.deepEqual(attrs(p, 'data-dsh-bots-msg-id'), ['pbeijing1', 'pq1haidia', 'r2']);
  assert.deepEqual(attrs(p, 'data-dsh-bots-thread-count'), [2]);
  assert.match(collect(p).join(' '), /Thread .*Look up the Beijing work residence permit .*2 replies .*Does Haidian differ\? .*three conditions/);
  assert.deepEqual(attrs(p, 'data-dsh-bots-thread-tasks'), [1]);
  assert.deepEqual(attrs(p, 'data-dsh-bots-quoted'), []);
  const composer = () => findAll(v.tree, (n) => n.props['data-dsh-bots-thread-composer'] === 'pbeijing1')[0];
  assert.equal(composer().props.placeholder, 'Reply in this thread');
  composer().props.onChange({ target: { value: 'Thanks, and Chaoyang?' } });
  await v.rerender(1);
  composer().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Thanks, and Chaoyang?', replyTo: 'pbeijing1' });
  // Reply on Bob's answer quotes it; the message stays in this thread and answers it.
  click(pane(v.tree), 'data-dsh-bots-reply-to', 'r2');
  await v.rerender(1);
  assert.equal(pane(v.tree).props['data-dsh-bots-thread-pane'], 'pbeijing1');
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-thread-quote'] === 'r2')[0]).join(' '), /Replying to Bob .*Beijing permit: three conditions\./);
  composer().props.onChange({ target: { value: 'Which social insurance?' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-thread-send', 'pbeijing1');
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/send')).at(-1).body, { to: 'bot-a', text: 'Which social insurance?', replyTo: 'r2' });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-thread-quote'] !== undefined).length, 0);
  // In the thread, the one that answers Bob quotes him; in the chat, both quote what they answer.
  assert.deepEqual(attrs(pane(v.tree), 'data-dsh-bots-quoted'), ['r2']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), [...CHAT_IDS, 'psent0001', 'psent0002']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-quoted'), ['pbeijing1', 'pbeijing1', 'r2']);
  click(v.tree, 'data-dsh-bots-thread-close', 'pbeijing1');
  await v.rerender();
  assert.equal(pane(v.tree), undefined);
  v.hooks.runCleanups();
});

test('threads: a message shows at once as queued, the Host copy replaces it; a failed one turns red and sends again', async () => {
  let fail = true;
  let release;
  const gate = new Promise((r) => (release = r));
  const v = await threadsChat({
    send: (body) => (fail ? { ok: false, reason: 'HTTP 500' } : { ok: true, sessionId: 'sess-a', message: { id: 'psent0009', from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: body.text, at: Date.now(), pending: true } }),
  });
  // A Host copy of an earlier message that is still waiting for the bot reads as queued.
  v.host.items = [...mainItems(), { id: 'pqueued01', from: 'user', to: 'bot-a', chat: 'bot-a', kind: 'user', text: 'Still waiting', at: Date.now(), pending: true }];
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
  // The send is slow: the bubble is there before the Host answers.
  const slow = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/send')) await gate;
    return slow(url, init);
  };
  box().props.onChange({ target: { value: 'Shenzhen too' } });
  await v.rerender(1);
  box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
  let tree = await v.rerender(1);
  const local = findAll(tree, (n) => n.props['data-dsh-bots-msg'] === 'user' && n.props['data-local'] === 'true');
  assert.equal(local.length, 1, 'shown before the Host answers');
  assert.match(collect(local[0]).join(' '), /Shenzhen too .*Queued/);
  assert.equal(box().props.value, '', 'the composer is free for the next message');
  release();
  tree = await v.rerender();
  // It failed: red, with Send again.
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined).length, 1);
  assert.match(collect(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined)[0]).join(' '), /Not sent/);
  fail = false;
  click(tree, 'data-dsh-bots-resend');
  tree = await v.rerender();
  const sends = v.posts.filter((x) => x.path.endsWith('/send'));
  assert.deepEqual(sends.map((x) => x.body), [{ to: 'bot-a', text: 'Shenzhen too' }, { to: 'bot-a', text: 'Shenzhen too' }]);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-send-failed'] !== undefined).length, 0);
  // The Host's copy took its place in the main chat: its id, still queued.
  assert.equal(findAll(mainOf(tree), (n) => n.props['data-dsh-bots-msg-id'] === 'psent0009').length, 1);
  assert.equal(findAll(tree, (n) => n.props['data-local'] === 'true' && n.props['data-dsh-bots-msg-id'] !== 'psent0009').length, 0);
  assert.deepEqual(attrs(tree, 'data-dsh-bots-pending').sort(), ['pqueued01', 'psent0009']);
  v.hooks.runCleanups();
});

test('threads: rows of 0.9 read as the chat they were, with no quotes and no link: the replies are right under their root', async () => {
  const items = [
    { id: 'pold00001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Old topic root', at: T0, kind: 'user', topic: 'pold00001', thread: 'panel:sess-a:pold00001' },
    { id: 'rold1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Old answer inside', at: T0 + 1000, kind: 'reply', topic: 'pold00001', thread: 'panel:sess-a:pold00001' },
    { id: 'pmoved001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Moved in', at: T0 + 2000, kind: 'user', topic: 'pmoved001', movedTo: 'pold00001' },
    { id: 'after', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Later in the chat', at: T0 + 3000, kind: 'reply' },
  ];
  const v = await threadsChat({ items, replies: {}, threads: {} });
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-msg-id'), ['pold00001', 'rold1', 'pmoved001', 'after']);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-quoted'), []);
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-thread-bar'), []);
  v.hooks.runCleanups();
  // A later reply away from its root brings the link back, and the thread holds them all.
  const late = { id: 'plate0001', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'One more thing', at: T0 + 4000, kind: 'user', topic: 'pold00001', thread: 'panel:sess-a:pold00001' };
  const w = await threadsChat({ items: [...items, late], replies: {}, threads: {} });
  assert.deepEqual(attrs(mainOf(w.tree), 'data-dsh-bots-thread-bar'), ['pold00001']);
  assert.equal(collect(findAll(w.tree, (n) => n.props['data-dsh-bots-thread-bar'] === 'pold00001')[0]).join(' '), '3 replies');
  click(w.tree, 'data-dsh-bots-thread-bar', 'pold00001');
  await w.rerender();
  assert.deepEqual(attrs(pane(w.tree), 'data-dsh-bots-msg-id'), ['pold00001', 'rold1', 'pmoved001', 'plate0001']);
  assert.deepEqual(attrs(pane(w.tree), 'data-dsh-bots-moved-in'), ['pmoved001']);
  w.hooks.runCleanups();
});

test('threads: a teammate answering in a thread shows its own face and its task; a finished answer is just the answer, no status', async () => {
  const v = await threadsChat();
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const p = pane(v.tree);
  const [answer] = findAll(p, (n) => n.props['data-dsh-bots-msg-id'] === 'r2');
  assert.equal(answer.props['data-dsh-bots-worker'], 'bot-b');
  assert.match(collect(answer).join(' '), /Bob .*@bob /);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-report'] === 'done').length, 0);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-worker-task'] === 'tdone0001').length, 1);
  assert.equal(findAll(answer, (n) => n.props['data-dsh-bots-task-card'] === 'tdone0001').length, 1);
  // Your own reply in the thread is no worker's.
  assert.equal(findAll(p, (n) => n.props['data-dsh-bots-msg-id'] === 'pq1haidia')[0].props['data-dsh-bots-worker'], undefined);
  v.hooks.runCleanups();
});

test('chat: work a bot hands itself is not shown as a message to itself; while it works the chat shows the bot at work, what it does now', async () => {
  const state = { bots: BOTS.map((b) => (b.id === 'bot-a' ? { ...b, status: 'idle' } : b)), taskActivity: { tself0001: { ...SEARCHING, botId: 'bot-a', title: 'Beijing weather' } } };
  const items = [
    { id: 'pweather1', from: 'user', to: 'bot-a', chat: 'bot-a', text: 'Study the Beijing weather', at: T0, kind: 'user', thread: 'panel:sess-a' },
    { id: 'dself1', from: 'bot-a', to: 'bot-a', text: 'Task: look up the weather in Beijing for the coming weeks…', at: T0 + 5000, kind: 'dm', ticket: 'tself0001' },
    { id: 'ack1', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'Let me look into it, back in a few minutes.', at: T0 + 6000, kind: 'reply', thread: 'panel:sess-a' },
    { id: 'dbob1', from: 'bot-a', to: 'bot-b', text: 'Check the air quality too', at: T0 + 7000, kind: 'dm', ticket: 'tbob0001' },
  ];
  const v = await threadsChat({ items, replies: {}, threads: {}, state });
  const main = mainOf(v.tree);
  assert.deepEqual(attrs(main, 'data-dsh-bots-msg-id'), ['pweather1', 'ack1']);
  // Handing work to a teammate still shows, as a line between bots.
  assert.match(collect(main).join(' '), /Ada .*Bob/);
  assert.doesNotMatch(collect(main).join(' '), /look up the weather in Beijing/);
  const [working] = findAll(main, (n) => n.props['data-dsh-bots-working'] === 'bot-a');
  assert.ok(working, 'Ada at work');
  assert.match(collect(working).join(' '), /Shanghai hukou 2026/);
  v.hooks.runCleanups();
});

/** Give a mounted page a viewport, and run the panel's polling callbacks on demand. */
function receiptScreen(t) {
  const timers = [];
  t.mock.method(globalThis, 'setInterval', (fn, ms) => timers.push({ fn, ms }));
  t.mock.method(globalThis, 'clearInterval', () => {});
  const events = { addEventListener() {}, removeEventListener() {} };
  const doc = { ...events, visibilityState: 'visible', elementFromPoint: () => doc.target };
  const rect = (top, bottom) => ({ top, bottom, left: 0, right: 100 });
  const box = { ...events, clientHeight: 100, getBoundingClientRect: () => rect(0, 100), contains: (el) => el === box, querySelector: () => null };
  t.after(() => { delete globalThis.document; });
  return {
    attach(node, rows = []) {
      Object.assign(window, events, { innerHeight: 100 });
      globalThis.document = doc;
      doc.target = box;
      box.querySelectorAll = () => rows.map(([id, top]) => ({ getAttribute: () => id, getBoundingClientRect: () => rect(top, top + 30), contains: (el) => el === box }));
      node.props.ref.current = box;
    },
    hidden(hide) { doc.visibilityState = hide ? 'hidden' : 'visible'; },
    covered(cover) { doc.target = cover ? null : box; },
    poll(ms) { timers.filter((x) => x.ms === ms).forEach((x) => x.fn()); },
  };
}

test('main chat: a hidden or covered panel keeps new replies unread, then reads only through the visible one', async (t) => {
  const screen = receiptScreen(t);
  const state = { bots: BOTS.map((b) => ({ ...b, unread: b.id === 'bot-a' ? 2 : 0 })) };
  const v = await threadsChat({ state });
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-row-unread'), [2]);
  const rows = [['first', 20], ['second', 110]];
  screen.attach(mainOf(v.tree), rows);
  v.host.items = [...v.host.items, ...rows.map(([id]) => ({ ...mainItems()[2], id, unread: true }))];
  screen.poll(3000);
  screen.hidden(true);
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-unread-start'), ['first']);
  screen.poll(3000);
  assert.deepEqual(v.posts, []);
  screen.hidden(false);
  screen.covered(true);
  screen.poll(3000);
  assert.deepEqual(v.posts, []);
  screen.covered(false);
  screen.poll(3000);
  screen.poll(3000);
  assert.deepEqual(v.posts, [{ path: '/__dsh_bots/messages/seen', body: { bot: 'bot-a', id: 'first' } }]);
  rows[1][1] = 60;
  screen.poll(3000);
  assert.equal(v.posts.at(-1).body.id, 'second');
  v.hooks.runCleanups();
});

test('threads: a thread answering shows the bot at work at the end of the chat; opening one with new replies tells the Host they were read, once', async () => {
  // Ada herself is idle.
  const state = { bots: BOTS.map((b) => (b.id === 'bot-a' ? { ...b, status: 'idle' } : b)) };
  const threads = threadSummaries();
  threads.pbeijing1 = { ...threads.pbeijing1, answering: true };
  const busy = await threadsChat({ threads, state });
  assert.deepEqual(attrs(mainOf(busy.tree), 'data-dsh-bots-working'), ['bot-a']);
  busy.hooks.runCleanups();
  // A task working in a thread is no answer coming in the chat.
  const v = await threadsChat({ state });
  assert.deepEqual(attrs(mainOf(v.tree), 'data-dsh-bots-working'), []);
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  await v.rerender();
  assert.deepEqual(v.posts.filter((x) => x.path.endsWith('/threads/seen')).map((x) => x.body), [{ bot: 'bot-a', root: 'pbeijing1' }]);
  click(v.tree, 'data-dsh-bots-thread-close', 'pbeijing1');
  await v.rerender();
  // A thread with nothing unread is not marked again.
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  assert.equal(v.posts.filter((x) => x.path.endsWith('/threads/seen')).length, 1);
  v.hooks.runCleanups();
});

test('chat: the activity line above the composer unfolds the run behind it (thinking, each tool call, time, failure), appends while it runs, and folds again', async () => {
  const now = Date.now();
  const home = { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: now - 65_000, stepAt: now - 42_000, steps: 3 };
  const RUN = {
    ok: true,
    bot: 'bot-a',
    running: true,
    turn: 7,
    previousTurn: 6,
    facts: { steps: 3, startedAt: now - 65_000 },
    items: [
      { kind: 'reasoning', text: 'The suite fails on Safari only; check the cookie flags first.', key: 's1.0', turn: 7, step: 1, at: now - 64_000 },
      { kind: 'tool', name: 'bash', detail: 'npm test', args: '{"command":"npm test"}', key: 's2.0', turn: 7, step: 1, at: now - 63_000, ms: 4200 },
      { kind: 'result', text: '1 failing: cookie SameSite', key: 's3.0', turn: 7, step: 1, at: now - 58_000 },
      { kind: 'tool', name: 'read', detail: 'session.ts', args: '{"path":"src/session.ts"}', key: 's4.0', turn: 7, step: 2, at: now - 50_000, ms: 30, failed: true },
    ],
    count: 4,
  };
  await withLive({ state: { at: now, chatRun: { 'bot-a': RUN } }, bots: [{ status: 'running', activity: home }, { status: 'idle' }, { status: 'idle' }] }, () =>
    withFixtures(DELEGATIONS, async () => {
      // The run is read again on a timer while it runs: keep the timers, and fire them by hand.
      const timers = [];
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      globalThis.setInterval = (fn) => timers.push(fn);
      globalThis.clearInterval = () => {};
      const tick = async () => {
        for (const fn of [...timers]) fn();
        await flush();
      };
      // No session seats: the body is the task page's own step timeline.
      const v = await openTab('chat', 'bot-a', {}, nativePrimitives());
      await v.rerender();
      // Folded: exactly the line it always was, now with a chevron, and no steps.
      const [row] = findAll(v.tree, (n) => n.props['data-dsh-bots-working'] === 'bot-a');
      assert.ok(row, 'the activity line');
      assert.match(collect(row).join(''), /^ADAdaRunning npm test · 4[23]s/);
      assert.equal(row.props['aria-expanded'], false);
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-run']).length, 0, 'no steps while folded');
      // Unfolded: the same steps the task page shows, through the same components.
      row.props.onClick();
      await v.rerender();
      const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-process'] === 'bot-a');
      assert.ok(panel, 'the run unfolded into the task page\'s step timeline');
      assert.deepEqual(findAll(panel, (n) => n.props['data-dsh-bots-process-step']).map((n) => n.props['data-dsh-bots-process-step']), ['reasoning', 'tool', 'result', 'tool']);
      assert.ok(findAll(panel, (n) => n.props['data-native-disclosure']).length >= 2, 'the native DisclosureRow atoms');
      const text = collect(panel).join(' ');
      assert.match(text, /The suite fails on Safari only/, 'the thought is shown');
      assert.match(text, /npm test/, 'the tool and what it worked on');
      // An output row is folded at first (its summary is empty), and unfolds to what came back.
      const [resultRow] = findAll(panel, (n) => n.props['data-dsh-bots-process-step'] === 'result');
      resultRow.props.onToggle();
      await v.rerender();
      const [panelR] = findAll(v.tree, (n) => n.props['data-dsh-bots-process'] === 'bot-a');
      assert.match(collect(panelR).join(' '), /1 failing: cookie SameSite/, 'the output came back');
      // A failed step is marked as such.
      assert.ok(findAll(panel, (n) => n.props['data-dsh-bots-process-failed']).length >= 1, 'the failed call is marked');
      // A tool row unfolds to its arguments (the native CodeBlock when the host has one).
      const [firstTool] = findAll(panel, (n) => n.props['data-dsh-bots-process-step'] === 'tool');
      firstTool.props.onToggle();
      await v.rerender();
      const [panel2] = findAll(v.tree, (n) => n.props['data-dsh-bots-process'] === 'bot-a');
      assert.match(collect(panel2).join(' '), /command/, 'its arguments');
      // While it runs the steps are read again: one that arrived meanwhile appends below the others.
      STATE.chatRun['bot-a'] = { ...RUN, facts: { ...RUN.facts, steps: 4 }, items: [...RUN.items, { kind: 'assistant', text: 'Fixed: the cookie now sets SameSite=Lax.', key: 's5.0', turn: 7, step: 3, at: now - 5_000 }], count: 5 };
      await tick();
      await v.rerender(2);
      const [panel3] = findAll(v.tree, (n) => n.props['data-dsh-bots-process'] === 'bot-a');
      const after = findAll(panel3, (n) => n.props['data-dsh-bots-process-step']).map((n) => n.props['data-dsh-bots-process-step']);
      assert.deepEqual(after, ['reasoning', 'tool', 'result', 'tool', 'assistant'], 'the new step appended');
      assert.match(collect(panel3).join(' '), /SameSite=Lax/, 'and it is the new one');
      // Folding it back leaves the line alone.
      findAll(v.tree, (n) => n.props['data-dsh-bots-run-toggle'] === 'bot-a')[0].props.onClick();
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-process']).length, 0, 'folded again');
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      v.hooks.runCleanups();
    }),
  );
});

test('chat: unfolded with the session seats, the run is the native Conversation — the task page\'s own body', async () => {
  const now = Date.now();
  const home = { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: now - 65_000, stepAt: now - 42_000, steps: 3 };
  const RUN = { ok: true, bot: 'bot-a', running: true, turn: 7, facts: { steps: 3 }, items: [{ kind: 'tool', name: 'bash', detail: 'npm test', args: '{}', key: 's1.0', turn: 7, step: 1 }], count: 1 };
  const sessions = fakeSessionController();
  // A host that hands the panel its session seats: the same props a task page gets (embedSeats).
  const saved = { state: { ...STATE }, bot: { ...BOTS[0] } };
  Object.assign(STATE, { at: now, chatRun: { 'bot-a': RUN } });
  Object.assign(BOTS[0], { status: 'running', activity: home });
  const { exports, hooks } = await loadClient({ primitives: nativePrimitives() });
  try {
    const { ctx, seen } = fakeContext({ services: { sessions } });
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    const { props: seats } = embedSeats(seen);
    let tree = await renderSettled(panel, seats, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel(seats);
        await flush();
      }
      hooks.rewind();
      tree = panel(seats);
      return tree;
    };
    findAll(tree, (n) => n.props['data-dsh-bots-row'] === 'bot-a')[0].props.onClick();
    await rerender();
    // Folded: nothing is retained merely by being on the chat.
    assert.deepEqual(sessions.calls, []);
    findAll(tree, (n) => n.props['data-dsh-bots-working'] === 'bot-a')[0].props.onClick();
    await rerender();
    // Unfolded: the task page's own body — the native conversation, never a second step list beside it.
    const [body] = findAll(tree, (n) => n.props['data-dsh-bots-run'] === 'bot-a');
    assert.ok(body, 'the run unfolded');
    assert.equal(findAll(body, (n) => n.props['data-dsh-bots-process']).length, 0, 'no step timeline beside the conversation');
    // The chat's own Session is the one retained, under the task page's own source, and with the
    // `conversation` facet the embedded view is built from (issue #155; the chat's unfold broke the
    // same way as the task page's).
    assert.deepEqual(
      sessions.calls.map((c) => [c.kind, c.sessionId, c.source, c.facets]),
      [['retain', 'sess-a', 'botsTaskView', { conversation: true }]],
    );
    // Leaving the view gives the hold back: being on the chat does not keep the Session alive.
    hooks.runCleanups();
    assert.deepEqual(sessions.calls.map((c) => c.kind), ['retain', 'release']);
  } finally {
    for (const k of Object.keys(STATE)) if (!(k in saved.state)) delete STATE[k];
    Object.assign(STATE, saved.state);
    for (const k of Object.keys(BOTS[0])) if (!(k in saved.bot)) delete BOTS[0][k];
    Object.assign(BOTS[0], saved.bot);
  }
});

test('chat: after its turn ends the activity line stays as a settled line and still unfolds the last run; a chat with no run shows none', async () => {
  const now = Date.now();
  const DONE = {
    ok: true,
    bot: 'bot-a',
    running: false,
    turn: 4,
    facts: { steps: 2, startedAt: now - 90_000, endedAt: now - 60_000, ms: 30_000, status: 'completed' },
    items: [
      { kind: 'reasoning', text: 'Read the issue, then patch the loader.', key: 's1.0', turn: 4, step: 1, at: now - 88_000 },
      { kind: 'tool', name: 'edit', detail: 'loader.ts', args: '{"path":"src/loader.ts"}', key: 's2.0', turn: 4, step: 2, at: now - 80_000, ms: 120 },
    ],
    count: 2,
  };
  // Ada is idle and has a finished turn: the line says what it did, and still unfolds.
  await withLive({ state: { at: now, chatRun: { 'bot-a': DONE } }, bots: [{ status: 'idle' }, { status: 'idle' }, { status: 'idle' }] }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a', {}, nativePrimitives());
      await v.rerender();
      const [settled] = findAll(v.tree, (n) => n.props['data-dsh-bots-run-done'] === 'bot-a');
      assert.ok(settled, 'the settled line');
      const words = collect(settled).join(' ');
      assert.match(words, /Ada/);
      assert.match(words, /step 2 · finished/);
      settled.props.onClick();
      await v.rerender();
      const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-process'] === 'bot-a');
      assert.deepEqual(findAll(panel, (n) => n.props['data-dsh-bots-process-step']).map((n) => n.props['data-dsh-bots-process-step']), ['reasoning', 'tool']);
      assert.match(collect(panel).join(' '), /patch the loader/);
      v.hooks.runCleanups();
    }),
  );
  // A chat whose bot has no run at all keeps exactly the chat it had: no line, nothing to unfold.
  await withLive({ state: { at: now, chatRun: {} }, bots: [{ status: 'idle' }, { status: 'idle' }, { status: 'idle' }] }, () =>
    withFixtures(DELEGATIONS, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-run-wrap']).length, 0, 'no line without a run');
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-run-done']).length, 0);
      v.hooks.runCleanups();
    }),
  );
});

test('threads: a Host that runs another Bots than this page says to restart Harness', async () => {
  const stale = await threadsChat({ state: { botsVersion: '0.9.0' } });
  const [banner] = findAll(stale.tree, (n) => n.props['data-dsh-bots-version-stale'] !== undefined);
  assert.equal(banner?.props['data-dsh-bots-version-stale'], '0.9.0');
  assert.match(collect(banner).join(' '), /Harness still runs Bots 0\.9\.0; this page is 0\.36\.0\. Quit and reopen Harness/);
  stale.hooks.runCleanups();
  for (const state of [{ botsVersion: '0.36.0' }, { version: 7 }, {}]) {
    const v = await threadsChat({ state });
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-version-stale'] !== undefined).length, 0, JSON.stringify(state));
    v.hooks.runCleanups();
  }
});

// DBOTS-142: the rail's foot names both things the page runs on, and no longer offers the repository as an icon.
test('the rail foot shows the Bots version and the Harness kernel the Host reports, and no GitHub mark', async () => {
  const keep = Object.prototype.hasOwnProperty.call(STATE, 'hostVersion') ? STATE.hostVersion : undefined;
  const railFoot = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-about'] === true)[0];
  try {
    STATE.hostVersion = '0.3.0-rc.3';
    const v = await mountPanel();
    const about = railFoot(v.tree);
    assert.ok(about, 'the foot of the rail carries the plugin line');
    assert.equal(collect(about).join(' '), 'v0.36.0 · Kernel 0.3.0-rc.3', 'the plugin version comes first, the kernel after it');
    // The GitHub mark is gone with its link: nothing is left there to click, and no dead anchor remains.
    assert.equal(findAll(about, (n) => n.type === 'a').length, 0, 'no link is drawn at the foot of the rail');
    assert.equal(findAll(about, (n) => n.props['data-kadaliao-repo'] !== undefined).length, 0);
    // Hovering the kernel names it in full.
    assert.equal(findAll(about, (n) => n.props['data-kadaliao-kernel'] === '0.3.0-rc.3')[0].props.title, 'Kernel 0.3.0-rc.3');
    v.hooks.runCleanups();

    // A Host whose runtime did not answer says so, rather than showing nothing or a stopped page.
    STATE.hostVersion = '';
    const unanswered = await mountPanel();
    assert.equal(collect(railFoot(unanswered.tree)).join(' '), 'v0.36.0 · Kernel unknown');
    unanswered.hooks.runCleanups();

    // A Host from before this line existed sends no hostVersion at all: the same unknown, no error.
    delete STATE.hostVersion;
    const older = await mountPanel();
    assert.equal(collect(railFoot(older.tree)).join(' '), 'v0.36.0 · Kernel unknown');
    assert.equal(findAll(railFoot(older.tree), (n) => n.type === 'a').length, 0);
    older.hooks.runCleanups();

    // A value that is not a version — a number, half a version, a word — is unknown too, and never shown as one.
    for (const junk of [123, '0.3', 'garbage', '0.3.0.4', '0.3.0foo']) {
      STATE.hostVersion = junk;
      const v2 = await mountPanel();
      assert.equal(collect(railFoot(v2.tree)).join(' '), 'v0.36.0 · Kernel unknown', JSON.stringify(junk));
      v2.hooks.runCleanups();
    }
  } finally {
    if (keep === undefined) delete STATE.hostVersion;
    else STATE.hostVersion = keep;
  }
});

test('threads: Harness closing the panel over a new topic opens it again; closing it otherwise is left alone', async () => {
  /** A layout whose panelInfo is observable, like Harness's. */
  const layout = () => {
    const subs = new Set();
    const l = {
      info: { activePanelId: 'bots' },
      selected: [],
      selectPanel(id) {
        l.selected.push(id);
        l.info = { activePanelId: id };
      },
      panelInfo: {
        getSnapshot: () => l.info,
        subscribe(fn) {
          subs.add(fn);
          return () => subs.delete(fn);
        },
      },
      close() {
        l.info = { activePanelId: null };
        for (const fn of [...subs]) fn();
      },
    };
    return l;
  };
  // A new topic from here: Harness closes the panel; it comes back, on that bot's chat.
  const a = layout();
  const v = await threadsChat({ services: { layout: a } });
  click(v.tree, 'data-dsh-bots-new-topic', 'chat');
  a.close();
  await flush();
  assert.deepEqual(a.selected, ['bots']);
  v.hooks.runCleanups();
  // Closed by the person, with no topic starting: it stays closed.
  const b = layout();
  const w = await threadsChat({ services: { layout: b }, state: { rotatedAt: 0 } });
  b.close();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(b.selected, []);
  w.hooks.runCleanups();
  // A topic the Host started (the state says when): the panel comes back too.
  const c = layout();
  const x = await threadsChat({ services: { layout: c }, state: { rotatedAt: Date.now() } });
  c.close();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(c.selected, ['bots']);
  x.hooks.runCleanups();
});

test('threads: showing the Bots view folds Harness\'s left sidebar away (#104)', async () => {
  // Harness's frame carries data-sidebar-collapsed while its sidebar is closed; toggleSidebar flips it.
  const layoutWith = (st0 = {}) => {
    const subs = new Set();
    const st = { activePanelId: null, collapsed: false, toggles: 0, ...st0 };
    const l = {
      st,
      selectPanel(id) { st.activePanelId = id; l.notify(); },
      toggleSidebar() { st.toggles += 1; st.collapsed = !st.collapsed; },
      notify() { for (const fn of [...subs]) fn({ activePanelId: st.activePanelId }); },
      panelInfo: { getSnapshot: () => ({ activePanelId: st.activePanelId }), subscribe(fn) { subs.add(fn); return () => subs.delete(fn); } },
    };
    return l;
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let shown = null; // the sidebar state the frame draws
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { querySelector: (sel) => (sel === '[data-sidebar-collapsed]' ? (shown?.st.collapsed ? {} : null) : null) },
  });
  const mount = async (layout) => {
    const { exports } = await loadClient();
    const { ctx } = fakeContext({ services: { layout } });
    exports.apply(ctx);
  };
  try {
    // Entering the Bots view folds the open sidebar once.
    const a = layoutWith();
    shown = a;
    await mount(a);
    a.selectPanel('bots');
    await flush();
    assert.equal(a.st.toggles, 1);
    assert.equal(a.st.collapsed, true);
    // Reopening it while the Bots view stays up is left alone, and so is leaving the view.
    a.st.collapsed = false;
    a.notify();
    await flush();
    assert.equal(a.st.toggles, 1, 'a still-Bots change does not fold again');
    a.selectPanel(null);
    await flush();
    assert.equal(a.st.toggles, 1, 'leaving the view leaves the sidebar');
    a.selectPanel('plugins');
    await flush();
    assert.equal(a.st.toggles, 1, 'another panel does not fold the sidebar');
    // Already collapsed — a closed rail, or a narrow drawer the layout closed with the panel — stays put.
    const b = layoutWith({ collapsed: true });
    shown = b;
    await mount(b);
    b.selectPanel('bots');
    await flush();
    assert.equal(b.st.toggles, 0);
    const c = layoutWith();
    c.selectPanel = (id) => { c.st.activePanelId = id; if (id === 'bots') c.st.collapsed = true; c.notify(); };
    shown = c;
    await mount(c);
    c.selectPanel('bots');
    await flush();
    assert.equal(c.st.toggles, 0, 'a sidebar the layout collapsed itself is left alone');
    // Leaving the Bots view before the deferred tick lands folds nothing.
    const e = layoutWith();
    shown = e;
    await mount(e);
    e.selectPanel('bots');
    e.selectPanel(null);
    await flush();
    assert.equal(e.st.toggles, 0, 'a Bots view already left does not fold the sidebar');
    // A layout without the toggle (an older Harness) is no error.
    const d = layoutWith();
    delete d.toggleSidebar;
    shown = d;
    await mount(d);
    d.selectPanel('bots');
    await flush();
    assert.equal(d.st.collapsed, false);
  } finally {
    if (old) Object.defineProperty(globalThis, 'document', old);
    else delete globalThis.document;
  }
});

test('the rail goes back to Harness, and a topic that just started does not bring the panel back (#74)', async (t) => {
  const subs = new Set();
  const layout = {
    info: { activePanelId: 'bots' },
    selected: [],
    selectPanel(id) {
      layout.selected.push(id);
      layout.info = { activePanelId: id };
      for (const fn of [...subs]) fn();
    },
    panelInfo: { getSnapshot: () => layout.info, subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)) },
  };
  const v = await threadsChat({ services: { layout }, state: { rotatedAt: Date.now() } });
  click(v.tree, 'data-dsh-bots-new-topic', 'chat');
  const [back] = findAll(v.tree, (n) => n.props['data-dsh-bots-leave']);
  assert.equal(back.props.title, 'Back to Harness');
  back.props.onClick();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.deepEqual(layout.selected, [null]);
  // Opened again, the next topic brings it back as before.
  layout.selectPanel('bots');
  layout.selectPanel(null);
  await flush();
  assert.deepEqual(layout.selected, [null, 'bots', null, 'bots']);
  v.hooks.runCleanups();
  // A Harness whose layout cannot show panels has no button.
  const w = await threadsChat({ services: { layout: {} } });
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-leave']).length, 0);
  w.hooks.runCleanups();
});

test('threads: the Bots view opens by itself when the page starts (#118)', async () => {
  // A layout whose panelInfo is observable, like Harness's; null = the Conversation shows.
  const layoutWith = (activePanelId = null) => {
    const subs = new Set();
    const st = { activePanelId, selects: [] };
    const l = {
      st,
      notify() { for (const fn of [...subs]) fn({ activePanelId: st.activePanelId }); },
      selectPanel(id) {
        st.selects.push(id);
        st.activePanelId = id;
        l.notify();
      },
      panelInfo: { getSnapshot: () => ({ activePanelId: st.activePanelId }), subscribe(fn) { subs.add(fn); return () => subs.delete(fn); } },
    };
    return l;
  };
  const mount = async (layout) => {
    const { exports } = await loadClient();
    const { ctx } = fakeContext({ services: { layout } });
    exports.apply(ctx);
  };
  // Startup on the Conversation (no panel shown): the Bots view opens itself.
  const a = layoutWith();
  await mount(a);
  assert.deepEqual(a.st.selects, ['bots']);
  // Once per load: the person closing the view afterwards is not overridden.
  a.selectPanel(null);
  await flush();
  assert.deepEqual(a.st.selects, ['bots', null], 'closing the view after startup stays closed');
  a.selectPanel('plugins');
  await flush();
  assert.deepEqual(a.st.selects, ['bots', null, 'plugins'], 'moving to another panel is left alone');
  // A page already showing a panel is left exactly as it was.
  const b = layoutWith('plugins');
  await mount(b);
  assert.deepEqual(b.st.selects, []);
  // A layout that cannot say what it shows (no panelInfo) is left alone too.
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  assert.deepEqual(seen.selected, []);
  // A selectPanel that throws because the panel is not registered yet does not spend the one-shot:
  // the next panel change tries again and enters.
  const c = layoutWith();
  const choose = c.selectPanel;
  let attempts = 0;
  c.selectPanel = (id) => {
    attempts += 1;
    if (attempts === 1) throw new Error('layout.selectPanel: main panel "bots" is not registered');
    choose(id);
  };
  await mount(c);
  assert.equal(attempts, 1);
  assert.deepEqual(c.st.selects, [], 'the failed try enters nothing');
  c.notify();
  assert.equal(attempts, 2);
  assert.deepEqual(c.st.selects, ['bots'], 'the next layout change tries again');
  c.notify();
  assert.equal(attempts, 2, 'once entered, later changes do not try again');
  assert.deepEqual(c.st.selects, ['bots']);

});

test('threads: every new word has English and Chinese', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const keys = ['replyAction', 'replyingTo', 'cancelReply', 'quoteWho', 'threadWord', 'threadPaneTitle', 'threadReplyOne', 'threadReplies', 'threadEmpty', 'threadComposer', 'threadRunning', 'openThread', 'closeThread', 'movedIn', 'versionStale', 'msgPending', 'msgPendingHint', 'msgFailed', 'resend'];
  for (const k of keys) {
    assert.ok(en[k] && zh[k], k);
    assert.notEqual(en[k], zh[k], k);
  }
  assert.equal(zh.threadPaneTitle, '讨论串');
  assert.equal(zh.quoteWho, '{name}：');
  assert.equal(zh.threadEmpty, '还没有回复。在这里回复会引用这条消息');
  assert.equal(zh.msgPending, '排队中');
  // "New topic" keeps meaning a fresh conversation; nothing about threads says 话题 any more.
  assert.equal(zh.newTopic, '新话题');
  for (const k of keys) assert.doesNotMatch(zh[k], /话题/, k);
});

test('board: a new card takes pasted images and files picked in its project\'s folder, and posts their ids and paths', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  const plain = globalThis.fetch;
  const gets = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('/images') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      v.posts.push({ path, body });
      return { ok: true, json: async () => ({ ok: true, image: { id: 'att000000001', url: '/__dsh_bots/image/att000000001', width: 800, height: 600, name: body.name } }) };
    }
    if (path.startsWith('/__dsh_bots/files?')) {
      gets.push(path);
      return { ok: true, json: async () => ({ ok: true, root: '/Users/me/opc', files: ['docs/plan.md'], truncated: false }) };
    }
    return plain(url, init);
  };
  const saved = { FileReader: globalThis.FileReader, createObjectURL: URL.createObjectURL };
  globalThis.FileReader = class {
    readAsDataURL(file) {
      this.result = `data:${file.type};base64,iVBORw0KGgo=`;
      setTimeout(() => this.onload?.(), 0);
    }
  };
  URL.createObjectURL = () => 'blob:preview';
  try {
    click(v.tree, 'data-dsh-bots-board-new');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'Fix the login page' } });
    findAll(v.tree, (n) => n.props['data-dsh-bots-card-project'])[0].props.onChange({ target: { value: 'pjopc00001' } });
    await v.rerender(1);
    // A screenshot pasted into the description is stored at once.
    let prevented = false;
    findAll(v.tree, (n) => n.props['data-dsh-bots-card-description'])[0].props.onPaste({ clipboardData: { files: [{ name: 'login.png', type: 'image/png' }] }, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 5));
    await v.rerender();
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-attached-item']).map((n) => n.props['data-dsh-bots-attached-item']), ['ready']);
    // The file picker looks in the folder of the project chosen.
    click(v.tree, 'data-dsh-bots-file-button', 'card');
    await v.rerender();
    assert.deepEqual(gets, ['/__dsh_bots/files?card=1&project=pjopc00001&q=']);
    click(v.tree, 'data-dsh-bots-file-option', 'docs/plan.md');
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-card-project'])[0].props.onChange({ target: { value: '' } });
    await v.rerender(1);
    findAll(v.tree, (n) => n.props['data-dsh-bots-card-project'])[0].props.onChange({ target: { value: 'pjopc00001' } });
    await v.rerender(1);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-file-ref']).map((n) => n.props['data-dsh-bots-file-ref']), ['/Users/me/opc/docs/plan.md']);
    click(v.tree, 'data-dsh-bots-card-later');
    await v.rerender();
    // By its full path: the card's folder changes with its project, and a file picked stays the same file.
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'Fix the login page', description: '', projectId: 'pjopc00001', assignee: '', start: false, images: ['att000000001'], files: ['/Users/me/opc/docs/plan.md'] });
    v.hooks.runCleanups();
  } finally {
    globalThis.fetch = plain;
    globalThis.FileReader = saved.FileReader;
    URL.createObjectURL = saved.createObjectURL;
  }
});

test('board: cards filter by project; a new card posts what the person filled in, now or for later; dragging starts one or marks it done', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  // Filters: every card, a project's, those under none.
  const filters = findAll(v.tree, (n) => n.props['data-dsh-bots-board-filter']).map((n) => [n.props['data-dsh-bots-board-filter'], collect(n).join(' ')]);
  assert.deepEqual(filters, [['all', 'All 5'], ['pjopc00001', 'OPC One-person company 2'], ['none', 'No project 3']]);
  click(v.tree, 'data-dsh-bots-board-filter', 'pjopc00001');
  await v.rerender(1);
  const shown = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']);
  assert.deepEqual(shown(), ['ntodo0001', 'nworking1']);
  // A new card, filed under the project in view, to Bob directly.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'Hero image for 2.4' } });
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-description'])[0].props.onChange({ target: { value: 'Calm, blue.' } });
  await v.rerender(1);
  const assignee = findAll(v.tree, (n) => n.props['data-dsh-bots-card-assignee'])[0];
  assert.deepEqual(findAll(assignee, (n) => n.type === 'option').map((o) => collect(o).join('')), ['Ada (the Product Manager decides)', 'Bob (@bob)', '研究员 (@yj)']);
  assignee.props.onChange({ target: { value: 'bot-b' } });
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /It goes straight to that bot as a task/);
  click(v.tree, 'data-dsh-bots-card-start');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'Hero image for 2.4', description: 'Calm, blue.', projectId: 'pjopc00001', assignee: 'bot-b', start: true });
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-title']).length, 0, 'the form closed');
  // For later: no one takes it yet.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'FAQ page' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-card-later');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/create')).at(-1).body, { title: 'FAQ page', description: '', projectId: 'pjopc00001', assignee: '', start: false });
  // Dragging a card in To do lights In progress (start) and Done, not Waiting for you.
  const card = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ntodo0001')[0];
  card.props.onDragStart({ dataTransfer: { setData() {} } });
  await v.rerender(1);
  const drops = Object.fromEntries(findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] && n.props['data-dsh-bots-need-group'] !== 'stopped').map((n) => [n.props['data-dsh-bots-need-group'], n.props['data-drop'] ?? '']));
  assert.deepEqual(drops, { todo: '', working: 'start', needs: '', done: 'done' });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'working')[0].props.onDrop({ preventDefault() {} });
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ntodo0001/start')));
  // A card under way dropped on Done: asked first, since its tasks stop.
  findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'nworking1')[0].props.onDragStart({});
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'done')[0].props.onDrop({ preventDefault() {} });
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Mark “Q3 competitor pricing table” done\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nworking1/done')));
  v.hooks.runCleanups();
});

test('board: each card carries quick start / mark done / drop / archive in its top-right, only those its status allows; a press acts without opening the card', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  const actions = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-card-id'] === id && n.props['data-dsh-bots-card-act']).map((n) => [n.props['data-dsh-bots-card-act'], n.props['aria-label']]);
  // A card in To do: start, mark done, drop — exactly its own page's offers.
  assert.deepEqual(actions('ntodo0001'), [['start', 'Start'], ['done', 'Mark done'], ['drop', 'Drop it']]);
  // Cards under way (In progress / Waiting for you): mark done, drop.
  assert.deepEqual(actions('nworking1'), [['done', 'Mark done'], ['drop', 'Drop it']]);
  assert.deepEqual(actions('nwaiting1'), [['done', 'Mark done'], ['drop', 'Drop it']]);
  // A finished card: archive only.
  assert.deepEqual(actions('ndone0001'), [['archive', 'Archive']]);
  const press = (id, act) => findAll(v.tree, (n) => n.props['data-dsh-bots-card-id'] === id && n.props['data-dsh-bots-card-act'] === act)[0].props.onClick({ stopPropagation() {} });
  // Start a To do card from its corner: it posts the start route, and the card does not open.
  press('ntodo0001', 'start');
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ntodo0001/start')));
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail']).length, 0, 'the card did not open');
  // Marking a live card done asks first (as dropping from the board does); the wording fits each action.
  press('nworking1', 'done');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Mark “Q3 competitor pricing table” done\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nworking1/done')));
  press('nworking1', 'drop');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Drop “Q3 competitor pricing table”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/nworking1/drop')));
  // A finished card is archived straight from the board, no confirmation.
  press('ndone0001', 'archive');
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ndone0001/archive')));
  v.hooks.runCleanups();
});

test('board: projects are added, changed and removed from the board', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-board-projects');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project'] === 'pjopc00001').length, 1);
  assert.match(collect(v.tree).join(' '), /One-person company \/Users\/me\/opc/);
  click(v.tree, 'data-dsh-bots-project-new');
  await v.rerender(1);
  const field = (attr) => findAll(v.tree, (n) => n.props[attr])[0];
  // No folder dialog in this Host: the folder is typed.
  assert.equal(field('data-dsh-bots-project-pick'), undefined);
  field('data-dsh-bots-project-name').props.onChange({ target: { value: 'Website' } });
  await v.rerender(1);
  // With the desktop's folder dialog, the folder is picked; typing still works after.
  globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => '/Users/me/code/site' };
  try {
    await v.rerender(1);
    field('data-dsh-bots-project-pick').props.onClick();
    await v.rerender(1);
    assert.equal(field('data-dsh-bots-project-dir').props.value, '/Users/me/code/site');
    assert.equal(field('data-dsh-bots-project-name').props.value, 'Website');
  } finally {
    delete globalThis.__DSH_DIRECTORY_PICKER__;
  }
  field('data-dsh-bots-project-dir').props.onChange({ target: { value: '~/code/site' } });
  await v.rerender(1);
  field('data-dsh-bots-project-brief').props.onChange({ target: { value: 'Astro, deployed on push.' } });
  await v.rerender(1);
  field('data-dsh-bots-project-repo').props.onChange({ target: { value: 'acme/site' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/save')).body, { project: { name: 'Website', key: '', dir: '~/code/site', repo: 'acme/site', brief: 'Astro, deployed on push.' } });
  // Changed: the id goes along.
  click(v.tree, 'data-dsh-bots-project-edit', 'pjopc00001');
  await v.rerender(1);
  assert.equal(field('data-dsh-bots-project-key').props.value, 'OPC');
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.equal(v.posts.filter((p) => p.path.endsWith('/projects/save')).at(-1).body.project.id, 'pjopc00001');
  // Removed, after asking.
  click(v.tree, 'data-dsh-bots-project-remove', 'pjopc00001');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Remove “One-person company”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/delete')).body, { id: 'pjopc00001' });
  v.hooks.runCleanups();
});

test('projects view: the rail opens it; a project shows compact fields and its needs cards in the 需求 tab, each opening its page', async () => {
  const v = await openView('data-dsh-bots-projects-entry');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-projects-view']).length, 1, 'the projects view is open');
  // The list, and the first project on the right.
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project'] === 'pjopc00001').length, 1);
  const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-project-detail'] === 'pjopc00001')[0];
  assert.ok(detail, 'a project is shown');
  const text = collect(detail).join(' ');
  assert.match(text, /One-person company/);
  assert.match(text, /Ship weekly/);
  assert.match(text, /\/Users\/me\/opc/);
  assert.match(text, /OPC/);
  // Compact fields: name/value share a line, not one row per field.
  assert.ok(findAll(detail, (n) => n.props['data-dsh-bots-project-fact']).length >= 5, 'facts are shown inline');
  // Issue #69 rewrite: no PR tab any more; needs are the one list, tasks stay out.
  assert.equal(findAll(detail, (n) => n.props['data-dsh-bots-project-tab']).length, 0, 'there is no PR tab');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-task']).length, 0, 'no task cards in the projects view');
  assert.deepEqual(findAll(detail, (n) => n.props['data-dsh-bots-project-need']).map((n) => n.props['data-dsh-bots-project-need']).sort(), ['nworking1', 'ntodo0001'].sort());
  // A card opens its page.
  click(v.tree, 'data-dsh-bots-project-need', 'nworking1');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1').length, 1, 'the card opened');
  v.hooks.runCleanups();
});

test('projects view: 待审核 shows only on a need whose issue is closed by a dispatcher-approved PR', async () => {
  await withTaskState({ state: { needRows: [
    { ...NEEDS[1], links: [{ kind: 'github', ref: 'acme/site#41' }] },
    { ...NEEDS[4], links: [{ kind: 'github', ref: 'acme/site#42' }] },
  ] } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const badges = findAll(v.tree, (n) => n.props['data-dsh-bots-need-pending-review']);
    assert.deepEqual(badges.map((n) => n.props['data-dsh-bots-need-pending-review']), ['nworking1'], 'only the approved PR’s need is 待审核');
    assert.match(collect(badges[0]).join(''), /Awaiting approval/);
    v.hooks.runCleanups();
  });
});

test('projects view: each row of the project list shows how many of its PRs await review', async () => {
  await withTaskState({ state: { prByProject: { pjopc00001: { pending: 2, approved: 1 } } } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-project'] === 'pjopc00001')[0];
    const chip = findAll(row, (n) => n.props['data-dsh-bots-project-pr-pending'] !== undefined)[0];
    assert.ok(chip, 'the 待审核 count is on the project list row');
    assert.equal(chip.props['data-dsh-bots-project-pr-pending'], 2);
    assert.equal(collect(chip).join(''), '2');
    assert.match(chip.props.title, /2 PRs awaiting approval/);
    v.hooks.runCleanups();
  });
  // Zero: no chip, the row is as it was.
  await withTaskState({ state: { prByProject: { pjopc00001: { pending: 0, approved: 0 } } } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const row = findAll(v.tree, (n) => n.props['data-dsh-bots-project'] === 'pjopc00001')[0];
    assert.equal(findAll(row, (n) => n.props['data-dsh-bots-project-pr-pending'] !== undefined).length, 0);
    v.hooks.runCleanups();
  });
});

test('projects view: the need list narrows to one status on a click, each chip carrying its count', async () => {
  const rows = [
    { ...NEEDS[1] }, // nworking1, OPC-1, working
    { ...NEEDS[4] }, // ntodo0001, OPC-2, todo
    { id: 'nwaitx01', title: 'Waiting one', ref: 'OPC-5', projectId: 'pjopc00001', number: 5, status: 'waiting', done: 0, total: 1, bots: ['bot-b'], createdAt: 1, updatedAt: 1 },
    { id: 'ndonex01', title: 'Done one', ref: 'OPC-6', projectId: 'pjopc00001', number: 6, status: 'done', done: 1, total: 1, bots: ['bot-b'], createdAt: 1, updatedAt: 1 },
  ];
  await withTaskState({ state: { needRows: rows } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const chip = (id) => findAll(v.tree, (n) => n.props['data-dsh-bots-project-need-status'] === id)[0];
    const listed = () => findAll(v.tree, (n) => n.props['data-dsh-bots-project-need']).map((n) => n.props['data-dsh-bots-project-need']);
    const count = (id) => findAll(chip(id), (n) => n.props['data-dsh-bots-project-need-status-count'] !== undefined)[0].props['data-dsh-bots-project-need-status-count'];
    assert.equal(chip('all').props['data-active'], true, 'no status picked at first');
    assert.deepEqual(listed().sort(), ['ndonex01', 'nworking1', 'ntodo0001', 'nwaitx01'].sort());
    assert.deepEqual([count('all'), count('todo'), count('working'), count('needs'), count('done'), count('stopped')], [4, 1, 1, 1, 1, 0]);
    // Pick In progress: only OPC-1 is left and the chip is active.
    click(v.tree, 'data-dsh-bots-project-need-status', 'working');
    await v.rerender();
    assert.deepEqual(listed(), ['nworking1']);
    assert.equal(chip('working').props['data-active'], true);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project-needs'] !== undefined)[0].props['data-shown'], 1);
    // Waiting for you maps to waiting and failed cards.
    click(v.tree, 'data-dsh-bots-project-need-status', 'needs');
    await v.rerender();
    assert.deepEqual(listed(), ['nwaitx01']);
    // 全部 puts every card back.
    click(v.tree, 'data-dsh-bots-project-need-status', 'all');
    await v.rerender();
    assert.equal(listed().length, 4);
    // A group with no card says so instead of an empty card list.
    click(v.tree, 'data-dsh-bots-project-need-status', 'stopped');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project-need']).length, 0);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project-needs-none'] !== undefined).length, 1);
    v.hooks.runCleanups();
  });
});

test('need detail: shows every report round and 通过审核 posts to the server merge route', async () => {
  await withTaskState({ state: { needRows: [{ ...NEEDS[1], links: [{ kind: 'github', ref: 'acme/site#41' }] }] } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    click(v.tree, 'data-dsh-bots-project-need', 'nworking1');
    await v.rerender(5);
    const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];
    assert.ok(detail, 'the card opened');
    const reports = findAll(detail, (n) => n.props['data-dsh-bots-need-report']);
    assert.equal(reports.length, 2, 'both report rounds are shown');
    assert.match(collect(reports[0]).join(' '), /12 项全部通过/, 'the newest report round is first (#140)');
    assert.match(collect(reports[1]).join(' '), /初版抓取脚本/, 'the older report round is below it');
    const text = collect(detail).join(' ');
    assert.match(text, /初版抓取脚本/);
    assert.match(text, /12 项全部通过/);
    const approve = findAll(detail, (n) => n.props['data-dsh-bots-need-approve'])[0];
    assert.ok(approve, 'the 通过审核 button is shown for an approved PR');
    approve.props.onClick();
    await v.rerender(2);
    const merge = v.posts.find((p) => p.path.endsWith('/prs/merge'));
    assert.deepEqual(merge?.body, { need: 'nworking1', pr: 41 }, 'the browser only calls the local merge route, never GitHub');
    v.hooks.runCleanups();
  });
});

test('need detail: report rounds and delivered results read newest first (#140)', async () => {
  const t0 = Date.now();
  const savedReports = NEED_DETAIL.nworking1.reports;
  const savedResults = NEED_DETAIL.ndone0001.results;
  NEED_DETAIL.nworking1.reports = [
    { at: t0 - 30 * MIN, botId: 'bot-b', ticket: 'tworking1', status: 'progress', text: '中间一轮汇报' },
    { at: t0 - 10 * MIN, botId: 'bot-c', ticket: 'tworking1', status: 'done', text: '最新一轮汇报' },
    { at: t0 - 50 * MIN, botId: 'bot-b', ticket: 'tworking1', status: 'progress', text: '最早一轮汇报' },
  ];
  NEED_DETAIL.ndone0001.results = [
    { at: t0 - 20 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: '较早的交付结果' },
    { at: t0 - 5 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: '最新的交付结果' },
  ];
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    click(v.tree, 'data-dsh-bots-need', 'nworking1');
    await v.rerender();
    const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];
    const reports = findAll(detail, (n) => n.props['data-dsh-bots-need-report']);
    assert.match(collect(reports[0]).join(' '), /最新一轮汇报/, 'the newest report round is at the top');
    assert.match(collect(reports[1]).join(' '), /中间一轮汇报/);
    assert.match(collect(reports[2]).join(' '), /最早一轮汇报/);
    click(v.tree, 'data-dsh-bots-needs-back');
    await v.rerender();
    click(v.tree, 'data-dsh-bots-need', 'ndone0001');
    await v.rerender();
    const text = collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ndone0001')[0]).join(' ');
    assert.ok(text.indexOf('最新的交付结果') < text.indexOf('较早的交付结果'), 'delivered results read newest first too');
    v.hooks.runCleanups();
  } finally {
    NEED_DETAIL.nworking1.reports = savedReports;
    NEED_DETAIL.ndone0001.results = savedResults;
  }
});

test('need detail: a PR awaiting the dispatcher’s review has no 通过审核 button', async () => {
  await withTaskState({ state: { needRows: [{ ...NEEDS[4], links: [{ kind: 'github', ref: 'acme/site#42' }] }] } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    click(v.tree, 'data-dsh-bots-project-need', 'ntodo0001');
    await v.rerender();
    const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001')[0];
    assert.equal(findAll(detail, (n) => n.props['data-dsh-bots-need-approve']).length, 0);
    v.hooks.runCleanups();
  });
});

test('need detail and projects view: a PR list that cannot be read says why instead of silently showing nothing (#173)', async () => {
  await withTaskState({ state: { needRows: [{ ...NEEDS[1], links: [{ kind: 'github', ref: 'acme/site#41' }] }], prsUnavailable: { reason: 'no-token', message: 'Not logged in to GitHub for github.com: run "gh auth login" on the server or set GITHUB_TOKEN / GH_TOKEN.' } } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const projectHint = findAll(v.tree, (n) => n.props['data-dsh-bots-project-pr-problem'])[0];
    assert.ok(projectHint, 'the projects view shows the PR read problem');
    assert.match(collect(projectHint).join(' '), /Pull requests cannot be read: Not logged in to GitHub for github\.com/);
    click(v.tree, 'data-dsh-bots-project-need', 'nworking1');
    await v.rerender(5);
    const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];
    const hint = findAll(detail, (n) => n.props['data-dsh-bots-need-pr-problem'] === 'nworking1')[0];
    assert.ok(hint, 'the need detail shows the PR read problem');
    assert.match(collect(hint).join(' '), /gh auth login/);
    assert.equal(findAll(detail, (n) => n.props['data-dsh-bots-need-approve']).length, 0, 'no approve button without a readable approved PR');
    v.hooks.runCleanups();
  });
  // A GitHub error (e.g. 403 lacking Contents: read and write) is shown too.
  await withTaskState({ state: { needRows: [{ ...NEEDS[1], links: [{ kind: 'github', ref: 'acme/site#41' }] }], prsUnavailable: { error: 'GitHub 403: Resource not accessible by personal access token — the GitHub token needs Contents: read and write' } } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    click(v.tree, 'data-dsh-bots-project-need', 'nworking1');
    await v.rerender(5);
    const detail = findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];
    const hint = findAll(detail, (n) => n.props['data-dsh-bots-need-pr-problem'] === 'nworking1')[0];
    assert.match(collect(hint).join(' '), /GitHub 403: Resource not accessible by personal access token/);
    v.hooks.runCleanups();
  });
});

test('need detail: a report’s handed-over files show as cards and preview in the right pane, and so does what was delivered', async () => {
  const file = { path: '/work/result.md', name: 'result.md', sessionId: 'ticket-tworking1', seq: 12, index: 0, description: 'what I checked' };
  const savedReports = NEED_DETAIL.nworking1.reports;
  const savedResults = NEED_DETAIL.ndone0001.results;
  NEED_DETAIL.nworking1.reports = [{ ...savedReports[0], files: [file] }, savedReports[1]];
  NEED_DETAIL.ndone0001.results = [{ ...savedResults[0], files: [file] }];
  try {
    const reads = [];
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({ services: { remote: { workspaceFiles: { readBytes: async (sid, path, options, signal) => { reads.push([sid, path]); assert.ok(signal instanceof AbortSignal); return { ok: true, value: { data: new TextEncoder().encode('# result'), eof: true } }; } } } } });
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) { hooks.rewind(); tree = panel({}); await flush(); }
      hooks.rewind(); tree = panel({}); return tree;
    };
    findAll(tree, (n) => n.props['data-dsh-bots-needs-entry'])[0].props.onClick();
    await rerender();
    click(tree, 'data-dsh-bots-need', 'nworking1');
    await rerender();
    const detail = () => findAll(tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nworking1')[0];
    const card = () => findAll(detail(), (n) => n.props['data-dsh-bots-delivered-file'] === 'result.md')[0];
    assert.ok(card(), 'the report shows the file its worker handed over');
    assert.match(collect(card()).join(' '), /what I checked/);
    findAll(detail(), (n) => n.props['data-dsh-bots-delivered-preview'] === 'result.md')[0].props.onClick();
    await rerender();
    const pane = () => findAll(tree, (n) => n.props['data-dsh-bots-preview-pane'] !== undefined)[0];
    assert.ok(pane(), 'the file opens in the preview pane beside the page');
    assert.match(collect(pane()).join(' '), /result\.md/);
    assert.deepEqual(reads, [['ticket-tworking1', '/work/result.md']]);
    // What was delivered shows the same file card.
    click(tree, 'data-dsh-bots-needs-back');
    await rerender();
    click(tree, 'data-dsh-bots-need', 'ndone0001');
    await rerender();
    const delivered = () => findAll(tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ndone0001')[0];
    assert.equal(findAll(delivered(), (n) => n.props['data-dsh-bots-delivered-file'] === 'result.md').length, 1, 'the delivered result shows its file');
    hooks.runCleanups();
  } finally {
    NEED_DETAIL.nworking1.reports = savedReports;
    NEED_DETAIL.ndone0001.results = savedResults;
  }
});

/** Like openView, but the GET /needs list returns `items`, so rendered card order can be asserted. */
async function openViewWithNeeds(attr, items) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    const isList = path.startsWith('/__dsh_bots/needs') && !/^\/__dsh_bots\/needs\/[^/?]+/.test(path);
    if (isList && init?.method !== 'POST') return { ok: true, json: async () => ({ items, next_offset: null }) };
    return base(url, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  findAll(tree, (n) => n.props[attr])[0].props.onClick();
  await rerender();
  return { hooks, seen, get tree() { return tree; }, rerender, restore: () => { globalThis.fetch = base; } };
}

test('projects view: its need list is ordered by card number, not by last change', async () => {
  const one = { ...NEEDS.find((n) => n.id === 'ntodo0001'), updatedAt: Date.now() };
  const two = { ...NEEDS.find((n) => n.id === 'nworking1'), updatedAt: Date.now() - 100000 };
  const v = await openViewWithNeeds('data-dsh-bots-projects-entry', [one, two]);
  const order = findAll(v.tree, (n) => n.props['data-dsh-bots-project-need']).map((n) => n.props['data-dsh-bots-project-need']);
  assert.deepEqual(order, ['nworking1', 'ntodo0001'], 'OPC-1 leads even though OPC-2 was changed last');
  v.restore();
  v.hooks.runCleanups();
});

test('requests: a board column lists cards by number, not by last change', async () => {
  const t = Date.now();
  const card = (id, number, updatedAt) => ({ id, title: id, ref: `OPC-${number}`, number, projectId: 'pjopc00001', status: 'todo', done: 0, total: 0, bots: [], createdAt: 1, updatedAt });
  const items = [card('n3', 3, t - 1000), card('n1', 1, t), card('n2', 2, t - 2000)];
  const v = await openViewWithNeeds('data-dsh-bots-needs-entry', items);
  const todo = findAll(v.tree, (n) => n.props['data-dsh-bots-need-group'] === 'todo')[0];
  const order = findAll(todo, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']);
  assert.deepEqual(order, ['n1', 'n2', 'n3'], '1, 2, 3 even though 1 was changed last');
  v.restore();
  v.hooks.runCleanups();
});

test('projects view: 「New need」 in a project files a card under it through the board form', async () => {
  const v = await openView('data-dsh-bots-projects-entry');
  const button = findAll(v.tree, (n) => n.props['data-dsh-bots-project-new-need'] === 'pjopc00001');
  assert.equal(button.length, 1, 'the project panel has a new-need button');
  assert.match(collect(button[0]).join(' '), /New need/, 'English wording');
  assert.match(source, /projectNewNeed: '新建需求'/, 'Chinese wording');
  // Clicking it opens the board's card form, already filed under the project on screen.
  click(v.tree, 'data-dsh-bots-project-new-need', 'pjopc00001');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-project'])[0].props.value, 'pjopc00001');
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'From the project panel' } });
  await v.rerender(1);
  // The mock GET now reports the newly filed card: the panel must re-read it after the form closes.
  const filed = { id: 'nnew00001', title: 'From the project panel', ref: 'OPC-3', projectId: 'pjopc00001', number: 3, status: 'todo', done: 0, total: 0, bots: [], via: 'board', createdAt: Date.now(), updatedAt: Date.now() };
  NEEDS.push(filed);
  try {
    click(v.tree, 'data-dsh-bots-card-later');
    await v.rerender();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'From the project panel', description: '', projectId: 'pjopc00001', assignee: '', start: false });
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-title']).length, 0, 'the form closed');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-project-new-need'] === 'pjopc00001').length, 1, 'the project panel is back');
    assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-project-need'] === 'nnew00001').length, 'the filed card shows in the project');
  } finally {
    NEEDS.splice(NEEDS.indexOf(filed), 1);
  }
  v.hooks.runCleanups();
});

test('projects view: a project is created, changed and removed from the view; removal only unfiles its cards', async () => {
  const v = await openView('data-dsh-bots-projects-entry');
  const field = (attr) => findAll(v.tree, (n) => n.props[attr])[0];
  // New project, with a folder typed (no folder dialog in this Host).
  click(v.tree, 'data-dsh-bots-projects-new');
  await v.rerender(1);
  assert.equal(field('data-dsh-bots-project-pick'), undefined);
  field('data-dsh-bots-project-name').props.onChange({ target: { value: 'Website' } });
  await v.rerender(1);
  field('data-dsh-bots-project-dir').props.onChange({ target: { value: '~/code/site' } });
  await v.rerender(1);
  field('data-dsh-bots-project-repo').props.onChange({ target: { value: 'acme/site' } });
  await v.rerender(1);
  field('data-dsh-bots-project-brief').props.onChange({ target: { value: 'Astro.' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/save')).body, { project: { name: 'Website', key: '', dir: '~/code/site', repo: 'acme/site', brief: 'Astro.' } });
  // Changed: prefilled, and the id goes along.
  click(v.tree, 'data-dsh-bots-project', 'pjopc00001');
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-project-edit', 'pjopc00001');
  await v.rerender(1);
  assert.equal(field('data-dsh-bots-project-key').props.value, 'OPC');
  field('data-dsh-bots-project-name').props.onChange({ target: { value: 'One-person co' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-project-save');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/projects/save')).at(-1).body.project, { id: 'pjopc00001', name: 'One-person co', key: 'OPC', dir: '/Users/me/opc', repo: '', brief: 'Ship weekly.' });
  // Removed after asking; the route only unfiles its cards.
  click(v.tree, 'data-dsh-bots-project-remove', 'pjopc00001');
  await v.rerender(1);
  assert.match(collect(v.tree).join(' '), /Remove “One-person company”\?/);
  confirmButton(v.tree).props.onClick();
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/projects/delete')).body, { id: 'pjopc00001' });
  v.hooks.runCleanups();
});

test('projects view: the project shows the branch its folder has checked out, or that it is no git repository', async () => {
  const v = await openView('data-dsh-bots-projects-entry');
  const branchFact = () => findAll(v.tree, (n) => n.props['data-dsh-bots-project-branch'])[0];
  assert.equal(branchFact().props['data-dsh-bots-project-branch'], 'main');
  assert.equal(collect(branchFact()).join(''), 'main');
  assert.match(collect(v.tree).join(' '), /Branch/);
  // A folder that is no git repository says so, and a project without a folder says so too.
  const kept = PROJECTS[0];
  PROJECTS[0] = { ...kept, branch: '' };
  try {
    await v.rerender();
    assert.equal(branchFact().props['data-dsh-bots-project-branch'], 'none');
    assert.equal(collect(branchFact()).join(''), 'Not a git repository');
  } finally {
    PROJECTS[0] = kept;
  }
  v.hooks.runCleanups();
});

test('projects view: the rail tile carries how many PRs await review, as a colour-coded badge, never wrapping', async () => {
  await withTaskState({ state: { prPending: 3, prApproved: 2 } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const tile = findAll(v.tree, (n) => n.props['data-dsh-bots-projects-entry'])[0];
    // Beside 项目 is the 待审批 PR count (issue #69), not the needs counts; one amber bubble, number only.
    assert.equal(findAll(tile, (n) => n.props['data-dsh-bots-projects-todo'] !== undefined).length, 0);
    assert.equal(findAll(tile, (n) => n.props['data-dsh-bots-projects-working'] !== undefined).length, 0);
    const pending = findAll(tile, (n) => n.props['data-dsh-bots-projects-pr-pending'] !== undefined)[0];
    assert.ok(pending, 'the PR-pending chip is shown');
    assert.equal(pending.props['data-dsh-bots-projects-pr-pending'], 3);
    assert.equal(collect(pending).join(''), '3', 'a colour bubble draws only the number, no emoji');
    assert.match(pending.props.title, /3 PRs awaiting approval/);
    assert.match(pending.props.style.background, /state-warn-primary/, 'awaiting review is amber');
    const names = findAll(tile, (n) => n.type === 'span' && n.props.style?.whiteSpace === 'nowrap');
    assert.ok(names.length, 'the tile name never wraps');
    assert.match(tile.props.title, /3 PRs awaiting approval$/);
    v.hooks.runCleanups();
  });
});

test('projects view: with no PR awaiting review the tile shows no count, as the badges do', async () => {
  await withTaskState({ state: { prPending: 0 } }, async () => {
    const v = await openView('data-dsh-bots-projects-entry');
    const tile = findAll(v.tree, (n) => n.props['data-dsh-bots-projects-entry'])[0];
    assert.equal(findAll(tile, (n) => n.props['data-dsh-bots-projects-pr-pending'] !== undefined).length, 0);
    assert.equal(tile.props.title, 'Projects · Manage projects and what is filed under them');
    v.hooks.runCleanups();
  });
});

test('board: a card in To do shows its reference and description, starts with whoever is chosen, moves between projects and is marked done', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
  await v.rerender();
  const detail = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001')[0];
  const text = collect(detail()).join(' ');
  assert.match(text, /OPC-2 Pricing page To do/);
  assert.match(text, /Description .*Three tiers, yearly toggle\./);
  assert.doesNotMatch(text, /What you said/, 'the card itself is not repeated as the person\'s words');
  assert.match(text, /Board/);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-assignee'] === 'ntodo0001')[0].props.onChange({ target: { value: 'bot-c' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-start', 'ntodo0001');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/start')).body, { assignee: 'bot-c' });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-project'] === 'ntodo0001')[0].props.onChange({ target: { value: '' } });
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/save')).body, { projectId: '' });
  click(v.tree, 'data-dsh-bots-need-describe', 'ntodo0001');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-description-input'])[0].props.onChange({ target: { value: 'Two tiers.' } });
  await v.rerender(1);
  click(v.tree, 'data-dsh-bots-need-description-save');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { description: 'Two tiers.' });
  // Nothing under way: marked done at once.
  click(v.tree, 'data-dsh-bots-need-done', 'ntodo0001');
  await v.rerender();
  assert.ok(v.posts.some((p) => p.path.endsWith('/needs/ntodo0001/done')));
  v.hooks.runCleanups();
});

test('board: a card in To do starts with its own start_with by default (the picker shows it)', async () => {
  const kept = NEED_DETAIL.ntodo0001;
  NEED_DETAIL.ntodo0001 = { ...kept, startWith: 'bot-c' };
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-assignee'] === 'ntodo0001')[0].props.value, 'bot-c');
    click(v.tree, 'data-dsh-bots-need-start', 'ntodo0001');
    await v.rerender();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/start')).body, { assignee: 'bot-c' });
    v.hooks.runCleanups();
  } finally {
    NEED_DETAIL.ntodo0001 = kept;
  }
});

test('board: a card in To do shows what it was filed with, and one of them can be taken off before it starts', async () => {
  const kept = NEED_DETAIL.ntodo0001;
  NEED_DETAIL.ntodo0001 = { ...kept, images: [{ id: 'att000000001', url: '/__dsh_bots/image/att000000001', width: 800, height: 600, name: 'login.png' }], files: [{ path: '/Users/me/opc/docs/plan.md', name: 'docs/plan.md' }, { path: '/Users/me/opc/notes.txt', name: 'notes.txt' }] };
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-attachments'])[0].props['data-dsh-bots-need-attachments'], 3);
    assert.deepEqual(findAll(v.tree, (n) => n.props['data-dsh-bots-need-file']).map((n) => n.props['data-dsh-bots-need-file']), ['/Users/me/opc/docs/plan.md', '/Users/me/opc/notes.txt']);
    click(v.tree, 'data-dsh-bots-need-file-remove', '/Users/me/opc/notes.txt');
    await v.rerender();
    assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/ntodo0001/save')).body, { files: ['/Users/me/opc/docs/plan.md'] });
    click(v.tree, 'data-dsh-bots-need-image-remove', 'att000000001');
    await v.rerender();
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { images: [] });
    v.hooks.runCleanups();
  } finally {
    NEED_DETAIL.ntodo0001 = kept;
  }
});

test('board: a card started from the board shows in the chat with its reference, which opens the card', async () => {
  const card = { id: 'pcard0001', from: 'user', to: 'bot-b', chat: 'bot-a', kind: 'user', text: 'Pricing page\n\nThree tiers.', at: T0 + 10 * MIN, thread: 'panel:sess-a', ticket: 'tworking1', need: 'ntodo0001', card: { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2' } };
  const v = await threadsChat({ items: [...mainItems(), card] });
  const [msg] = findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === 'pcard0001');
  assert.match(collect(msg).join(' '), /^Card OPC-2 to Bob · .* Open task /);
  click(msg, 'data-dsh-bots-msg-card', 'ntodo0001');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001').length, 1);
  v.hooks.runCleanups();
});

test('chat: a message about a task opens its request too, from beside Open task; not a task of no request, nor twice next to a card (#81)', async () => {
  const request = { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2' };
  const at = (n) => T0 + (10 + 6 * n) * MIN;
  const items = [
    ...mainItems(),
    { id: 'q-report', from: 'bot-b', to: 'user', chat: 'bot-a', kind: 'reply', text: 'The page is up.', at: at(0), thread: 'panel:sess-a', ticket: 'tworking1', status: 'done', request },
    { id: 'q-follow', from: 'user', to: 'bot-b', chat: 'bot-a', kind: 'user', text: 'Make the toggle yearly.', at: at(1), thread: 'panel:sess-a', ticket: 'tworking1', request },
    { id: 'q-card', from: 'user', to: 'bot-b', chat: 'bot-a', kind: 'user', text: 'Pricing page', at: at(2), thread: 'panel:sess-a', ticket: 'tworking1', need: request.id, card: request, request },
    // A schedule's task is for no request.
    { id: 'q-none', from: 'bot-b', to: 'user', chat: 'bot-a', kind: 'reply', text: 'The nightly check passed.', at: at(3), thread: 'panel:sess-a', ticket: 'tdone0001', status: 'done' },
  ];
  const v = await threadsChat({ items });
  const row = (id) => findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-id'] === id)[0];
  const links = (id) => findAll(row(id), (n) => n.props['data-dsh-bots-msg-request']);
  for (const id of ['q-report', 'q-follow']) {
    assert.match(collect(row(id)).join(' '), /Open task Open request/, id);
    assert.deepEqual(links(id).map((n) => [n.props['data-dsh-bots-msg-request'], n.props.title]), [['ntodo0001', 'OPC-2 · Pricing page']], id);
  }
  assert.equal(findAll(row('q-card'), (n) => n.props['data-dsh-bots-msg-card']).length, 1);
  assert.equal(links('q-card').length, 0, 'its card link goes there already');
  assert.match(collect(row('q-none')).join(' '), /Open task/);
  assert.equal(links('q-none').length, 0);
  click(row('q-report'), 'data-dsh-bots-msg-request', 'ntodo0001');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001').length, 1);
  v.hooks.runCleanups();
});

test('chat: between bots a row still opens its task, with a button beside it for the request; Full has the link in its header (#81)', async () => {
  const request = { id: 'ntodo0001', title: 'Pricing page', ref: 'OPC-2' };
  const TRAFFIC = () => {
    DELEGATIONS();
    for (const m of MESSAGES) if (m.ticket === 'tworking1') m.request = request;
  };
  const group = (v) => findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[1];
  for (const botMessages of ['line', 'short']) {
    await withLive({ state: { display: { botMessages } } }, () =>
      withFixtures(TRAFFIC, async () => {
        const v = await openTab('chat', 'bot-a');
        await v.rerender();
        const rows = findAll(group(v), (n) => n.props.className === 'dshb-tline');
        assert.equal(rows.length, 3);
        assert.ok(rows.every((r) => findAll(r, (n) => n.type === 'button').length === 1), 'no button inside a button');
        assert.deepEqual(findAll(group(v), (n) => n.type === 'button' && n.props['data-dsh-bots-msg-request']).map((n) => n.props.title), ['Open request: OPC-2 · Pricing page', 'Open request: OPC-2 · Pricing page']);
        assert.equal(findAll(group(v), (n) => n.props.className === 'dshb-taskopen').length, 3, 'a row for no request keeps the room, so the times line up');
        assert.equal(findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-traffic'])[0], (n) => n.props.className === 'dshb-taskopen').length, 0, 'a group with no request is as it was');
        rows[0].props.onClick({ stopPropagation() {} });
        await v.rerender();
        assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket'] === 'tworking1').length, 1);
        v.hooks.runCleanups();
      }),
    );
  }
  await withLive({ state: { display: { botMessages: 'full' } } }, () =>
    withFixtures(TRAFFIC, async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      assert.equal(findAll(group(v), (n) => n.type === 'button' && n.props['data-dsh-bots-msg-request']).length, 2);
      assert.match(collect(group(v)).join(' '), /Open task Open request/);
      click(group(v), 'data-dsh-bots-msg-request', 'ntodo0001');
      await v.rerender();
      assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'ntodo0001').length, 1);
      v.hooks.runCleanups();
    }),
  );
});

test('waiting cards: one whose wait is over but that did not start says why, on the board and on its page', async () => {
  const i = NEEDS.findIndex((r) => r.id === 'ntodo0001');
  const row = NEEDS[i];
  const reason = 'a file of this card was moved or deleted (notes.txt): put it back, or remove it from the card';
  NEEDS[i] = { ...row, after: [{ ...row.after[0], status: 'done' }], afterError: reason };
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    const line = findAll(findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ntodo0001')[0], (n) => n.props['data-dsh-bots-need-after'] === 'OPC-1')[0];
    assert.equal(line.props['data-error'], true);
    assert.equal(collect(line).join(''), `Did not start: ${reason}`);
    click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
    await v.rerender();
    assert.ok(collect(v.tree).join(' ').includes(`They are done, but it did not start: ${reason}. Once that is fixed it starts by itself`));
    v.hooks.runCleanups();
  } finally {
    NEEDS[i] = row;
  }
});

test('waiting cards: a card in To do says what it waits for; its page adds and removes cards and names who takes it; a new card can start after one', async () => {
  const v = await openView('data-dsh-bots-needs-entry');
  const todo = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === 'ntodo0001')[0];
  assert.equal(findAll(todo, (n) => n.props['data-dsh-bots-need-after'] === 'OPC-1').length, 1);
  assert.match(collect(todo).join(' '), /After OPC-1/);
  // A new card that starts after another: one button, saying when.
  click(v.tree, 'data-dsh-bots-board-new');
  await v.rerender(1);
  findAll(v.tree, (n) => n.props['data-dsh-bots-card-title'])[0].props.onChange({ target: { value: 'Launch post' } });
  await v.rerender(1);
  const select = findAll(v.tree, (n) => n.props['data-dsh-bots-card-after'])[0];
  assert.deepEqual(findAll(select, (n) => n.type === 'option').map((o) => o.props.value), ['', 'nwaiting1', 'nworking1', 'ntodo0001'], 'done and dropped cards are not waited for');
  select.props.onChange({ target: { value: 'nworking1' } });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-card-later']).length, 0);
  assert.equal(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-card-start'])[0]).join(''), 'Start after OPC-1');
  click(v.tree, 'data-dsh-bots-card-start');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path.endsWith('/needs/create')).body, { title: 'Launch post', description: '', projectId: '', assignee: '', start: true, after: ['nworking1'] });
  // Its page: remove what it waits for, add another, and say who takes it then.
  click(v.tree, 'data-dsh-bots-need', 'ntodo0001');
  await v.rerender();
  assert.match(collect(findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-edit'] === 'ntodo0001')[0]).join(' '), /OPC-1 Q3 competitor pricing table In progress/);
  click(v.tree, 'data-dsh-bots-need-after-remove', 'nworking1');
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: [] });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-add'] === 'ntodo0001')[0].props.onChange({ target: { value: 'nwaiting1' } });
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: ['nworking1', 'nwaiting1'] });
  findAll(v.tree, (n) => n.props['data-dsh-bots-need-after-who'] === 'ntodo0001')[0].props.onChange({ target: { value: 'bot-b' } });
  await v.rerender();
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/needs/ntodo0001/save')).at(-1).body, { after: ['nworking1'], startWith: 'bot-b' });
  v.hooks.runCleanups();
});

test('channels: GitHub Issues pairs nobody: it shows the repositories it watches, the label, and who may start work', async () => {
  const GH_ENTRY = { ...TG_ENTRY, id: 'github-issues', channel: 'github', name: { en: 'GitHub Issues', zh: 'GitHub Issues' }, fields: [] };
  await withFixtures(() => {
    CATALOG.templates.push(GH_ENTRY);
    BOTS[0].apps = [{ id: 'gh1', template: 'github-issues', name: 'GitHub Issues', serverName: 'github-issues', enabled: true, values: { token: '••••••••', repos: 'acme/site' }, config: {} }];
    BOTS[0].channels = { gh1: { kind: 'github', state: 'connected', account: { username: 'acme-bots', name: '' }, paired: [], code: null, link: null, invite: null, scheduleReplies: true, ignored: { count: 3, lastName: 'drive-by' }, vouched: true, watching: { repos: ['acme/site'], label: 'bots' } } };
  }, async () => {
    const v = await openTab('connections', 'bot-a');
    const [panel] = findAll(v.tree, (n) => n.props['data-dsh-bots-channel'] === 'gh1');
    const text = collect(panel).join(' ');
    assert.match(text, /Online as @acme-bots/);
    assert.match(text, /Watching .*acme\/site/);
    assert.match(text, /gets the label bots becomes a card on the board/);
    assert.match(text, /Ignored 3 issues or comments from people who are not the repository's owner, members or collaborators \(last: drive-by\)/);
    assert.match(text, /Only the repository's owner, members and collaborators start work/);
    assert.doesNotMatch(text, /Paired people|Pair yourself|Nobody yet/);
    assert.equal(findAll(panel, (n) => n.props['data-dsh-bots-github-repo'] === 'acme/site')[0].props.href, 'https://github.com/acme/site/issues?q=is%3Aissue+is%3Aopen+label%3Abots');
    v.hooks.runCleanups();
  });
});

test('chat: a relayed file previews beside the draft and uses the producing task, not the displayed bot', async () => {
  const sessionId = 'ticket-release';
  const paths = ['/project/notes.txt', '/project/moved.md', '/project/report.docx', '/project/large.html', '/project/checklist.md'];
  const opened = [], reads = [];
  const files = { readBytes: async (sid, path, options, signal) => {
    reads.push([sid, path]);
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(options, { range: { length: 256 * 1024 } });
    if (path === paths[1]) return { ok: false, error: { code: 'workspace-file/not-found' } };
    const text = path === paths[4] ? '## Review\n  - ![draft screenshot](./draft.png)' : 'Ready to ship';
    return { ok: true, value: { data: new TextEncoder().encode(text), eof: path !== paths[3] } };
  } };
  await withFixtures(() => MESSAGES.push({ id: 'relayed', at: Date.now(), kind: 'reply', from: 'bot-a', to: 'user', text: 'Ready', delivered: paths.map((path, index) => ({ path, sessionId, seq: 17, index })) }), async () => {
    const v = await openTab('chat', 'bot-a', { remote: { workspaceFiles: files }, uiWorkspace: { openSession: (sid) => opened.push(sid) } });
    const pane = () => findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'])[0];
    const composer = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    composer().props.onChange({ target: { value: 'Keep this draft' } });
    await v.rerender();
    for (const [i, expected] of [/Ready to ship/, /moved or deleted/, /No inline preview/, /too large/i, /draft screenshot/].entries()) {
      click(v.tree, 'data-dsh-bots-delivered-preview', paths[i].split('/').pop());
      await v.rerender();
      assert.ok(pane(), 'opens a Bots preview');
      assert.match(collect(pane()).join(' '), expected);
      assert.equal(composer().props.value, 'Keep this draft');
    }
    assert.equal(findAll(pane(), (n) => n.type === 'li').length, 1);
    assert.equal(findAll(pane(), (n) => n.type === 'img').length, 0, 'document images are not fetched');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-delivered-file'] === 'moved.md')[0].props['data-missing'], true);
    assert.deepEqual(reads, [paths[0], paths[1], paths[3], paths[4]].map((p) => [sessionId, p]));
    click(v.tree, 'data-dsh-bots-preview-close');
    await v.rerender();
    assert.equal(pane(), undefined);
    assert.equal(composer().props.value, 'Keep this draft');
    assert.deepEqual(opened, []);
  });
});

test('chat: hosts without workspace file reads keep the native preview, open and download actions (0.22)', async () => {
  const now = Date.now();
  const plan = { path: '/work/发布清单.md', name: '发布清单.md', sessionId: 'sess-a', seq: 12, index: 0 };
  const notes = { path: '/tmp/notes.txt', name: 'notes.txt', description: 'what I checked', sessionId: 'sess-a', seq: 12, index: 1, missing: true };
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'd1', from: 'user', to: 'bot-a', text: 'Write the release checklist', at: now - 9_000, kind: 'user', thread: 'panel:sess-a' },
      { id: 'd2', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'The checklist is ready.', at: now - 8_000, kind: 'reply', thread: 'panel:sess-a', delivered: [plan] },
      { id: 'd3', from: 'bot-a', to: 'user', chat: 'bot-a', text: '', at: now - 7_000, kind: 'reply', thread: 'panel:sess-a', notSent: true, delivered: [notes] },
    );
  }, async () => {
    const opened = [];
    const resources = [];
    const asked = [];
    let mounted;
    const services = {
      uiWorkspace: {
        openSession: (id) => {
          opened.push(id);
          mounted = id;
        },
      },
      sidebarRight: { mounted: { getSnapshot: () => mounted }, openResource: (address) => resources.push(address) },
      sessions: { list: { getSnapshot: () => ({ byId: { 'sess-a': { cwd: '/work' } } }) } },
    };
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({ services });
    exports.apply(ctx);
    mockFetch();
    const base = globalThis.fetch;
    const APPS = [
      { id: 'typora', name: 'Typora', icon: 'data:image/png;base64,AA', default: true },
      { id: 'notepad', name: 'Notepad', icon: null, default: false },
    ];
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === 'api/present.host') return { ok: true, json: async () => ({ name: 'Mac', available: true, fileManager: 'finder' }) };
      if (path.startsWith('api/present.open?')) {
        const method = init?.method ?? 'GET';
        asked.push([method, path]);
        // Harness answers a GET with the applications this computer registered for the file's type.
        return method === 'GET' ? { ok: true, json: async () => APPS } : { ok: true, status: 204, json: async () => null };
      }
      return base(url, init);
    };
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
    };
    findAll(tree, (n) => n.props['data-dsh-bots-row'] === 'bot-a')[0].props.onClick();
    await rerender();
    findAll(tree, (n) => n.props['data-dsh-bots-tab'] === 'chat')[0].props.onClick();
    await rerender();
    const row = (id) => findAll(tree, (n) => n.props['data-dsh-bots-msg-id'] === id)[0];
    const card = (name) => findAll(tree, (n) => n.props['data-dsh-bots-delivered-file'] === name)[0];
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-bots-delivered-file']).map((n) => n.props['data-dsh-bots-delivered-file']), ['发布清单.md', 'notes.txt']);
    // Words and the card under them; files alone in the main chat say they reached no topic, and have no empty words.
    assert.equal(findAll(row('d2'), (n) => n.props['data-dsh-bots-reply-text']).length, 1);
    assert.equal(findAll(row('d2'), (n) => n.props['data-dsh-bots-files-not-sent']).length, 0);
    assert.equal(findAll(row('d3'), (n) => n.props['data-dsh-bots-reply-text']).length, 0);
    assert.equal(collect(findAll(row('d3'), (n) => n.props['data-dsh-bots-files-not-sent'])[0]).join(''), 'Not sent to a topic');
    assert.match(collect(card('发布清单.md')).join(' '), /发布清单\.md Preview in Harness/);
    // One that is gone says so, and does nothing.
    assert.match(collect(card('notes.txt')).join(' '), /notes\.txt No longer there: moved or deleted/);
    assert.equal(card('notes.txt').props['data-missing'], true);
    assert.equal(findAll(card('notes.txt'), (n) => n.props['data-dsh-bots-delivered-preview'])[0].props.disabled, true);
    assert.equal(findAll(card('notes.txt'), (n) => n.props['data-dsh-bots-delivered-open']).length, 0);
    assert.equal(findAll(card('notes.txt'), (n) => n.props['data-dsh-bots-delivered-save'])[0].props.disabled, true);
    // A click previews it in Harness: its conversation, and the file beside it by its path in that conversation's folder.
    findAll(card('发布清单.md'), (n) => n.props['data-dsh-bots-delivered-preview'])[0].props.onClick();
    assert.deepEqual(opened, ['sess-a']);
    assert.deepEqual(resources, [`dsh-resource://file/session/sess-a/${encodeURIComponent('发布清单.md')}`]);
    // Harness can open it on this computer: by where it recorded the file, never by its path.
    const button = (attr) => findAll(card('发布清单.md'), (n) => n.props[attr] !== undefined)[0];
    assert.deepEqual(asked, [['GET', 'api/present.open?sessionId=sess-a&seq=12&index=0']]);
    // The main button names the OS-marked default application (Harness's own `open.title`), and asks for it.
    assert.equal(button('data-dsh-bots-delivered-open').props.title, 'Open in Typora');
    button('data-dsh-bots-delivered-open').props.onClick({ stopPropagation() {} });
    await flush();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-a&seq=12&index=0']);
    // `More ways to open`: every registered application with the default marked, then `Show file location`
    // last, exactly as Harness's menu has them.
    const items = () => findAll(card('发布清单.md'), (n) => n.props.role === 'menuitem');
    const openMenu = async () => {
      button('data-dsh-bots-delivered-apps').props.onClick({ stopPropagation() {} });
      await rerender();
    };
    await openMenu();
    assert.deepEqual(items().map((n) => collect(n).join('').trim()), ['Typora (default)', 'Notepad', 'Show file location']);
    items()[1].props.onClick();
    await rerender();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-a&seq=12&index=0&application=notepad']);
    await openMenu();
    items().at(-1).props.onClick();
    await rerender();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-a&seq=12&index=0&action=reveal']);
    // Every request carries where Harness recorded the file, never a path this page could aim elsewhere.
    assert.equal(asked.some(([, path]) => path.includes('/work') || path.includes(encodeURIComponent('/work'))), false);
    hooks.runCleanups();
  });
});

test('chat: a delivered file with no registered application falls back to Show file location, and failures show (DBOTS-140)', async () => {
  const now = Date.now();
  const deck = { path: '/work/deck.pptx', name: 'deck.pptx', sessionId: 'sess-b', seq: 4, index: 0 };
  // What the Host answers: its applications for this file, and how a native action settles.
  const answer = { apps: [], status: 204 };
  await withFixtures(() => {
    MESSAGES.push(
      { id: 'f1', from: 'user', to: 'bot-a', text: 'Make the deck', at: now - 9_000, kind: 'user', thread: 'panel:sess-b' },
      { id: 'f2', from: 'bot-a', to: 'user', chat: 'bot-a', text: 'The deck is ready.', at: now - 8_000, kind: 'reply', thread: 'panel:sess-b', delivered: [deck] },
    );
  }, async () => {
    const asked = [];
    const { exports, hooks } = await loadClient();
    const { ctx, seen } = fakeContext({ services: {} });
    exports.apply(ctx);
    mockFetch();
    const base = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === 'api/present.host') return { ok: true, json: async () => ({ name: 'PC', available: true, fileManager: 'explorer' }) };
      if (path.startsWith('api/present.open?')) {
        const method = init?.method ?? 'GET';
        asked.push([method, path]);
        if (method === 'GET') {
          return answer.apps === null ? { ok: false, status: 500, json: async () => null } : { ok: true, json: async () => answer.apps };
        }
        return { ok: answer.status === 204, status: answer.status, json: async () => null };
      }
      return base(url, init);
    };
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async () => {
      for (let i = 0; i < 3; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
    };
    findAll(tree, (n) => n.props['data-dsh-bots-row'] === 'bot-a')[0].props.onClick();
    await rerender();
    findAll(tree, (n) => n.props['data-dsh-bots-tab'] === 'chat')[0].props.onClick();
    await rerender();
    const card = () => findAll(tree, (n) => n.props['data-dsh-bots-delivered-file'] === 'deck.pptx')[0];
    const button = (attr) => findAll(card(), (n) => n.props[attr] !== undefined)[0];
    const items = () => findAll(card(), (n) => n.props.role === 'menuitem');
    // This computer registers no application for the type: the main button is `Show file location`, Harness's fallback.
    assert.equal(button('data-dsh-bots-delivered-open').props.title, 'Show file location');
    button('data-dsh-bots-delivered-open').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-b&seq=4&index=0&action=reveal']);
    // A Host that cannot list them says so in the menu, and reveal stays the default there.
    answer.apps = null;
    button('data-dsh-bots-delivered-apps').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.deepEqual(items().map((n) => collect(n).join('').trim()), ['Could not load applications', 'Show file location (default)']);
    assert.equal(items()[0].props.disabled, true);
    items()[1].props.onClick();
    await rerender();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-b&seq=4&index=0&action=reveal']);
    // An application list with no OS-marked default: the button names the first entry and asks for that one by
    // id, instead of letting the OS resolve the association again (Harness's own rule for a missing marker).
    answer.apps = [{ id: 'wps', name: 'WPS Office', default: false }, { id: 'powerpoint', name: 'PowerPoint', default: false }];
    button('data-dsh-bots-delivered-apps').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.equal(button('data-dsh-bots-delivered-open').props.title, 'Open in WPS Office');
    button('data-dsh-bots-delivered-open').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.deepEqual(asked.at(-1), ['POST', 'api/present.open?sessionId=sess-b&seq=4&index=0&application=wps']);
    // A file with no desktop path on this Host (422) says so on the card; a file that is gone (404) does too.
    answer.apps = [];
    answer.status = 422;
    button('data-dsh-bots-delivered-open').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.match(collect(card()).join(' '), /This file has no available Host path\. Preview it in the sidebar\./);
    assert.equal(findAll(card(), (n) => n.props['data-error'] === true).length, 1);
    answer.status = 404;
    button('data-dsh-bots-delivered-open').props.onClick({ stopPropagation() {} });
    await rerender();
    assert.match(collect(card()).join(' '), /No longer there: moved or deleted/);
    assert.equal(card().props['data-missing'], true);
    assert.equal(asked.every(([, path]) => !path.includes('deck.pptx') && !path.includes('/work')), true);
    hooks.runCleanups();
  });
});

// Ada relays a file from a task whose session works in the project folder.
async function openWorkspacePreview(list) {
  const sessionId = 'ticket-tworking1';
  const cwd = PROJECTS[0].dir;
  const file = { name: 'result.md', path: `${cwd}/result.md`, sessionId, seq: 12, index: 0 };
  const reads = [];
  const readBytes = async (id, path) => {
    reads.push([id, path]);
    return { ok: true, value: { data: new TextEncoder().encode(path), eof: true } };
  };
  const v = await threadsChat({
    items: [{ ...mainItems()[2], delivered: [file] }],
    services: {
      sessions: { list: { getSnapshot: () => ({ byId: { [sessionId]: { cwd } } }) } },
      remote: { workspaceFiles: { list, readBytes } },
    },
  });
  click(v.tree, 'data-dsh-bots-delivered-preview', file.name);
  await v.rerender();
  const pane = () => findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'] !== undefined)[0];
  assert.ok(pane(), 'the file card opens the preview pane');
  const folderClick = async (attr, path) => {
    click(pane(), `data-dsh-bots-preview-folder-${attr}`, path);
    await v.rerender();
  };
  const entries = () => attrs(pane(), 'data-dsh-bots-preview-folder-entry');
  return { sessionId, pane, folderClick, entries, reads, rerender: v.rerender };
}

const folderListing = (path, entries, truncated = false) => ({ ok: true, value: { path, entries, truncated } });

test('preview folder browses the source task’s workspace from a delivered card and selects a nested file', async () => {
  const calls = [];
  const v = await openWorkspacePreview(async (sessionId, path, signal) => {
    calls.push([sessionId, path, signal]);
    if (path !== '.') return folderListing(path, [{ name: '设计 说明.md', type: 'file' }]);
    return folderListing('.', [
      { name: 'docs', type: 'directory' }, { name: '.gitignore', type: 'file' }, { name: 'link', type: 'other' },
      null, { name: '..', type: 'directory' }, { name: '/tmp', type: 'directory' }, { name: 'a/b', type: 'file' },
      { name: '..\\outside', type: 'file' }, { name: 'C:outside', type: 'directory' }, { name: 'a\0b', type: 'file' },
    ], true);
  });
  const expanded = () => findAll(v.pane(), (n) => n.props['data-dsh-bots-preview-folder-toggle'])[0].props['aria-expanded'];
  assert.equal(expanded(), false);
  assert.deepEqual(calls, []);
  await v.folderClick('toggle');
  assert.equal(expanded(), true);
  assert.deepEqual(v.entries().sort(), ['.gitignore', 'docs']);
  assert.match(collect(v.pane()).join(' '), /Only part of this folder is shown/);
  await v.folderClick('entry', 'docs');
  assert.deepEqual(v.entries(), ['docs/设计 说明.md']);
  await v.folderClick('up');
  assert.deepEqual(v.entries().sort(), ['.gitignore', 'docs']);
  await v.folderClick('entry', 'docs');
  await v.folderClick('entry', 'docs/设计 说明.md');
  assert.equal(expanded(), false);
  assert.deepEqual(v.entries(), []);
  assert.deepEqual(v.reads.at(-1), [v.sessionId, 'docs/设计 说明.md']);
  assert.deepEqual(calls.map(([id, path]) => [id, path]), ['.', 'docs', '.', 'docs'].map((path) => [v.sessionId, path]));
  assert.ok(calls.every(([, , signal]) => signal instanceof AbortSignal));
});

test('preview folder cancels a collapsed request and ignores its late response after reopening', async () => {
  let finish, firstSignal;
  let calls = 0;
  const v = await openWorkspacePreview((_sessionId, path, signal) => {
    if (++calls > 1) return folderListing(path, [{ name: 'current.txt', type: 'file' }]);
    firstSignal = signal;
    return new Promise((resolve) => { finish = resolve; });
  });
  await v.folderClick('toggle');
  await v.folderClick('toggle');
  assert.equal(firstSignal.aborted, true);
  await v.folderClick('toggle');
  finish(folderListing('.', [{ name: 'old.txt', type: 'file' }]));
  await v.rerender();
  assert.deepEqual(v.entries(), ['current.txt']);
  assert.equal(calls, 2);
});

test('preview folder stays hidden on a host that can read files but cannot list them', async () => {
  const v = await openWorkspacePreview();
  assert.deepEqual(attrs(v.pane(), 'data-dsh-bots-preview-folder-toggle'), []);
  assert.ok(v.reads.some(([id]) => id === v.sessionId));
});

// --- persona Optimize button (Bots #12) -------------------------------------------------------------

/** Open a bot's Profile tab and make sure the rewrite route answers with `persona` (or an error body). */
async function profileForOptimize(botId = 'bot-b', reply = { ok: true, persona: '你是改写后的助手。' }) {
  const v = await openTab('profile', botId);
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/persona/optimize')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => reply };
    }
    return base(url, init);
  };
  v.restore = () => { globalThis.fetch = base; };
  return v;
}
const personaTextarea = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-field'] === 'persona')[0];
const optimizeButton = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-persona-optimize'])[0];
const setPersona = async (v, text) => {
  personaTextarea(v.tree).props.onChange({ target: { value: text } });
  await v.rerender(2);
};
const previewValue = (tree) => {
  const box = findAll(tree, (n) => n.props['data-dsh-bots-persona-opt-preview'])[0];
  if (!box) return null;
  return findAll(box, (n) => n.type === 'textarea')[0]?.props.value ?? null;
};

test('profile Optimize: empty persona disables the button, typed persona enables it', async () => {
  const v = await profileForOptimize('bot-b'); // bot-b persona is ''
  try {
    assert.equal(personaTextarea(v.tree).props.value, '');
    assert.equal(optimizeButton(v.tree).props.disabled, true);
    await setPersona(v, '你是助手，帮忙查资料');
    assert.equal(optimizeButton(v.tree).props.disabled, false);
  } finally {
    v.restore();
    v.hooks.runCleanups();
  }
});

test('profile Optimize: sends persona + name/bio/role/model + language through the panel route', async () => {
  const v = await profileForOptimize('bot-b');
  try {
    await setPersona(v, '你是助手，帮忙查资料');
    optimizeButton(v.tree).props.onClick();
    await flush();
    const call = v.posts.find((p) => p.path.endsWith('/persona/optimize'));
    assert.ok(call, 'a rewrite request was sent');
    assert.equal(call.body.persona, '你是助手，帮忙查资料');
    assert.equal(call.body.name, 'Bob');
    assert.equal(call.body.bio, 'Codes');
    assert.equal(call.body.role, 'bot');
    assert.equal(call.body.lang, 'en');
    assert.deepEqual(call.body.model, { provider: 'p', model: 'm' });
    v.hooks.runCleanups();
  } finally {
    v.restore();
  }
});

test('profile Optimize: preview does not overwrite input, cancel keeps it, apply writes it back', async () => {
  const v = await profileForOptimize('bot-b');
  try {
    await setPersona(v, '你是助手，帮忙查资料');
    optimizeButton(v.tree).props.onClick();
    await flush();
    await v.rerender(2);
    // The preview shows the rewrite but the textarea keeps the original until Apply.
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-preview']).length, 1);
    assert.equal(previewValue(v.tree), '你是改写后的助手。');
    assert.equal(personaTextarea(v.tree).props.value, '你是助手，帮忙查资料');

    // Cancel closes the preview without changing the textarea.
    findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-cancel'])[0].props.onClick();
    await v.rerender(1);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-preview']).length, 0);
    assert.equal(personaTextarea(v.tree).props.value, '你是助手，帮忙查资料');

    // Optimize again, then Apply writes the rewrite into the textarea (still needs Save).
    optimizeButton(v.tree).props.onClick();
    await flush();
    await v.rerender(2);
    findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-apply'])[0].props.onClick();
    await v.rerender(1);
    assert.equal(personaTextarea(v.tree).props.value, '你是改写后的助手。');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-preview']).length, 0);
    v.hooks.runCleanups();
  } finally {
    v.restore();
  }
});

test('new bot: the persona field also offers the Optimize button', async () => {
  const w = await mountPanel();
  findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props.role === 'menuitem')[0].props.onClick();
  await w.rerender(2);
  const btn = optimizeButton(w.tree);
  assert.ok(btn, 'the new-bot persona field has an Optimize button');
  assert.equal(btn.props.disabled, false, 'the preset persona is non-empty, so it is enabled');
  w.hooks.runCleanups();
});

test('DB-90: the new-bot menu offers 「导入 bot」, which scans a Bots data folder, lists its bots and imports the chosen ones', async () => {
  const w = await mountPanel();
  findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
  await w.rerender(1);
  const items = findAll(w.tree, (n) => n.props.role === 'menuitem').map((n) => collect(n).join(''));
  assert.ok(items.some((text) => /Import bot/.test(text)), 'the menu has the entry');
  assert.ok(!items.some((text) => /older|legacy/i.test(text)), 'the entry keeps to the short name: no "older"/"legacy" wording');
  findAll(w.tree, (n) => n.props.role === 'menuitem' && collect(n).join('').includes('Import bot'))[0].props.onClick();
  await w.rerender(1);

  // Nothing is read before a folder is given: the dialog is a path field and a Look inside button.
  assert.ok(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-path']).length === 1);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-go'])[0].props.disabled, true, 'no bot chosen yet');

  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-path'])[0].props.onChange({ target: { value: '/old/linkbot/data' } });
  await w.rerender(1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-scan'])[0].props.onClick();
  await flush();
  await w.rerender(2);
  assert.deepEqual(w.posts.find((p) => p.path.endsWith('/imports/scan')).body, { path: '/old/linkbot/data' });
  const text = collect(w.tree).join(' ');
  assert.match(text, /2 bots · 12 conversations/, 'what the old folder holds');
  assert.match(text, /老刚/);
  assert.match(text, /老敏/);
  const counts = Object.fromEntries(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-count']).map((n) => [n.props['data-dsh-bots-legacy-count'], collect(n).join('')]));
  assert.equal(counts['notes:bot-old-1'], 'Notes 3');
  assert.equal(counts['journal:bot-old-1'], 'Journal 2');
  assert.equal(counts['sessions:bot-old-1'], 'Conversations 2');
  assert.deepEqual(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-bot']).map((n) => n.props['data-dsh-bots-legacy-bot']), ['bot-old-1', 'bot-old-2']);
  // Everything found starts ticked: importing all of them is the common case.
  assert.equal(findAll(w.tree, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props['data-dsh-bots-legacy-part'] === undefined && n.props.checked).length, 2);

  // Unticking one, and leaving conversations out, is what the import posts.
  findAll(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-bot'] === 'bot-old-2')[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-part'] === 'sessions')[0].props.onChange();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-strategy'])[0].props.onChange({ target: { value: 'copy' } });
  await w.rerender(1);
  assert.match(collect(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-go'])[0]).join(''), /Import 1/);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-go'])[0].props.onClick();
  await flush();
  await w.rerender(2);
  assert.deepEqual(w.posts.find((p) => p.path.endsWith('/imports/legacy')).body, { path: '/old/linkbot/data', bots: ['bot-old-1'], strategy: 'copy', notes: true, journal: true, sessions: false, board: true, connectors: true, memory: true });
  const done = findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-done']);
  assert.equal(done.length, 1, 'the result is shown');
  assert.match(collect(done[0]).join(' '), /Imported 1 bots: 2 notes, 1 journal lines, 0 conversations; 0 projects, 0 requests, 0 tasks, 0 connectors/);
  w.hooks.runCleanups();
});

test('DB-97: the 「导入 bot」 folder button picks a directory through env.pickDirectory', async () => {
  // A host that can pick a directory: uiWorkspace.pickDirectory exists, so canPick is true.
  const w = await mountPanel({ services: { uiWorkspace: { pickDirectory: async () => '/old/linkbot/data' } } });
  findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props.role === 'menuitem' && collect(n).join('').includes('Import bot'))[0].props.onClick();
  await w.rerender(1);
  const pick = findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-pick']);
  assert.equal(pick.length, 1, 'the folder dialog button shows when the host can pick a directory');
  // Pressing it must reach env.pickDirectory (it used to throw `env is not defined`), fill the path
  // and look inside; no pick-failed error is shown.
  pick[0].props.onClick();
  await flush();
  await w.rerender(2);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-path'])[0].props.value, '/old/linkbot/data');
  assert.deepEqual(w.posts.find((p) => p.path.endsWith('/imports/scan')).body, { path: '/old/linkbot/data' });
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-error']).length, 0, 'no pick-failed error is shown');
  w.hooks.runCleanups();
});

test('DB-90: a folder with no Bots data says so and imports nothing; no bot chosen refuses', async () => {
  const w = await mountPanel();
  findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props.role === 'menuitem' && collect(n).join('').includes('Import bot'))[0].props.onClick();
  await w.rerender(1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-path'])[0].props.onChange({ target: { value: '/old/empty' } });
  await w.rerender(1);
  findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-scan'])[0].props.onClick();
  await flush();
  await w.rerender(2);
  const error = findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-error'])[0];
  assert.ok(error, 'the reason is shown, not swallowed');
  assert.match(collect(error).join(' '), /no Bots data/);
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-found']).length, 0, 'no list to choose from');
  assert.equal(findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-go'])[0].props.disabled, true);
  assert.equal(w.posts.filter((p) => p.path.endsWith('/imports/legacy')).length, 0, 'nothing was imported');
  w.hooks.runCleanups();
});

test('DB-90: a run that half-worked shows what got in and what did not, never a clean success', async () => {
  STATE.legacyPartial = true;
  try {
    const w = await mountPanel();
    findAll(w.tree, (n) => n.props['data-dsh-bots-new'])[0].props.onClick();
    await w.rerender(1);
    findAll(w.tree, (n) => n.props.role === 'menuitem' && collect(n).join('').includes('Import bot'))[0].props.onClick();
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-path'])[0].props.onChange({ target: { value: '/old/linkbot/data' } });
    await w.rerender(1);
    findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-scan'])[0].props.onClick();
    await flush();
    await w.rerender(2);
    findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-go'])[0].props.onClick();
    await flush();
    await w.rerender(2);
    const done = findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-done'])[0];
    assert.ok(done, 'the result is shown even though the run was not clean');
    assert.equal(done.props['data-dsh-bots-legacy-done'], 1, 'one bot got in');
    assert.match(collect(done).join(' '), /Imported 1 bots: 2 notes, 1 journal lines, 1 conversations/);
    const problems = findAll(w.tree, (n) => n.props['data-dsh-bots-legacy-problems'])[0];
    assert.ok(problems, 'the failure is not swallowed');
    assert.equal(problems.props['data-dsh-bots-legacy-problems'], 1);
    assert.match(collect(problems).join(' '), /These did not come in/);
    assert.match(collect(problems).join(' '), /tester: handle is taken/, 'the reason names the bot and what went wrong');
    assert.doesNotMatch(collect(problems).join(' '), /@tester: @tester/, 'a reason that already names the bot is not prefixed twice');
    w.hooks.runCleanups();
  } finally {
    delete STATE.legacyPartial;
  }
});

test('DB-90: the legacy import words exist in English and Chinese, and differ', async () => {
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const keys = ['legacyImport', 'legacyTitle', 'legacyHint', 'legacyPath', 'legacyScan', 'legacyNoBots', 'legacyFound', 'legacyColNotes', 'legacyColJournal', 'legacyColSessions', 'legacyParts', 'legacyNotes', 'legacyJournal', 'legacySessions', 'legacySessionsHint', 'legacyConflict', 'legacyGo', 'legacyImporting', 'legacyDone', 'legacyFailed', 'legacyPickOne', 'legacySecret', 'legacyKindLinkbot', 'legacyKindDsbot'];
  for (const k of keys) {
    assert.ok(en[k], `en ${k}`);
    assert.ok(zh[k], `zh ${k}`);
    assert.notEqual(en[k], zh[k], k);
  }
  assert.equal(zh.legacyImport, '导入 bot', 'the entry is the short name the person asked for');
  assert.equal(zh.legacyTitle, '导入 bot');
  assert.equal(zh.legacyKindDsbot, 'DS Bot 数据', 'a DS Bot folder is named as such in the scan header');
  assert.equal(zh.legacyKindLinkbot, 'LinkBot 数据');
});

test('profile Optimize: Regenerate asks again, and a model error shows a toast instead of failing silently', async () => {
  let reply = { ok: true, persona: '第一版改写' };
  const v = await profileForOptimize('bot-b');
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/persona/optimize')) {
      v.posts.push({ path: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => reply };
    }
    return base(url, init);
  };
  try {
    await setPersona(v, '你是助手');
    optimizeButton(v.tree).props.onClick();
    await flush();
    await v.rerender(2);
    reply = { ok: true, persona: '第二版改写' };
    findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-regen'])[0].props.onClick();
    await flush();
    await v.rerender(2);
    assert.equal(previewValue(v.tree), '第二版改写');
    assert.equal(v.posts.filter((p) => p.path.endsWith('/persona/optimize')).length, 2);

    // Now an error: the reason must surface as an error toast.
    findAll(v.tree, (n) => n.props['data-dsh-bots-persona-opt-cancel'])[0].props.onClick();
    await v.rerender(1);
    reply = { ok: false, reason: 'no-model' };
    optimizeButton(v.tree).props.onClick();
    await flush();
    await v.rerender(2);
    const err = findAll(v.tree, (n) => n.props['data-dsh-bots-toast'] === 'error');
    assert.ok(err.length >= 1, 'an error toast is shown');
    assert.match(collect(err[0]).join(' '), /模型|配置|model/i);
    v.hooks.runCleanups();
  } finally {
    globalThis.fetch = base;
    v.restore();
  }
});

// --- view-switch performance (issue #71): a cached response must survive unmount/remount --------

test('perf: switching away and back to Tasks keeps the list on the first frame without refetching', async () => {
  const v = await openView('data-dsh-bots-tasks-entry');
  const base = globalThis.fetch;
  const gets = [];
  globalThis.fetch = (url, init) => {
    if (init?.method !== 'POST') gets.push(String(url));
    return base(url, init);
  };
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-task']).length > 0, 'the task list is shown before switching');

  click(v.tree, 'data-dsh-bots-projects-entry');
  await v.rerender(2);
  const beforeBack = gets.length;

  click(v.tree, 'data-dsh-bots-tasks-entry');
  v.hooks.rewind();
  const firstFrame = v.panel({});
  const instant = findAll(firstFrame, (n) => n.props['data-dsh-bots-task']).length > 0;
  await v.rerender(2);
  const added = gets.slice(beforeBack);

  console.log('[perf baseline][Tasks switch-back] extra GETs:', added.length, added, '| list on first frame:', instant);
  assert.equal(instant, true, 'the task list is present on the first frame after switching back');
  assert.equal(added.length, 0, 'switching back must not re-fetch the ticket list');
  v.hooks.runCleanups();
});

test('perf: reopening a project reuses its needs/tasks responses instead of re-pulling them', async () => {
  const v = await openView('data-dsh-bots-projects-entry');
  const base = globalThis.fetch;
  const gets = [];
  globalThis.fetch = (url, init) => {
    if (init?.method !== 'POST') gets.push(String(url));
    return base(url, init);
  };

  click(v.tree, 'data-dsh-bots-project', 'pjopc00001');
  await v.rerender(2);
  // Leave via the rail (the other view's own fetches are not counted), then come back.
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender(2);
  const before = gets.length;
  click(v.tree, 'data-dsh-bots-projects-entry');
  await v.rerender(2);
  const added = gets.slice(before);

  console.log('[perf baseline][project reopen] extra GETs:', added.length, added);
  assert.equal(added.length, 0, 'reopening a project must not re-fetch its cards and tasks');
  v.hooks.runCleanups();
});

test('perf: switching away and back to Chat keeps messages on the first frame without refetching', async () => {
  const v = await openTab('chat', 'bot-b');
  const base = globalThis.fetch;
  const gets = [];
  globalThis.fetch = (url, init) => {
    if (init?.method !== 'POST') gets.push(String(url));
    return base(url, init);
  };
  const countMsgs = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-msg']).length;
  assert.ok(countMsgs(v.tree) > 0, 'messages are shown before switching');

  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender(2);
  const beforeBack = gets.length;

  click(v.tree, 'data-dsh-bots-row', 'bot-b');
  await v.rerender(1);
  v.hooks.rewind();
  const firstFrame = v.panel({});
  const instant = countMsgs(firstFrame) > 0;
  await v.rerender(2);
  const added = gets.slice(beforeBack);

  console.log('[perf][Chat switch-back] extra GETs:', added.length, added, '| messages on first frame:', instant);
  assert.equal(instant, true, 'messages are present on the first frame after switching back');
  assert.equal(added.length, 0, 'switching back must not re-fetch the message list');
  v.hooks.runCleanups();
});

// ==== independent verification of issue #71 by @tester, merged in ================================
// The three perf tests above cover the speed goal; these cover what they do not: fresh data on a
// user-driven query change, cache refresh after a write, and TTL expiry (a too-sticky cache would
// pass the perf tests while serving stale data).

test('VERIFY #71-A: a user-driven search change refetches and shows fresh data, not the cached list', async () => {
  const { v, gets, asked } = await openBoard((url) => {
    if (url.pathname !== '/__dsh_bots/needs') return null;
    const q = url.searchParams.get('q');
    return { items: q === 'zzz-no-match' ? [] : NEEDS, next_offset: null };
  });
  const cardCount = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need'] !== undefined).length;
  assert.ok(cardCount() > 0, 'the initial list is shown');
  const before = gets.filter((u) => u.startsWith('/__dsh_bots/needs?')).length;

  findAll(v.tree, (n) => n.props['data-dsh-bots-board-search'])[0]
    .props.onChange({ target: { value: 'zzz-no-match' } });
  await v.rerender(2);

  const after = gets.filter((u) => u.startsWith('/__dsh_bots/needs?')).length;
  assert.ok(after > before, 'changing the search must issue a new GET (never serve cached data for a new query)');
  assert.equal(asked().q, 'zzz-no-match');
  const matches = findAll(v.tree, (n) => n.props['data-dsh-bots-board-matches'] !== undefined)[0];
  assert.equal(matches.props['data-dsh-bots-board-matches'], 0, 'the fresh (empty) result is shown, not the cached cards');
  v.hooks.runCleanups();
});

test('VERIFY #71-B: a write (restore) refreshes the cache; switch-back first frame shows the post-write data', async () => {
  const mk = (id) => ({ id, title: `Card ${id}`, status: 'done', done: 1, total: 1, bots: ['bot-b'], createdAt: Date.now() - 40 * MIN, updatedAt: Date.now() - 30 * MIN, archivedAt: Date.now() - 20 * MIN });
  let shelf = [mk('nx1'), mk('nx2')];
  let serverSide = 'postwrite';
  const { v, gets } = await openBoard((url) => {
    if (url.pathname !== '/__dsh_bots/needs' || url.searchParams.get('archived') !== '1') return null;
    // 'newer' is a server change the cache has NOT seen: switch-back must show the cached post-write
    // answer on its first frame, proving the write refreshed the cache (not left it stale).
    return { items: serverSide === 'newer' ? [...shelf, mk('nx3')] : shelf, next_offset: null };
  });
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && String(url).includes('/unarchive')) shelf = shelf.filter((x) => x.id !== 'nx2');
    return base(url, init);
  };
  click(v.tree, 'data-dsh-bots-board-archived', 'off');
  await v.rerender(2);
  const ids = () => findAll(v.tree, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']).filter((x) => x.startsWith('nx'));
  assert.deepEqual(ids(), ['nx1', 'nx2'], 'both archived cards shown before the write');

  const before = gets.filter((u) => u.includes('archived=1')).length;
  click(v.tree, 'data-dsh-bots-need-restore', 'nx2');
  await v.rerender(2);
  const after = gets.filter((u) => u.includes('archived=1')).length;
  assert.ok(after > before, 'the write triggers a reload GET');
  assert.deepEqual(ids(), ['nx1'], 'the restored card disappears at once (no stale data)');

  serverSide = 'newer';
  click(v.tree, 'data-dsh-bots-tasks-entry');
  await v.rerender(2);
  click(v.tree, 'data-dsh-bots-needs-entry');
  await v.rerender(2);
  v.hooks.rewind();
  const first = v.panel({});
  const firstIds = findAll(first, (n) => n.props['data-dsh-bots-need']).map((n) => n.props['data-dsh-bots-need']).filter((x) => x.startsWith('nx'));
  assert.deepEqual(firstIds, ['nx1'], 'first frame shows the post-write cached list, not the pre-write list or an un-seen newer answer');
  v.hooks.runCleanups();
});

test('VERIFY #71-C: the 8s list cache expires and a remount refetches', async () => {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const { v, gets } = await openBoard((url) => {
      if (url.pathname !== '/__dsh_bots/needs') return null;
      return { items: [{ id: 'nr', title: 'Round', status: 'todo', createdAt: clock, updatedAt: clock }], next_offset: null };
    });
    const needGets = () => gets.filter((u) => u.startsWith('/__dsh_bots/needs?'));
    const n0 = needGets().length;
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    click(v.tree, 'data-dsh-bots-needs-entry');
    await v.rerender(2);
    assert.equal(needGets().length, n0, 'within TTL the switch-back uses the cache (0 new GET)');
    clock += 9_000;
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    click(v.tree, 'data-dsh-bots-needs-entry');
    await v.rerender(2);
    assert.ok(needGets().length > n0, 'after the 8s TTL expires the switch-back refetches');
    v.hooks.runCleanups();
  } finally {
    Date.now = realNow;
  }
});

test('VERIFY #71-D: the chat cache expires at 8s like the list cache and a remount refetches', async () => {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const v = await openTab('chat', 'bot-b');
    const base = globalThis.fetch;
    const gets = [];
    globalThis.fetch = (url, init) => { if (init?.method !== 'POST') gets.push(String(url)); return base(url, init); };
    const mGets = () => gets.filter((u) => u.includes('/messages'));
    const n0 = mGets().length;
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    click(v.tree, 'data-dsh-bots-row', 'bot-b');
    await v.rerender(2);
    assert.equal(mGets().length, n0, 'within 8s the chat switch-back reuses the cache (0 new GET)');
    clock += 9_000;
    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    click(v.tree, 'data-dsh-bots-row', 'bot-b');
    await v.rerender(2);
    assert.ok(mGets().length > n0, 'after 8s the chat switch-back refetches messages');
    v.hooks.runCleanups();
  } finally {
    Date.now = realNow;
  }
});

// ==== issue #82: the "intermittent" lag is the 8s cache expiring while a view is unmounted ==========
// A view switch unmounts/remounts the component, so `changed` is always false on the way back. When
// the TTL has lapsed, the cache hit is null and the first frame is blank until the network answers —
// that is the intermittent wait. The stale answer must still paint the first frame while a GET runs.
test('VERIFY #82-A: an expired list cache still paints cards on the first frame of a switch-back', async () => {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const { v, gets } = await openBoard((url) => {
      if (url.pathname !== '/__dsh_bots/needs') return null;
      return { items: [{ id: 'nr', title: 'Round', status: 'todo', createdAt: clock, updatedAt: clock }], next_offset: null };
    });
    const cards = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-need'] !== undefined).length;
    const needGets = () => gets.filter((u) => u.startsWith('/__dsh_bots/needs?')).length;
    assert.ok(cards(v.tree) > 0, 'cards are shown before switching away');

    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    clock += 9_000; // the 8s TTL lapses while Needs is unmounted
    const before = needGets();
    click(v.tree, 'data-dsh-bots-needs-entry');
    v.hooks.rewind();
    const firstFrame = v.panel({});
    const firstCards = cards(firstFrame);
    await v.rerender(2);
    const refetched = needGets() > before;
    console.log('[perf #82][expired cache switch-back] first-frame cards:', firstCards, '| refetch:', refetched);
    assert.ok(firstCards > 0, 'the stale cached cards must paint the first frame instead of a blank loading state');
    assert.ok(refetched, 'the expired cache must still be refreshed in the background');
    v.hooks.runCleanups();
  } finally {
    Date.now = realNow;
  }
});

test('VERIFY #82-B: an expired chat cache still paints messages on the first frame of a switch-back', async () => {
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const v = await openTab('chat', 'bot-b');
    const base = globalThis.fetch;
    const gets = [];
    globalThis.fetch = (url, init) => { if (init?.method !== 'POST') gets.push(String(url)); return base(url, init); };
    const countMsgs = (tree) => findAll(tree, (n) => n.props['data-dsh-bots-msg']).length;
    const mGets = () => gets.filter((u) => u.includes('/messages')).length;
    assert.ok(countMsgs(v.tree) > 0, 'messages shown before switching away');

    click(v.tree, 'data-dsh-bots-tasks-entry');
    await v.rerender(2);
    clock += 9_000; // the 8s TTL lapses while Chat is unmounted
    const before = mGets();
    click(v.tree, 'data-dsh-bots-row', 'bot-b');
    v.hooks.rewind();
    const firstFrame = v.panel({});
    const firstMsgs = countMsgs(firstFrame);
    await v.rerender(2);
    const refetched = mGets() > before;
    console.log('[perf #82][expired chat cache switch-back] first-frame messages:', firstMsgs, '| refetch:', refetched);
    assert.ok(firstMsgs > 0, 'the stale cached messages must paint the first frame instead of a blank loading state');
    assert.ok(refetched, 'the expired chat cache must still be refreshed in the background');
    v.hooks.runCleanups();
  } finally {
    Date.now = realNow;
  }
});

// ==== issue #94: a task detail that never arrives must not spin forever ========================
// Clicking a task card / task row left the page on its loading state for good: no detail, no error.
// A GET now has a deadline; a failed or timed-out load says so and offers Retry; a slow answer is no
// longer dropped by the 5s poll that runs while it is in flight (isLatest used to discard it); the
// first frame is a skeleton, never a bare spinner.

/** Mount the panel, open the Tasks view and click one task row; `wrap` may intercept fetches first. */
async function mountTaskDetail(ticket = 'tquestion', wrap = null) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const posts = mockFetch();
  const base = globalThis.fetch;
  if (wrap) globalThis.fetch = wrap(base);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      tree = panel({});
      await flush();
    }
    hooks.rewind();
    tree = panel({});
    return tree;
  };
  click(tree, 'data-dsh-bots-tasks-entry');
  await rerender();
  click(tree, 'data-dsh-bots-task', ticket);
  return { hooks, posts, panel, seen, base, get tree() { return tree; }, rerender, restore: () => { globalThis.fetch = base; } };
}

test('issue #94: opening a task paints a skeleton on the first frame, then the detail', async () => {
  const v = await mountTaskDetail();
  try {
    v.hooks.rewind();
    const first = v.panel({});
    assert.equal(findAll(first, (n) => n.props['data-dsh-bots-ticket-skeleton'] === 'tquestion').length, 1, 'skeleton on the first frame');
    assert.equal(findAll(first, (n) => n.props['data-dsh-bots-ticket-load-failed']).length, 0, 'no error to show yet');
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-skeleton']).length, 0, 'skeleton gone once the detail is in');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion').length, 1, 'the detail is shown');
  } finally {
    v.restore();
    v.hooks.runCleanups();
  }
});

test('issue #94: a failed ticket load shows an error and a Retry button; Retry asks again and shows the detail', async () => {
  let fails = true;
  let gets = 0;
  const v = await mountTaskDetail('tquestion', (base) => (url, init) => {
    if (String(url) === '/__dsh_bots/tickets/tquestion' && init?.method !== 'POST') {
      gets += 1;
      if (fails) return Promise.resolve({ ok: false, status: 500, json: async () => null });
    }
    return base(url, init);
  });
  try {
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-load-failed'] === 'tquestion').length, 1, 'a visible error');
    assert.match(collect(v.tree).join(' '), /Could not load this task/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-skeleton']).length, 0, 'no longer a skeleton');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-reload'] === 'tquestion').length, 1, 'a Retry button');
    const before = gets;
    fails = false;
    click(v.tree, 'data-dsh-bots-ticket-reload', 'tquestion');
    await v.rerender();
    assert.ok(gets > before, 'Retry asks the Host again');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-load-failed']).length, 0, 'the error is gone');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion').length, 1, 'the detail is shown');
  } finally {
    v.restore();
    v.hooks.runCleanups();
  }
});

test('issue #94: a ticket load that hangs times out to an error with a Retry button (never an endless spinner)', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  const deadlines = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 20000 ? (deadlines.push(fn), 0) : realSetTimeout(fn, ms, ...rest));
  let hang = true;
  globalThis.fetch = (url, init) => {
    if (String(url) === '/__dsh_bots/tickets/tquestion' && init?.method !== 'POST' && hang) {
      return new Promise((resolve, reject) => {
        const abort = () => {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          reject(e);
        };
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener('abort', abort);
      });
    }
    return base(url, init);
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    // The request is still in flight: the skeleton, and a deadline armed.
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-skeleton'] === 'tquestion').length, 1);
    assert.ok(deadlines.length >= 1, 'the GET armed a deadline');
    // The deadline fires: the fetch is aborted and the page says so instead of spinning on.
    for (const fn of deadlines.splice(0)) fn();
    await flush();
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-load-failed'] === 'tquestion').length, 1, 'a visible timeout error');
    assert.match(collect(tree).join(' '), /timed out/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-reload'] === 'tquestion').length, 1, 'a Retry button');
    // Retry once the Host answers again.
    hang = false;
    click(tree, 'data-dsh-bots-ticket-reload', 'tquestion');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion').length, 1, 'the detail is shown');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.fetch = base;
    hooks.runCleanups();
  }
});

test('issue #94: a slow ticket answer still lands — the poll that fires while it is in flight does not drop it', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  let take = null;
  let ticketGets = 0;
  globalThis.fetch = (url, init) => {
    if (String(url) === '/__dsh_bots/tickets/tquestion' && init?.method !== 'POST') {
      ticketGets += 1;
      return new Promise((resolve) => {
        take = resolve;
      });
    }
    return base(url, init);
  };
  const timers = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn) => (timers.push(fn), 0);
  globalThis.clearInterval = () => {};
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tquestion');
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-skeleton'] === 'tquestion').length, 1, 'skeleton while the slow request is in flight');
    assert.equal(ticketGets, 1, 'one GET for the detail is in flight');
    // The 5s poll fires while the answer is still on the way.
    for (const fn of [...timers]) fn();
    await flush();
    assert.equal(ticketGets, 1, 'the poll started no second GET while one was in flight');
    // The first answer finally arrives — it is still the latest request, so it lands.
    take({ ok: true, json: async () => ticketView('tquestion') });
    await flush();
    await rerender();
    assert.equal(findAll(tree, (n) => n.props['data-dsh-bots-ticket-composer'] === 'tquestion').length, 1, 'the late answer paints the detail');
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    globalThis.fetch = base;
    hooks.runCleanups();
  }
});

test('issue #94: a path change is not blocked by the request of the path before it (a search while the last GET is in flight)', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  mockFetch();
  const base = globalThis.fetch;
  const sent = [];
  let hold = false;
  globalThis.fetch = (url, init) => {
    const u = String(url);
    if (hold && init?.method !== 'POST' && u.startsWith('/__dsh_bots/needs?')) {
      sent.push(u);
      return new Promise(() => {}); // never answered: stays in flight
    }
    return base(url, init);
  };
  try {
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-needs-entry');
    await rerender();
    // The board is loaded (the mock answers). Now a search's GET stays in flight...
    hold = true;
    findAll(tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'aaa' } });
    await rerender(2);
    assert.ok(sent.some((u) => u.includes('q=aaa')), 'the first query asks at once');
    // ...and the next path change must still go out, not be blocked by that in-flight request.
    findAll(tree, (n) => n.props['data-dsh-bots-board-search'])[0].props.onChange({ target: { value: 'bbb' } });
    await rerender(2);
    assert.ok(sent.some((u) => u.includes('q=bbb')), 'the next query asks at once, not blocked by the one in flight');
  } finally {
    globalThis.fetch = base;
    hooks.runCleanups();
  }
});

test('issue #113: typing `/` in the chat composer lists the commands and skills and a pick fills the draft', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    const menu = findAll(v.tree, (n) => n.props['data-dsh-bots-slash'] === 'chat');
    assert.equal(menu.length, 1, 'the / menu opens');
    const items = findAll(menu[0], (n) => n.props['data-dsh-bots-slash-item'] !== undefined);
    assert.deepEqual(items.map((n) => n.props['data-dsh-bots-slash-item']), ['goal', 'compact', 'new', 'deep-research']);
    assert.deepEqual(items.map((n) => n.props['data-kind']), ['command', 'command', 'command', 'skill']);
    // A click picks: the token becomes `/goal ` and the menu closes.
    items[0].props.onMouseDown({ preventDefault() {} });
    await v.rerender();
    assert.equal(box().props.value, '/goal ');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 0);
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #113: the `/` menu filters by query and Enter/Tab picks the highlighted row instead of sending', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    box().props.onChange({ target: { value: '/go', selectionStart: 3 } });
    await v.rerender(4);
    const names = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash-item'] !== undefined).map((n) => n.props['data-dsh-bots-slash-item']);
    assert.deepEqual(names(), ['goal'], 'the query filters the menu');
    let prevented = false;
    box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => { prevented = true; } });
    await v.rerender();
    assert.equal(prevented, true);
    assert.equal(box().props.value, '/goal ');
    assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0, 'Enter picked the row, it did not send');
    // Arrow keys move the highlight and Tab takes it.
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    box().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
    await v.rerender();
    const active = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash-item'] !== undefined).filter((n) => n.props['data-active'] === true).map((n) => n.props['data-dsh-bots-slash-item']);
    assert.deepEqual(active(), ['compact']);
    box().props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault() {} });
    await v.rerender();
    assert.equal(box().props.value, '/compact ');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #113: Escape closes the `/` menu, and a `/` inside a word or a URL is not a trigger', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 1);
    box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 0, 'Escape closes the menu');
    box().props.onChange({ target: { value: 'hello /go' } });
    await v.rerender(3);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 0, 'only a leading token opens the menu');
    box().props.onChange({ target: { value: 'see https://example.com/goal' } });
    await v.rerender(3);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 0, 'a URL is not a trigger');
    box().props.onChange({ target: { value: 'a/go', selectionStart: 4 } });
    await v.rerender(3);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 0, 'not at a word boundary');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #113: after Escape a fresh `/` opens the menu again, and a new query re-arms it', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    const menu = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length;
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(menu(), 1);
    box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    await v.rerender();
    assert.equal(menu(), 0, 'Escape closes it');
    // Typing a new query re-arms the menu.
    box().props.onChange({ target: { value: '/g', selectionStart: 2 } });
    await v.rerender(2);
    assert.equal(menu(), 1, 'a new query re-arms the menu');
    box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    await v.rerender();
    assert.equal(menu(), 0);
    // Clearing the draft and typing a fresh `/` opens it again (the dismissed token is gone).
    box().props.onChange({ target: { value: '' } });
    await v.rerender(2);
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(3);
    assert.equal(menu(), 1, 'a fresh / opens the menu again');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #113: after Escape, sending the draft and typing `/` again opens the menu (clear resets it)', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    const menu = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length;
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(menu(), 1);
    box().props.onKeyDown({ key: 'Escape', stopPropagation() {} });
    await v.rerender();
    assert.equal(menu(), 0);
    // Sending clears the draft (clear() bypasses onChange): the dismissed token is gone with it.
    findAll(v.tree, (n) => n.props['data-dsh-bots-send'] === true)[0].props.onClick();
    await v.rerender(2);
    assert.equal(box().props.value, '', 'the draft is cleared after sending');
    box().props.onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(3);
    assert.equal(menu(), 1, 'a fresh / after sending opens the menu again');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #94: a task the Host says does not exist (HTTP 200 + ok:false, as serveJson answers) keeps the "not available" words, with no retry button', async () => {
  const v = await mountTaskDetail('tquestion', (base) => (url, init) => {
    if (String(url) === '/__dsh_bots/tickets/tquestion' && init?.method !== 'POST') {
      // The Host's real shape for `no such task`: HTTP 200 with `{ok:false}` (serveJson catches the error).
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: false, reason: 'no such task' }) });
    }
    return base(url, init);
  });
  try {
    await v.rerender();
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-missing'] === 'tquestion').length, 1, 'the not-available words');
    assert.match(collect(v.tree).join(' '), /not available/);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-skeleton']).length, 0, 'not stuck on the skeleton');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-load-failed']).length, 0, 'no "try again" error for a missing task');
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-reload']).length, 0, 'no Retry button');
  } finally {
    v.restore();
    v.hooks.runCleanups();
  }
});

/** Outputs and drafts are local to one conversation; the underlying files keep their source. */
const resultFile = (sessionId, path, seq = 1) => ({ sessionId, path, seq, index: 0, name: path.split('/').pop() });
const resultServices = (reads = []) => ({
  remote: { workspaceFiles: {
    readBytes: async (sessionId, path) => {
      reads.push([sessionId, path]);
      return { ok: true, value: { data: new TextEncoder().encode('Document ' + reads.length), eof: true } };
    },
  } },
});

test('outputs group repeated deliveries by source and path, filter without reading files, then refresh on demand', async () => {
  const reads = [];
  const path = '/work/proposal.md';
  const files = [resultFile('first', path), resultFile('second', path), resultFile('first', path, 3),
    ...Array.from({ length: 5 }, (_, i) => resultFile('first', '/work/extra' + i + '.txt', 4 + i))];
  const v = await threadsChat({
    items: files.map((file, i) => ({ ...mainItems()[2], id: 'report' + i, delivered: [file] })),
    services: resultServices(reads),
  });
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), [...files.slice(3).reverse().map((f) => f.path), path, path]);
  findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'search' && n.props.placeholder?.includes('description'))[0].props.onChange({ target: { value: 'PROPOSAL' } });
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), [path, path]);
  assert.equal(reads.length, 0);
  findAll(v.tree, (n) => n.props['data-dsh-bots-result'] === path)[1].props.onClick();
  await v.rerender();
  assert.deepEqual(reads, [['second', path]]);
  click(v.tree, 'data-dsh-bots-result-refresh');
  await v.rerender();
  assert.deepEqual(reads[1], ['second', path]);
  click(v.tree, 'data-dsh-bots-results-back');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), [path, path], 'Back keeps the search');
  const search = findAll(v.tree, (n) => n.type === 'input' && n.props.type === 'search' && n.props.placeholder?.includes('description'))[0];
  assert.equal(search.props.value, 'PROPOSAL');
  search.props.onChange({ target: { value: '' } });
  await v.rerender();
  assert.equal(attrs(v.tree, 'data-dsh-bots-result').length, 7);
});

test('outputs: revising a relayed file appends to the draft and never sends; references deduplicate', async () => {
  const f = resultFile('ticket-delegate', '/project/设计稿.md');
  const v = await threadsChat({ items: [{ ...mainItems()[2], delivered: [f] }], services: resultServices() });
  const input = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
  input().onChange({ target: { value: 'Draft first' } });
  click(v.tree, 'data-dsh-bots-delivered-preview', f.name);
  await v.rerender();
  click(v.tree, 'data-dsh-bots-result-attach');
  await v.rerender();
  assert.equal(input().value, 'Draft first');
  click(v.tree, 'data-dsh-bots-result-revise');
  await v.rerender();
  assert.match(input().value, /^Draft first\n\nPlease revise/);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), [f.path]);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0);
  click(v.tree, 'data-dsh-bots-send');
  await v.rerender();
  const sent = v.posts.filter((p) => p.path.endsWith('/send'));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.files, [f.path]);
  assert.equal(sent[0].body.to, 'bot-a');
});

test('outputs in a thread add to that thread, not the home draft', async () => {
  const f = resultFile('ticket-writer', '/desk/notes.txt');
  const replies = beijingReplies();
  replies[1].delivered = [f];
  const v = await threadsChat({ replies: { pbeijing1: replies }, services: resultServices() });
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-workspace', 'thread');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-result', f.path);
  await v.rerender();
  click(v.tree, 'data-dsh-bots-result-revise');
  await v.rerender();
  assert.deepEqual(attrs(pane(v.tree), 'data-dsh-bots-file-ref'), [f.path]);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props.value, '');
  click(v.tree, 'data-dsh-bots-thread-send', 'pbeijing1');
  await v.rerender();
  const sent = v.posts.find((p) => p.path.endsWith('/send'));
  assert.equal(sent.body.replyTo, 'pbeijing1');
  assert.deepEqual(sent.body.files, [f.path]);
});

test('workspace files can open before the first delivery and the menu references the correct path', async () => {
  const services = resultServices();
  const requests = [];
  services.sessions = { list: { getSnapshot: () => ({ byId: { 'sess-a': { cwd: '/my project' } } }) } };
  services.remote.workspaceFiles.list = async (sid, path) => {
    requests.push([sid, path]);
    return folderListing(path, [{ name: 'hero.png', type: 'file' }]);
  };
  const v = await threadsChat({ services });
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-preview-folder-toggle');
  await v.rerender();
  assert.deepEqual(requests, [['sess-a', '.']]);
  findAll(v.tree, (n) => n.props['data-dsh-bots-preview-folder-entry'] === 'hero.png')[0].props.onContextMenu({ preventDefault() {} });
  await v.rerender();
  findAll(v.tree, (n) => n.props.role === 'menuitem' && collect(n).includes('Reference'))[0].props.onClick();
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), ['/my project/hero.png']);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0);
});

test('a relative path in another session without a known folder is never attached to the home draft', async () => {
  const services = resultServices();
  services.remote.workspaceFiles.list = async (sid, path) => folderListing(path, [{ name: 'other.txt', type: 'file' }]);
  const v = await threadsChat({ items: [{ ...mainItems()[2], delivered: [resultFile('ticket-remote', '/other/paper.md')] }], services });
  click(v.tree, 'data-dsh-bots-delivered-preview', 'paper.md');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-preview-folder-toggle');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-preview-folder-entry', 'other.txt');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-result-attach');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), []);
  assert.match(collect(v.tree).join(' '), /Cannot safely reference/);
});

test('outputs: a new delivery signals an update without changing the current preview or draft', async () => {
  const f = resultFile('ticket-writer', '/project/brief.txt');
  const reads = [];
  const oldInterval = globalThis.setInterval;
  let poll;
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === 3000) poll = fn;
    return oldInterval(fn, ms, ...args);
  };
  try {
    const v = await threadsChat({ items: [{ ...mainItems()[2], delivered: [f] }], services: resultServices(reads) });
    click(v.tree, 'data-dsh-bots-delivered-preview', f.name);
    await v.rerender();
    const input = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
    input().onChange({ target: { value: 'Do not replace me' } });
    v.host.items = [...v.host.items, { ...mainItems()[2], id: 'new', delivered: [{ ...f, seq: 2 }] }];
    poll();
    await v.rerender();
    assert.equal(reads.length, 1);
    assert.match(collect(v.tree).join(' '), /Document 1/);
    click(v.tree, 'data-dsh-bots-result-update');
    await v.rerender();
    assert.match(collect(v.tree).join(' '), /Document 2/);
    assert.equal(input().value, 'Do not replace me');
    assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result-update'), []);
  } finally { globalThis.setInterval = oldInterval; }
});

for (const scope of ['ticket', 'need']) {
  test('outputs: a file on a ' + scope + ' report stays in that composer', async () => {
    const task = scope === 'ticket';
    const report = task ? TICKET_DETAIL.tquestion.reports[0] : NEED_HISTORY.nwaiting1.at(-1);
    const file = resultFile('ticket-tquestion', '/design/palette.md');
    const before = report.files;
    report.files = [file];
    try {
      const v = await openView(task ? 'data-dsh-bots-tasks-entry' : 'data-dsh-bots-needs-entry', resultServices());
      click(v.tree, task ? 'data-dsh-bots-task' : 'data-dsh-bots-need', task ? 'tquestion' : 'nwaiting1');
      await v.rerender();
      if (!task) {
        click(v.tree, 'data-dsh-bots-need-history-toggle', 'nwaiting1');
        await v.rerender();
      }
      click(v.tree, 'data-dsh-bots-workspace', scope);
      await v.rerender();
      click(v.tree, 'data-dsh-bots-result', file.path);
      await v.rerender();
      click(v.tree, 'data-dsh-bots-result-revise');
      await v.rerender();
      const composer = findAll(v.tree, (n) => n.props['data-dsh-bots-' + scope + '-composer'])[0];
      assert.match(composer.props.value, /Please revise/);
      assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), [file.path]);
      assert.ok(!v.posts.some((p) => p.path.endsWith('/message')));
    } finally {
      if (before === undefined) delete report.files;
      else report.files = before;
    }
  });
}

test('outputs: show a compact source folder but read and reference the full original path', async () => {
  const reads = [];
  const services = resultServices(reads);
  const cwd = '/long/home/path/launch';
  const f = resultFile('ticket-writer', cwd + '/reports/brief.md');
  const other = resultFile('ticket-review', 'C:\\work\\review\\brief.md');
  services.sessions = { list: { getSnapshot: () => ({ byId: {
    'ticket-writer': { cwd }, 'ticket-review': { cwd: 'C:\\work\\review' },
  } }) } };
  const v = await threadsChat({ items: [{ ...mainItems()[2], delivered: [f, other] }], services });
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  const rows = findAll(v.tree, (n) => n.props['data-dsh-bots-result']);
  assert.deepEqual(rows.map((n) => collect(n).join(' ')), ['brief.md launch / reports', 'brief.md review']);
  assert.equal(rows[0].props.title, f.path);
  click(v.tree, 'data-dsh-bots-result', f.path);
  await v.rerender();
  click(v.tree, 'data-dsh-bots-result-attach');
  await v.rerender();
  assert.deepEqual(reads, [[f.sessionId, f.path]]);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), [f.path]);
});

const oaOrigin = 'https://artifacts.example';
const oaPage = oaOrigin + '/p/F8_abc-9';
const oaState = { apps: [{ template: 'open-agent-artifacts', values: { origin: oaOrigin, token: '••••••••' } }] };
const oaMessage = (text) => ({ id: 'oa1', kind: 'reply', text, from: 'bot-a', to: 'user', chat: 'bot-a', at: Date.now() });

test('OAA: a trusted page is opt-in, deduplicated, and edits are only staged as a link in its own draft', async () => {
  const v = await threadsChat({ items: [oaMessage('[Route plan](' + oaPage + ') ' + oaPage)], state: oaState });
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-artifact'), ['F8_abc-9']);
  assert.equal(findAll(v.tree, (n) => n.type === 'iframe').length, 0);
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  const pane = findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'])[0];
  assert.match(collect(pane).join(' '), /Route plan/);
  assert.deepEqual(attrs(pane, 'data-dsh-bots-artifact'), ['F8_abc-9']);
  click(pane, 'data-dsh-bots-artifact', 'F8_abc-9');
  await v.rerender();
  const frame = findAll(v.tree, (n) => n.type === 'iframe')[0];
  assert.equal(frame.props.src, oaPage + '?embed=1&lang=en');
  assert.equal(frame.props.referrerPolicy, 'no-referrer');
  assert.doesNotMatch(frame.props.sandbox, /allow-top-navigation|allow-popups/);
  click(v.tree, 'data-dsh-bots-artifact-revise');
  await v.rerender();
  const draft = findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props.value;
  assert.ok(draft.includes(oaPage));
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-file-ref'), []);
  assert.equal(v.posts.filter((x) => x.path.endsWith('/send')).length, 0);
});

test('OAA: unconfigured servers, lookalikes, credentials, shares and code do not create interactive previews', async () => {
  const urls = ['https://artifacts.example.evil/p/F8_abc-9', 'https://user@artifacts.example/p/F8_abc-9',
    oaPage + '#token=demo', oaPage + '?token=demo', oaOrigin + '/s/public', oaOrigin + '/p/a/b', '`' + oaPage + '`'];
  for (const [state, text] of [[{}, oaPage], [oaState, urls.join(' ')], [{ apps: [{ ...oaState.apps[0], issue: 'disabled' }] }, oaPage]]) {
    const v = await threadsChat({ items: [oaMessage(text)], state, services: resultServices() });
    assert.deepEqual(attrs(v.tree, 'data-dsh-bots-artifact'), []);
    assert.deepEqual(attrs(v.tree, 'data-dsh-bots-workspace'), []);
  }
});

test('OAA: pinned versions use viewer credentials and strictly numeric version links', async () => {
  const v = await threadsChat({ items: [oaMessage(oaPage)], state: oaState, services: resultServices() });
  click(v.tree, 'data-dsh-bots-artifact', 'F8_abc-9');
  await v.rerender();
  const initial = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith(oaOrigin)) return initial(url, opts);
    requests.push({ url, opts });
    return { ok: true, json: async () => ({ versions: [{ seq: 1 }, { seq: 3 }, { seq: '2' }, { seq: -1 }, { seq: 3 }] }) };
  };
  click(v.tree, 'data-dsh-bots-artifact-history');
  await v.rerender();
  assert.equal(requests[0].url, oaOrigin + '/api/v1/artifacts/F8_abc-9/versions');
  assert.equal(requests[0].opts.credentials, 'include');
  assert.equal(requests[0].opts.headers, undefined);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-artifact-version'), [3, 1]);
  click(v.tree, 'data-dsh-bots-artifact-version', 1);
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.type === 'iframe')[0].props.src, oaPage + '/full?version=1&embed=1&lang=en');
  click(v.tree, 'data-dsh-bots-artifact-revise');
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props.value.includes(oaPage + '/full?version=1'));
});

test('local artifacts: no server settings, no startup before click, no viewer address or grant in the draft', async () => {
  const marker = '[[artifact:AB31|Route planner]]';
  const v = await threadsChat({ items: [oaMessage('Ready\n' + marker)], state: { apps: [], localArtifacts: true } });
  const base = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/local-artifacts/view')) return base(url, options);
    seen.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true, origin: 'http://127.0.0.1:59088', token: 'test-viewer' }) };
  };
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-artifact'), ['AB31']);
  assert.doesNotMatch(collect(v.tree).join(' '), /\[\[artifact:/);
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-local-create');
  await v.rerender();
  assert.equal(seen.length, 0);
  const input = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
  assert.match(input().value, /interactive artifact/);
  click(v.tree, 'data-dsh-bots-artifact', 'AB31');
  await v.rerender();
  assert.deepEqual(seen, [{ id: 'AB31' }]);
  const frame = findAll(v.tree, (n) => n.type === 'iframe')[0];
  assert.match(frame.props.src, /^http:\/\/127\.0\.0\.1:59088\/p\/AB31/);
  click(v.tree, 'data-dsh-bots-artifact-revise');
  await v.rerender();
  assert.ok(input().value.includes(marker));
  assert.doesNotMatch(input().value, /127\.0\.0\.1|test-viewer/);
  assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 0);
});

test('local artifacts: refuse a non-loopback preview grant and leave ordinary HTML static', async () => {
  const v = await threadsChat({ items: [oaMessage('[[artifact:AB31|Planner]]')], state: { apps: [], localArtifacts: true } });
  const base = globalThis.fetch;
  globalThis.fetch = (url, options) => String(url).endsWith('/local-artifacts/view')
    ? Promise.resolve({ ok: true, json: async () => ({ ok: true, origin: 'https://remote.example', token: 'test-viewer' }) })
    : base(url, options);
  click(v.tree, 'data-dsh-bots-artifact', 'AB31');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.type === 'iframe').length, 0);
  assert.match(collect(v.tree).join(' '), /Cannot open this local artifact/);
});

test('chat: Outputs and New topic belong to the header, including when only file deliveries are enabled', async () => {
  const file = resultFile('ticket-a', '/report.md');
  const v = await threadsChat({
    state: { openArtifacts: { enabled: false, supported: true }, localArtifacts: false },
    items: [{ ...oaMessage('[[artifact:ab|Demo]]'), delivered: [file] }],
    services: resultServices(),
  });
  const actions = findAll(v.tree, (n) => n.props.className === 'dshb-detail-actions')[0];
  assert.deepEqual(attrs(actions, 'data-dsh-bots-workspace'), ['chat']);
  assert.deepEqual(attrs(actions, 'data-dsh-bots-new-topic'), ['chat']);
  assert.equal(attrs(v.tree, 'data-dsh-bots-new-topic').length, 1);
  assert.equal(attrs(v.tree, 'data-dsh-bots-workspace').length, 1);
  click(actions, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), [file.path]);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-local-create'), []);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-artifact'), []);
  click(v.tree, 'data-dsh-bots-result', file.path);
  await v.rerender();
  assert.match(collect(v.tree).join(' '), /Document 1/);
});

test('Apps: Open Artifacts is an ordinary installed app, searchable and configurable outside Featured', async () => {
  const state = { openArtifacts: { enabled: true, supported: true }, localArtifacts: true };
  const v = await threadsChat({ state });
  const base = globalThis.fetch;
  let changes = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method !== 'POST' || !String(url).endsWith('/settings')) return base(url, init);
    const patch = JSON.parse(init.body).patch;
    assert.deepEqual(patch, { openArtifacts: false });
    state.openArtifacts.enabled = state.localArtifacts = false;
    changes++;
    return { ok: true, json: async () => ({ ok: true, settings: patch }) };
  };
  click(v.tree, 'data-dsh-bots-apps-entry');
  await v.rerender();
  const toggle = () => findAll(v.tree, (n) => n.props['data-dsh-bots-oa-toggle'])[0];
  assert.equal(attrs(v.tree, 'data-dsh-bots-open-artifacts').length, 1);
  assert.equal(toggle().props['aria-checked'], true);
  const row = findAll(v.tree, (n) => n.props['data-dsh-bots-app'] === 'open-artifacts')[0];
  assert.ok(row);
  assert.match(collect(row).join(' '), /interactive pages and charts/);
  assert.doesNotMatch(collect(row).join(' '), /System plugin|downloadable|default|mcp__/i);
  assert.match(collect(v.tree).join(' '), /Added \(3\)/);
  click(v.tree, 'data-dsh-bots-cat', 'featured');
  await v.rerender();
  assert.equal(attrs(v.tree, 'data-dsh-bots-open-artifacts').length, 1);
  assert.ok(!attrs(v.tree, 'data-dsh-bots-template').includes('open-artifacts'));
  findAll(v.tree, (n) => n.props['data-dsh-bots-app-search'])[0].props.onChange({ target: { value: 'Open Artifacts' } });
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-manage-app'), ['open-artifacts']);
  assert.ok(!attrs(v.tree, 'data-dsh-bots-add-app').includes('open-artifacts'));
  toggle().props.onClick();
  await v.rerender();
  assert.equal(changes, 1);
  assert.equal(toggle().props['aria-checked'], false);
  assert.ok(!v.posts.some((x) => /apps\/(save|connect)/.test(x.path)));
});

test('Outputs toggles the actual open pane, including a direct file or artifact preview, without losing the draft', async () => {
  const file = resultFile('ticket-a', '/report.md');
  const v = await threadsChat({ items: [{ ...oaMessage('[[artifact:abc|Demo]]'), delivered: [file] }],
    state: { localArtifacts: true }, services: resultServices() });
  const button = () => findAll(v.tree, (n) => n.props['data-dsh-bots-workspace'] === 'chat')[0];
  const composer = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
  const toggle = async () => { button().props.onClick(); await v.rerender(); };
  const expanded = () => button().props['aria-expanded'];
  const idleStyle = findAll(v.tree, (n) => n.props['data-dsh-bots-new-topic'] === 'chat')[0].props.className;
  composer().props.onChange({ target: { value: 'keep typing' } });
  assert.equal(expanded(), false);
  assert.equal(button().props.className, idleStyle);
  await toggle();
  assert.equal(expanded(), true);
  assert.match(button().props.className, /\bdshb-btn-primary\b/);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), ['/report.md']);
  await toggle();
  assert.equal(expanded(), false);
  assert.equal(button().props.className, idleStyle);
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-preview-pane'), []);
  click(v.tree, 'data-dsh-bots-delivered-preview', file.name);
  await v.rerender();
  assert.equal(expanded(), true);
  assert.match(button().props.className, /\bdshb-btn-primary\b/);
  await toggle();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-preview-pane'), []);
  click(v.tree, 'data-dsh-bots-artifact', 'abc');
  await v.rerender();
  assert.equal(expanded(), true);
  assert.match(button().props.className, /\bdshb-btn-primary\b/);
  await toggle();
  assert.equal(expanded(), false);
  assert.equal(button().props.className, idleStyle);
  await toggle();
  click(v.tree, 'data-dsh-bots-preview-close');
  await v.rerender();
  assert.equal(expanded(), false);
  assert.equal(button().props.className, idleStyle);
  assert.equal(composer().props.value, 'keep typing');
});

test('Outputs opens the other conversation when a thread and home share the sidebar', async () => {
  const v = await threadsChat({ state: { localArtifacts: true } });
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const expanded = () => attrs(findAll(v.tree, (n) => n.props['data-dsh-bots-workspace'] && n.props['aria-expanded']), 'data-dsh-bots-workspace');
  for (const target of ['chat', 'thread', 'chat']) {
    click(v.tree, 'data-dsh-bots-workspace', target);
    await v.rerender();
    assert.deepEqual(expanded(), [target]);
  }
  click(v.tree, 'data-dsh-bots-workspace', 'chat');
  await v.rerender();
  assert.deepEqual(expanded(), []);
});

test('issue #126: a chat message that @-mentions a bot shows its name, not its @handle', async () => {
  const now = Date.now();
  await withFixtures(
    () => {
      MESSAGES.push({ id: 'm126', from: 'bot-a', to: 'user', chat: 'bot-a', text: '已派 @bob 处理，@yj 也会看，@nobody 保持原样。', at: now - 1000, kind: 'reply', thread: 'panel:sess-a' });
    },
    async () => {
      const v = await openTab('chat', 'bot-a');
      await v.rerender();
      const row = findAll(v.tree, (n) => n.props['data-dsh-bots-msg-id'] === 'm126')[0];
      const text = collect(row).join('');
      assert.match(text, /已派 Bob 处理/);
      assert.match(text, /研究员 也会看/);
      assert.match(text, /@nobody 保持原样/);
      assert.doesNotMatch(text, /@bob|@yj/);
      v.hooks.runCleanups();
    },
  );
});

test('issue #126: the activity line and a task step name the bot work is handed to, not its @handle', async () => {
  await withLive({ bots: [{ status: 'running', activity: { kind: 'tool', tool: 'bot_send_message', detail: '@bob' } }] }, async () => {
    const v = await openTab('chat', 'bot-a');
    const act = findAll(v.tree, (n) => n.props['data-dsh-bots-act'] === 'act_delegate')[0];
    assert.ok(act, 'the activity line says work is handed to a bot');
    assert.equal(collect(act).join(''), 'Handing work to Bob');
    v.hooks.runCleanups();
  });
  const saved = TICKET_PROCESS.tworking1.items;
  TICKET_PROCESS.tworking1.items = [{ kind: 'tool', name: 'bot_send_message', detail: '@bob', args: '{"to":"@bob","text":"Fix it"}' }];
  try {
    const { exports, hooks } = await loadClient({ primitives: nativePrimitives() });
    const { ctx, seen } = fakeContext();
    exports.apply(ctx);
    mockFetch();
    const panel = seen.slots.find((s) => s.options.name === 'main').component;
    let tree = await renderSettled(panel, {}, hooks);
    const rerender = async (n = 3) => {
      for (let i = 0; i < n; i += 1) {
        hooks.rewind();
        tree = panel({});
        await flush();
      }
      hooks.rewind();
      tree = panel({});
      return tree;
    };
    click(tree, 'data-dsh-bots-tasks-entry');
    await rerender();
    click(tree, 'data-dsh-bots-task', 'tworking1');
    await rerender();
    click(tree, 'data-dsh-bots-process-toggle', 'tworking1');
    await rerender();
    const [box] = findAll(tree, (n) => n.props['data-dsh-bots-process'] === 'tworking1');
    assert.match(collect(box).join(' '), /Bob/);
    assert.doesNotMatch(collect(box).join(' '), /@bob/);
    hooks.runCleanups();
  } finally {
    TICKET_PROCESS.tworking1.items = saved;
  }
});

test('issue #54 NeedDetail: delivered results sort newest first with files and latest unfolded, outputs sit beside history, asks fold, and tasks popover handles Escape and outside click', async (t) => {
  const savedDetail = NEED_DETAIL.ndone0001;
  const savedHist = NEED_HISTORY.ndone0001;
  const f1 = resultFile('ticket-tdone0001', '/docs/v1.md');
  const f2 = resultFile('ticket-tdone0001', '/docs/v2.md');
  const f3 = resultFile('ticket-tdone0001', '/docs/draft-note.md');
  const longBody = Array.from({ length: 16 }, (_, i) => `Line ${i + 1} of delivery summary.`).join('\n');
  NEED_DETAIL.ndone0001 = {
    asks: [{ at: Date.now() - 200 * MIN, text: 'How did we do this week?' }],
    results: [
      { at: Date.now() - 120 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: `Older delivery.\n${longBody}`, files: [f1] },
      { at: Date.now() - 30 * MIN, botId: 'bot-b', ticket: 'tdone0001', text: `Latest delivery.\n${longBody}`, files: [f2] },
    ],
    tickets: [{ ...TICKETS[5], sessionId: 'ticket-tdone0001', need: { id: 'ndone0001', title: 'Weekly numbers', ref: 'OPC-2' } }],
  };
  NEED_HISTORY.ndone0001 = [
    { kind: 'ask', at: Date.now() - 200 * MIN, text: 'How did we do this week?' },
    { kind: 'report', at: Date.now() - 150 * MIN, ticket: 'tdone0001', botId: 'bot-b', status: 'question', text: 'Draft attached.', files: [f3] },
    { kind: 'report', at: Date.now() - 120 * MIN, ticket: 'tdone0001', botId: 'bot-b', status: 'done', text: 'Older delivery.', files: [f1] },
    { kind: 'report', at: Date.now() - 30 * MIN, ticket: 'tdone0001', botId: 'bot-b', status: 'done', text: 'Latest delivery.', files: [f2] },
  ];
  const listeners = {};
  const prevDoc = globalThis.document;
  globalThis.document = {
    addEventListener: (k, fn) => { listeners[k] = fn; },
    removeEventListener: (k, fn) => { if (listeners[k] === fn) delete listeners[k]; },
  };
  t.after(() => {
    NEED_DETAIL.ndone0001 = savedDetail;
    if (savedHist === undefined) delete NEED_HISTORY.ndone0001;
    else NEED_HISTORY.ndone0001 = savedHist;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });
  const reads = [];
  const v = await openView('data-dsh-bots-needs-entry', resultServices(reads));
  click(v.tree, 'data-dsh-bots-need', 'ndone0001');
  await v.rerender();

  // Original words are collapsed by default once results exist, and expand on click.
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-asks-folded'] === 1).length, 1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-asks']).length, 0);
  click(v.tree, 'data-dsh-bots-need-asks-toggle', 'ndone0001');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-asks'] === 1).length, 1);

  // Delivered results are sorted newest first; latest is unfolded, older is folded; delivered files preview & download.
  const resNodes = findAll(v.tree, (n) => n.props['data-dsh-bots-need-result']);
  assert.equal(resNodes.length, 2);
  assert.equal(resNodes[0].props['data-latest'], 'true');
  assert.match(collect(resNodes[0]).join(' '), /Latest delivery\./);
  assert.equal(findAll(resNodes[0], (n) => n.props['data-dsh-bots-folded'] === 'true').length, 0, 'latest delivery starts unfolded');
  assert.match(collect(resNodes[1]).join(' '), /Older delivery\./);
  assert.equal(findAll(resNodes[1], (n) => n.props['data-dsh-bots-folded'] === 'true').length, 1, 'older delivery starts folded');
  assert.deepEqual(attrs(resNodes[0], 'data-dsh-bots-delivered-preview'), ['v2.md']);
  assert.deepEqual(attrs(resNodes[0], 'data-dsh-bots-delivered-save'), ['v2.md']);

  // Outputs button sits in NeedDetail header beside History, preserving full history report scope (all 3 files), without opening History.
  const wsBtn = findAll(v.tree, (n) => n.props['data-dsh-bots-workspace'] === 'need');
  assert.equal(wsBtn.length, 1);
  assert.match(collect(wsBtn[0]).join(' '), /Outputs 3/);
  click(v.tree, 'data-dsh-bots-workspace', 'need');
  await v.rerender();
  assert.deepEqual(attrs(v.tree, 'data-dsh-bots-result'), [f2.path, f1.path, f3.path]);
  // Clicking a delivered file card directly in NeedDetail previews that file.
  click(resNodes[0], 'data-dsh-bots-delivered-preview', 'v2.md');
  await v.rerender();
  assert.deepEqual(reads, [[f2.sessionId, f2.path]]);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'] === 'v2.md').length, 1);
  // Opening History does not duplicate the Outputs button.
  click(v.tree, 'data-dsh-bots-need-history-toggle', 'ndone0001');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-workspace'] === 'need').length, 1);

  // Floating tasks popover opens, handles Escape, reopens and closes on outside click.
  click(v.tree, 'data-dsh-bots-need-tasks-toggle', 'ndone0001');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'ndone0001').length, 1);
  listeners.keydown?.({ key: 'Escape', preventDefault() {} });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'ndone0001').length, 0);
  click(v.tree, 'data-dsh-bots-need-tasks-toggle', 'ndone0001');
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'ndone0001').length, 1);
  listeners.mousedown?.({ target: {} });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-tasks-popover'] === 'ndone0001').length, 0);
  v.hooks.runCleanups();
});

test('issue #54 tasks: TasksView, BotTasksTab, ThreadPane, chat TaskCard and SendMessageView show need tags and open-conversation buttons; TicketDetail has Back to request', async (t) => {
  const savedTicket1 = TICKETS[1];
  const savedTicket5 = TICKETS[5];
  TICKETS[1] = { ...TICKETS[1], sessionId: 'ticket-tquestion', need: { id: 'nwaiting1', title: 'A logo for the launch', ref: 'OPC-3' } };
  TICKETS[5] = { ...TICKETS[5], sessionId: 'ticket-tdone0001', need: { id: 'ndone0001', title: 'Weekly numbers', ref: 'OPC-2' } };
  t.after(() => {
    TICKETS[1] = savedTicket1;
    TICKETS[5] = savedTicket5;
  });

  // TasksView: displays need tag and open-conversation button on TaskRow.
  const v = await openView('data-dsh-bots-tasks-entry');
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-task-need'] === 'nwaiting1').length >= 1);
  click(v.tree, 'data-dsh-bots-task-open', 'tquestion');
  assert.deepEqual(v.seen.opened, ['ticket-tquestion']);

  // TicketDetail: prominent Back to request button navigates to NeedDetail.
  click(v.tree, 'data-dsh-bots-task', 'tquestion');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-ticket-need-back'] === 'nwaiting1').length, 1);
  click(v.tree, 'data-dsh-bots-ticket-need-back', 'nwaiting1');
  await v.rerender();
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-need-detail'] === 'nwaiting1').length, 1);

  // BotTasksTab: displays need tag and open-conversation button on bot's own tasks tab.
  click(v.tree, 'data-dsh-bots-row', 'bot-b');
  await v.rerender();
  click(v.tree, 'data-dsh-bots-tab', 'tasks');
  await v.rerender();
  assert.ok(findAll(v.tree, (n) => n.props['data-dsh-bots-task-need'] === 'nwaiting1').length >= 1);
  click(v.tree, 'data-dsh-bots-task-open', 'tquestion');
  assert.equal(v.seen.opened.at(-1), 'ticket-tquestion');
  v.hooks.runCleanups();

  // ThreadPane and chat worker TaskCard: show need tag and open-conversation button.
  const threads = threadSummaries();
  threads.pbeijing1 = { ...threads.pbeijing1, tickets: [{ ...TICKETS[5] }] };
  const c = await threadsChat({ threads });
  const workerCard = findAll(mainOf(c.tree), (n) => n.props['data-dsh-bots-worker-task'] === 'tdone0001')[0];
  assert.ok(workerCard);
  click(workerCard, 'data-dsh-bots-task-open', 'tdone0001');
  assert.deepEqual(c.seen.opened, ['ticket-tdone0001']);
  click(c.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await c.rerender();
  assert.ok(findAll(pane(c.tree), (n) => n.props['data-dsh-bots-task-need'] === 'ndone0001').length >= 1);
  click(pane(c.tree), 'data-dsh-bots-task-open', 'tdone0001');
  assert.equal(c.seen.opened.at(-1), 'ticket-tdone0001');
  c.hooks.runCleanups();

  // SendMessageView tool card: passes env, sessionId and need to TaskCard.
  const { exports } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.key === 'bot_send_message').component;
  const node = view({
    phase: 'result',
    block: {
      argsRaw: JSON.stringify({ to: '@bob', text: 'Check numbers' }),
      meta: {
        to: BOTS[1],
        from: BOTS[0],
        ticket: { id: 'tdone0001', title: 'Weekly numbers', stage: 'done', sessionId: 'ticket-tdone0001', need: { id: 'ndone0001', title: 'Weekly numbers', ref: 'OPC-2' } },
      },
    },
  });
  assert.equal(findAll(node, (n) => n.props['data-dsh-bots-task-need'] === 'ndone0001').length, 1);
  click(node, 'data-dsh-bots-task-open', 'tdone0001');
  assert.deepEqual(seen.opened, ['ticket-tdone0001']);
});

test('issue #54 chat: bottom-right actions, delivery mark-read button, jump-to-bottom in chat and thread, and clickable question options', async () => {
  const deliveryMsg = {
    ...mainItems()[2],
    id: 'mdeliv01',
    review: { need: 'ndone0001', completion: 2, title: 'Weekly numbers', ref: 'OPC-2' },
  };
  const singleQ = {
    id: 'mqsingle',
    from: 'bot-b',
    to: 'user',
    chat: 'bot-a',
    kind: 'reply',
    ticket: 'tquestion',
    status: 'question',
    text: 'Which color?',
    options: [{ label: 'Blue', description: 'Calm' }, { label: 'Green' }],
    at: T0 + 20 * MIN,
  };
  const multiQ = {
    id: 'mqmulti1',
    from: 'bot-b',
    to: 'user',
    chat: 'bot-a',
    kind: 'reply',
    ticket: 'tquestion',
    status: 'question',
    text: 'Select channels:',
    options: [{ label: 'Email' }, { label: 'Slack' }],
    multiSelect: true,
    at: T0 + 21 * MIN,
  };
  const legacyQ = {
    id: 'mqlegacy',
    from: 'bot-b',
    to: 'user',
    chat: 'bot-a',
    kind: 'reply',
    ticket: 'tquestion',
    status: 'question',
    text: '1. Option X\n2. Option Y',
    at: T0 + 22 * MIN,
  };
  const v = await threadsChat({ items: [...mainItems(), deliveryMsg, singleQ, multiQ, legacyQ] });

  // Actions sit in the bottom-right footer container (`dshb-msg-foot`) rather than top-right overlay.
  assert.ok(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-msg-actions'] === 'mdeliv01').length === 1);
  assert.equal(findAll(mainOf(v.tree), (n) => n.props.className === 'dshb-msg-actbox').length, 0);

  // Mark-read button appears only on the delivery message with `review` and posts exact completion round.
  const markBtns = findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-mark-read']);
  assert.equal(markBtns.length, 1);
  assert.equal(markBtns[0].props['data-dsh-bots-mark-read'], 'ndone0001');
  assert.equal(markBtns[0].props['data-completion'], 2);
  click(mainOf(v.tree), 'data-dsh-bots-mark-read', 'ndone0001');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path === '/__dsh_bots/needs/ndone0001/viewed').body, { completion: 2 });
  assert.equal(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-mark-read']).length, 0, 'button hides after marking read');

  // Legacy plain-text question shows no guessed options; structured single-select and multi-select do.
  assert.equal(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-question-options'] === 'mqlegacy').length, 0);
  click(findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-question-options'] === 'mqsingle')[0], 'data-dsh-bots-question-option', 'Blue');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path === '/__dsh_bots/send' && p.body.replyTo === 'mqsingle').body, { to: 'bot-a', text: 'Blue', replyTo: 'mqsingle' });

  // Multi-select + custom text combines selections cleanly on submit.
  const multiNode = () => findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-question-options'] === 'mqmulti1')[0];
  click(multiNode(), 'data-dsh-bots-question-option', 'Email');
  await v.rerender(1);
  findAll(multiNode(), (n) => n.props['data-dsh-bots-question-other'] === 'mqmulti1')[0].props.onChange({ target: { value: 'SMS' } });
  await v.rerender(1);
  click(multiNode(), 'data-dsh-bots-question-submit', 'mqmulti1');
  await v.rerender();
  assert.deepEqual(v.posts.find((p) => p.path === '/__dsh_bots/send' && p.body.replyTo === 'mqmulti1').body, { to: 'bot-a', text: 'Email, SMS', replyTo: 'mqmulti1' });

  // Main chat jump-to-bottom button appears when scrolled up and calls `stick()` to return to bottom.
  const scrollerNode = mainOf(v.tree);
  const el = { scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 };
  scrollerNode.props.ref.current = el;
  scrollerNode.props.onScroll({ currentTarget: el });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-jump-bottom']).length, 0, 'hidden at bottom');
  el.scrollTop = 400;
  scrollerNode.props.onScroll({ currentTarget: el });
  await v.rerender(1);
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-jump-bottom']).length, 1, 'shown when scrolled up');
  click(v.tree, 'data-dsh-bots-jump-bottom');
  await v.rerender(1);
  assert.equal(el.scrollTop, 2000, 'stick() jumps back to scrollHeight');
  assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-jump-bottom']).length, 0, 'hidden again after stick()');

  // Thread pane also shows jump-to-bottom when scrolled up and returns to bottom on click.
  click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
  await v.rerender();
  const threadScroll = findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-body'] === 'pbeijing1')[0];
  const tel = { scrollHeight: 1600, clientHeight: 400, scrollTop: 1200 };
  threadScroll.props.ref.current = tel;
  threadScroll.props.onScroll({ currentTarget: tel });
  await v.rerender(1);
  assert.equal(findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-jump-bottom']).length, 0);
  tel.scrollTop = 200;
  threadScroll.props.onScroll({ currentTarget: tel });
  await v.rerender(1);
  assert.equal(findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-jump-bottom']).length, 1);
  click(pane(v.tree), 'data-dsh-bots-thread-jump-bottom');
  await v.rerender(1);
  assert.equal(tel.scrollTop, 1600);
  assert.equal(findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-jump-bottom']).length, 0);
  v.hooks.runCleanups();
});

for (const kind of ['chat', 'thread']) {
  test(`${kind}: an answer being typed under a question stays where it is as messages arrive; otherwise the bottom is followed (#77)`, async (t) => {
    const timers = [];
    t.mock.method(globalThis, 'setInterval', (fn, ms) => timers.push({ fn, ms }));
    t.mock.method(globalThis, 'clearInterval', () => {});
    const shim = (key, value) => {
      const old = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    };
    shim('ResizeObserver', class {
      constructor(measure) { this.measure = measure; }
      observe(el) { el.grow = () => this.measure([{ contentRect: { width: 0 } }]); }
      disconnect() {}
    });
    const events = { addEventListener() {}, removeEventListener() {} };
    shim('document', { ...events, visibilityState: 'visible', hasFocus: () => false, activeElement: null });
    shim('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const chat = kind === 'chat';
    const question = { id: 'mtyping1', from: 'bot-a', to: 'user', chat: 'bot-a', kind: 'reply', ticket: 'tquestion', status: 'question', text: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }], at: T0 + 20 * MIN, ...(chat ? {} : { topic: 'pbeijing1' }) };
    const v = await threadsChat(chat ? { items: [...mainItems(), question] } : { replies: { pbeijing1: [...beijingReplies(), question] } });
    Object.assign(window, events);
    if (!chat) {
      click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
      await v.rerender();
    }
    const scroller = () => (chat ? mainOf(v.tree) : findAll(pane(v.tree), (n) => n.props['data-dsh-bots-thread-body'] !== undefined)[0]);
    const jump = () => findAll(v.tree, (n) => n.props[chat ? 'data-dsh-bots-jump-bottom' : 'data-dsh-bots-thread-jump-bottom']).length;
    const field = { tagName: 'TEXTAREA' };
    let unread = null;
    const el = { ...events, scrollHeight: 2000, clientHeight: 500, scrollTop: 1500, contains: (x) => x === field, querySelector: () => unread, querySelectorAll: () => [], getBoundingClientRect: () => ({ top: 0 }) };
    const content = { nodeType: 1, childNodes: [], getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }) };
    scroller().props.ref.current = el;
    scroller().children[0].props.ref.current = content;
    await v.rerender(1);
    /** One more message, `height` tall. */
    let n = 0;
    const arrive = async (height, extra = {}) => {
      n += 1;
      const m = { id: `mlater${n}`, from: 'bot-a', to: 'user', chat: 'bot-a', kind: 'reply', text: `Update ${n}`, at: T0 + (20 + n) * MIN, ...(chat ? {} : { topic: 'pbeijing1' }), ...extra };
      if (chat) v.host.items = [...v.host.items, m];
      else v.host.replies = { pbeijing1: [...v.host.replies.pbeijing1, m] };
      el.scrollHeight += height;
      timers.filter((x) => x.ms === 3000).forEach((x) => x.fn());
      await v.rerender();
      content.grow();
      await v.rerender(1);
    };

    // Nobody typing: the bottom is followed.
    await arrive(200);
    assert.equal(el.scrollTop, 2200);
    assert.equal(jump(), 0);

    // Typing: nothing moves, and the way to the latest message shows once it is out of view.
    el.scrollTop = 1700;
    document.activeElement = field;
    await arrive(40);
    assert.equal(el.scrollTop, 1700);
    assert.equal(jump(), 0, 'still about at the bottom');
    await arrive(200);
    assert.equal(el.scrollTop, 1700);
    assert.equal(jump(), 1);
    // Something shown already that grows (a picture, a link card) moves nothing either.
    el.scrollHeight += 300;
    content.grow();
    await v.rerender(1);
    assert.equal(el.scrollTop, 1700);
    // Nor does the first unread message, which is otherwise brought to the top.
    if (chat) {
      unread = { getBoundingClientRect: () => ({ top: 400 }) };
      await arrive(100, { unread: true });
      assert.deepEqual(attrs(v.tree, 'data-dsh-bots-unread-start'), [`mlater${n}`]);
      assert.equal(el.scrollTop, 1700);
    }

    // Leaving the field makes no jump; from here it is the reader who goes back.
    document.activeElement = null;
    await arrive(100);
    assert.equal(el.scrollTop, 1700);
    click(v.tree, chat ? 'data-dsh-bots-jump-bottom' : 'data-dsh-bots-thread-jump-bottom');
    await v.rerender(1);
    assert.equal(el.scrollTop, el.scrollHeight);
    assert.equal(jump(), 0);
    await arrive(100);
    assert.equal(el.scrollTop, el.scrollHeight, 'followed again');

    // Sending the answer goes to the bottom, and stays there.
    el.scrollTop = el.scrollHeight - el.clientHeight;
    document.activeElement = field;
    await arrive(200);
    assert.equal(jump(), 1);
    const other = () => findAll(scroller(), (x) => x.props['data-dsh-bots-question-other'] === 'mtyping1')[0];
    other().props.onChange({ target: { value: 'Red' } });
    await v.rerender(1);
    other().props.onKeyDown({ key: 'Enter', preventDefault() {} });
    // Disabled while it is being sent, the field is no longer typed in.
    field.disabled = true;
    await v.rerender();
    assert.equal(v.posts.find((p) => p.path === '/__dsh_bots/send').body.text, 'Red');
    assert.equal(el.scrollTop, el.scrollHeight);
    assert.equal(jump(), 0);
    await arrive(100);
    assert.equal(el.scrollTop, el.scrollHeight);
    v.hooks.runCleanups();
  });
}

test('questions: your own answer takes several lines; Enter sends it, Shift+Enter and an input method do not (#77)', async () => {
  const question = { id: 'mlines01', from: 'bot-b', to: 'user', chat: 'bot-a', kind: 'reply', ticket: 'tquestion', status: 'question', text: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }], at: T0 + 20 * MIN };
  const check = async (v, other, sent) => {
    assert.equal(other().type, 'textarea');
    assert.equal(other().props.rows, 1);
    assert.equal(other().props['aria-label'], 'Or type your own answer');
    other().props.onChange({ target: { value: 'Red,\nor nearly' } });
    await v.rerender(1);
    assert.equal(other().props.value, 'Red,\nor nearly');
    // What it is as tall as.
    assert.deepEqual(attrs(v.tree, 'data-dsh-bots-grow').filter(Boolean), ['Red,\nor nearly']);
    let stopped = 0;
    const press = (e) => other().props.onKeyDown({ key: 'Enter', preventDefault: () => { stopped += 1; }, ...e });
    press({ shiftKey: true });
    press({ nativeEvent: { isComposing: true } });
    await v.rerender();
    assert.equal(stopped, 0, 'left to the field');
    assert.equal(sent().length, 0);
    press({});
    await v.rerender();
    assert.equal(stopped, 1);
    assert.equal(sent().length, 1);
    return sent()[0].body;
  };
  const v = await threadsChat({ items: [...mainItems(), question] });
  const body = await check(v, () => findAll(mainOf(v.tree), (n) => n.props['data-dsh-bots-question-other'] === 'mlines01')[0], () => v.posts.filter((p) => p.path === '/__dsh_bots/send'));
  assert.deepEqual(body, { to: 'bot-a', text: 'Red,\nor nearly', replyTo: 'mlines01' });
  v.hooks.runCleanups();
  await withAsks({ asks: [DB_ASK] }, async (w) => {
    const answer = await check(w, () => findAll(w.tree, (n) => n.props['data-dsh-bots-ask-other'] === 'db')[0], () => w.posts.filter((p) => p.path.includes('/asks/')));
    assert.deepEqual(answer, { answers: [{ id: 'db', selected: [], custom: 'Red,\nor nearly' }] });
  });
});

test('preview: Markdown documents fill the preview pane width while keeping padding, wrapping, and code/table scrolling (#49)', async () => {
  const file = resultFile('ticket-doc', '/work/design-spec.md');
  const markdown = [
    '# Design spec',
    '',
    'See https://example.com/very/long/path/without/spaces/for/layout/wrapping/verification',
    '',
    '| Column A | Column B | Column C | Column D |',
    '| --- | --- | --- | --- |',
    '| alpha | beta | gamma | delta |',
    '',
    '```js',
    'const longLine = "a".repeat(120);',
    '```',
  ].join('\n');
  const v = await threadsChat({
    items: [{ ...mainItems()[2], delivered: [file] }],
    services: {
      remote: {
        workspaceFiles: {
          readBytes: async () => ({ ok: true, value: { data: new TextEncoder().encode(markdown), eof: true } }),
        },
      },
    },
  });
  click(v.tree, 'data-dsh-bots-delivered-preview', file.name);
  await v.rerender();
  const previewPane = findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'] === file.name)[0];
  assert.ok(previewPane, 'opens the Markdown preview pane');
  const body = findAll(previewPane, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dshb-mdf'))[0];
  assert.ok(body, 'renders the Markdown body inside the preview pane');
  assert.equal(body.props.style?.padding, '16px 22px');
  assert.equal(body.props.style?.maxWidth, undefined);
  assert.equal(body.props.style?.margin, undefined);
  assert.equal(findAll(body, (n) => n.props.className === 'dshb-mdf-table').length, 1);
  assert.equal(findAll(body, (n) => n.type === 'pre').length, 1);

  const styleNode = findAll(v.tree, (n) => n.type === 'style' && n.props['data-dsh-bots-style'])[0];
  assert.ok(styleNode, 'injects panel styles');
  const css = collect(styleNode).join('');
  const rule = css.match(/\.dshb-preview\s+\.dshb-mdf\{([^}]*)\}/)?.[1];
  assert.ok(rule, 'keeps the preview Markdown rule');
  assert.doesNotMatch(rule, /\bmax-width\s*:/i);
  assert.doesNotMatch(rule, /\bmargin\s*:/i);
  assert.match(rule, /\boverflow-wrap\s*:\s*anywhere\b/i);
  assert.match(css, /\.dshb-mdf\s+pre\{[^}]*\boverflow\s*:\s*auto\b/i);
  assert.match(css, /\.dshb-mdf-table\{[^}]*\boverflow-x\s*:\s*auto\b/i);
  v.hooks.runCleanups();
});
test('settings → hooks: a hook is made and enabled in one step, its token is shown once, and what can go wrong is said', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const { en, zh } = seen.locale.dict;
  const enLocale = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'));
  const zhLocale = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'));
  const keys = Object.keys(en).filter((k) => /^(?:hook[A-Z]|setHooks|needHookWords)/.test(k));
  assert.ok(keys.length > 30);
  for (const k of keys) {
    assert.ok(zh[k], k);
    assert.equal(enLocale[k], en[k], `locale/en.json ${k}`);
    assert.equal(zhLocale[k], zh[k], `locale/zh.json ${k}`);
  }

  const url = (id) => `http://127.0.0.1:7878/__dsh_bots/hooks/${id}`;
  // One a bot made from chat waits for the person; the bot of the other was removed.
  let items = [
    { id: 'hpending01', name: 'Backup', botId: 'bot-b', projectId: 'pjopc00001', autoStart: true, createdBy: 'bot-a', state: 'pending', url: url('hpending01') },
    { id: 'hgone00001', name: 'Monitor', botId: 'bot-gone', projectId: '', autoStart: false, createdBy: 'user', state: 'on', lastUsedAt: Date.now() - 60_000, url: url('hgone00001') },
  ];
  let port = { on: true, running: true, port: 7878, configured: 7878 };
  const posts = [];
  mockFetch(posts);
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (path, init) => {
    const json = (v) => ({ ok: true, json: async () => v });
    if (path === '/__dsh_bots/hooks') return json({ items, max: 50, port });
    if (init?.method === 'POST' && String(path).startsWith('/__dsh_bots/hooks/')) {
      const body = JSON.parse(init.body);
      const act = String(path).split('/').at(-1);
      posts.push({ path: String(path), body });
      if (act === 'save' && !body.id) items = [...items, { ...body, id: 'hnew000001', createdBy: 'user', state: 'pending', url: url('hnew000001') }];
      if (act === 'delete') items = items.filter((x) => x.id !== body.id);
      items = items.map((x) => (x.id !== (body.id ?? 'hnew000001') ? x : { ...x, ...(act === 'save' ? body : {}), ...(act === 'enable' ? { state: 'on' } : act === 'revoke' ? { state: 'off' } : {}) }));
      const hook = items.find((x) => x.id === (body.id ?? 'hnew000001'));
      return json({ ok: true, ...(hook ? { hook } : {}), ...(act === 'enable' ? { token: `secret-${body.id}` } : {}) });
    }
    return baseFetch(path, init);
  };
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  let tree = await renderSettled(panel, {}, hooks);
  const rerender = async (n = 5) => {
    for (let i = 0; i < n; i += 1) {
      await flush();
      hooks.rewind();
      tree = panel({});
    }
  };
  const one = (attr, value) => findAll(tree, (n) => (value === undefined ? n.props[attr] !== undefined : n.props[attr] === value))[0];
  const row = (id) => one('data-dsh-bots-hook', id);
  const press = async (id, act) => {
    findAll(row(id), (n) => n.props['data-dsh-bots-hook-act'] === act)[0].props.onClick();
    await rerender();
  };
  one('data-dsh-bots-settings').props.onClick();
  await rerender();
  assert.match(collect(row('hpending01')).join(' '), /Backup.*Not enabled yet/s);
  assert.match(collect(row('hpending01')).join(' '), /OPC · starts by itself · made by/);
  assert.ok(findAll(row('hpending01'), (n) => n.props['data-dsh-bots-hook-warning']).length, 'one that starts by itself says what that means before it is enabled');
  assert.match(collect(row('hgone00001')).join(' '), /The bot that took its cards was removed/);
  assert.equal(findAll(row('hpending01'), (n) => n.props['data-dsh-bots-hook-act'] === 'revoke').length, 0);

  // Enabled: the token and an example that does not hold it.
  await press('hpending01', 'enable');
  assert.deepEqual(posts.at(-1), { path: '/__dsh_bots/hooks/enable', body: { id: 'hpending01' } });
  assert.match(collect(one('data-dsh-bots-hook-token', 'hpending01')).join(' '), /only this once.*secret-hpending01/s);
  const example = collect(one('data-dsh-bots-hook-code', 'example')).join('');
  assert.ok(example.includes(url('hpending01')) && example.includes('$HOOK_TOKEN') && !example.includes('secret-'), example);
  assert.deepEqual(JSON.parse(/-d '(.*)'$/s.exec(example)[1]), { title: 'Build failed', text: 'Build 7 of main did not pass', key: 'build-7' });
  one('data-dsh-bots-hook-token-done').props.onClick();
  await rerender();
  assert.ok(!collect(tree).join(' ').includes('secret-'));

  // Revoking and deleting ask first.
  await press('hgone00001', 'revoke');
  assert.ok(!posts.some((p) => p.path.endsWith('/revoke')));
  one('data-dsh-bots-hook-yes', 'revoke').props.onClick();
  await rerender();
  assert.deepEqual(posts.at(-1).body, { id: 'hgone00001' });
  assert.equal(row('hgone00001').props['data-state'], 'off');
  await press('hgone00001', 'remove');
  one('data-dsh-bots-hook-yes', 'remove').props.onClick();
  await rerender();
  assert.equal(row('hgone00001'), undefined);

  // A new one: automatic start is off unless switched on, which says what it risks; made, it is on at once.
  one('data-dsh-bots-hook-new').props.onClick();
  await rerender();
  assert.equal(one('data-dsh-bots-hook-save').props.disabled, true);
  assert.equal(one('data-dsh-bots-hook-field', 'autoStart').props['data-on'], false);
  one('data-dsh-bots-hook-field', 'name').props.onChange({ target: { value: ' CI ' } });
  one('data-dsh-bots-hook-field', 'autoStart').props.onClick();
  await rerender(2);
  assert.ok(findAll(one('data-dsh-bots-hook-form', 'new'), (n) => n.props['data-dsh-bots-hook-warning']).length);
  one('data-dsh-bots-hook-field', 'autoStart').props.onClick();
  await rerender(2);
  one('data-dsh-bots-hook-save').props.onClick();
  await rerender();
  assert.deepEqual(posts.slice(-2), [
    { path: '/__dsh_bots/hooks/save', body: { name: 'CI', botId: '', projectId: '', autoStart: false } },
    { path: '/__dsh_bots/hooks/enable', body: { id: 'hnew000001' } },
  ]);
  assert.match(collect(one('data-dsh-bots-hook-token', 'hnew000001')).join(' '), /secret-hnew000001/);

  // Changed in place: no new token.
  await press('hnew000001', 'edit');
  one('data-dsh-bots-hook-field', 'bot').props.onChange({ target: { value: 'bot-b' } });
  await rerender(2);
  one('data-dsh-bots-hook-save').props.onClick();
  await rerender();
  assert.deepEqual(posts.at(-1), { path: '/__dsh_bots/hooks/save', body: { id: 'hnew000001', name: 'CI', botId: 'bot-b', projectId: '', autoStart: false } });

  // The local port off, or on another number than the scripts know.
  assert.equal(one('data-dsh-bots-hook-port'), undefined);
  port = { on: true, running: true, port: 50123, configured: 7878, moved: true };
  await press('hnew000001', 'revoke');
  one('data-dsh-bots-hook-yes', 'revoke').props.onClick();
  await rerender();
  assert.match(collect(one('data-dsh-bots-hook-port', 'moved')).join(' '), /Port 7878 is taken.*50123/);
  port = { on: false, running: false, port: 7878, configured: 7878 };
  await press('hnew000001', 'enable');
  assert.match(collect(one('data-dsh-bots-hook-port', 'off')).join(' '), /The local port is off/);
  hooks.runCleanups();
});

/** The panel over a Host that keeps `items` as its hooks, with a way to open a bot's page (#85). */
async function hooksPanel(items, { max = 50, port = { on: true, running: true, port: 7878, configured: 7878 } } = {}) {
  const v = await mountPanel();
  const posts = [];
  const base = globalThis.fetch;
  let clock = 1000;
  globalThis.fetch = async (path, init) => {
    const json = (x) => ({ ok: true, json: async () => x });
    if (path === '/__dsh_bots/hooks') return json({ items, max, port });
    const act = /^\/__dsh_bots\/hooks\/(\w+)$/.exec(String(path))?.[1];
    if (init?.method !== 'POST' || !act) {
      if (init?.method === 'POST') posts.push({ path: String(path), body: JSON.parse(init.body) });
      return base(path, init);
    }
    const body = JSON.parse(init.body);
    posts.push({ path: String(path), body });
    const id = body.id ?? 'hnew000001';
    if (act === 'save' && !body.id) items = [...items, { ...body, id, createdBy: 'user', state: 'pending', url: hookUrl(id) }];
    const patch = act === 'save' ? body : act === 'enable' ? { state: 'on', enabledAt: (clock += 1) } : act === 'revoke' ? { state: 'off' } : {};
    items = act === 'delete' ? items.filter((x) => x.id !== id) : items.map((x) => (x.id === id ? { ...x, ...patch } : x));
    const hook = items.find((x) => x.id === id);
    return json({ ok: true, ...(hook ? { hook } : {}), ...(act === 'enable' ? { token: `secret-${id}-${clock}` } : {}) });
  };
  const all = (attr, value, root = v.tree) => findAll(root, (n) => (value === undefined ? n.props[attr] !== undefined : n.props[attr] === value));
  const press = async (node, n = 4) => {
    assert.ok(node, 'there to click');
    node.props.onClick();
    await v.rerender(n);
  };
  const open = async (botId, tab = 'connections') => {
    await press(all('data-dsh-bots-row', botId)[0], 1);
    await press(all('data-dsh-bots-tab', tab)[0]);
  };
  return { ...v, posts, all, press, open, get tree() { return v.tree; }, text: () => collect(v.tree).join(' '), ids: (root) => all('data-dsh-bots-hook', undefined, root).map((n) => n.props['data-dsh-bots-hook']) };
}
const hookUrl = (id) => `http://127.0.0.1:7878/__dsh_bots/hooks/${id}`;
const hookItem = (id, name, botId, extra = {}) => ({ id, name, botId, projectId: '', autoStart: false, createdBy: 'user', state: 'on', enabledAt: 500, url: hookUrl(id), ...extra });

test('connections: a bot\'s page has the hooks whose cards it takes, apart from its apps, and adds one for it (#85)', async () => {
  const v = await hooksPanel([hookItem('hdesk00001', 'Cron', ''), hookItem('hbob000001', 'CI', 'bot-b'), hookItem('hgone00001', 'Monitor', 'bot-gone'), hookItem('hada000001', 'Old desk', 'bot-a')]);
  await v.open('bot-b');
  assert.deepEqual(v.ids(), ['hbob000001']);
  assert.match(v.text(), /Webhooks \(1\).*a card for Bob appears on the board\. Only this computer can call it/s);
  assert.match(v.text(), /Connections \(2\/20\)/, 'a hook is no app of the bot');
  assert.match(collect(v.all('data-dsh-bots-hook-add', 'bot-b')[0]).join(' '), /Add a webhook.*Events from any tool or script/s);
  // The dispatcher takes what names no bot; the one whose bot is gone is in Settings only.
  await v.open('bot-a');
  assert.deepEqual(v.ids(), ['hdesk00001', 'hada000001']);
  await v.open('bot-c');
  assert.deepEqual(v.ids(), []);
  assert.equal(v.all('data-dsh-bots-hook-add', 'bot-c').length, 1);

  // Made with the form: for the bot whose page it is, on at once.
  await v.press(v.all('data-dsh-bots-hook-new')[0]);
  assert.equal(v.all('data-dsh-bots-hook-add').length, 0, 'the form is in place of the card');
  assert.equal(v.all('data-dsh-bots-hook-field', 'bot')[0].props.value, 'bot-c');
  v.all('data-dsh-bots-hook-field', 'name')[0].props.onChange({ target: { value: 'Backup' } });
  await v.rerender(1);
  // Handed to another bot instead: its token shows here all the same, until it is put away.
  v.all('data-dsh-bots-hook-field', 'bot')[0].props.onChange({ target: { value: 'bot-b' } });
  await v.rerender(1);
  await v.press(v.all('data-dsh-bots-hook-save')[0]);
  assert.deepEqual(v.posts.filter((p) => p.path.includes('/hooks/')), [
    { path: '/__dsh_bots/hooks/save', body: { name: 'Backup', botId: 'bot-b', projectId: '', autoStart: false } },
    { path: '/__dsh_bots/hooks/enable', body: { id: 'hnew000001' } },
  ]);
  assert.match(collect(v.all('data-dsh-bots-hook-token', 'hnew000001')[0]).join(' '), /secret-hnew000001/);
  await v.press(v.all('data-dsh-bots-hook-token-done')[0]);
  assert.deepEqual(v.ids(), []);
  await v.open('bot-b');
  assert.deepEqual(v.ids(), ['hbob000001', 'hnew000001']);
  v.hooks.runCleanups();
});

test('connections → set up in chat: the message is written for this bot, once, and the person sends it (#85)', async () => {
  const v = await hooksPanel([]);
  await v.open('bot-b');
  // Looked at as it opens: when the messages arrive, the stand-in for React mounts the message box anew, which React does not.
  await v.press(v.all('data-dsh-bots-hook-chat', 'bot-b')[0], 0);
  assert.equal(v.all('data-dsh-bots-chat', 'bot-b').length, 1, 'the chat of the same bot is open');
  const box = () => v.all('data-dsh-bots-composer')[0];
  assert.match(box().props.value, /tool or script on this computer can give @bob work\./);
  assert.match(box().props.value, /automatically: no/);
  assert.match(box().props.value, /What will call it: $/);
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send') || p.path.includes('/hooks/')), [], 'nothing is sent or made by the click');
  // Sent by the person, with what they added.
  const words = `${box().props.value}the nightly backup`;
  await v.rerender();
  box().props.onChange({ target: { value: words } });
  await v.rerender(1);
  await v.press(v.all('data-dsh-bots-send')[0]);
  assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body), [{ to: 'bot-b', text: words }]);
  // It does not come back, in this chat or another.
  await v.open('bot-b');
  await v.open('bot-b', 'chat');
  assert.equal(box().props.value, '');
  await v.open('bot-c', 'chat');
  assert.equal(box().props.value, '');
  v.hooks.runCleanups();
});

test('connections → set up in chat: the written message stays in the chat as an unsent draft until it is sent (#85)', async () => {
  const v = await hooksPanel([]);
  await v.open('bot-b');
  const box = () => v.all('data-dsh-bots-composer')[0];
  await v.press(v.all('data-dsh-bots-hook-chat', 'bot-b')[0], 0);
  const written = box().props.value;
  assert.match(written, /tool or script on this computer can give @bob work\./);
  // Not sent: it is kept as the chat's draft (#124), so leaving and coming back finds it once, not twice.
  await v.open('bot-b');
  await v.open('bot-b', 'chat');
  assert.equal(box().props.value, written, 'the handed-over message is still there, once');
  v.hooks.runCleanups();
});

test('connections and settings show the same hooks: a change in one is in the other at once, and a token only where it was made (#85)', async () => {
  const v = await hooksPanel([hookItem('hbob000001', 'CI', 'bot-b', { state: 'pending', enabledAt: undefined }), hookItem('hdesk00001', 'Cron', '')]);
  await v.open('bot-b');
  await v.press(v.all('data-dsh-bots-hook-act', 'enable')[0]);
  assert.match(v.text(), /secret-hbob000001-1001/);
  await v.press(v.all('data-dsh-bots-settings')[0]);
  const page = () => v.all('data-dsh-bots-connections')[0];
  const rows = (id) => v.all('data-dsh-bots-hook', id);
  const inSettings = (id) => rows(id).find((n) => !v.all('data-dsh-bots-hook', id, page()).includes(n));
  assert.deepEqual([v.ids(page()), v.ids().length], [['hbob000001'], 3], 'settings lists them all');
  assert.deepEqual(rows('hbob000001').map((n) => n.props['data-state']), ['on', 'on']);
  assert.equal(v.all('data-dsh-bots-hook-token').length, 1);
  assert.ok(!collect(inSettings('hbob000001')).join(' ').includes('secret-'));

  // Another token made in Settings: the page under it no longer shows the one that stopped working.
  await v.press(v.all('data-dsh-bots-hook-act', 'renew', inSettings('hbob000001'))[0]);
  await v.press(v.all('data-dsh-bots-hook-yes', 'renew')[0]);
  assert.ok(!collect(page()).join(' ').includes('secret-'));
  assert.match(collect(inSettings('hbob000001')).join(' '), /secret-hbob000001-1002/);
  // Revoked there, deleted there: so it is here.
  await v.press(v.all('data-dsh-bots-hook-act', 'revoke', inSettings('hbob000001'))[0]);
  await v.press(v.all('data-dsh-bots-hook-yes', 'revoke')[0]);
  assert.deepEqual(rows('hbob000001').map((n) => n.props['data-state']), ['off', 'off']);
  assert.ok(!v.text().includes('secret-'));
  await v.press(v.all('data-dsh-bots-hook-act', 'remove', inSettings('hbob000001'))[0]);
  await v.press(v.all('data-dsh-bots-hook-yes', 'remove')[0]);
  assert.deepEqual(v.ids(), ['hdesk00001']);
  v.hooks.runCleanups();
});

test('connections: with as many hooks as Bots keeps there is none to add, and a port no script can reach is said there too (#85)', async () => {
  const v = await hooksPanel([hookItem('hdesk00001', 'Cron', '')], { max: 1, port: { on: false, running: false, port: 7878, configured: 7878 } });
  await v.open('bot-b');
  assert.equal(v.all('data-dsh-bots-hook-add').length + v.all('data-dsh-bots-hook-new').length, 0);
  assert.match(v.text(), /The local port is off.*There are 1 hooks, as many as Bots keeps/s);
  v.hooks.runCleanups();
});

test('a card a hook filed says so on the board and on its page, and what the script added is marked as its own', async () => {
  const row = { id: 'nhook00001', title: 'Build failed', ref: 'OPC-20', projectId: 'pjopc00001', number: 20, status: 'working', done: 0, total: 1, bots: ['bot-b'], via: 'hook', who: 'CI', createdAt: Date.now() - 60_000, updatedAt: Date.now() - 30_000 };
  const task = { id: 'thook0001', title: 'Build failed', botId: 'bot-b', stage: 'working', requester: { kind: 'bot', botId: 'bot-a' }, via: 'hook', board: true, createdAt: Date.now() - 60_000, updatedAt: Date.now() - 30_000 };
  NEEDS.push(row);
  NEED_DETAIL[row.id] = {
    description: 'main is red',
    tickets: [task],
    asks: [
      { at: Date.now() - 60_000, text: 'Build failed\n\nmain is red', via: 'hook', who: 'CI' },
      { at: Date.now() - 30_000, text: 'Still red after a rerun', via: 'hook', who: 'CI' },
    ],
  };
  try {
    const v = await openView('data-dsh-bots-needs-entry');
    const card = findAll(v.tree, (n) => n.props['data-dsh-bots-need'] === row.id)[0];
    assert.match(collect(card).join(' '), /Hook · CI/);
    card.props.onClick();
    await v.rerender();
    const page = collect(v.tree).join(' ');
    assert.match(page, /filed /);
    assert.match(page, /What the script added/);
    assert.doesNotMatch(page, /What you said/);
    const asks = findAll(v.tree, (n) => n.props['data-dsh-bots-need-asks'] !== undefined)[0];
    assert.equal(asks.props['data-dsh-bots-need-asks'], 1);
    assert.match(collect(asks).join(' '), /Hook · CI.*Still red after a rerun/);
    // Its task, among the tasks: the hook asked for it, not the person.
    TICKETS.push(task);
    const tasks = await openView('data-dsh-bots-tasks-entry');
    const line = collect(findAll(tasks.tree, (n) => n.props['data-dsh-bots-task'] === task.id)[0]).join(' ');
    assert.match(line, /asked by Hook/);
    assert.doesNotMatch(line, /asked by you/);
  } finally {
    NEEDS.splice(NEEDS.indexOf(row), 1);
    if (TICKETS.includes(task)) TICKETS.splice(TICKETS.indexOf(task), 1);
    delete NEED_DETAIL[row.id];
  }
});

/** The chat with a message box to type in: `type` puts text there (the caret at `caret`, or its end), `press` a key; `items` is what the list offers. */
async function openComposer(state = {}) {
  const v = await threadsChat({ state });
  const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
  return {
    v,
    text: () => box().value,
    items: () => attrs(v.tree, 'data-dsh-bots-suggest-item'),
    chosen: () => findAll(v.tree, (n) => n.props['data-dsh-bots-suggest-item'] !== undefined && n.props['aria-selected'] === 'true').map((n) => n.props['data-dsh-bots-suggest-item'])[0],
    note: () => findAll(v.tree, (n) => n.props['data-dsh-bots-suggest-note']).length,
    async type(value, { caret = value.length, composing = false } = {}) {
      box().onChange({ target: { value, selectionStart: caret, selectionEnd: caret }, nativeEvent: { isComposing: composing } });
      await v.rerender(1);
    },
    async press(key, extra = {}) {
      const seen = { prevented: false, stopped: false };
      box().onKeyDown({ key, shiftKey: false, preventDefault: () => (seen.prevented = true), stopPropagation: () => (seen.stopped = true), ...extra });
      await v.rerender(1);
      return seen;
    },
    sent: () => v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body.text),
  };
}

test('issue #167: ↑ recalls sent inputs, ↓ restores the unsent draft, and edits never rewrite history', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
    const type = async (value) => {
      box().onChange({ target: { value, selectionStart: value.length } });
      await v.rerender(2);
    };
    const sendText = async (value) => {
      await type(value);
      box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
      await v.rerender(3);
    };
    const key = async (k, extra = {}) => {
      let prevented = false;
      box().onKeyDown({ key: k, preventDefault: () => { prevented = true; }, ...extra });
      await v.rerender(2);
      return prevented;
    };

    await sendText('第一条');
    await sendText('第二条\n多行');
    await sendText('第三条');
    await type('未发送的草稿');

    assert.equal(await key('ArrowUp'), true);
    assert.equal(box().value, '第三条');
    await key('ArrowUp');
    assert.equal(box().value, '第二条\n多行', 'multiline history recalls as a whole');
    await key('ArrowUp');
    assert.equal(box().value, '第一条');
    await key('ArrowUp');
    assert.equal(box().value, '第一条', 'stays on the oldest entry at the top');
    await key('ArrowDown');
    assert.equal(box().value, '第二条\n多行');
    await key('ArrowDown');
    assert.equal(box().value, '第三条');
    await key('ArrowDown');
    assert.equal(box().value, '未发送的草稿', 'passing the newest entry restores the saved draft');
    await key('ArrowDown');
    assert.equal(box().value, '未发送的草稿');

    // Browsing edits only change the box, never the stored history entry.
    await key('ArrowUp');
    assert.equal(box().value, '第三条');
    await type('临时改动');
    await key('ArrowDown');
    assert.equal(box().value, '临时改动', 'a real edit updates the unsent draft that ↓ restores');
    await key('ArrowUp');
    assert.equal(box().value, '第三条', 'a history entry was not overwritten by the edit');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: pure ↑/↓ browsing never overwrites the #124 draft in store.drafts', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0]?.props;
    box().onChange({ target: { value: '已发过的内容', selectionStart: 5 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    await v.rerender(3);

    box().onChange({ target: { value: '真正的未发草稿', selectionStart: 7 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'ArrowUp', preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, '已发过的内容');

    // Leave mid-browse and come back: #124 draft (not the recalled entry) is restored, in editing state.
    click(v.tree, 'data-dsh-bots-tab', 'profile');
    await v.rerender();
    click(v.tree, 'data-dsh-bots-tab', 'chat');
    await v.rerender();
    assert.equal(box().value, '真正的未发草稿', 'browsing did not write the history entry into store.drafts');
    // And a fresh ↓ in editing state does nothing (cursor was not carried over).
    box().onKeyDown({ key: 'ArrowDown', preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, '真正的未发草稿');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: history skips only consecutive duplicates, ignores empty bodies, and caps at 100', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
    const key = async (k, extra = {}) => {
      let prevented = false;
      box().onKeyDown({ key: k, preventDefault: () => { prevented = true; }, ...extra });
      await v.rerender(2);
      return prevented;
    };
    const sendText = async (value) => {
      box().onChange({ target: { value, selectionStart: value.length } });
      await v.rerender(2);
      box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
      await v.rerender(2);
    };

    // Whitespace-only cannot send; ignoredups keeps separated repeats.
    await key('Enter');
    await sendText('甲');
    await sendText('甲');
    await sendText('乙');
    await sendText('甲');
    await key('ArrowUp');
    assert.equal(box().value, '甲');
    await key('ArrowUp');
    assert.equal(box().value, '乙', 'separated repeat is kept');
    await key('ArrowUp');
    assert.equal(box().value, '甲');
    await key('ArrowUp');
    assert.equal(box().value, '甲', 'consecutive duplicate of tail was dropped');
    let prevented = await key('ArrowUp');
    assert.equal(box().value, '甲');
    assert.equal(await key('ArrowDown'), true);

    // Push 105 distinct bodies: FIFO keeps only the newest 100 (h5..h109 after 5 h0..h4 + others).
    for (let i = 0; i < 105; i += 1) await sendText(`h${i}`);
    for (let i = 0; i < 120; i += 1) await key('ArrowUp');
    assert.equal(box().value, 'h5', 'only the newest 100 entries are retained');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: history is isolated per draftKey while #124 drafts still survive switching bots', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0]?.props;
    box().onChange({ target: { value: 'bot-b 的历史', selectionStart: 8 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    await v.rerender(3);

    click(v.tree, 'data-dsh-bots-row', 'bot-a');
    await v.rerender();
    assert.equal(box().value, '', 'another bot has its own draft');
    box().onChange({ target: { value: 'bot-a 的草稿', selectionStart: 8 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'ArrowUp', preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, 'bot-a 的草稿', 'bot-b history does not leak into bot-a');

    click(v.tree, 'data-dsh-bots-row', 'bot-b');
    await v.rerender();
    box().onChange({ target: { value: 'bot-b 草稿2', selectionStart: 9 } });
    await v.rerender(2);
    click(v.tree, 'data-dsh-bots-row', 'bot-a');
    await v.rerender();
    assert.equal(box().value, 'bot-a 的草稿', 'issue #124 draft preserved across bot switch');
    click(v.tree, 'data-dsh-bots-row', 'bot-b');
    await v.rerender();
    box().onKeyDown({ key: 'ArrowUp', preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, 'bot-b 的历史');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: open / menu and IME composition keep ↑/↓; Enter still sends and Shift+Enter does not', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
    box().onChange({ target: { value: '历史一', selectionStart: 3 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    await v.rerender(3);

    // Shift+Enter does not send or push to history.
    box().onChange({ target: { value: '换行草稿', selectionStart: 4 } });
    await v.rerender(2);
    box().onKeyDown({ key: 'Enter', shiftKey: true, preventDefault() {} });
    await v.rerender(2);
    assert.equal(v.posts.filter((p) => p.path.endsWith('/send')).length, 1, 'Shift+Enter did not send');

    // IME composition (both flags) ignores ↑.
    box().onKeyDown({ key: 'ArrowUp', isComposing: true, preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, '换行草稿');
    box().onKeyDown({ key: 'ArrowUp', nativeEvent: { isComposing: true }, preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, '换行草稿');

    // `/` menu open: ArrowDown moves candidate highlight, not history.
    box().onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 1);
    box().onKeyDown({ key: 'ArrowDown', preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().value, '/', 'slash ArrowDown did not navigate history');
    const active = findAll(v.tree, (n) => n.props['data-dsh-bots-slash-item'] !== undefined && n.props['data-active'] === true).map((n) => n.props['data-dsh-bots-slash-item']);
    assert.deepEqual(active, ['compact']);
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: composerHistory caps distinct draftKeys at 200 with FIFO eviction', () => {
  const start = source.indexOf('const HISTORY_LIMIT = 100;');
  const end = source.indexOf('function cachedResponse', start);
  assert.ok(start > 0 && end > start, 'composer history block found');
  const { composerHistory, pushComposerHistory } = new Function(`${source.slice(start, end)}\nreturn { composerHistory, pushComposerHistory };`)();
  for (let i = 0; i < 205; i += 1) pushComposerHistory(`k${i}`, `body-${i}`);
  assert.equal(composerHistory.size, 200, 'at most 200 draftKey histories are retained');
  assert.equal(composerHistory.has('k0'), false, 'oldest key evicted');
  assert.equal(composerHistory.has('k4'), false, 'five oldest keys evicted');
  assert.equal(composerHistory.get('k5')[0], 'body-5');
  pushComposerHistory('k5', 'body-5-updated');
  assert.equal(composerHistory.size, 200, 'updating an existing key does not add a key');
});

test('issue #167: recalling a leading-/ entry after Escape keeps subsequent ↑/↓ on history, not the slash menu', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0].props;
    const sendText = async (value) => {
      box().onChange({ target: { value, selectionStart: value.length } });
      await v.rerender(2);
      if (value.startsWith('/')) await key('Escape');
      box().onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
      await v.rerender(3);
    };
    const key = async (k) => {
      let prevented = false;
      box().onKeyDown({ key: k, preventDefault: () => { prevented = true; }, stopPropagation() {} });
      await v.rerender(2);
      return prevented;
    };

    await sendText('较早历史');
    await sendText('/compact');
    box().onChange({ target: { value: '/', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(findAll(v.tree, (n) => n.props['data-dsh-bots-slash']).length, 1, 'slash menu opened on /');
    await key('Escape');

    assert.equal(await key('ArrowUp'), true);
    assert.equal(box().value, '/compact', 'recalls the /-prefixed history entry');
    assert.equal(await key('ArrowUp'), true, 'next ↑ is still history navigation, not slash highlight');
    assert.equal(box().value, '较早历史');
    assert.equal(await key('ArrowDown'), true);
    assert.equal(box().value, '/compact');
  } finally {
    v.hooks.runCleanups();
  }
});

test('issue #167: rejected workspaceDraft writes keep the browsing cursor; accepted writes reset it', () => {
  const start = source.indexOf('workspaceDraft.current = (path, prompt) => {');
  const end = source.indexOf('return () => { workspaceDraft.current = null; };', start);
  assert.ok(start > 0 && end > start, 'workspaceDraft callback found');
  const run = (state, path, prompt) => {
    const historyNav = { current: { index: 0 } };
    const written = [];
    const fn = new Function('workspaceDraft', 'sending', 'toast', 't', 'att', 'historyNav', 'MAX_ATTACH', 'writeText', 'field', 'document', 'requestAnimationFrame',
      `${source.slice(start, end)} return workspaceDraft.current;`);
    const cb = fn({}, state.sending, () => {}, (k) => k, { files: state.files, includes: (p) => state.files.includes(p), addFile() {} }, historyNav, 10, (v) => written.push(v), { current: null }, {}, () => {});
    const ok = cb(path, prompt);
    return { ok, cursor: historyNav.current, written };
  };
  const busy = run({ sending: true, files: [] }, 'a.txt', '补充');
  assert.equal(busy.ok, false);
  assert.deepEqual(busy.cursor, { index: 0 }, 'sending rejection keeps browsing cursor');
  const full = run({ sending: false, files: Array.from({ length: 10 }, (_, i) => `f${i}`) }, 'new.txt', '补充');
  assert.equal(full.ok, false);
  assert.deepEqual(full.cursor, { index: 0 }, 'MAX_ATTACH rejection keeps browsing cursor');
  const accepted = run({ sending: false, files: [] }, null, '补充');
  assert.equal(accepted.ok, true);
  assert.equal(accepted.cursor, null, 'accepted write resets browsing cursor');
  assert.equal(accepted.written.length, 1);
  assert.equal(accepted.written[0](''), '补充');
});

// --- Native voice input (issue #175 / DBOTS-129) ------------------------------------------------------

function makeVoiceEntry(overrides = {}) {
  const store = {
    value: { ready: true },
    listeners: new Set(),
    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
    getSnapshot() { return this.value; },
  };
  const captured = { props: null, renders: 0 };
  function NativeVoiceStub(props) {
    captured.props = props;
    captured.renders += 1;
    const ready = typeof props.useSpeechReadiness === 'function' ? props.useSpeechReadiness((v) => v.ready) : null;
    return { type: 'button', props: { 'data-test-native-mic': true, 'data-ready': ready }, children: [] };
  }
  return {
    entry: {
      component: overrides.component ?? NativeVoiceStub,
      locale: overrides.locale ?? 'dsh-voice-test',
      inject: overrides.inject ?? (() => ({ configure: () => 'cfg', hooks: { speechReadiness: store } })),
    },
    store, captured,
  };
}

async function mountVoicePanel({ initialEntries = [] } = {}) {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  let live = initialEntries.slice();
  const listeners = new Set();
  const bound = [];
  ctx.slots.entriesOfSlot = (key) => (key === 'conversation.input.activity' ? live.slice() : []);
  ctx.slots.subscribe = (_key, fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  ctx.locale.bind = (ns) => { bound.push(ns); return (key) => `native:${key}`; };
  exports.apply(ctx);
  mockFetch();
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const rerender = async (n = 3) => {
    for (let i = 0; i < n; i += 1) {
      hooks.rewind();
      panel({});
      await flush();
    }
    hooks.rewind();
    return panel({});
  };
  let tree = await renderSettled(panel, {}, hooks);
  return {
    hooks, panel,
    get current() { return tree; },
    rerender: async (n = 3) => { tree = await rerender(n); return tree; },
    setEntries(next) { live = next.slice(); for (const fn of [...listeners]) fn(); },
    listeners, bound,
    voiceSlot: (t) => findAll(t, (n) => n.props['data-dsh-bots-voice-slot'])[0],
    textarea: (t) => findAll(t, (n) => n.props['data-dsh-bots-composer'])[0],
    cleanup() { hooks.runCleanups(); delete globalThis.fetch; },
  };
}

function fakeField(start, end = start) {
  const state = { selectionStart: start, selectionEnd: end, focused: false, range: null };
  return {
    state,
    el: {
      get selectionStart() { return state.selectionStart; },
      get selectionEnd() { return state.selectionEnd; },
      focus() { state.focused = true; },
      setSelectionRange(a, b) { state.range = [a, b]; state.selectionStart = a; state.selectionEnd = b; },
    },
  };
}

test('voice input #175: native conversation.input.activity entry renders with its locale, hooks and composer props', async () => {
  const v = makeVoiceEntry();
  const m = await mountVoicePanel({ initialEntries: [v.entry] });
  try {
    const slot = m.voiceSlot(m.current);
    assert.ok(slot, 'voice slot wrapper exists');
    assert.ok(findAll(m.current, (n) => n.props['data-test-native-mic'])[0], 'native mic component mounted');
    const props = v.captured.props;
    assert.equal(props.t('start'), 'native:start');
    assert.ok(m.bound.includes('dsh-voice-test'), 'bound locale namespace of the native voice entry');
    assert.equal(typeof props.inputActions.captureInsertion, 'function');
    assert.equal(typeof props.inputActions.insertText, 'function');
    assert.equal(typeof props.onActiveChange, 'function');
    assert.equal(typeof props.sessionId, 'string');
    assert.equal(props.useSpeechReadiness((s) => s.ready), true);
    assert.equal(props.configure(), 'cfg');
    assert.ok(v.captured.renders > 0);
  } finally { m.cleanup(); }
});

test('voice input #175: transcript inserts at captured caret, persists in store.drafts (#124) and moves caret', async () => {
  const v = makeVoiceEntry();
  const m = await mountVoicePanel({ initialEntries: [v.entry] });
  try {
    m.textarea(m.current).props.onChange({ target: { value: '你好世界', selectionStart: 2 } });
    await m.rerender(1);
    const f = fakeField(2);
    m.textarea(m.current).props.ref.current = f.el;
    const span = v.captured.props.inputActions.captureInsertion();
    assert.deepEqual([span.start, span.end], [2, 2]);
    assert.equal(v.captured.props.inputActions.insertText('语音', span), true);
    await m.rerender(1);
    assert.equal(m.textarea(m.current).props.value, '你好语音世界');
    // Fresh hook table (a remount of the composer) must read store.drafts back.
    const saved = m.hooks;
    m.cleanup();
    saved.reset();
    const fresh = m.panel({});
    assert.equal(m.textarea(fresh).props.value, '你好语音世界');
  } finally { m.cleanup(); }
});

test('voice input #175: edits during recording refuse stale span (native conflict flow) and fresh capture inserts pending', async () => {
  const v = makeVoiceEntry();
  const m = await mountVoicePanel({ initialEntries: [v.entry] });
  try {
    m.textarea(m.current).props.onChange({ target: { value: 'hello', selectionStart: 5 } });
    await m.rerender(1);
    const f = fakeField(5);
    m.textarea(m.current).props.ref.current = f.el;
    const staleSpan = v.captured.props.inputActions.captureInsertion();
    m.textarea(m.current).props.onChange({ target: { value: 'hello world', selectionStart: 11 } });
    f.state.selectionStart = f.state.selectionEnd = 11;
    await m.rerender(1);
    assert.equal(v.captured.props.inputActions.insertText(' voice', staleSpan), false, 'stale draftRev refused so native VoiceInput keeps pending text');
    assert.equal(m.textarea(m.current).props.value, 'hello world', 'user text not overwritten');
    const retryOk = v.captured.props.inputActions.insertText(' voice', v.captured.props.inputActions.captureInsertion());
    assert.equal(retryOk, true);
    await m.rerender(1);
    assert.equal(m.textarea(m.current).props.value, 'hello world voice');
    await flush();
    assert.deepEqual(f.state.range, [17, 17]);
  } finally { m.cleanup(); }
});

test('voice input #175: IME composition guard, selection replacement and onActiveChange toolbar expansion', async () => {
  const v = makeVoiceEntry();
  const m = await mountVoicePanel({ initialEntries: [v.entry] });
  try {
    m.textarea(m.current).props.onChange({ target: { value: 'abcdef', selectionStart: 6 } });
    await m.rerender(1);
    const f = fakeField(1, 4);
    m.textarea(m.current).props.ref.current = f.el;
    m.textarea(m.current).props.onCompositionStart();
    assert.equal(v.captured.props.inputActions.insertText('X', v.captured.props.inputActions.captureInsertion()), false);
    m.textarea(m.current).props.onCompositionEnd();
    assert.equal(v.captured.props.inputActions.insertText('X', v.captured.props.inputActions.captureInsertion()), true);
    await m.rerender(1);
    assert.equal(m.textarea(m.current).props.value, 'aXef');

    v.captured.props.onActiveChange(true);
    await m.rerender(1);
    assert.equal(findAll(m.current, (n) => n.props['data-dsh-bots-shot']).length, 0);
    assert.equal(m.voiceSlot(m.current).props.style.flex, 1);
    assert.ok(m.voiceSlot(m.current), 'voice slot stays mounted while active');
    v.captured.props.onActiveChange(false);
    await m.rerender(1);
    assert.equal(m.voiceSlot(m.current).props.style.flex, 'none');
  } finally { m.cleanup(); }
});

test('voice input #175: no native entry keeps composer intact; late registration and removal update live', async () => {
  const m = await mountVoicePanel({ initialEntries: [] });
  try {
    assert.deepEqual(m.voiceSlot(m.current).children, [], 'empty voice slot renders nothing inside wrapper');
    assert.ok(m.textarea(m.current), 'textarea still renders');
    m.textarea(m.current).props.onChange({ target: { value: 'still works' } });
    await m.rerender(1);
    assert.equal(m.textarea(m.current).props.value, 'still works');

    const v = makeVoiceEntry();
    m.setEntries([v.entry]);
    await m.rerender(2);
    assert.ok(findAll(m.current, (n) => n.props['data-test-native-mic'])[0], 'microphone appears when voice plugin registers later');
    m.setEntries([]);
    await m.rerender(2);
    assert.equal(findAll(m.current, (n) => n.props['data-test-native-mic']).length, 0, 'microphone removed when voice plugin unregisters');
    assert.equal(m.textarea(m.current).props.value, 'still works', 'draft preserved across voice slot toggles');
  } finally { m.cleanup(); }
});

// Regression (bug: "输入框不能输入斜杠命令"): a Chinese IME types the full-width `／` (U+FF0F) for
// the slash key. The composer used to accept only ASCII `/`, so the character landed in the
// draft and the `/` menu never opened — both the Bots composer and the desk-pet quick-answer
// box looked like they had lost slash commands. This pins every boundary the report named.
test('regression (full-width slash): the Bots composer opens its `/` menu for `／` too, and only where `/` would', async () => {
  const v = await openTab('chat', 'bot-b');
  try {
    const box = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer'])[0];
    const menu = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash'] === 'chat').length;
    const names = () => findAll(v.tree, (n) => n.props['data-dsh-bots-slash-item'] !== undefined).map((n) => n.props['data-dsh-bots-slash-item']);

    // 1. A leading full-width slash opens the list, exactly like the ASCII one.
    box().props.onChange({ target: { value: '／', selectionStart: 1 } });
    await v.rerender(4);
    assert.equal(menu(), 1, 'a full-width slash opens the menu');
    assert.deepEqual(names(), ['goal', 'compact', 'new', 'deep-research'], 'the same rows as the ASCII slash');

    // 2. A pick writes the ASCII command line, whatever the trigger was.
    box().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    await v.rerender(2);
    assert.equal(box().props.value, '/goal ', 'the completion is ASCII');

    // 3. A full-width query filters: ／ｃｏ is "co".
    box().props.onChange({ target: { value: '／ｃｏ', selectionStart: 3 } });
    await v.rerender(3);
    assert.deepEqual(names(), ['compact'], 'a full-width query filters the catalog');

    // 4. Inside a sentence a full-width slash is not a trigger (only a leading token is).
    box().props.onChange({ target: { value: '帮我找／goal', selectionStart: 6 } });
    await v.rerender(3);
    assert.equal(menu(), 0, 'a slash inside a sentence does not open the menu');

    // 5. `//` and `／／` are paths, not command lines.
    box().props.onChange({ target: { value: '//', selectionStart: 2 } });
    await v.rerender(3);
    assert.equal(menu(), 0, 'a double slash is not a trigger');
    box().props.onChange({ target: { value: '／／', selectionStart: 2 } });
    await v.rerender(3);
    assert.equal(menu(), 0, 'a double full-width slash is not a trigger');

    // 6. A pasted line that starts with a slash still offers commands.
    box().props.onChange({ target: { value: '/comp', selectionStart: 5 } });
    await v.rerender(3);
    assert.deepEqual(names(), ['compact'], 'a pasted leading token filters as typed');
  } finally {
    v.hooks.runCleanups();
  }
});

/**
 * A thread as a browser lays it out, 500px of it in view from y = 100: `rows` are cards (60px tall) or texts
 * (how many 10px characters, on 20px lines) that wrap at the room it has, or at the chat's column when narrower.
 */
function laidOutThread(rows) {
  const page = { room: 1000, column: 800 };
  const perLine = () => Math.floor(Math.min(page.room, page.column) / 10);
  const heightOf = (n) => (n === 'card' ? 60 : Math.ceil(n / perLine()) * 20);
  const total = (list) => list.reduce((sum, n) => sum + heightOf(n), 0);
  const rect = (top, height) => ({ top, bottom: top + height, height });
  let scrolled = 0;
  const topOf = (i) => 100 - page.box.scrollTop + total(page.rows.slice(0, i));
  const row = (n, i) => {
    const el = { nodeType: 1, childNodes: [], getBoundingClientRect: () => rect(topOf(i), heightOf(n)) };
    if (n !== 'card') {
      el.childNodes.push({
        nodeType: 3,
        childNodes: [],
        length: n,
        rectOf: (from, to) => rect(topOf(i) + Math.floor(from / perLine()) * 20, (Math.ceil(to / perLine()) - Math.floor(from / perLine())) * 20),
      });
    }
    return el;
  };
  page.rows = [...rows];
  page.content = { nodeType: 1, childNodes: rows.map(row), get clientWidth() { return page.room; }, getBoundingClientRect: () => rect(topOf(0), total(page.rows)) };
  page.box = {
    clientHeight: 500,
    get scrollHeight() { return total(page.rows); },
    get scrollTop() { return Math.max(0, Math.min(scrolled, this.scrollHeight - 500)); },
    set scrollTop(px) { scrolled = Math.max(0, Math.min(px, this.scrollHeight - 500)); },
    contains: (x) => page.content.childNodes.some((el) => el === x || el.childNodes.includes(x)),
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => rect(100, 500),
    addEventListener() {},
    removeEventListener() {},
  };
  page.add = (n) => {
    page.content.childNodes.push(row(n, page.rows.length));
    page.rows.push(n);
  };
  /** Where character `at` of row `i` is, or the row itself. */
  page.at = (i, at) => (at === undefined ? topOf(i) : page.content.childNodes[i].childNodes[0].rectOf(at, at + 1).top);
  return page;
}

for (const kind of ['chat', 'thread', 'history']) {
  test(`${kind}: a pane opening or closing beside it leaves the reader where they are; at the bottom it stays there (#88)`, async (t) => {
    const timers = [];
    t.mock.method(globalThis, 'setInterval', (fn, ms) => timers.push({ fn, ms }));
    t.mock.method(globalThis, 'clearInterval', () => {});
    const shim = (key, value) => {
      const old = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    };
    shim('ResizeObserver', class {
      constructor(measure) { this.measure = measure; }
      observe(el) { el.resized = () => this.measure([{ contentRect: { width: 0 } }]); }
      disconnect() {}
    });
    const page = laidOutThread([900, 'card', 1500, 'card', 700, 2000, 'card', 1200, 'card', 640]);
    const { box, content } = page;
    const events = { addEventListener() {}, removeEventListener() {} };
    shim('document', {
      ...events, visibilityState: 'visible', hasFocus: () => false, activeElement: null,
      createRange: () => ({
        setStart(node, from) { Object.assign(this, { node, from }); },
        setEnd(node, to) { this.to = to; },
        getBoundingClientRect() { return this.node.rectOf(this.from, this.to); },
      }),
    });
    shim('getComputedStyle', () => ({ getPropertyValue: () => `${page.column}px` }));
    const v = kind === 'history' ? await openView('data-dsh-bots-needs-entry') : await threadsChat();
    Object.assign(window, events);
    if (kind === 'thread') click(v.tree, 'data-dsh-bots-thread-bar', 'pbeijing1');
    if (kind === 'history') {
      click(v.tree, 'data-dsh-bots-need', 'nwaiting1');
      await v.rerender();
      click(v.tree, 'data-dsh-bots-need-history-toggle', 'nwaiting1');
    }
    await v.rerender();
    const body = { chat: 'data-dsh-bots-thread', thread: 'data-dsh-bots-thread-body', history: 'data-dsh-bots-need-history-body' }[kind];
    const scroller = () => findAll(v.tree, (n) => n.props[body] !== undefined)[0];
    scroller().props.ref.current = box;
    scroller().children[0].props.ref.current = content;
    await v.rerender(1);
    const scrolled = () => scroller().props.onScroll({ currentTarget: box });
    const readAt = (px) => {
      box.scrollTop = px;
      scrolled();
    };
    /** The room changes, and the chat's column a moment after it, as a pane opens (600) or closes (1000). */
    const resize = (room) => {
      page.room = room;
      content.resized();
      page.column = Math.min(800, room - 80);
      content.resized();
    };
    const bottom = () => box.scrollHeight - box.clientHeight;
    content.resized();
    assert.equal(box.scrollTop, bottom());

    // At the bottom: still there, both ways.
    resize(600);
    assert.equal(box.scrollTop, bottom());
    resize(1000);
    assert.equal(box.scrollTop, bottom());

    // Reading in the middle of a long message: the same line stays at the top, and comes back to the pixel.
    const start = page.at(5) + box.scrollTop - 100;
    readAt(start + 207); // 7px into the 11th line of row 5
    assert.equal(page.at(5, 800), 93);
    for (let i = 0; i < 3; i += 1) {
      resize(600);
      assert.equal(page.at(5, 800), 93);
      resize(1000);
      assert.equal(page.at(5, 800), 93);
      assert.equal(box.scrollTop, start + 207);
    }

    // The browser's own scroll anchoring may move it first, and its scroll event may come before the resize is seen.
    page.room = 600;
    box.scrollTop += 150;
    scrolled();
    content.resized();
    assert.equal(page.at(5, 800), 93);
    resize(1000);
    assert.equal(box.scrollTop, start + 207);

    // A card clicked further down stays under the pointer, not what was at the top; closing goes back.
    readAt(page.at(6) + box.scrollTop - 100 - 300);
    const before = box.scrollTop;
    assert.equal(page.at(6), 400);
    scroller().props.onClickCapture({ currentTarget: box, target: content.childNodes[6] });
    resize(600);
    assert.equal(page.at(6), 400);
    scrolled(); // of what was set here, not by the reader
    resize(1000);
    assert.equal(page.at(6), 400);
    assert.equal(box.scrollTop, before);
    // Something clicked in a menu over the thread is no place in it.
    scroller().props.onClickCapture({ currentTarget: box, target: { nodeType: 1, childNodes: [], getBoundingClientRect: () => ({ top: 300, bottom: 320, height: 20 }) } });
    resize(600);
    assert.equal(page.at(6), 400);

    // Read up a little in the narrow thread; closing the pane leaves less than that under it. It is not taken
    // for being at the bottom: what comes next does not pull the reader down.
    readAt(bottom() - 130);
    resize(1000);
    scrolled();
    const left = box.scrollTop;
    assert.ok(bottom() - left < 80);
    page.add(4000);
    content.resized();
    assert.equal(box.scrollTop, left);

    // The reader going back to the bottom follows it again.
    readAt(bottom());
    page.add(400);
    content.resized();
    assert.equal(box.scrollTop, bottom());
    v.hooks.runCleanups();
  });
}

test('the preview pane is first shown at its remembered width, and so is that of the next file (#88)', async (t) => {
  const shim = (key, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  };
  shim('localStorage', { getItem: (k) => (k === 'dsh-bots:width:preview' ? '420' : null), setItem() {} });
  // The observer reports after the first layout, too late for it: here, never.
  shim('ResizeObserver', class { observe() {} disconnect() {} });
  const files = ['plan.txt', 'notes.txt'].map((name, index) => ({ name, path: `/work/${name}`, sessionId: 'sess-a', seq: 2, index }));
  const v = await threadsChat({
    items: [...mainItems(), { ...mainItems()[2], id: 'file', delivered: files }],
    services: { remote: { workspaceFiles: { readBytes: async () => ({ ok: true, value: { data: new Uint8Array(), eof: true } }) } } },
  });
  const aside = () => findAll(v.tree, (n) => n.props['data-dsh-bots-preview-pane'] !== undefined)[0];
  const width = () => aside().props.style['--dshb-pane-width'];
  click(v.tree, 'data-dsh-bots-delivered-preview', 'plan.txt');
  await v.rerender(1);
  aside().props.ref({ parentElement: { clientWidth: 1500 } });
  await v.rerender(1);
  assert.equal(width(), '420px');
  // Another file is another pane: right from its first render, before it is measured.
  click(v.tree, 'data-dsh-bots-delivered-preview', 'notes.txt');
  await v.rerender(1);
  assert.equal(aside().props['data-dsh-bots-preview-pane'], 'notes.txt');
  assert.equal(width(), '420px');
  // The window got too narrow for both meanwhile: it is measured again as it mounts.
  aside().props.ref({ parentElement: { clientWidth: 600 } });
  await v.rerender(1);
  assert.equal(width(), undefined);
  v.hooks.runCleanups();
});

// --- Voice auto-stop and auto-send (DBOTS-146 / issue #194) ------------------------------------------

/** A stand-in for one host capture row: its two buttons record clicks and its attributes stay readable. */
function fakeVoiceRow({ buttons = 2 } = {}) {
  const row = {
    clicks: [],
    attributes: new Map(),
    setAttribute(name, value) { row.attributes.set(name, String(value)); },
    removeAttribute(name) { row.attributes.delete(name); },
    querySelectorAll(selector) {
      if (selector !== 'button') return [];
      const cancel = { click: () => row.clicks.push('cancel') };
      const stop = { click: () => row.clicks.push('stop') };
      return buttons >= 2 ? [cancel, stop] : [cancel];
    },
  };
  return row;
}

/** The element the panel searches for its capture row inside, holding one row (or none). */
function fakeVoiceScope(row) {
  return { querySelector: (selector) => (row && selector === '[data-voice-activity="recording"]' ? row : null) };
}

/** A recording the test drives itself: it reports whatever level `state.level` holds, `stop` only records. */
function fakeVoiceRecording(level = 0.0005) {
  const state = { at: 0, level, stops: [], started: 0, disposed: 0, onError: null };
  return {
    state,
    start: async (onError) => { state.started += 1; state.onError = onError; },
    amplitude: () => { state.at += 1; return state.level; },
    stop: async (max) => { state.stops.push(max); return new Uint8Array(0); },
    dispose: async () => { state.disposed += 1; },
  };
}

/** A controllable `Date.now`, so a 2.5 s silence costs no seconds of test time. */
function fakeVoiceClock(t, start = 1_700_000_000_000) {
  const box = { now: start };
  const real = Date.now;
  Date.now = () => box.now;
  t.after(() => { Date.now = real; });
  return box;
}

/** Levels as the capture chain reports them: speech sits near −30 dBFS, silence and room noise far below. */
const VOICE_SPEECH = 0.03; // ≈ −30.5 dBFS
const VOICE_SILENCE = 0.0005; // ≈ −66 dBFS
const VOICE_NOISE = 0.0014; // ≈ −57 dBFS, the noisiest measured room

/** Mount the panel with a voice entry whose recording the test feeds by hand. `row: null` means no capture row. */
async function mountVoiceDrive({ row } = {}) {
  const recording = fakeVoiceRecording();
  const audio = row === undefined ? fakeVoiceRow() : row;
  const voice = makeVoiceEntry({
    inject: () => ({ createRecording: () => recording, hooks: { speechReadiness: voice.store } }),
  });
  const m = await mountVoicePanel({ initialEntries: [voice.entry] });
  const scope = findAll(m.current, (n) => n.props['data-dsh-bots-voice-scope'])[0];
  assert.ok(scope, 'the panel renders a scope around the host voice control');
  scope.props.ref.current = fakeVoiceScope(audio);
  return { m, voice, recording, row: audio };
}

/**
 * Create and start the recording the host would make, and hand back the wrapper plus `hold`: that reads one
 * level `times` times, each read `step` ms after the last one (the cadence of the host's own waveform).
 */
async function startVoiceDrive(drive, clock) {
  const proxy = drive.voice.captured.props.createRecording();
  await proxy.start();
  return {
    proxy,
    hold(level, times, step = 66) {
      drive.recording.state.level = level;
      for (let i = 0; i < times; i += 1) {
        clock.now += step;
        proxy.amplitude();
      }
    },
  };
}

test('voice auto-stop DBOTS-146: 2.5 s of silence after speech clicks the host stop button, exactly once', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, recording, row } = drive;
  try {
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SPEECH, 15); // ≈ 1 s of speech
    hold(VOICE_SILENCE, 20); // ≈ 1.3 s: not yet
    assert.deepEqual(row.clicks, [], 'a pause shorter than 2.5 s leaves the recording alone');
    hold(VOICE_SILENCE, 20); // past 2.5 s
    assert.deepEqual(row.clicks, ['stop'], 'the host’s own stop button is clicked once, never cancel');
    hold(VOICE_SILENCE, 10);
    assert.deepEqual(row.clicks, ['stop'], 'the endpoint fires once per recording');
    assert.equal(recording.state.started, 1);
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: a 2.4 s thinking pause is untouched and talking again takes the hint away', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, row } = drive;
  try {
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SPEECH, 15, 60);
    hold(VOICE_SILENCE, 40, 60); // 2.4 s
    assert.deepEqual(row.clicks, [], 'a 2.4 s pause does not cut the sentence');
    assert.ok(row.attributes.get('data-dshb-voice-hint'), 'the hint shows while the end is pending');
    hold(VOICE_SPEECH, 4, 60);
    assert.deepEqual(row.clicks, []);
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined, 'talking again takes the hint away');
    hold(VOICE_SILENCE, 45, 60); // and now it is really over
    assert.deepEqual(row.clicks, ['stop']);
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: one second before the end the row says so, and speech cancels it', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, row } = drive;
  try {
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SPEECH, 15, 60);
    hold(VOICE_SILENCE, 26, 60); // 1.56 s
    const hint = row.attributes.get('data-dshb-voice-hint');
    assert.ok(hint, 'the row carries the hint while the send is imminent');
    assert.match(hint, /send/i);
    hold(VOICE_SPEECH, 3, 60);
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined, 'speaking again takes the hint away');
    assert.deepEqual(row.clicks, []);
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: steady room noise never fires and never hints', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, row } = drive;
  try {
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_NOISE, 300); // ≈ 20 s of fan and hiss
    assert.deepEqual(row.clicks, [], 'noise below the threshold is not speech');
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined);
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: a recording that never becomes speech still ends at the 60 s cap', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, row } = drive;
  try {
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SILENCE, 200, 250); // 50 s
    assert.deepEqual(row.clicks, []);
    hold(VOICE_SILENCE, 60, 250); // past 60 s
    assert.deepEqual(row.clicks, ['stop'], 'the product cap ends it inside the host’s own 120 s');
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: a row or stop button that cannot be found keeps the manual behaviour', async (t) => {
  const clock = fakeVoiceClock(t);
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  t.after(() => { console.warn = realWarn; });
  const drive = await mountVoiceDrive({ row: null });
  const { m, row } = drive;
  try {
    assert.equal(row, null);
    const { hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SPEECH, 20);
    hold(VOICE_SILENCE, 60); // well past the endpoint
    assert.ok(warned.some((line) => line.includes('[dsh-bots] voice:')), 'the panel says why it backed off');
  } finally { m.cleanup(); }

  const one = await mountVoiceDrive({ row: fakeVoiceRow({ buttons: 1 }) });
  try {
    const { hold } = await startVoiceDrive(one, clock);
    hold(VOICE_SPEECH, 20);
    hold(VOICE_SILENCE, 60);
    assert.deepEqual(one.row.clicks, [], 'a lone cancel button is never clicked by the panel');
  } finally { one.m.cleanup(); }
});

test('voice auto-stop DBOTS-146: disposing a recording takes the hint away and stops reading levels', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, recording, row } = drive;
  try {
    const { proxy, hold } = await startVoiceDrive(drive, clock);
    hold(VOICE_SPEECH, 15, 60);
    hold(VOICE_SILENCE, 26, 60);
    assert.ok(row.attributes.get('data-dshb-voice-hint'));
    await proxy.dispose();
    assert.equal(recording.state.disposed, 1, 'the host recording is disposed through the wrapper');
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined, 'no stale hint stays on the row');
    hold(VOICE_SILENCE, 40, 60);
    assert.deepEqual(row.clicks, [], 'a disposed wrapper no longer ends anything');
  } finally { m.cleanup(); }
});

/** The chat composer with a host voice entry whose recording the test drives itself. */
async function mountChatVoice({ row } = {}) {
  const recording = fakeVoiceRecording();
  const voice = makeVoiceEntry({
    inject: () => ({ createRecording: () => recording, hooks: { speechReadiness: voice.store } }),
  });
  const v = await threadsChat({ voice: voice.entry });
  const audio = row === undefined ? fakeVoiceRow() : row;
  // The chat composer's box holds the voice slot; `data-dsh-bots-composer` marks its textarea.
  const boxNode = () => findAll(v.tree, (n) => n.props['data-dsh-bots-composer-box'] !== undefined)[0];
  const scopeNode = () => findAll(boxNode(), (n) => n.props['data-dsh-bots-voice-scope'])[0];
  const fieldNode = () => findAll(boxNode(), (n) => n.props['data-dsh-bots-composer'] !== undefined)[0];
  assert.ok(scopeNode(), 'the chat composer mounts the host voice control');
  scopeNode().props.ref.current = fakeVoiceScope(audio);
  return { v, voice, recording, row: audio, composer: boxNode, box: () => fieldNode().props, actions: () => voice.captured.props.inputActions };
}

test('voice auto-send DBOTS-146: an automatic stop sends the transcript as a message, as Enter would', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v, row } = chat;
  try {
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 15);
    hold(VOICE_SILENCE, 60);
    assert.deepEqual(row.clicks, ['stop'], 'precondition: the panel ended the recording by itself');
    await proxy.stop(60); // what the host's finish() does after that click
    assert.equal(chat.actions().insertText('今天下午三点开会', span), true);
    await v.rerender(2);
    const sent = v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body.text);
    assert.deepEqual(sent, ['今天下午三点开会'], 'the words went out as a message');
    assert.equal(chat.box().value, '', 'nothing is left in the draft');
    chat.box().onKeyDown({ key: 'ArrowUp', shiftKey: false, preventDefault() {} });
    await v.rerender(2);
    assert.equal(chat.box().value, '今天下午三点开会', 'the composer history knows the spoken message');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: a draft already being written only receives the transcript', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v } = chat;
  try {
    chat.box().onChange({ target: { value: '先写一半', selectionStart: 2 } });
    await v.rerender(1);
    chat.box().ref.current = fakeField(2).el;
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 15);
    hold(VOICE_SILENCE, 60);
    await proxy.stop(60);
    assert.equal(chat.actions().insertText('语音', span), true);
    await v.rerender(2);
    assert.equal(chat.box().value, '先写语音一半', 'the transcript lands at the caret');
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')), [], 'nothing is sent over a draft');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: stopping by hand leaves the transcript in the draft as it does today', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v, row } = chat;
  try {
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 15);
    hold(VOICE_SILENCE, 20); // the person clicks stop long before the endpoint
    assert.deepEqual(row.clicks, [], 'the panel did not end this recording');
    await proxy.stop(60);
    assert.equal(chat.actions().insertText('手动停下的一句', span), true);
    await v.rerender(2);
    assert.equal(chat.box().value, '手动停下的一句', 'a hand-stopped recording still only fills the draft');
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')), []);
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: the arm is one-shot, so a later hand-stopped recording only fills the draft', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v } = chat;
  try {
    const first = chat.actions().captureInsertion();
    const one = await startVoiceDrive(chat, clock);
    one.hold(VOICE_SPEECH, 15);
    one.hold(VOICE_SILENCE, 60);
    await one.proxy.stop(60);
    assert.equal(chat.actions().insertText('第一句', first), true);
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body.text), ['第一句']);

    const second = chat.actions().captureInsertion();
    const two = await startVoiceDrive(chat, clock);
    two.hold(VOICE_SPEECH, 15);
    two.hold(VOICE_SILENCE, 20);
    await two.proxy.stop(60);
    assert.equal(chat.actions().insertText('第二句', second), true);
    await v.rerender(2);
    const sent = v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body.text);
    assert.deepEqual(sent, ['第一句'], 'the second, hand-stopped recording is not sent');
    assert.equal(chat.box().value, '第二句');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: an empty transcript, or a draft edited during the recording, never sends', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v } = chat;
  try {
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 15);
    hold(VOICE_SILENCE, 60);
    await proxy.stop(60);
    assert.equal(chat.actions().insertText('', span), false, 'the host never inserts an empty transcript');
    await v.rerender(1);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')), []);

    const stale = chat.actions().captureInsertion();
    const second = await startVoiceDrive(chat, clock);
    second.hold(VOICE_SPEECH, 15);
    second.hold(VOICE_SILENCE, 60);
    await second.proxy.stop(60);
    chat.box().onChange({ target: { value: '录音中又打字了', selectionStart: 7 } });
    await v.rerender(1);
    assert.equal(chat.actions().insertText('这次识别的话', stale), false, 'the native conflict flow keeps the transcript pending');
    await v.rerender(1);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')), [], 'a conflict never sends');
    assert.equal(chat.box().value, '录音中又打字了', 'the person’s words are left alone');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: both locales and the composer styles carry the sending hint', () => {
  const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'));
  const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'));
  assert.match(zh.voiceSendingHint, /即将发送/);
  assert.match(en.voiceSendingHint, /^Sending soon$/);
  assert.doesNotMatch(en.voiceSendingHint, /[\u4e00-\u9fa5]/, 'the English dictionary stays English');
  assert.match(source, /\[data-voice-activity=recording\]\[data-dshb-voice-hint\]::after\{content:attr\(data-dshb-voice-hint\)/);
});

test('voice auto-send DBOTS-146: a spoken message carries the attachments the composer holds', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v } = chat;
  try {
    chat.composer().props.onDrop({ preventDefault() {}, dataTransfer: { types: ['Files'], files: [{ name: 'plan.txt', path: '/work/plan.txt' }] } });
    await v.rerender(1);
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 15);
    hold(VOICE_SILENCE, 60);
    await proxy.stop(60);
    assert.equal(chat.actions().insertText('看一下这个文件', span), true);
    await v.rerender(2);
    const sent = v.posts.filter((p) => p.path.endsWith('/send'));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.text, '看一下这个文件');
    assert.deepEqual(sent[0].body.files, ['/work/plan.txt'], 'the file the composer holds goes with it, as Enter would');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: the 60 s cap on a microphone that heard nothing ends it without sending', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v, row } = chat;
  try {
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SILENCE, 260, 250); // 65 s of a fan and nothing else
    assert.deepEqual(row.clicks, ['stop'], 'the recording still ends at the cap');
    await proxy.stop(60);
    // Even when the service returns words for that noise, they are not words the person asked to send.
    assert.equal(chat.actions().insertText('这是噪声被识别出来的字', span), true);
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')), [], 'nothing is sent without speech');
    assert.equal(chat.box().value, '这是噪声被识别出来的字', 'it lands in the draft instead');
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-send DBOTS-146: talking all the way to the cap is still sent', async (t) => {
  const clock = fakeVoiceClock(t);
  const chat = await mountChatVoice();
  const { v, row } = chat;
  try {
    const span = chat.actions().captureInsertion();
    const { proxy, hold } = await startVoiceDrive(chat, clock);
    hold(VOICE_SPEECH, 260, 250); // no pause long enough for the endpoint: the cap ends it
    assert.deepEqual(row.clicks, ['stop']);
    await proxy.stop(60);
    assert.equal(chat.actions().insertText('一直说个不停的一句', span), true);
    await v.rerender(2);
    assert.deepEqual(v.posts.filter((p) => p.path.endsWith('/send')).map((p) => p.body.text), ['一直说个不停的一句']);
  } finally { v.hooks.runCleanups(); }
});

test('voice auto-stop DBOTS-146: an interrupted capture drops its hint and the next recording starts clean', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, recording, row } = drive;
  try {
    const started = await startVoiceDrive(drive, clock);
    started.hold(VOICE_SPEECH, 15, 60);
    started.hold(VOICE_SILENCE, 26, 60);
    assert.ok(row.attributes.get('data-dshb-voice-hint'), 'precondition: the hint is on the row');
    // The host reports a broken microphone through the callback it handed us, and disposes on its own.
    recording.state.onError(new Error('the device went away'));
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined, 'an interrupted capture takes the hint away');
    assert.deepEqual(row.clicks, [], 'and it ends nothing by itself');
    // The host reuses the row element, so a hint left behind must not greet the next recording.
    row.attributes.set('data-dshb-voice-hint', 'stale');
    const next = await startVoiceDrive(drive, clock);
    next.hold(VOICE_SPEECH, 1, 60);
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined, 'the next recording starts clean');
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: a microphone preview is metered but never ends itself', async (t) => {
  const clock = fakeVoiceClock(t);
  const drive = await mountVoiceDrive();
  const { m, voice, recording, row } = drive;
  try {
    // The setup dialog's own meter reads a recording that was never started for capture.
    const preview = voice.captured.props.createRecording();
    await preview.preview();
    recording.state.level = VOICE_SPEECH;
    for (let i = 0; i < 100; i += 1) {
      clock.now += 700;
      preview.amplitude();
    }
    assert.deepEqual(row.clicks, [], 'a preview never ends itself');
    assert.equal(row.attributes.get('data-dshb-voice-hint'), undefined);
  } finally { m.cleanup(); }
});

test('voice auto-stop DBOTS-146: a recording or row that throws never breaks the composer', async (t) => {
  const clock = fakeVoiceClock(t);
  const recording = {
    state: {},
    start: async () => {},
    amplitude: () => { throw new Error('analyser is gone'); },
    stop: async () => new Uint8Array(0),
    dispose: async () => {},
  };
  const voice = makeVoiceEntry({
    inject: () => ({ createRecording: () => recording, hooks: { speechReadiness: voice.store } }),
  });
  const m = await mountVoicePanel({ initialEntries: [voice.entry] });
  const realWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = realWarn; });
  try {
    const scope = findAll(m.current, (n) => n.props['data-dsh-bots-voice-scope'])[0];
    scope.props.ref.current = { querySelector: () => { throw new Error('detached row'); } };
    const proxy = voice.captured.props.createRecording();
    await proxy.start();
    for (let i = 0; i < 100; i += 1) {
      clock.now += 700;
      assert.equal(proxy.amplitude(), 0, 'a read that fails reports silence instead of throwing');
    }
    // Past the 60 s cap the panel looks for the row too; that lookup throws as well and must stay quiet.
    await proxy.dispose();
  } finally { m.cleanup(); }
});

