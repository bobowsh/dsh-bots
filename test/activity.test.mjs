import assert from 'node:assert/strict';
import test from 'node:test';

const { MAX_STEPS, clipLine, createActivity, scrub, summarizeCall } = await import('../lib/activity.mjs');

test('a tool call reads as what it works on: a command, a file, a search, a page, the bot work goes to', () => {
  assert.deepEqual(summarizeCall('bash', JSON.stringify({ command: 'cd app\nnpm test -- --watch=false' })), { tool: 'bash', detail: 'cd app' });
  assert.deepEqual(summarizeCall('bash', { command: '\n  npm test  ' }), { tool: 'bash', detail: 'npm test' });
  assert.deepEqual(summarizeCall('read', { path: '/Users/me/src/app.ts' }), { tool: 'read', detail: 'app.ts' });
  assert.deepEqual(summarizeCall('edit', { file_path: 'C:\\work\\notes.md' }), { tool: 'edit', detail: 'notes.md' });
  assert.deepEqual(summarizeCall('web_search', { query: 'parks for kids in Beijing' }), { tool: 'web_search', detail: 'parks for kids in Beijing' });
  for (const tool of ['bots_memory_search', 'memory_search']) assert.deepEqual(summarizeCall(tool, { query: 'review day' }), { tool, detail: 'review day' });
  assert.deepEqual(summarizeCall('web_fetch', { url: 'https://example.com/a/b?token=1#x' }), { tool: 'web_fetch', detail: 'example.com/a/b' });
  assert.deepEqual(summarizeCall('mcp__tavily__tavily_search', { query: 'q' }), { tool: 'mcp__tavily__tavily_search', detail: 'q' });
  assert.deepEqual(summarizeCall('bot_send_message', { to: 'Forge', text: 'Build it' }, { handleOf: (ref) => (ref === 'Forge' ? '@forge' : '') }), { tool: 'bot_send_message', detail: '@forge' });
  assert.deepEqual(summarizeCall('bot_send_message', { to: 'scout', text: 'x' }), { tool: 'bot_send_message', detail: '@scout' });
  assert.deepEqual(summarizeCall('bot_send_message', { status: 'done', text: 'All done' }), { tool: 'bot_send_message' });
  // Tools the panel does not know show by name only: their arguments may hold anything.
  assert.deepEqual(summarizeCall('ask_user_question', { questions: [{ question: 'Blue or green?' }] }), { tool: 'ask_user_question' });
  assert.deepEqual(summarizeCall('some_mcp_tool', { password: 'hunter2', text: 'x' }), { tool: 'some_mcp_tool' });
  assert.deepEqual(summarizeCall('generate_image', { prompt: 'a fox' }), { tool: 'generate_image' });
  // Long ones are clipped.
  const long = summarizeCall('bash', { command: `echo ${'x'.repeat(200)}` });
  assert.equal([...long.detail].length, 80);
  assert.ok(long.detail.endsWith('…'));
  assert.equal(clipLine('a\n  b\tc'), 'a b c');
});

test('secrets never reach a summary: tokens the plugin knows, key shapes, and anything named like a key', () => {
  const s = (cmd, secrets) => summarizeCall('bash', { command: cmd }, { secrets }).detail;
  assert.equal(s('OPENAI_API_KEY=sk-12345678901234567890 npm test'), 'OPENAI_API_KEY=<redacted> npm test');
  assert.equal(s('curl -H "Authorization: Bearer abc.def.ghi" https://x.y'), 'curl -H "Authorization: <redacted> <redacted>" https://x.y');
  assert.equal(s('gh auth login --token abc123def'), 'gh auth login --token <redacted>');
  assert.equal(s('git push https://kada:p4ssw0rd@github.com/x/y'), 'git push https://kada:<redacted>@github.com/x/y');
  assert.equal(s('echo ghp_abcdefghijklmnop1234'), 'echo <redacted>');
  assert.equal(s('notify --chat 42 MYTELEGRAMSECRET', ['MYTELEGRAMSECRET']), 'notify --chat 42 <token>');
  // Ordinary words stay.
  assert.equal(s('git log --author kada'), 'git log --author kada');
  assert.equal(scrub('npm test'), 'npm test');
});

test('activity follows a turn: thinking, a tool with its summary, thinking again, the step count, and nothing once it ends', () => {
  let now = 1000;
  const a = createActivity({ now: () => now });
  const ev = (type, data = {}) => a.note('s1', { type, data });
  assert.equal(a.get('s1'), undefined);
  ev('turn/start', { turn: 1 });
  ev('step/start', { turn: 1, step: 1 });
  assert.deepEqual(a.get('s1'), { kind: 'thinking', startedAt: 1000, stepAt: 1000, steps: 1 });
  now = 3000;
  ev('tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) });
  // The assistant message names the same call: it is not counted twice.
  ev('assistant/message', { message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', argsRaw: '{"command":"npm test"}' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'tool', tool: 'bash', detail: 'npm test', startedAt: 1000, stepAt: 3000, steps: 1 });
  now = 9000;
  ev('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'SECRET OUTPUT' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'thinking', startedAt: 1000, stepAt: 9000, steps: 1 });
  assert.doesNotMatch(JSON.stringify(a.get('s1')), /SECRET OUTPUT/);
  ev('step/start', { turn: 1, step: 2 });
  ev('tool/call', { callId: 'c2', name: 'read', arguments: '{"path":"/a/b/c.md"}' });
  ev('tool/call', { callId: 'c3', name: 'web_search', arguments: '{"query":"cats"}' });
  assert.equal(a.get('s1').detail, 'cats', 'the latest call shows');
  ev('tool/result', { message: { toolCallId: 'c3' } });
  assert.equal(a.get('s1').detail, 'c.md', 'then the one still running');
  ev('tool/result', { message: { toolCallId: 'c2' } });
  ev('step/start', { turn: 1, step: 3 });
  now = 12000;
  ev('assistant/message', { message: { content: [{ type: 'text', text: 'Here you go.' }] } });
  assert.deepEqual(a.get('s1'), { kind: 'writing', startedAt: 1000, stepAt: 12000, steps: 3 });
  assert.deepEqual(a.sessions(), ['s1']);
  ev('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(a.get('s1'), undefined);
  // A turn this process joined midway (no turn/start), counted by its assistant messages; an idle Agent clears it.
  a.note('s2', { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'bot_send_message', argsRaw: '{"to":"@forge","text":"x"}' }] } } });
  assert.deepEqual(a.get('s2'), { kind: 'tool', tool: 'bot_send_message', detail: '@forge', startedAt: 12000, stepAt: 12000, steps: 1 });
  a.clear('s2');
  assert.equal(a.get('s2'), undefined);
});

test('trace records stages, rapid consecutive calls, parallel tools, duplicates, redaction, cap, isolation, and turn cleanup', () => {
  let now = 1000;
  const secrets = ['SUPER_SECRET_CHANNEL_TOKEN'];
  const a = createActivity({ now: () => now, secrets: () => secrets, maxSteps: 6 });
  const ev = (sid, type, data = {}) => a.note(sid, { type, data });

  assert.equal(a.trace('s1'), undefined);
  assert.equal(MAX_STEPS, 100);

  // Start turn + step/start merge into one thinking entry instead of duplicating.
  ev('s1', 'turn/start', { turn: 1 });
  now = 1100;
  ev('s1', 'step/start', { turn: 1, step: 1 });
  assert.equal(a.trace('s1').items.length, 1);
  assert.deepEqual(a.trace('s1').items[0], { id: 's1', kind: 'thinking', step: 1, startedAt: 1000 });

  // Rapid consecutive calls at the exact same timestamp keep distinct IDs and order, with secrets scrubbed.
  now = 2500;
  ev('s1', 'tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'API_KEY=sk-12345678901234567890 echo SUPER_SECRET_CHANNEL_TOKEN' }) });
  // Duplicate assistant/message carrying reasoning + the same tool call: reasoning is never kept, call is not duplicated.
  ev('s1', 'assistant/message', {
    message: {
      content: [
        { type: 'thinking', thinking: 'INTERNAL CHAIN OF THOUGHT MUST STAY PRIVATE' },
        { type: 'tool-call', id: 'c1', name: 'bash', argsRaw: '{"command":"API_KEY=sk-12345678901234567890 echo SUPER_SECRET_CHANNEL_TOKEN"}' },
      ],
    },
  });
  ev('s1', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'RAW TOOL RESULT SECRET' }] } });
  // Late duplicate assistant/message for already-finished c1 must not re-add it.
  ev('s1', 'assistant/message', { message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', argsRaw: '{"command":"npm test"}' }] } });

  const afterC1 = a.trace('s1');
  const serialized = JSON.stringify(afterC1);
  assert.doesNotMatch(serialized, /INTERNAL CHAIN OF THOUGHT/);
  assert.doesNotMatch(serialized, /RAW TOOL RESULT SECRET/);
  assert.doesNotMatch(serialized, /sk-1234567890/);
  assert.doesNotMatch(serialized, /SUPER_SECRET_CHANNEL_TOKEN/);
  assert.equal(afterC1.items.filter((x) => x.kind === 'tool').length, 1);
  assert.deepEqual(afterC1.items[0], { id: 's1', kind: 'thinking', step: 1, startedAt: 1000, endedAt: 2500 });
  assert.deepEqual(afterC1.items[1], { id: 's2', kind: 'tool', tool: 'bash', detail: 'API_KEY=<redacted> echo <token>', step: 1, startedAt: 2500, endedAt: 2500 });
  assert.equal(afterC1.items[2].kind, 'thinking');
  assert.equal(afterC1.items[2].endedAt, undefined);

  // Parallel tool calls: c3 finishes first while c2 remains running; duplicate tool/result for c3 must not finish c2.
  now = 4000;
  ev('s1', 'step/start', { turn: 1, step: 2 });
  ev('s1', 'tool/call', { callId: 'c2', name: 'read', arguments: JSON.stringify({ path: '/repo/index.js' }) });
  now = 4200;
  ev('s1', 'tool/call', { callId: 'c3', name: 'web_search', arguments: JSON.stringify({ query: 'dsh bots' }) });
  now = 5000;
  ev('s1', 'tool/result', { message: { toolCallId: 'c3' } });
  // Duplicate result for c3: ignored, c2 stays running.
  assert.equal(ev('s1', 'tool/result', { message: { toolCallId: 'c3' } }), false);
  const midParallel = a.trace('s1');
  const c2Item = midParallel.items.find((x) => x.tool === 'read');
  const c3Item = midParallel.items.find((x) => x.tool === 'web_search');
  assert.equal(c2Item.endedAt, undefined, 'c2 is still running');
  assert.deepEqual([c3Item.startedAt, c3Item.endedAt], [4200, 5000]);
  assert.equal(a.get('s1').detail, 'index.js', 'live activity falls back to the still-running call');

  // Session isolation: s2 runs independently and mutating a snapshot does not corrupt internal state.
  now = 5500;
  ev('s2', 'turn/start', { turn: 1 });
  ev('s2', 'tool/call', { callId: 'x1', name: 'edit', arguments: JSON.stringify({ path: '/repo/client.js' }) });
  const snap2 = a.trace('s2');
  snap2.items[0].detail = 'MUTATED';
  assert.equal(a.trace('s2').items[0].detail, undefined);
  assert.equal(a.trace('s2').items[1].detail, 'client.js');

  // Bounded cap (maxSteps = 6): oldest completed entries are evicted while running c2 is kept.
  now = 6000;
  ev('s1', 'tool/call', { callId: 'c4', name: 'grep', arguments: JSON.stringify({ pattern: 'WorkingRow' }) });
  ev('s1', 'tool/result', { message: { toolCallId: 'c4' } });
  ev('s1', 'tool/call', { callId: 'c5', name: 'write', arguments: JSON.stringify({ path: '/repo/notes.md' }) });
  ev('s1', 'tool/result', { message: { toolCallId: 'c5' } });
  const capped = a.trace('s1');
  assert.equal(capped.items.length, 6);
  assert.equal(capped.truncated, true);
  assert.ok(capped.dropped >= 1);
  assert.ok(capped.items.some((x) => x.tool === 'read' && x.endedAt === undefined), 'active parallel call is never evicted before completed ones');

  // Finish c2 -> writing -> turn/end clears s1 without affecting s2.
  now = 7000;
  ev('s1', 'tool/result', { message: { toolCallId: 'c2' } });
  now = 8000;
  ev('s1', 'step/start', { turn: 1, step: 3 });
  ev('s1', 'assistant/message', { message: { content: [{ type: 'text', text: 'Done.' }] } });
  assert.equal(a.trace('s1').items.at(-1).kind, 'writing');
  ev('s1', 'turn/end', { turn: 1 });
  assert.equal(a.trace('s1'), undefined);
  assert.equal(a.get('s1'), undefined);
  assert.equal(a.trace('s2').items.at(-1).detail, 'client.js', 's2 stays intact');

  // clear() also removes trace.
  a.clear('s2');
  assert.equal(a.trace('s2'), undefined);
});
