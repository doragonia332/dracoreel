import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  poseMetrics, motionBetween, choosePerson, buildLockedTrack, lockTrack, danceScores,
  smoothFollowTrack, trackAt, followParamsAt, panForCenter, cropWindow,
  zoomForPerson, poseSamplePlan, analyzeDanceSamples, describeDanceSegment,
  POSE_TILES, mapTileLandmarks, mergePoseDetections, bboxIoU, makeManualSeed, previewTapToSource,
} from '../js/dance.js';

// Synthetic 33-point pose: center (cx,cy), height h, limbs swing with `phase`.
function makePose(cx, cy, h = 0.7, phase = 0) {
  const pts = Array.from({ length: 33 }, () => ({ x: cx, y: cy, visibility: 0.99 }));
  const set = (i, x, y) => { pts[i] = { x, y, visibility: 0.99 }; };
  const swing = Math.sin(phase) * 0.12, swing2 = Math.cos(phase) * 0.12;
  set(0, cx, cy - h / 2);                       // nose
  set(11, cx - 0.07, cy - h * 0.32); set(12, cx + 0.07, cy - h * 0.32); // shoulders
  set(13, cx - 0.14, cy - h * 0.12 + swing); set(14, cx + 0.14, cy - h * 0.12 - swing);
  set(15, cx - 0.2, cy + swing2); set(16, cx + 0.2, cy - swing2);       // wrists
  set(23, cx - 0.05, cy + h * 0.08); set(24, cx + 0.05, cy + h * 0.08); // hips
  set(25, cx - 0.08, cy + h * 0.3); set(26, cx + 0.08, cy + h * 0.3);
  set(27, cx - 0.1 + swing, cy + h / 2); set(28, cx + 0.1 - swing, cy + h / 2); // ankles
  return pts;
}

test('poseMetrics: center, bbox, extent from landmarks', () => {
  const m = poseMetrics(makePose(0.4, 0.5, 0.7));
  assert.ok(Math.abs(m.cx - 0.4) < 0.02);
  assert.ok(Math.abs(m.bboxH - 0.7) < 0.03);
  assert.ok(m.bboxW > 0.3 && m.extent > 0.15);
  assert.equal(poseMetrics([{ x: 0.5, y: 0.5 }]), null); // too few points
});

test('motionBetween: swinging limbs score higher than static pose', () => {
  const still = motionBetween(makePose(0.5, 0.5, 0.7, 0), makePose(0.5, 0.5, 0.7, 0), 0.25);
  const dancing = motionBetween(makePose(0.5, 0.5, 0.7, 0), makePose(0.5, 0.5, 0.7, 1.2), 0.25);
  assert.equal(still.motion, 0);
  assert.ok(dancing.motion > 0.2, `motion=${dancing.motion}`);
});

test('choosePerson: strategies and nearest-neighbor persistence', () => {
  const people = [poseMetrics(makePose(0.2, 0.5, 0.5)), poseMetrics(makePose(0.75, 0.5, 0.85))];
  assert.equal(choosePerson(people, { strategy: 'largest' }), 1);
  assert.equal(choosePerson(people, { strategy: 'left' }), 0);
  assert.equal(choosePerson(people, { strategy: 'right' }), 1);
  assert.equal(choosePerson(people, { strategy: 'center' }), 1); // 0.75 closer to center than 0.2
  // Locked on the left person: stays even though the right one is larger.
  assert.equal(choosePerson(people, { strategy: 'largest', prevCenter: { cx: 0.22, cy: 0.5 }, lostFor: 0.25 }), 0);
  // Everyone far away and just lost: wait instead of switching.
  assert.equal(choosePerson(people, { prevCenter: { cx: 0.5, cy: 0.1 }, lostFor: 0.25 }), -1);
  // Lost >2s: re-acquire by strategy.
  assert.equal(choosePerson(people, { strategy: 'largest', prevCenter: { cx: 0.5, cy: 0.1 }, lostFor: 3 }), 1);
});

test('buildLockedTrack: lock does not jump to a bigger dancer crossing nearby', () => {
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const t = i * 0.25;
    samples.push({ t, poses: [
      makePose(0.3 + i * 0.005, 0.5, 0.6, i),          // locked dancer, drifts right
      makePose(0.85 - i * 0.01, 0.5, 0.9, i * 2),      // bigger dancer approaching
    ] });
  }
  const track = buildLockedTrack(samples, { strategy: 'left' });
  assert.ok(track.every((e) => e.detected));
  assert.ok(track[19].cx < 0.45, `cx drifted to ${track[19].cx}`);
  assert.ok(track.some((e) => e.motion > 0));
});

test('danceScores + analyzeDanceSamples: picks high-motion seconds, penalizes absence', () => {
  const samples = [];
  for (let i = 0; i <= 120; i++) { // 30s at 4fps
    const t = i * 0.25;
    if (t >= 20 && t < 25) { samples.push({ t, poses: [] }); continue; } // dancer gone
    const energetic = t >= 5 && t < 15;
    samples.push({ t, poses: [makePose(0.5, 0.5, 0.7, energetic ? i * 1.4 : 0)] });
  }
  const { scores, segments, track, detectedRatio } = analyzeDanceSamples(samples, {
    duration: 30, target: 10, minLen: 4, maxLen: 12, audio: new Array(30).fill(0.5),
  });
  assert.ok(scores[10] > scores[2], 'energetic second beats static');
  assert.ok(scores[22] < scores[10] * 0.6, 'absent second penalized');
  const covered = segments.reduce((a, s) => a + Math.max(0, Math.min(s.end, 15) - Math.max(s.start, 5)), 0);
  assert.ok(covered >= 7, `segments cover energetic span: ${covered}s`);
  assert.ok(track.length > 100 && detectedRatio > 0.8);
  assert.match(describeDanceSegment(segments[0]), /舞段/);
});

test('smoothFollowTrack: dead-zone, speed clamp, gap interpolation', () => {
  const track = [];
  for (let i = 0; i <= 40; i++) {
    const t = i * 0.25;
    if (t > 4 && t < 5) { track.push({ t, detected: false, cx: null, cy: null }); continue; }
    // Person teleports right at t=6 (fast move / re-acquire): camera must glide, not snap.
    const cx = t < 6 ? 0.4 + (i % 2) * 0.004 : 0.85;
    track.push({ t, detected: true, cx, cy: 0.5, bboxW: 0.35, bboxH: 0.7, extent: 0.3, motion: 0.5, bounce: 0 });
  }
  const keys = smoothFollowTrack(track, { smoothing: 0.6, canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.equal(keys.length, track.length);
  // Jitter before t=6 is mostly absorbed.
  const early = keys.filter((k) => k.t < 4);
  assert.ok(Math.max(...early.map((k) => k.cx)) - Math.min(...early.map((k) => k.cx)) < 0.01);
  // No single step exceeds max pan speed (0.9-0.55*0.6=0.57/s * 0.25s).
  for (let i = 1; i < keys.length; i++)
    assert.ok(Math.abs(keys[i].cx - keys[i - 1].cx) <= 0.57 * 0.25 + 1e-9,
      `step ${i} too big: ${keys[i].cx - keys[i - 1].cx}`);
  // Eventually catches up to the new position.
  assert.ok(keys[keys.length - 1].cx > 0.75);
  // Scale is a sane zoom.
  assert.ok(keys.every((k) => k.scale >= 1 && k.scale <= 4));
});

test('trackAt + followParamsAt: interpolation, pan centering, 360 yaw', () => {
  const keys = [
    { t: 0, cx: 0.3, cy: 0.5, scale: 1.5, bboxW: 0.35, bboxH: 0.7 },
    { t: 2, cx: 0.7, cy: 0.4, scale: 2.5, bboxW: 0.3, bboxH: 0.6 },
  ];
  const midK = trackAt(keys, 1);
  assert.ok(Math.abs(midK.cx - 0.5) < 1e-9 && midK.scale > 1.5 && midK.scale < 2.5);
  assert.equal(trackAt(keys, -5).cx, 0.3);
  assert.equal(trackAt(keys, 99).cx, 0.7);

  const p = followParamsAt(keys, 2, { mode: 0, zoom: 1, panX: 0, panY: 0 },
    { canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.equal(p.zoom, 2.5);
  // Pan must place the crop window center on the person (when reachable).
  const { winW, winH } = cropWindow(p.zoom, 9 / 16, 16 / 9);
  const centerX = 0.5 + p.panX * (0.5 - winW / 2);
  const centerY = 0.5 - p.panY * (0.5 - winH / 2);
  assert.ok(Math.abs(centerX - 0.7) < 0.02, `centerX=${centerX}`);
  assert.ok(Math.abs(centerY - 0.4) < 0.02, `centerY=${centerY}`);

  const p360 = followParamsAt(keys, 2, { mode: 1, fovDeg: 75 },
    { canvasAspect: 9 / 16, videoAspect: 2 });
  assert.ok(Math.abs(p360.yawDeg - 72) < 1e-9); // (0.7-0.5)*360
  assert.ok(p360.fovDeg < 75 && p360.fovDeg >= 30);

  const pan = panForCenter(0.5, 0.5, 2, 9 / 16, 16 / 9);
  assert.deepEqual(pan, { panX: 0, panY: 0 });
  assert.ok(zoomForPerson(0.15, 0.4, 9 / 16, 16 / 9) > 1.5); // small person -> zoom in
  // Wide pose in a portrait crop is width-limited: zooming would cut limbs.
  assert.equal(zoomForPerson(0.3, 0.4, 9 / 16, 16 / 9), 1);
  assert.equal(zoomForPerson(0.9, 0.95, 9 / 16, 16 / 9), 1); // fills frame already
});

test('poseSamplePlan: adaptive fps with sample cap', () => {
  assert.equal(poseSamplePlan(60).fps, 4);
  assert.equal(poseSamplePlan(600).fps, 2);
  const long = poseSamplePlan(7200);
  assert.ok(long.samples <= 1200 && long.fps < 2);
});

// Two dancers crossing: small one walks left->right, big one right->left.
// They cross around t=5s. Strategy 'largest' would lock the big dancer.
function crossingSamples() {
  const samples = [];
  for (let i = 0; i <= 40; i++) { // 10s at 4fps
    const t = i * 0.25, f = i / 40;
    samples.push({ t, poses: [
      makePose(0.2 + 0.6 * f, 0.5, 0.55, i),       // small, ends on the right
      makePose(0.8 - 0.6 * f, 0.5, 0.9, i * 2),    // big, ends on the left
    ] });
  }
  return samples;
}

test('seed: picks the non-largest person and tracks them through the crossing', () => {
  const samples = crossingSamples();
  // At t=1 the small dancer is at cx=0.26; user taps them there.
  const track = lockTrack(samples, {
    strategy: 'largest',
    seed: { t: 1, cx: 0.26, cy: 0.5, bboxW: 0.4, bboxH: 0.55 },
  });
  assert.equal(track.seedInfo.applied, true);
  assert.equal(track.seedInfo.fallback, false);
  assert.ok(track.every((e) => e.detected));
  // Ends on the right with the small dancer, not the big one (now left).
  assert.ok(track[40].cx > 0.7, `end cx=${track[40].cx}`);
  assert.ok(Math.abs(track[40].bboxH - 0.55) < 0.05, 'still the small dancer');
  // Sanity: without a seed, 'largest' locks the big dancer instead.
  const byStrategy = buildLockedTrack(samples, { strategy: 'largest' });
  assert.ok(byStrategy[40].cx < 0.3 && byStrategy[40].bboxH > 0.8);
});

test('seed: backward tracking before the pick moment follows the same person', () => {
  const samples = crossingSamples();
  // Pick the small dancer late, at t=9 (cx=0.74, already crossed).
  const track = lockTrack(samples, {
    strategy: 'largest',
    seed: { t: 9, cx: 0.74, cy: 0.5, bboxW: 0.4, bboxH: 0.55 },
  });
  assert.equal(track.seedInfo.applied, true);
  // Before the pick: at t=0 the small dancer was on the left (cx=0.2),
  // even though the big dancer was nearer the seed's right-side position.
  assert.ok(track[0].detected && track[0].cx < 0.3, `start cx=${track[0].cx}`);
  assert.ok(Math.abs(track[0].bboxH - 0.55) < 0.05, 'same small dancer at t=0');
  assert.ok(track[40].cx > 0.7);
});

test('seed: no pose within gate falls back to strategy and says so', () => {
  const samples = crossingSamples();
  // Seed in an empty corner: nobody near (0.5, 0.05) at t=1.
  const track = lockTrack(samples, {
    strategy: 'largest',
    seed: { t: 1, cx: 0.5, cy: 0.05, bboxW: 0.2, bboxH: 0.3 },
  });
  assert.equal(track.seedInfo.applied, false);
  assert.equal(track.seedInfo.fallback, true);
  // Fell back to the big dancer (strategy), tracked both directions.
  assert.ok(track[40].cx < 0.3 && track[40].bboxH > 0.8);
  assert.ok(track[0].detected && track[0].cx > 0.7);
  // analyzeDanceSamples surfaces the fallback in the note.
  const { note, seedInfo } = analyzeDanceSamples(samples, {
    duration: 10, target: 5, strategy: 'largest',
    seed: { t: 1, cx: 0.5, cy: 0.05 },
  });
  assert.equal(seedInfo.fallback, true);
  assert.match(note, /未找到對應人物，已改用鎖定策略/);
});

test('seed: applied seed is noted; clearing the seed restores strategy', () => {
  const samples = crossingSamples();
  const seed = { t: 1, cx: 0.26, cy: 0.5, bboxW: 0.4, bboxH: 0.55 };
  const withSeed = analyzeDanceSamples(samples, {
    duration: 10, target: 5, strategy: 'largest', seed,
  });
  assert.equal(withSeed.seedInfo.applied, true);
  assert.match(withSeed.note, /已依你選擇的人物（00:01 處）鎖定/);
  assert.ok(withSeed.lockedTrack[40].cx > 0.7);
  // Cleared seed (null) = plain strategy behavior again.
  const cleared = analyzeDanceSamples(samples, {
    duration: 10, target: 5, strategy: 'largest', seed: null,
  });
  assert.equal(cleared.seedInfo.applied, false);
  assert.doesNotMatch(cleared.note, /你選擇的人物|未找到對應人物/);
  assert.ok(cleared.lockedTrack[40].cx < 0.3, 'back to the big dancer');
});

test('tile mapping: right/center tile landmarks map to full-frame coords', () => {
  const right = POSE_TILES.find((t) => t.id === 'right');
  const mappedRight = poseMetrics(mapTileLandmarks(makePose(0.5, 0.5, 0.7), right));
  assert.ok(Math.abs(mappedRight.cx - 0.7) < 0.02, `cx=${mappedRight.cx}`); // 0.4 + 0.5*0.6
  assert.ok(Math.abs(mappedRight.cy - poseMetrics(makePose(0.5, 0.5, 0.7)).cy) < 0.02,
    'full-height tile leaves y unchanged');
  assert.ok(mappedRight.bboxW < poseMetrics(makePose(0.5, 0.5, 0.7)).bboxW,
    'tile bbox width scales by tile width');

  const center = POSE_TILES.find((t) => t.id === 'center');
  const mappedCenter = poseMetrics(mapTileLandmarks(makePose(0.25, 0.5, 0.7), center));
  assert.ok(Math.abs(mappedCenter.cx - 0.35) < 0.02, `cx=${mappedCenter.cx}`); // 0.2 + 0.25*0.6
});

test('mergePoseDetections: full+tile duplicate collapses, distinct people kept', () => {
  const personA = makePose(0.25, 0.5, 0.65);
  // Same dancer found again in a tile: slightly offset, lower visibility.
  const personADupe = makePose(0.29, 0.52, 0.65)
    .map((p) => ({ ...p, visibility: 0.55 }));
  const personB = makePose(0.62, 0.5, 0.65); // second from right in a group
  const personC = makePose(0.86, 0.5, 0.65);
  assert.ok(bboxIoU(poseMetrics(personA), poseMetrics(personADupe)) > 0.5);
  const merged = mergePoseDetections([[personA, personC], [personADupe, personB]]);
  assert.equal(merged.length, 3);
  const centers = merged.map((pose) => poseMetrics(pose).cx);
  assert.ok(centers[0] < centers[1] && centers[1] < centers[2], 'left-to-right');
  assert.ok(Math.abs(centers[0] - 0.25) < 0.03, 'higher-visibility copy kept');
  assert.ok(Math.abs(centers[1] - 0.62) < 0.03, 'tile-only dancer retained');
  // Flat arrays are accepted too.
  assert.equal(mergePoseDetections([personA, personB]).length, 2);
});

test('manual seed: defaults, borrowed bbox, locks nearest person in samples', () => {
  assert.deepEqual(
    makeManualSeed({ t: 3, cx: 0.68, cy: 0.45, people: [] }),
    { t: 3, cx: 0.68, cy: 0.45, bboxW: 0.18, bboxH: 0.55, manual: true },
  );
  const borrowed = makeManualSeed({
    t: 3, cx: 0.68, cy: 0.45,
    people: [{ bboxW: 0.2, bboxH: 0.6 }, { bboxW: 0.24, bboxH: 0.7 }],
  });
  assert.ok(Math.abs(borrowed.bboxW - 0.22) < 1e-9);
  assert.ok(Math.abs(borrowed.bboxH - 0.65) < 1e-9);

  // Group of four; picker only boxed one, user taps second-from-right (0.62).
  // The tap is on the upper body, 0.30 above the detector center: outside
  // the normal 0.25 seed gate, inside the wider manual gate.
  const samples = [];
  for (let i = 0; i <= 20; i++) {
    const t = i * 0.25;
    samples.push({ t, poses: [0.14, 0.38, 0.62, 0.86].map((cx) =>
      makePose(cx + Math.sin(i / 3) * 0.01, 0.5, 0.65, i)) });
  }
  const seed = makeManualSeed({ t: 2, cx: 0.62, cy: 0.2, people: [{ bboxW: 0.3, bboxH: 0.65 }] });
  const track = lockTrack(samples, { strategy: 'largest', seed });
  assert.equal(track.seedInfo.applied, true);
  assert.ok(track.every((e) => e.detected && Math.abs(e.cx - 0.62) < 0.05),
    'manual seed follows second-from-right, before and after the tap');
  const { note } = analyzeDanceSamples(samples, {
    duration: 5, target: 3, strategy: 'largest', seed,
  });
  assert.match(note, /手動指定的位置/);
});

test('previewTapToSource: tap maps through crop and 360 reframing', () => {
  const flat = { mode: 0, zoom: 1, panX: 0, panY: 0 };
  // 9:16 canvas, 16:9 video, zoom 1: only the center slice is visible.
  const center = previewTapToSource({ dx: 0.5, dy: 0.5, params: flat, canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.ok(Math.abs(center.cx - 0.5) < 1e-9 && Math.abs(center.cy - 0.5) < 1e-9);
  const right = previewTapToSource({ dx: 1, dy: 0.5, params: flat, canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.ok(right.cx > 0.5 && right.cx < 0.75, `right edge cx=${right.cx}`);
  // Panned right: same display tap lands further right in the source.
  const panned = previewTapToSource({ dx: 0.5, dy: 0.5, params: { ...flat, panX: 1 }, canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.ok(panned.cx > 0.7, `panned cx=${panned.cx}`);
  // Inverse of panForCenter: tapping display center after centering on a
  // person returns that person's source position.
  const { panX, panY } = panForCenter(0.62, 0.45, 1.6, 9 / 16, 16 / 9);
  const back = previewTapToSource({ dx: 0.5, dy: 0.5,
    params: { mode: 0, zoom: 1.6, panX, panY }, canvasAspect: 9 / 16, videoAspect: 16 / 9 });
  assert.ok(Math.abs(back.cx - 0.62) < 0.02 && Math.abs(back.cy - 0.45) < 0.02);
  // 360: center tap = yaw/pitch direction; yaw 90 -> cx 0.75.
  const sph = previewTapToSource({ dx: 0.5, dy: 0.5,
    params: { mode: 1, yawDeg: 90, pitchDeg: 0, fovDeg: 75 }, canvasAspect: 9 / 16, videoAspect: 2 });
  assert.ok(Math.abs(sph.cx - 0.75) < 1e-6 && Math.abs(sph.cy - 0.5) < 1e-6);
});
