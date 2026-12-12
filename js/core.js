// Pure logic: no DOM. Testable in Node (ES module) and the browser.
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function formatTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}
export function formatSrtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec) % 60;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}
function parseTimestamp(t) {
  const m = String(t).trim().replace(',', '.').match(/(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)/);
  if (!m) return null;
  return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
}

/** Parse SRT / VTT / plain TXT. TXT lines get synthetic 4s cues (documented in UI). */
export function parseTranscript(text, filename = '') {
  const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const cues = [];
  const blocks = clean.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (/^WEBVTT/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue;
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti >= 0) {
      const [a, b] = lines[ti].split('-->');
      const start = parseTimestamp(a), end = parseTimestamp(b);
      const body = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (start != null && end != null && body) cues.push({ start, end: Math.max(end, start + 0.1), text: body });
    }
  }
  if (cues.length) return cues.sort((a, b) => a.start - b.start);
  // Plain text fallback: one cue per non-empty line, 4 seconds each.
  return clean.split('\n').map((l) => l.trim()).filter(Boolean)
    .map((text, i) => ({ start: i * 4, end: i * 4 + 4, text }));
}

export function cuesToSrt(cues) {
  return cues.map((c, i) =>
    `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`).join('\n');
}

/** Remap cues that fall inside selected segments onto the new (cut) timeline. */
export function remapCues(cues, segments) {
  const out = [];
  let offset = 0;
  for (const seg of segments) {
    for (const cue of cues) {
      const s = Math.max(cue.start, seg.start), e = Math.min(cue.end, seg.end);
      if (e - s > 0.05) out.push({ start: offset + (s - seg.start), end: offset + (e - seg.start), text: cue.text });
    }
    offset += seg.end - seg.start;
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Tokenize Latin words + CJK unigrams/bigrams (works for zh-TW without a segmenter). */
export function tokenize(text) {
  const lower = String(text || '').toLowerCase();
  const tokens = lower.match(/[a-z0-9][a-z0-9'-]*/g) || [];
  const cjk = lower.match(/[\u3400-\u9fff]/g) || [];
  tokens.push(...cjk);
  for (let i = 0; i + 1 < cjk.length; i++) tokens.push(cjk[i] + cjk[i + 1]);
  return tokens;
}
const STOP = new Set('the a an and or of to in is it i you he she we they 的 了 是 我 你 他 她 們 在 和 就 都 而 及 與 或 一 個 這 那 有 沒 不 也 很 嗎 呢 吧 啊 嗯'.split(' '));

/**
 * Offline semantic scoring per second.
 * Signals: intent-keyword relevance, TF-IDF term salience, speech density,
 * excitement markers (! ? laughter). Returns {scores: Float32Array-ish, cueScores}.
 */
export function semanticScores(cues, intent, durationSec) {
  const n = Math.max(1, Math.ceil(durationSec || 0));
  const scores = new Array(n).fill(0);
  if (!cues.length) return { scores, cueScores: [] };
  const docs = cues.map((c) => tokenize(c.text).filter((t) => !STOP.has(t) && t.length > 0));
  const df = new Map();
  docs.forEach((d) => new Set(d).forEach((t) => df.set(t, (df.get(t) || 0) + 1)));
  const intentTokens = new Set(tokenize(intent).filter((t) => !STOP.has(t)));
  const cueScores = cues.map((cue, i) => {
    const d = docs[i];
    let salience = 0;
    for (const t of new Set(d)) salience += Math.log(1 + cues.length / (1 + df.get(t)));
    salience = d.length ? salience / Math.sqrt(d.length) : 0;
    let intentHit = 0;
    if (intentTokens.size) {
      for (const t of new Set(d)) if (intentTokens.has(t)) intentHit += t.length > 1 ? 2 : 1;
      intentHit = Math.min(1, intentHit / Math.max(2, intentTokens.size));
    }
    const density = clamp(cue.text.length / Math.max(1, cue.end - cue.start) / 12, 0, 1);
    const excitement = /[!！?？]|哈哈|笑|wow|amazing|incredible/i.test(cue.text) ? 1 : 0;
    const score = clamp(0.45 * intentHit + 0.25 * clamp(salience / 3, 0, 1) + 0.2 * density + 0.1 * excitement, 0, 1);
    return { ...cue, score, intentHit, excitement: !!excitement };
  });
  for (const c of cueScores) {
    for (let s = Math.floor(c.start); s < Math.min(n, Math.ceil(c.end)); s++)
      scores[s] = Math.max(scores[s], c.score);
  }
  return { scores, cueScores };
}

export function normalize(arr) {
  const vals = arr.filter((v) => isFinite(v));
  if (!vals.length) return arr.map(() => 0);
  const sorted = [...vals].sort((a, b) => a - b);
  const lo = sorted[Math.floor(sorted.length * 0.05)], hi = sorted[Math.floor(sorted.length * 0.95)];
  const span = hi - lo || 1;
  return arr.map((v) => clamp(((v || 0) - lo) / span, 0, 1));
}

/** Combine per-second signals (any may be empty) into highlight scores 0..1. */
export function combineScores({ visual = [], audio = [], semantic = [] } = {}, durationSec) {
  const n = Math.max(1, Math.ceil(durationSec || Math.max(visual.length, audio.length, semantic.length)));
  const parts = [];
  if (visual.length) parts.push([normalize(visual), 0.4]);
  if (audio.length) parts.push([normalize(audio), 0.3]);
  if (semantic.length && semantic.some((v) => v > 0)) parts.push([normalize(semantic), 0.3]);
  if (!parts.length) return new Array(n).fill(0.5);
  const wSum = parts.reduce((a, [, w]) => a + w, 0);
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++)
    for (const [arr, w] of parts) out[i] += (arr[Math.min(i, arr.length - 1)] || 0) * (w / wSum);
  // Light smoothing so single-second spikes don't dominate.
  return out.map((v, i) => 0.5 * v + 0.25 * (out[i - 1] ?? v) + 0.25 * (out[i + 1] ?? v));
}

/**
 * Pick top non-overlapping segments filling ~target seconds.
 * Greedy over candidate windows (mean score biased to longer windows),
 * then merge close neighbours, trim/extend to budget, chronological order.
 */
export function selectSegments(scores, { target = 60, minLen = 4, maxLen = 20, mergeGap = 2 } = {}) {
  const n = scores.length;
  if (!n || target <= 0) return [];
  minLen = clamp(Math.round(minLen), 1, Math.max(1, n));
  maxLen = clamp(Math.round(maxLen), minLen, Math.max(minLen, n));
  target = Math.min(target, n);
  const prefix = [0];
  for (let i = 0; i < n; i++) prefix.push(prefix[i] + (scores[i] || 0));
  const candidates = [];
  for (let start = 0; start < n; start++) {
    for (let len = minLen; len <= maxLen && start + len <= n; len++) {
      const mean = (prefix[start + len] - prefix[start]) / len;
      candidates.push({ start, end: start + len, score: mean, rank: mean * Math.pow(len, 0.35) });
    }
  }
  candidates.sort((a, b) => b.rank - a.rank);
  const used = new Array(n).fill(false);
  const picked = [];
  let total = 0;
  for (const c of candidates) {
    if (total >= target) break;
    let overlap = false;
    for (let i = c.start; i < c.end; i++) if (used[i]) { overlap = true; break; }
    if (overlap) continue;
    let { start, end } = c;
    if (total + (end - start) > target) {
      end = start + (target - total);
      if (end - start < Math.min(minLen, target - total) && picked.length) continue;
    }
    for (let i = start; i < end; i++) used[i] = true;
    picked.push({ start, end, score: c.score, include: true });
    total += end - start;
  }
  picked.sort((a, b) => a.start - b.start);
  // Merge neighbours separated by a tiny gap (keeps budget roughly; gap is small).
  const merged = [];
  for (const seg of picked) {
    const last = merged[merged.length - 1];
    if (last && seg.start - last.end <= mergeGap) {
      last.end = seg.end;
      last.score = Math.max(last.score, seg.score);
    } else merged.push({ ...seg });
  }
  // Extend into best neighbouring seconds if still under budget.
  let cur = merged.reduce((a, s) => a + s.end - s.start, 0);
  while (cur < target) {
    let best = null;
    merged.forEach((seg, idx) => {
      const prevEnd = idx ? merged[idx - 1].end : 0;
      const nextStart = idx + 1 < merged.length ? merged[idx + 1].start : n;
      if (seg.start - 1 >= prevEnd) {
        const sc = scores[seg.start - 1] || 0;
        if (!best || sc > best.sc) best = { seg, dir: -1, sc };
      }
      if (seg.end + 1 <= nextStart && seg.end < n) {
        const sc = scores[seg.end] || 0;
        if (!best || sc > best.sc) best = { seg, dir: 1, sc };
      }
    });
    if (!best) break;
    if (best.dir < 0) best.seg.start--; else best.seg.end++;
    cur++;
  }
  return merged;
}

export function segmentReason(seg, cueScores = [], signals = {}) {
  const reasons = [];
  const cues = cueScores.filter((c) => c.end > seg.start && c.start < seg.end);
  if (cues.some((c) => c.intentHit > 0)) reasons.push('命中需求關鍵詞');
  if (cues.some((c) => c.excitement)) reasons.push('情緒/笑聲標記');
  if (cues.length >= 2) reasons.push('對話密集');
  const avg = (arr) => {
    if (!arr?.length) return 0;
    let s = 0, c = 0;
    for (let i = Math.floor(seg.start); i < Math.min(arr.length, seg.end); i++) { s += arr[i] || 0; c++; }
    return c ? s / c : 0;
  };
  if (avg(signals.visual) > 0.55) reasons.push('畫面變化/動作強');
  if (avg(signals.audio) > 0.55) reasons.push('音量能量高');
  if (!reasons.length) reasons.push('綜合亮點分數高');
  return reasons.join('、');
}

export function generateScript({ title = 'Caption／片段表', intent = '', target = 60, segments = [], cues = [], cueScores = [], signals = {}, mode = 'general' }) {
  const total = segments.reduce((a, s) => a + s.end - s.start, 0);
  const lines = [
    `# ${title}`, '',
    `- 目標長度：${target} 秒（實際 ${total.toFixed(1)} 秒，${segments.length} 段）`,
    intent ? `- 使用者需求：${intent}` : '- 使用者需求：（未填）',
    '- 產生方式：本地啟發式分析（畫面變化＋音訊能量＋字幕語意），非雲端 AI。', '',
  ];
  let offset = 0;
  segments.forEach((seg, i) => {
    lines.push(`## 片段 ${i + 1}｜原片 ${formatTime(seg.start)}–${formatTime(seg.end)} → 新片 ${formatTime(offset)}–${formatTime(offset + seg.end - seg.start)}`);
    lines.push(`- 分數：${(seg.score ?? 0).toFixed(2)}｜理由：${mode === 'sports' ? '偵測為來回進行中（持續動作＋音訊），避開低活動死時間' : mode === 'dance' ? '姿態追蹤：動作能量＋肢體幅度＋音訊節拍，鏡頭鎖定跟隨舞者' : segmentReason(seg, cueScores, signals)}`);
    if (mode === 'sports') lines.push(`- Caption 建議：${describeSportsSegment(seg, signals.audioNorm || [])}`);
    if (mode === 'dance' && seg.caption) lines.push(`- Caption 建議：${seg.caption}`);
    const segCues = cues.filter((c) => c.end > seg.start && c.start < seg.end);
    if (segCues.length) {
      lines.push('- Caption（字幕）：');
      segCues.forEach((c) => lines.push(`  - [${formatTime(c.start)}] ${c.text}`));
    } else lines.push('- Caption（字幕）：（無）');
    lines.push('');
    offset += seg.end - seg.start;
  });
  return lines.join('\n');
}

/** Count audio transient peaks (local maxima above threshold) in [start,end). */
export function countAudioPeaks(audioNorm = [], start = 0, end = audioNorm.length, threshold = 0.55) {
  let count = 0;
  for (let i = Math.max(1, Math.floor(start)); i < Math.min(audioNorm.length - 1, Math.ceil(end)); i++) {
    if (audioNorm[i] > threshold && audioNorm[i] >= audioNorm[i - 1] && audioNorm[i] > audioNorm[i + 1]) count++;
  }
  return count;
}

/**
 * Sports fixed-camera heuristic (no ball/pose tracking):
 * activity = sustained motion + audio energy. Rally-like intervals are runs
 * above an adaptive threshold, bridging short dips, dropping short bursts,
 * with lead-in/out padding. Long low-activity dead time scores near zero.
 */
export function sportsActivity(visual = [], audio = [], durationSec) {
  const n = Math.max(1, Math.ceil(durationSec || Math.max(visual.length, audio.length)));
  const v = visual.length ? normalize(visual) : new Array(n).fill(0);
  const a = audio.length ? normalize(audio) : new Array(n).fill(0);
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const vv = v[Math.min(i, v.length - 1)] || 0, aa = a[Math.min(i, a.length - 1)] || 0;
    // Reward both signals together (rally = motion AND ball-hit audio);
    // penalize dead time where both are low.
    out[i] = clamp(0.55 * vv + 0.45 * aa + 0.25 * Math.min(vv, aa) - (vv < 0.2 && aa < 0.2 ? 0.25 : 0), 0, 1);
  }
  // Sustain: smooth over ~3s so a rally reads as one interval, not spikes.
  return out.map((_, i) => {
    let s = 0, c = 0;
    for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < n) { s += out[k]; c++; }
    return s / c;
  });
}

export function detectRallies(activity = [], audioNorm = [], { threshold = null, minDur = 4, maxGap = 3, pad = 1 } = {}) {
  const n = activity.length;
  if (!n) return [];
  if (threshold == null) {
    const sorted = [...activity].sort((a, b) => a - b);
    threshold = clamp(sorted[Math.floor(n * 0.6)] ?? 0.35, 0.38, 0.6);
  }
  const runs = [];
  let start = null, gap = 0, lastAbove = -1, aboveCount = 0;
  for (let i = 0; i < n; i++) {
    if (activity[i] >= threshold) {
      if (start == null) { start = i; aboveCount = 0; }
      lastAbove = i; gap = 0; aboveCount++;
    } else if (start != null) {
      gap++;
      if (gap > maxGap) { runs.push([start, lastAbove + 1, aboveCount]); start = null; gap = 0; }
    }
  }
  if (start != null) runs.push([start, lastAbove + 1, aboveCount]);
  // Require enough genuinely-above-threshold seconds (smoothing alone must
  // not turn a 2s noise burst into a rally).
  return runs
    .filter(([s, e, above]) => e - s >= minDur && above >= minDur)
    .map(([s, e]) => {
      const ps = Math.max(0, s - pad), pe = Math.min(n, e + pad);
      let sum = 0, peak = 0;
      for (let i = s; i < e; i++) { sum += activity[i]; peak = Math.max(peak, activity[i]); }
      const mean = sum / Math.max(1, e - s);
      const peaks = countAudioPeaks(audioNorm, s, e);
      return {
        start: ps, end: pe, rawStart: s, rawEnd: e, include: true,
        score: clamp(0.6 * mean + 0.4 * peak, 0, 1),
        intensity: mean, peak, audioPeaks: peaks, rallyLen: e - s,
      };
    });
}

/** Fill the budget with whole rallies ranked by intensity, duration and audio peaks. */
export function selectRallySegments(activity = [], audioNorm = [], { target = 60, minDur = 4, maxGap = 3, pad = 1, maxLen = 30 } = {}) {
  const rallies = detectRallies(activity, audioNorm, { minDur, maxGap, pad });
  if (!rallies.length) return { segments: [], rallies: [] };
  const ranked = [...rallies].sort((a, b) =>
    (b.score * Math.pow(Math.min(b.end - b.start, maxLen), 0.4) + 0.02 * b.audioPeaks) -
    (a.score * Math.pow(Math.min(a.end - a.start, maxLen), 0.4) + 0.02 * a.audioPeaks));
  const picked = [];
  let total = 0;
  for (const r of ranked) {
    if (total >= target) break;
    let seg = { ...r };
    const len = seg.end - seg.start;
    if (len > maxLen) { // keep the most intense maxLen window inside the rally
      let bestS = seg.start, bestSum = -1;
      for (let s = seg.start; s + maxLen <= seg.end; s++) {
        let sum = 0; for (let i = s; i < s + maxLen; i++) sum += activity[i] || 0;
        if (sum > bestSum) { bestSum = sum; bestS = s; }
      }
      seg = { ...seg, start: bestS, end: bestS + maxLen };
    }
    const segLen = seg.end - seg.start;
    if (total + segLen > target) {
      const remain = target - total;
      if (remain >= Math.max(4, minDur)) seg = { ...seg, end: seg.start + remain };
      else continue;
    }
    picked.push(seg);
    total += seg.end - seg.start;
  }
  picked.sort((a, b) => a.start - b.start);
  return { segments: picked, rallies };
}

export function describeSportsSegment(seg, audioNorm = []) {
  const len = Math.round(seg.rallyLen ?? (seg.end - seg.start));
  const intensity = seg.intensity ?? seg.score ?? 0;
  const level = intensity > 0.65 ? '高強度' : intensity > 0.4 ? '中強度' : '低強度';
  const peaks = seg.audioPeaks ?? countAudioPeaks(audioNorm, seg.start, seg.end);
  return `約 ${len} 秒來回（rally），${level}（強度 ${intensity.toFixed(2)}），音訊峰值 ${peaks} 次（疑似擊球/反應聲）`;
}

/** Haversine distance in metres between {lat,lon} points (null-safe). */
export function haversineM(a, b) {
  if (!a || !b) return null;
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Travel mode: group clips into stops by time gap and (when GPS exists)
 * distance from the previous clip. clips: [{name,time(ms),duration,gps}]
 */
export function groupStops(clips = [], { gapMinutes = 45, distanceM = 500 } = {}) {
  const sorted = [...clips].sort((a, b) => (a.time || 0) - (b.time || 0));
  const stops = [];
  for (const clip of sorted) {
    const last = stops[stops.length - 1];
    const prev = last?.clips[last.clips.length - 1];
    const gapMin = prev ? ((clip.time || 0) - ((prev.time || 0) + (prev.duration || 0) * 1000)) / 60000 : Infinity;
    const dist = prev ? haversineM(prev.gps, clip.gps) : null;
    if (!last || gapMin > gapMinutes || (dist != null && dist > distanceM)) {
      stops.push({ clips: [clip], startTime: clip.time || 0, gps: clip.gps || null, name: '' });
    } else {
      last.clips.push(clip);
      if (!last.gps && clip.gps) last.gps = clip.gps;
    }
  }
  return stops;
}

/** Split a total target duration across stops (equal, or weighted by footage length). */
export function allocateDurations(stops = [], total = 60, mode = 'equal') {
  if (!stops.length) return [];
  if (mode === 'weighted') {
    const weights = stops.map((s) => Math.max(1, s.clips.reduce((a, c) => a + (c.duration || 0), 0)));
    const sum = weights.reduce((a, w) => a + w, 0);
    return weights.map((w) => (total * w) / sum);
  }
  return stops.map(() => total / stops.length);
}
