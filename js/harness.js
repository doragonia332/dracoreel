// Optional LLM harness: the LLM is the planner, local tools are the hands.
//
// runHarness() runs an OpenAI-style tool-calling loop against a DRAFT plan.
// It never touches app/editor state: the caller shows the returned plan and
// only applies it if the user confirms. Framework-free and node-testable via
// an injectable fetchFn. The API key is only put in the Authorization header
// and is never logged.
//
// Fallback: if the endpoint/model rejects tools, or replies with plain text
// containing a JSON plan, that JSON is parsed into the same draft shape.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, fallback = NaN) => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
};
const round1 = (v) => Math.round(v * 10) / 10;

export const REFRAME_MODES = ['flat-crop', 'equirect-360', 'ultrawide-pan'];
export const ASPECTS = ['9:16', '16:9', '1:1', '4:5'];
const REFRAME_RANGES = {
  zoom: [1, 4], panX: [-1, 1], panY: [-1, 1],
  yawDeg: [-180, 180], pitchDeg: [-85, 85], fovDeg: [30, 120],
};

// Validate/clamp/merge a segment list. Times are forced into [0, duration],
// segments shorter than 0.5s are dropped, overlaps merged, result sorted.
export function sanitizeSegments(input, duration) {
  const dur = num(duration, 0);
  if (!Array.isArray(input) || dur <= 0) return [];
  const segs = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    let start = clamp(num(raw.start, NaN), 0, dur);
    let end = clamp(num(raw.end, NaN), 0, dur);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end < start) [start, end] = [end, start];
    if (end - start < 0.5) continue;
    segs.push({
      start: round1(start), end: round1(end),
      caption: typeof raw.caption === 'string' ? raw.caption.slice(0, 200) : '',
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : '',
      ...(Number.isFinite(num(raw.score)) ? { score: num(raw.score) } : {}),
    });
  }
  segs.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const seg of segs) {
    const last = merged[merged.length - 1];
    if (last && seg.start <= last.end) {
      last.end = Math.max(last.end, seg.end);
      if (!last.caption && seg.caption) last.caption = seg.caption;
      if (seg.reason && !last.reason.includes(seg.reason))
        last.reason = [last.reason, seg.reason].filter(Boolean).join('；').slice(0, 300);
      if (seg.score != null) last.score = Math.max(last.score ?? 0, seg.score);
    } else merged.push({ ...seg });
  }
  return merged.filter((s) => s.end - s.start >= 0.5);
}

export function sanitizeReframe(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  if (REFRAME_MODES.includes(input.mode)) out.mode = input.mode;
  for (const [key, [lo, hi]] of Object.entries(REFRAME_RANGES)) {
    const v = num(input[key]);
    if (Number.isFinite(v)) out[key] = round1(clamp(v, lo, hi));
  }
  return out;
}

const totalOf = (segs) => round1(segs.reduce((a, s) => a + s.end - s.start, 0));

function makeDraft(context) {
  return {
    segments: sanitizeSegments(context.candidates || [], context.duration),
    reframe: sanitizeReframe(context.currentReframe || {}, {}),
    aspect: ASPECTS.includes(context.aspect) ? context.aspect : '9:16',
    target: clamp(num(context.target, 60), 5, 1800),
    summary: '',
  };
}

function applyJsonPlan(draft, parsed, context) {
  if (!parsed || typeof parsed !== 'object') return false;
  let touched = false;
  if (Array.isArray(parsed.segments)) {
    draft.segments = sanitizeSegments(parsed.segments, context.duration);
    touched = true;
  }
  if (parsed.reframe && typeof parsed.reframe === 'object') {
    draft.reframe = sanitizeReframe(parsed.reframe, draft.reframe);
    if (ASPECTS.includes(parsed.reframe.aspect)) draft.aspect = parsed.reframe.aspect;
    touched = true;
  }
  if (ASPECTS.includes(parsed.aspect)) { draft.aspect = parsed.aspect; touched = true; }
  if (Number.isFinite(num(parsed.target))) {
    draft.target = clamp(num(parsed.target), 5, 1800); touched = true;
  }
  if (typeof parsed.summary === 'string') { draft.summary = parsed.summary.slice(0, 1000); touched = true; }
  return touched;
}

export function parseJsonPlan(text) {
  if (typeof text !== 'string') return null;
  const candidates = [text, ...(text.match(/\{[\s\S]*\}/g) || [])];
  // Also try fenced blocks explicitly.
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.unshift(m[1]);
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c.trim());
      if (parsed && typeof parsed === 'object' &&
          (Array.isArray(parsed.segments) || parsed.reframe || parsed.summary))
        return parsed;
    } catch { /* keep trying */ }
  }
  return null;
}

const TOOLS = [
  { type: 'function', function: { name: 'list_candidates',
    description: '列出本地分析得到的候選片段（index/start/end/score/caption）',
    parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_transcript',
    description: '取得某時間範圍內的字幕稿 cues',
    parameters: { type: 'object', properties: {
      start: { type: 'number' }, end: { type: 'number' } }, required: ['start', 'end'] } } },
  { type: 'function', function: { name: 'set_segments',
    description: '設定草稿片段清單（取代現有草稿）。時間單位秒，依時間順序。',
    parameters: { type: 'object', properties: { segments: { type: 'array', items: {
      type: 'object', properties: {
        start: { type: 'number' }, end: { type: 'number' },
        caption: { type: 'string' }, reason: { type: 'string' } },
      required: ['start', 'end'] } } }, required: ['segments'] } } },
  { type: 'function', function: { name: 'set_caption',
    description: '設定草稿中第 index 段（0 起）的 caption',
    parameters: { type: 'object', properties: {
      index: { type: 'integer' }, caption: { type: 'string' } }, required: ['index', 'caption'] } } },
  { type: 'function', function: { name: 'set_reframe',
    description: '設定重新構圖參數與輸出比例',
    parameters: { type: 'object', properties: {
      mode: { type: 'string', enum: REFRAME_MODES },
      zoom: { type: 'number' }, panX: { type: 'number' }, panY: { type: 'number' },
      yawDeg: { type: 'number' }, pitchDeg: { type: 'number' }, fovDeg: { type: 'number' },
      aspect: { type: 'string', enum: ASPECTS } } } } },
  { type: 'function', function: { name: 'set_target',
    description: '設定目標總長度（秒）',
    parameters: { type: 'object', properties: {
      seconds: { type: 'number' } }, required: ['seconds'] } } },
  { type: 'function', function: { name: 'finish',
    description: '規劃完成，附上繁體中文摘要，結束迴圈',
    parameters: { type: 'object', properties: {
      summary: { type: 'string' } }, required: ['summary'] } } },
];

function systemPrompt(hasImages) {
  return [
    '你是影片剪輯 harness（規劃者）：本地工具是你的手，你透過工具呼叫來規劃剪輯，',
    '不要直接輸出最終答案文字。流程建議：先 list_candidates（需要時 get_transcript），',
    '再 set_segments 選段、set_caption 寫字幕、必要時 set_reframe / set_target，',
    '最後呼叫 finish 附繁體中文摘要。',
    '規則：',
    '- 遵守目標總長度（target 秒），總長不要超過 target 的 1.2 倍；寧可少而精。',
    '- 只能根據提供的候選片段、分數摘要與字幕稿判斷；不要捏造資料裡沒有的事件、人物或對話。',
    '- 片段時間必須在影片長度內、依時間順序、不要重疊。',
    '- 每段 caption 用繁體中文、一句話、適合燒入字幕；reason 簡述選入理由。',
    hasImages
      ? '- 附上的圖片是候選片段中點的抽樣畫面，順序與 candidates 相同（最多 8 張）；只能描述畫面中看得到的內容。'
      : '- 你看不到影片畫面本身，只能用 metadata 與字幕稿判斷，不確定就保守選高分片段。',
    '- 若工具不可用，改為只回一個 JSON 物件：{"segments":[{"start":0,"end":10,"caption":"...","reason":"..."}],"reframe":{},"aspect":"9:16","target":60,"summary":"..."}，不要加其他文字。',
  ].join('\n');
}

function contextPayload(context) {
  return {
    duration: round1(num(context.duration, 0)),
    target: clamp(num(context.target, 60), 5, 1800),
    intent: typeof context.intent === 'string' ? context.intent.slice(0, 1000) : '',
    analyzerId: context.analyzerId || 'general',
    candidates: (context.candidates || []).map((c, i) => ({
      index: i, start: round1(num(c.start, 0)), end: round1(num(c.end, 0)),
      score: Number.isFinite(num(c.score)) ? Math.round(num(c.score) * 100) / 100 : null,
      caption: typeof c.caption === 'string' ? c.caption.slice(0, 200) : '',
    })),
    rallies: Array.isArray(context.rallies)
      ? context.rallies.slice(0, 50).map((r) => ({
          start: round1(num(r.start, 0)), end: round1(num(r.end, 0)) }))
      : [],
    scoreSummary: Array.isArray(context.scoreSummary)
      ? context.scoreSummary.slice(0, 200).map((v) => Math.round(num(v, 0) * 100) / 100)
      : [],
    transcriptExcerpt: typeof context.transcriptExcerpt === 'string'
      ? context.transcriptExcerpt.slice(0, 4000) : '',
    currentReframe: context.currentReframe || {},
    aspect: context.aspect || '9:16',
  };
}

export async function runHarness({
  endpoint, model, key = '', fetchFn, context = {},
  maxSteps = 8, onEvent = () => {},
} = {}) {
  if (!endpoint || !model) throw new Error('請先設定 LLM endpoint 與 model');
  const doFetch = fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
  if (!doFetch) throw new Error('此環境沒有 fetch，無法呼叫 LLM API');
  const stepCap = clamp(Math.round(num(maxSteps, 8)) || 8, 1, 16);
  const images = (Array.isArray(context.images) ? context.images : [])
    .filter((u) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 8);
  const draft = makeDraft(context);
  const log = [];
  const emit = (type, message, extra = {}) => {
    const line = String(message);
    log.push(line);
    try { onEvent({ type, message: line, ...extra }); } catch { /* UI log must not break loop */ }
  };

  const payload = contextPayload(context);
  const userText =
    `剪輯需求 prompt：${payload.intent || '（未填：依目標長度與分析器預設選最精彩片段）'}\n` +
    `影片與候選資料（JSON）：\n${JSON.stringify(payload)}`;
  const messages = [
    { role: 'system', content: systemPrompt(images.length > 0) },
    images.length
      ? { role: 'user', content: [
          { type: 'text', text: userText },
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ] }
      : { role: 'user', content: userText },
  ];

  const executeTool = (name, args) => {
    switch (name) {
      case 'list_candidates':
        return { candidates: payload.candidates, duration: payload.duration, target: draft.target };
      case 'get_transcript': {
        const start = clamp(num(args.start, 0), 0, num(context.duration, 0));
        const end = clamp(num(args.end, start), start, num(context.duration, 0));
        const cues = (Array.isArray(context.transcriptCues) ? context.transcriptCues : [])
          .filter((c) => num(c.end, 0) > start && num(c.start, 0) < end)
          .slice(0, 50)
          .map((c) => ({ start: round1(num(c.start, 0)), end: round1(num(c.end, 0)),
            text: String(c.text || '').slice(0, 300) }));
        return { cues, note: cues.length ? '' : '此範圍沒有字幕稿（或未匯入字幕）。' };
      }
      case 'set_segments': {
        draft.segments = sanitizeSegments(args.segments, context.duration);
        const total = totalOf(draft.segments);
        const warning = total > draft.target * 1.2
          ? `總長 ${total}s 超過目標 ${draft.target}s 的 1.2 倍，請刪減或縮短片段。` : '';
        return { ok: true, count: draft.segments.length, totalDuration: total,
          target: draft.target, warning, segments: draft.segments };
      }
      case 'set_caption': {
        const i = Math.round(num(args.index, -1));
        if (i < 0 || i >= draft.segments.length)
          return { ok: false, error: `index ${args.index} 超出範圍（目前 ${draft.segments.length} 段）` };
        draft.segments[i].caption = String(args.caption || '').slice(0, 200);
        return { ok: true, index: i, caption: draft.segments[i].caption };
      }
      case 'set_reframe': {
        draft.reframe = sanitizeReframe(args, draft.reframe);
        if (ASPECTS.includes(args.aspect)) draft.aspect = args.aspect;
        return { ok: true, reframe: draft.reframe, aspect: draft.aspect };
      }
      case 'set_target': {
        draft.target = clamp(num(args.seconds, draft.target), 5, 1800);
        return { ok: true, target: draft.target, totalDuration: totalOf(draft.segments) };
      }
      case 'finish': {
        draft.summary = String(args.summary || '').slice(0, 1000);
        return { ok: true, finished: true, totalDuration: totalOf(draft.segments) };
      }
      default:
        return { ok: false, error: `未知工具：${name}` };
    }
  };

  let useTools = true;
  let nudged = false;
  let finished = false;
  let steps = 0;

  while (steps < stepCap && !finished) {
    steps++;
    let data;
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({
          model, temperature: 0.4, messages,
          ...(useTools ? { tools: TOOLS, tool_choice: 'auto' } : {}),
        }),
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
        const err = new Error(`API 回應 ${res.status}${detail ? `：${detail}` : ''}`);
        err.status = res.status;
        throw err;
      }
      data = await res.json();
    } catch (e) {
      // Tool-calling unsupported (common on local servers): retry once as
      // plain JSON-plan chat before giving up.
      if (useTools) {
        useTools = false;
        emit('fallback', `工具呼叫失敗（${e.message}），改用 JSON 規劃模式重試…`, { step: steps });
        messages.push({ role: 'user',
          content: '工具呼叫不可用。請只回一個 JSON 物件規劃，不要其他文字：{"segments":[{"start":0,"end":10,"caption":"...","reason":"..."}],"reframe":{},"aspect":"9:16","target":60,"summary":"..."}' });
        continue;
      }
      throw new Error(`LLM Harness 失敗，保留離線結果：${e.message}`);
    }

    const message = data?.choices?.[0]?.message;
    if (!message) throw new Error('LLM Harness 失敗：API 回應格式不符（需要 OpenAI 相容 chat completions）');
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

    if (toolCalls.length) {
      messages.push({ role: 'assistant', content: message.content || null, tool_calls: toolCalls });
      for (const call of toolCalls) {
        const name = call?.function?.name || '(unknown)';
        let args = {};
        try {
          args = typeof call?.function?.arguments === 'string'
            ? JSON.parse(call.function.arguments || '{}')
            : (call?.function?.arguments || {});
        } catch { args = {}; }
        const result = executeTool(name, args);
        const shortArgs = JSON.stringify(args).slice(0, 160);
        const summary = result.warning || result.error ||
          (name === 'set_segments' ? `${result.count} 段、合計 ${result.totalDuration}s` : 'ok');
        emit('tool', `步驟 ${steps}：${name}(${shortArgs}) → ${summary}`,
          { step: steps, tool: name, args, result });
        messages.push({ role: 'tool', tool_call_id: call.id || `call-${steps}-${name}`,
          name, content: JSON.stringify(result) });
        if (name === 'finish' && result.finished) finished = true;
      }
      continue;
    }

    const text = typeof message.content === 'string' ? message.content : '';
    const parsed = parseJsonPlan(text);
    if (parsed && applyJsonPlan(draft, parsed, context)) {
      emit('json', `步驟 ${steps}：收到 JSON 規劃（${draft.segments.length} 段、合計 ${totalOf(draft.segments)}s）`,
        { step: steps });
      finished = true;
      break;
    }
    if (!nudged && steps < stepCap) {
      nudged = true;
      emit('nudge', `步驟 ${steps}：模型未呼叫工具也未回 JSON，請它改用工具／JSON…`, { step: steps });
      messages.push({ role: 'assistant', content: text.slice(0, 1000) });
      messages.push({ role: 'user',
        content: '請改用工具呼叫規劃（最後呼叫 finish），或只回 JSON 物件：{"segments":[...],"summary":"..."}，不要其他文字。' });
      continue;
    }
    throw new Error('LLM Harness 失敗：模型既未呼叫工具，也未回傳可解析的 JSON 規劃；保留離線結果。');
  }

  const plan = {
    ...draft,
    totalDuration: totalOf(draft.segments),
    finished,
    truncated: !finished,
  };
  if (!finished)
    emit('max-steps', `已達最大步驟 ${stepCap}，回傳目前草稿（${plan.segments.length} 段、合計 ${plan.totalDuration}s），套用前請檢查。`,
      { step: steps });
  return { plan, log, steps };
}
