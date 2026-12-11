import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runHarness, sanitizeSegments, parseJsonPlan } from '../js/harness.js';

const context = {
  duration: 600, target: 30, intent: '只要精彩來回', analyzerId: 'sports',
  candidates: [
    { start: 10, end: 25, score: 0.9, caption: '來回一' },
    { start: 100, end: 118, score: 0.8, caption: '來回二' },
    { start: 300, end: 320, score: 0.7, caption: '來回三' },
  ],
  rallies: [{ start: 10, end: 25 }],
  transcriptCues: [{ start: 12, end: 14, text: '好球！' }],
  transcriptExcerpt: '[00:12] 好球！',
  scoreSummary: [0.1, 0.9, 0.2],
  currentReframe: { mode: 'flat-crop', zoom: 1.2 },
  aspect: '9:16',
};

const okJson = (message) => async () => ({
  ok: true, status: 200,
  json: async () => ({ choices: [{ message }] }),
  text: async () => '',
});
const toolMsg = (calls) => ({
  role: 'assistant', content: null,
  tool_calls: calls.map(([name, args], i) => ({
    id: `call-${i}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  })),
});

test('tool-calling flow: set_segments -> set_caption -> finish', async () => {
  const replies = [
    toolMsg([['list_candidates', {}]]),
    toolMsg([['set_segments', { segments: [
      { start: 100, end: 118, caption: '第二段', reason: '高分' },
      { start: 10, end: 22, caption: '第一段', reason: 'rally' },
    ] }]]),
    toolMsg([['set_caption', { index: 0, caption: '開場好球' }],
             ['set_reframe', { mode: 'flat-crop', zoom: 1.5, aspect: '9:16' }]]),
    toolMsg([['finish', { summary: '兩段精華共 30 秒。' }]]),
  ];
  const seenBodies = [];
  const fetchFn = async (url, opts) => {
    seenBodies.push(JSON.parse(opts.body));
    assert.equal(opts.headers.Authorization, 'Bearer test-key');
    return okJson(replies.shift())();
  };
  const events = [];
  const { plan, log, steps } = await runHarness({
    endpoint: 'https://example.invalid/v1/chat/completions', model: 'm',
    key: 'test-key', fetchFn, context, onEvent: (e) => events.push(e),
  });
  assert.equal(steps, 4);
  assert.equal(plan.finished, true);
  assert.deepEqual(plan.segments.map((s) => [s.start, s.end]), [[10, 22], [100, 118]]);
  assert.equal(plan.segments[0].caption, '開場好球');
  assert.equal(plan.totalDuration, 30);
  assert.equal(plan.reframe.zoom, 1.5);
  assert.match(plan.summary, /兩段精華/);
  assert.ok(seenBodies[0].tools.some((t) => t.function.name === 'finish'));
  // tool results are fed back to the model
  assert.ok(seenBodies[1].messages.some((m) => m.role === 'tool'));
  assert.ok(events.some((e) => e.tool === 'set_segments'));
  assert.ok(!log.join('\n').includes('test-key'));
});

test('JSON-text fallback when model replies plain text', async () => {
  const fetchFn = okJson({ role: 'assistant', content:
    '好的，規劃如下：\n```json\n{"segments":[{"start":10,"end":25,"caption":"精彩來回","reason":"最高分"}],' +
    '"aspect":"16:9","target":30,"summary":"一段精華"}\n```' });
  const { plan } = await runHarness({
    endpoint: 'http://localhost:11434/v1/chat/completions', model: 'local',
    fetchFn, context,
  });
  assert.equal(plan.finished, true);
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.segments[0].caption, '精彩來回');
  assert.equal(plan.aspect, '16:9');
});

test('tools rejected by API -> retry without tools, JSON plan', async () => {
  let calls = 0;
  const fetchFn = async (url, opts) => {
    calls++;
    const body = JSON.parse(opts.body);
    if (body.tools) return { ok: false, status: 400,
      json: async () => ({}), text: async () => 'tools not supported' };
    return okJson({ role: 'assistant',
      content: '{"segments":[{"start":100,"end":118,"caption":"來回二"}],"summary":"ok"}' })();
  };
  const { plan, log } = await runHarness({
    endpoint: 'http://localhost:1234/v1/chat/completions', model: 'local',
    fetchFn, context,
  });
  assert.equal(calls, 2);
  assert.equal(plan.segments[0].start, 100);
  assert.ok(log.some((l) => l.includes('JSON 規劃模式')));
});

test('validation: clamp, merge overlaps, drop tiny, duration warning', async () => {
  assert.deepEqual(
    sanitizeSegments([
      { start: -5, end: 10 }, { start: 8, end: 20 }, // overlap -> merge 0-20
      { start: 30, end: 30.2 },                      // <0.5s -> drop
      { start: 590, end: 9999 },                     // clamp to duration
      { start: 'x', end: 5 },                        // invalid -> drop
    ], 600).map((s) => [s.start, s.end]),
    [[0, 20], [590, 600]]);

  const replies = [
    toolMsg([['set_segments', { segments: [{ start: 0, end: 100, caption: '太長' }] }]]),
    toolMsg([['finish', { summary: 'done' }]]),
  ];
  const bodies = [];
  const fetchFn = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return okJson(replies.shift())();
  };
  const { plan } = await runHarness({
    endpoint: 'https://example.invalid', model: 'm', fetchFn, context, // target 30
  });
  assert.equal(plan.totalDuration, 100);
  const toolResult = JSON.parse(
    bodies[1].messages.find((m) => m.role === 'tool').content);
  assert.match(toolResult.warning, /超過目標/);
});

test('maxSteps stop returns draft instead of looping forever', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return okJson(toolMsg([['list_candidates', {}]]))();
  };
  const { plan, steps, log } = await runHarness({
    endpoint: 'https://example.invalid', model: 'm', fetchFn, context, maxSteps: 3,
  });
  assert.equal(calls, 3);
  assert.equal(steps, 3);
  assert.equal(plan.finished, false);
  assert.equal(plan.truncated, true);
  assert.ok(plan.segments.length > 0); // draft seeded from candidates
  assert.ok(log.some((l) => l.includes('最大步驟')));
  // hard cap 16 even if caller asks for more
  calls = 0;
  await runHarness({ endpoint: 'https://example.invalid', model: 'm',
    fetchFn, context, maxSteps: 99 });
  assert.equal(calls, 16);
});

test('get_transcript + unknown tool + bad caption index are handled', async () => {
  const replies = [
    toolMsg([['get_transcript', { start: 0, end: 60 }],
             ['nope_tool', {}],
             ['set_caption', { index: 99, caption: 'x' }]]),
    toolMsg([['finish', { summary: 'ok' }]]),
  ];
  const bodies = [];
  const fetchFn = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return okJson(replies.shift())();
  };
  const { plan } = await runHarness({
    endpoint: 'https://example.invalid', model: 'm', fetchFn, context,
  });
  assert.equal(plan.finished, true);
  const results = bodies[1].messages.filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content));
  assert.equal(results[0].cues[0].text, '好球！');
  assert.match(results[1].error, /未知工具/);
  assert.equal(results[2].ok, false);
});

test('non-JSON plain text after nudge throws clear error', async () => {
  const fetchFn = okJson({ role: 'assistant', content: '我覺得第二段不錯。' });
  await assert.rejects(
    runHarness({ endpoint: 'https://example.invalid', model: 'm', fetchFn, context }),
    /既未呼叫工具/);
  assert.equal(parseJsonPlan('沒有 JSON'), null);
});
