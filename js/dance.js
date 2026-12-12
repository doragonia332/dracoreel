// Pure dance person-lock logic: no DOM, no MediaPipe. Testable in Node.
//
// Input samples come from a pose detector (see js/pose.js):
//   [{ t, poses: [landmarks, ...] }]  landmarks = 33 MediaPipe points {x,y,visibility?}
// Output: per-second dance scores, selected segments (via core.selectSegments)
// and smoothed follow keyframes {t, cx, cy, scale, bboxW, bboxH} that the
// preview/export render path turns into pan/zoom (or yaw/pitch) per frame.
import { clamp, normalize, selectSegments } from './core.js';

// MediaPipe Pose landmark indices.
export const LM = {
  nose: 0, lShoulder: 11, rShoulder: 12, lElbow: 13, rElbow: 14,
  lWrist: 15, rWrist: 16, lHip: 23, rHip: 24, lKnee: 25, rKnee: 26,
  lAnkle: 27, rAnkle: 28,
};
// Motion weights: extremities (wrists/ankles/head) carry dance energy.
const MOTION_WEIGHTS = new Map([
  [LM.nose, 2], [LM.lWrist, 3], [LM.rWrist, 3], [LM.lAnkle, 3], [LM.rAnkle, 3],
  [LM.lElbow, 1.5], [LM.rElbow, 1.5], [LM.lKnee, 1.5], [LM.rKnee, 1.5],
  [LM.lShoulder, 1], [LM.rShoulder, 1], [LM.lHip, 1], [LM.rHip, 1],
]);

const visible = (p) => p && isFinite(p.x) && isFinite(p.y) && (p.visibility == null || p.visibility >= 0.3);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Center / bbox / limb-spread for one pose, or null if too few landmarks. */
export function poseMetrics(landmarks = []) {
  const pts = landmarks.filter(visible);
  if (pts.length < 8) return null;
  const hip = visible(landmarks[LM.lHip]) && visible(landmarks[LM.rHip])
    ? mid(landmarks[LM.lHip], landmarks[LM.rHip]) : null;
  const shoulder = visible(landmarks[LM.lShoulder]) && visible(landmarks[LM.rShoulder])
    ? mid(landmarks[LM.lShoulder], landmarks[LM.rShoulder]) : null;
  let cx, cy;
  if (hip && shoulder) { cx = (hip.x + shoulder.x) / 2; cy = (hip.y + shoulder.y) / 2; }
  else if (hip || shoulder) { ({ x: cx, y: cy } = hip || shoulder); }
  else {
    cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
    cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  }
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  // Blend torso center with bbox center so follow framing keeps head/feet in.
  cx = (cx + (minX + maxX) / 2) / 2;
  cy = (cy + (minY + maxY) / 2) / 2;
  // Limb spread: mean distance of extremities from center (pose extent).
  const limbs = [LM.nose, LM.lWrist, LM.rWrist, LM.lAnkle, LM.rAnkle]
    .map((i) => landmarks[i]).filter(visible);
  const extent = limbs.length
    ? limbs.reduce((a, p) => a + Math.hypot(p.x - cx, p.y - cy), 0) / limbs.length : 0;
  return {
    cx: clamp(cx, 0, 1), cy: clamp(cy, 0, 1),
    bboxW: clamp(maxX - minX, 0.01, 1), bboxH: clamp(maxY - minY, 0.01, 1),
    minX, maxX, minY, maxY, extent, landmarks,
  };
}

/** Weighted mean landmark velocity (normalized units / second) + vertical bounce. */
export function motionBetween(prevLandmarks = [], landmarks = [], dt = 0.25) {
  if (!prevLandmarks.length || !landmarks.length || dt <= 0) return { motion: 0, bounce: 0 };
  let sum = 0, wSum = 0;
  for (const [i, w] of MOTION_WEIGHTS) {
    const a = prevLandmarks[i], b = landmarks[i];
    if (!visible(a) || !visible(b)) continue;
    sum += w * Math.hypot(b.x - a.x, b.y - a.y) / dt;
    wSum += w;
  }
  const hipA = visible(prevLandmarks[LM.lHip]) && visible(prevLandmarks[LM.rHip])
    ? mid(prevLandmarks[LM.lHip], prevLandmarks[LM.rHip]) : null;
  const hipB = visible(landmarks[LM.lHip]) && visible(landmarks[LM.rHip])
    ? mid(landmarks[LM.lHip], landmarks[LM.rHip]) : null;
  return {
    motion: wSum ? sum / wSum : 0,
    bounce: hipA && hipB ? Math.abs(hipB.y - hipA.y) / dt : 0,
  };
}

/**
 * Pick which detected person to lock onto.
 * Persistence first: if we had a lock recently, take the nearest center
 * (within a gate) so the lock does not jump to another dancer.
 * Otherwise acquire by strategy: 'largest' | 'center' | 'left' | 'right'.
 * Returns index into metricsList, or -1.
 */
export function choosePerson(metricsList = [], {
  strategy = 'largest', prevCenter = null, lostFor = Infinity, gate = 0.4,
} = {}) {
  if (!metricsList.length) return -1;
  if (prevCenter && lostFor <= 2) {
    let best = -1, bestDist = Infinity;
    metricsList.forEach((m, i) => {
      const d = Math.hypot(m.cx - prevCenter.cx, m.cy - prevCenter.cy);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    if (best >= 0 && bestDist <= gate) return best;
    if (lostFor <= 0.5) return -1; // briefly lost: wait rather than switch person
  }
  let best = 0;
  const score = (m) => {
    switch (strategy) {
      case 'center': return -Math.hypot(m.cx - 0.5, m.cy - 0.5);
      case 'left': return -m.cx;
      case 'right': return m.cx;
      case 'largest':
      default: return m.bboxH * 0.7 + m.bboxW * m.bboxH - 0.3 * Math.hypot(m.cx - 0.5, m.cy - 0.5);
    }
  };
  metricsList.forEach((m, i) => { if (score(m) > score(metricsList[best])) best = i; });
  return best;
}

const missedEntry = (t) => ({
  t, detected: false, cx: null, cy: null, bboxW: null, bboxH: null,
  extent: 0, motion: 0, bounce: 0,
});
const entryFromMetrics = (t, m, motion = 0, bounce = 0) => ({
  t, detected: true, cx: m.cx, cy: m.cy,
  bboxW: m.bboxW, bboxH: m.bboxH, extent: m.extent, motion, bounce,
  landmarks: m.landmarks,
});

/**
 * Turn raw pose samples into a locked-person track.
 * Returns [{t, detected, cx, cy, bboxW, bboxH, extent, motion, bounce}]
 * (cx/cy etc. null when not detected at that sample). The returned array
 * also carries `.seedInfo` describing how a user-picked seed was resolved.
 *
 * Without `seed`: acquire by strategy at the first sample, track forward.
 * With `seed` ({t, cx, cy, bboxW?, bboxH?} — the person the user tapped in
 * the picker): anchor on the pose nearest the seed center in the sample
 * closest to seed.t (within `seedGate`), then track BOTH forward and
 * backward from the anchor with the usual nearest-neighbor persistence /
 * re-acquire rules, so footage before the pick moment follows the same
 * person. If no pose is within the gate at the anchor sample, fall back to
 * acquiring by strategy there (seedInfo.fallback = true). Identity is
 * position-based only — no face/appearance recognition.
 */
export function buildLockedTrack(samples = [], { strategy = 'largest', seed = null, seedGate = 0.25 } = {}) {
  const out = new Array(samples.length);
  const metricsAt = samples.map((s) => (s.poses || []).map(poseMetrics).filter(Boolean));

  // Walk sample indices in the given order, maintaining lock state.
  // `anchor` (optional) is a pre-locked entry at indices[0] to start from.
  const walk = (indices, anchor = null) => {
    let prev = anchor; // last locked entry (with landmarks)
    let lastSeenT = anchor ? anchor.t : -Infinity;
    for (const i of indices) {
      if (anchor && i === indices[0]) { out[i] = anchor; continue; }
      const sample = samples[i];
      const idx = choosePerson(metricsAt[i], {
        strategy,
        prevCenter: prev ? { cx: prev.cx, cy: prev.cy } : null,
        lostFor: Math.abs(sample.t - lastSeenT),
      });
      if (idx < 0) { out[i] = missedEntry(sample.t); continue; }
      const m = metricsAt[i][idx];
      const dt = prev ? Math.max(0.05, Math.abs(sample.t - prev.t)) : 0.25;
      // Motion only counts when it is plausibly the same person continuing.
      const samePerson = prev && Math.abs(sample.t - lastSeenT) <= 2 &&
        Math.hypot(m.cx - prev.cx, m.cy - prev.cy) <= 0.4;
      const { motion, bounce } = samePerson
        ? motionBetween(prev.landmarks, m.landmarks, dt) : { motion: 0, bounce: 0 };
      const entry = entryFromMetrics(sample.t, m, motion, bounce);
      out[i] = entry;
      prev = entry;
      lastSeenT = sample.t;
    }
  };

  if (!seed || !samples.length) {
    walk(samples.map((_, i) => i));
    out.seedInfo = { applied: false, fallback: false, seed: seed || null };
    return out;
  }

  // Anchor: sample nearest the pick moment, pose nearest the picked center.
  let anchorIdx = 0;
  samples.forEach((s, i) => {
    if (Math.abs(s.t - seed.t) < Math.abs(samples[anchorIdx].t - seed.t)) anchorIdx = i;
  });
  const metrics = metricsAt[anchorIdx];
  let best = -1, bestDist = Infinity;
  metrics.forEach((m, i) => {
    const d = Math.hypot(m.cx - seed.cx, m.cy - seed.cy);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  const applied = best >= 0 && bestDist <= seedGate;
  if (!applied) best = choosePerson(metrics, { strategy });
  const anchor = best >= 0 ? entryFromMetrics(samples[anchorIdx].t, metrics[best])
    : missedEntry(samples[anchorIdx].t);
  const forward = [], backward = [];
  for (let i = anchorIdx; i < samples.length; i++) forward.push(i);
  for (let i = anchorIdx; i >= 0; i--) backward.push(i);
  // With no anchor person (empty anchor sample), both walks acquire by
  // strategy as soon as someone appears in that direction.
  walk(forward, anchor.detected ? anchor : null);
  walk(backward, anchor.detected ? anchor : null);
  if (!anchor.detected) out[anchorIdx] = anchor;
  out.seedInfo = {
    applied, fallback: !applied, seed,
    anchorT: samples[anchorIdx].t, anchorDist: bestDist === Infinity ? null : bestDist,
  };
  return out;
}

/** Alias matching the picker terminology: lock a track, optionally from a seed. */
export const lockTrack = buildLockedTrack;

/** Per-second dance scores: motion + extent + audio peaks + semantic, penalizing no-detection. */
export function danceScores(track = [], durationSec, { audio = [], semantic = [] } = {}) {
  const n = Math.max(1, Math.ceil(durationSec || 0));
  const motion = new Array(n).fill(0), extent = new Array(n).fill(0);
  const seen = new Array(n).fill(0), total = new Array(n).fill(0);
  for (const e of track) {
    const s = clamp(Math.floor(e.t), 0, n - 1);
    total[s]++;
    if (!e.detected) continue;
    seen[s]++;
    motion[s] = Math.max(motion[s], e.motion + 0.5 * e.bounce);
    extent[s] = Math.max(extent[s], e.extent);
  }
  const mN = normalize(motion), eN = normalize(extent);
  const aN = audio.length ? normalize(audio) : null;
  const sN = semantic.length && semantic.some((v) => v > 0) ? normalize(semantic) : null;
  const parts = [[mN, 0.5], [eN, 0.2]];
  if (aN) parts.push([aN, 0.2]);
  if (sN) parts.push([sN, 0.1]);
  const wSum = parts.reduce((a, [, w]) => a + w, 0);
  const scores = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const [arr, w] of parts) v += (arr[Math.min(i, arr.length - 1)] || 0) * (w / wSum);
    const detectedRatio = total[i] ? seen[i] / total[i] : 0;
    // Seconds where the locked dancer is not visible are weak highlights.
    scores[i] = clamp(v * (0.15 + 0.85 * detectedRatio), 0, 1);
  }
  return scores.map((v, i) => 0.5 * v + 0.25 * (scores[i - 1] ?? v) + 0.25 * (scores[i + 1] ?? v));
}

/** Crop window size (fraction of source) for a zoom, matching the WebGL shader. */
export function cropWindow(zoom, canvasAspect, videoAspect) {
  const r = canvasAspect / videoAspect;
  if (r <= 1) return { winW: r / zoom, winH: 1 / zoom };
  return { winW: 1 / zoom, winH: 1 / (zoom * r) };
}

/** Zoom that makes the person fill ~fillH of output height (and <=fillW of width). */
export function zoomForPerson(bboxW, bboxH, canvasAspect, videoAspect, { fillH = 0.8, fillW = 0.85 } = {}) {
  const r = canvasAspect / videoAspect;
  const zoomH = r <= 1 ? fillH / Math.max(0.05, bboxH) : fillH / (r * Math.max(0.05, bboxH));
  const zoomW = r <= 1 ? (r * fillW) / Math.max(0.05, bboxW) : fillW / Math.max(0.05, bboxW);
  return clamp(Math.min(zoomH, zoomW), 1, 4);
}

/** Pan values (-1..1) that center the crop window on (cx, cy), shader convention. */
export function panForCenter(cx, cy, zoom, canvasAspect, videoAspect) {
  const { winW, winH } = cropWindow(zoom, canvasAspect, videoAspect);
  const panX = winW >= 0.999 ? 0 : (cx - 0.5) / (0.5 - winW / 2);
  const panY = winH >= 0.999 ? 0 : (0.5 - cy) / (0.5 - winH / 2);
  return { panX: clamp(panX, -1, 1), panY: clamp(panY, -1, 1) };
}

/**
 * Smoothed follow keyframes from a locked track.
 * Gaps are interpolated (short) or held; EMA smoothing + dead-zone +
 * max pan/zoom speed keep the virtual camera from jittering.
 * smoothing: 0 (responsive) .. 1 (very smooth).
 */
export function smoothFollowTrack(track = [], {
  smoothing = 0.6, canvasAspect = 9 / 16, videoAspect = 16 / 9,
} = {}) {
  const detected = track.filter((e) => e.detected);
  if (!detected.length) return [];
  // Desired (unsmoothed) framing per sample, gaps filled by interpolation/hold.
  const desired = track.map((e) => {
    if (e.detected) return { t: e.t, cx: e.cx, cy: e.cy, bboxW: e.bboxW, bboxH: e.bboxH };
    const before = [...detected].reverse().find((d) => d.t < e.t);
    const after = detected.find((d) => d.t > e.t);
    if (before && after && after.t - before.t <= 4) {
      const f = (e.t - before.t) / (after.t - before.t);
      const lerp = (a, b) => a + (b - a) * f;
      return { t: e.t, cx: lerp(before.cx, after.cx), cy: lerp(before.cy, after.cy),
        bboxW: lerp(before.bboxW, after.bboxW), bboxH: lerp(before.bboxH, after.bboxH) };
    }
    const hold = before || after;
    return { t: e.t, cx: hold.cx, cy: hold.cy, bboxW: hold.bboxW, bboxH: hold.bboxH };
  });
  const s = clamp(smoothing, 0, 1);
  const tau = 0.08 + s * 0.9;              // EMA time constant (s)
  const deadZone = 0.004 + s * 0.02;       // ignore tiny center wobble
  const maxPanSpeed = 0.9 - s * 0.55;      // center units / second
  const maxZoomRate = 1.2 - s * 0.7;       // log-zoom / second
  const out = [];
  let cur = null;
  for (const d of desired) {
    const targetScale = zoomForPerson(d.bboxW, d.bboxH, canvasAspect, videoAspect);
    if (!cur) {
      cur = { t: d.t, cx: d.cx, cy: d.cy, scale: targetScale, bboxW: d.bboxW, bboxH: d.bboxH };
      out.push({ ...cur });
      continue;
    }
    const dt = clamp(d.t - cur.t, 0.01, 2);
    const alpha = 1 - Math.exp(-dt / tau);
    const step = (from, to, dz, maxStep) => {
      const delta = to - from;
      if (Math.abs(delta) < dz) return from;
      return from + clamp(delta * alpha, -maxStep, maxStep);
    };
    cur = {
      t: d.t,
      cx: step(cur.cx, d.cx, deadZone, maxPanSpeed * dt),
      cy: step(cur.cy, d.cy, deadZone, maxPanSpeed * dt),
      scale: Math.exp(step(Math.log(cur.scale), Math.log(targetScale), 0.01, maxZoomRate * dt)),
      bboxW: d.bboxW, bboxH: d.bboxH,
    };
    out.push({ ...cur });
  }
  return out;
}

/** Interpolated keyframe at time t (holds ends). */
export function trackAt(keyframes = [], t = 0) {
  if (!keyframes.length) return null;
  if (t <= keyframes[0].t) return keyframes[0];
  const last = keyframes[keyframes.length - 1];
  if (t >= last.t) return last;
  let lo = 0, hi = keyframes.length - 1;
  while (hi - lo > 1) {
    const midI = (lo + hi) >> 1;
    if (keyframes[midI].t <= t) lo = midI; else hi = midI;
  }
  const a = keyframes[lo], b = keyframes[hi];
  const f = (t - a.t) / Math.max(0.001, b.t - a.t);
  const lerp = (x, y) => x + (y - x) * f;
  return {
    t, cx: lerp(a.cx, b.cx), cy: lerp(a.cy, b.cy),
    scale: Math.exp(lerp(Math.log(a.scale), Math.log(b.scale))),
    bboxW: lerp(a.bboxW ?? 0.3, b.bboxW ?? 0.3), bboxH: lerp(a.bboxH ?? 0.6, b.bboxH ?? 0.6),
  };
}

/**
 * Reframer params that follow the locked person at time t.
 * Flat/ultra-wide: pan+zoom. 360: center maps to yaw/pitch, scale narrows FOV.
 */
export function followParamsAt(keyframes = [], t = 0, baseParams = {}, {
  canvasAspect = 9 / 16, videoAspect = 16 / 9,
} = {}) {
  const k = trackAt(keyframes, t);
  if (!k) return baseParams;
  if (baseParams.mode === 1) {
    return {
      ...baseParams,
      yawDeg: clamp((k.cx - 0.5) * 360, -180, 180),
      pitchDeg: clamp((0.5 - k.cy) * 180, -85, 85),
      fovDeg: clamp((baseParams.fovDeg || 75) / Math.sqrt(k.scale), 30, 120),
    };
  }
  const zoom = clamp(k.scale, 1, 4);
  const { panX, panY } = panForCenter(k.cx, k.cy, zoom, canvasAspect, videoAspect);
  return { ...baseParams, zoom, panX, panY };
}

/** Adaptive pose sampling rate: 4 fps short clips, 2 fps longer, capped samples. */
export function poseSamplePlan(durationSec, maxSamples = 1200) {
  const duration = Math.max(0, durationSec || 0);
  let fps = duration <= 180 ? 4 : 2;
  if (duration * fps > maxSamples) fps = maxSamples / Math.max(1, duration);
  return { fps, interval: 1 / fps, samples: Math.max(1, Math.ceil(duration * fps)) };
}

export function describeDanceSegment(seg = {}) {
  const motion = seg.danceMotion ?? seg.score ?? 0;
  const level = motion > 0.65 ? '高強度舞段' : motion > 0.4 ? '中強度舞段' : '舞段';
  const extent = seg.danceExtent ?? 0;
  const spread = extent > 0.32 ? '、動作幅度大' : extent > 0.22 ? '、動作舒展' : '';
  const lost = seg.danceDetected != null && seg.danceDetected < 0.7 ? '（部分時間未偵測到人）' : '';
  return `${level}${spread}，鏡頭鎖定跟隨${lost}`;
}

const fmtClock = (t) => {
  const s = Math.max(0, Math.round(t || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** Full dance analysis from raw pose samples -> scores/segments/track/note. */
export function analyzeDanceSamples(samples = [], {
  duration, target = 60, minLen = 4, maxLen = 25,
  audio = [], semantic = [], strategy = 'largest', seed = null, smoothing = 0.6,
  canvasAspect = 9 / 16, videoAspect = 16 / 9,
} = {}) {
  const track = buildLockedTrack(samples, { strategy, seed });
  const seedInfo = track.seedInfo;
  const scores = danceScores(track, duration, { audio, semantic });
  const segments = selectSegments(scores, { target, minLen, maxLen, mergeGap: 2 });
  for (const seg of segments) {
    const inSeg = track.filter((e) => e.t >= seg.start && e.t < seg.end);
    const seen = inSeg.filter((e) => e.detected);
    seg.danceDetected = inSeg.length ? seen.length / inSeg.length : 0;
    seg.danceMotion = seg.score;
    seg.danceExtent = seen.length ? seen.reduce((a, e) => a + e.extent, 0) / seen.length : 0;
  }
  const keyframes = smoothFollowTrack(track, { smoothing, canvasAspect, videoAspect });
  const detectedRatio = track.length ? track.filter((e) => e.detected).length / track.length : 0;
  const seedNote = !seed ? ''
    : seedInfo?.applied
      ? `已依你選擇的人物（${fmtClock(seed.t)} 處）鎖定，該時間點前後都追蹤同一人。`
      : `選擇位置（${fmtClock(seed.t)} 處）附近未找到對應人物，已改用鎖定策略重新抓人。`;
  return {
    scores, segments, track: keyframes, lockedTrack: track, seedInfo,
    note: (detectedRatio > 0
      ? `姿態追蹤完成：${Math.round(detectedRatio * 100)}% 取樣鎖定到人，選了 ${segments.length} 段，鏡頭將跟隨鎖定者。`
      : '姿態追蹤未偵測到人：請確認全身入鏡、光線足夠，或改用一般／運動模式。') + seedNote,
    detectedRatio,
  };
}
