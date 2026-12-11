import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTranscript, cuesToSrt, remapCues, semanticScores, combineScores,
  selectSegments, sportsActivity, detectRallies, selectRallySegments,
  generateScript, describeSportsSegment,
} from '../js/core.js';

test('parses SRT and VTT, strips tags', () => {
  const srt = parseTranscript('1\n00:00:01,000 --> 00:00:03,500\n你好 <b>世界</b>\n\n2\n00:01:00,000 --> 00:01:02,000\n第二句\n');
  assert.equal(srt.length, 2);
  assert.equal(srt[0].start, 1); assert.equal(srt[0].end, 3.5);
  assert.equal(srt[0].text, '你好 世界');
  assert.equal(srt[1].start, 60);
  const vtt = parseTranscript('WEBVTT\n\n00:00.500 --> 00:02.000\nhello\n');
  assert.equal(vtt.length, 1); assert.equal(vtt[0].start, 0.5);
  const txt = parseTranscript('第一行\n第二行');
  assert.deepEqual(txt.map((c) => c.start), [0, 4]);
});

test('remapCues maps onto cut timeline and clips at edges', () => {
  const cues = [
    { start: 8, end: 12, text: 'a' }, { start: 30, end: 32, text: 'b' },
    { start: 55, end: 58, text: 'c' },
  ];
  const out = remapCues(cues, [{ start: 10, end: 20 }, { start: 50, end: 60 }]);
  assert.deepEqual(out.map((c) => [c.start, c.end, c.text]),
    [[0, 2, 'a'], [15, 18, 'c']]);
  assert.match(cuesToSrt(out), /00:00:15,000 --> 00:00:18,000/);
});

test('semanticScores rewards intent keywords', () => {
  const cues = [
    { start: 0, end: 3, text: '今天天氣不錯我們去散步' },
    { start: 10, end: 13, text: '這球打得太精彩了好球！' },
  ];
  const { scores } = semanticScores(cues, '精彩 好球', 20);
  assert.ok(scores[11] > scores[1], `${scores[11]} > ${scores[1]}`);
});

test('selectSegments fills budget around the highlight, chronological, non-overlapping', () => {
  const scores = new Array(300).fill(0.05);
  for (let i = 100; i < 130; i++) scores[i] = 0.95;
  for (let i = 220; i < 235; i++) scores[i] = 0.8;
  const segs = selectSegments(scores, { target: 30, minLen: 4, maxLen: 20, mergeGap: 2 });
  const total = segs.reduce((a, s) => a + s.end - s.start, 0);
  assert.ok(total >= 28 && total <= 32, `total ${total}`);
  assert.ok(segs.some((s) => s.start < 130 && s.end > 100), 'covers main highlight');
  for (let i = 1; i < segs.length; i++) assert.ok(segs[i].start >= segs[i - 1].end);
});

test('sports: rally detection prefers sustained activity, skips dead time', () => {
  const n = 600;
  const visual = new Array(n).fill(0.02), audio = new Array(n).fill(0.01);
  // Rally A 100-118, dead time (ball pickup) 118-170, rally B 200-214, brief noise 300-302.
  for (let i = 100; i < 118; i++) { visual[i] = 0.8; audio[i] = i % 2 ? 0.9 : 0.4; }
  for (let i = 200; i < 214; i++) { visual[i] = 0.7; audio[i] = i % 2 ? 0.85 : 0.35; }
  for (let i = 300; i < 302; i++) { visual[i] = 0.9; audio[i] = 0.9; }
  const activity = sportsActivity(visual, audio, n);
  assert.ok(activity[110] > activity[140] + 0.3, 'rally >> dead time');
  const rallies = detectRallies(activity, audio.map((v) => v), { minDur: 4, pad: 1 });
  assert.ok(rallies.some((r) => r.start <= 100 && r.end >= 118), 'rally A found with padding');
  assert.ok(!rallies.some((r) => r.start >= 295 && r.start <= 305), '2s noise burst rejected');
  const { segments } = selectRallySegments(activity, audio, { target: 30, minDur: 4, maxLen: 25 });
  const total = segments.reduce((a, s) => a + s.end - s.start, 0);
  assert.ok(total >= 26 && total <= 30, `total ${total}`);
  assert.ok(!segments.some((s) => s.start >= 125 && s.end <= 195), 'no dead-time segment');
  assert.match(describeSportsSegment(segments[0], audio), /rally/);
});

test('combineScores + sports script without transcript', () => {
  const scores = combineScores({ visual: [0, 1, 0], audio: [0, 1, 0] }, 3);
  assert.ok(scores[1] > scores[0]);
  const md = generateScript({
    mode: 'sports', target: 30,
    segments: [{ start: 100, end: 119, score: 0.9, rallyLen: 18, intensity: 0.8, audioPeaks: 9 }],
    cues: [], signals: { audioNorm: [] },
  });
  assert.match(md, /Caption 建議/);
  assert.match(md, /18 秒來回/);
  assert.match(md, /音訊峰值 9 次/);
});

import { groupStops, allocateDurations, haversineM } from '../js/core.js';
import { parseMoov } from '../js/mp4meta.js';

test('travel: groupStops by time gap and GPS distance', () => {
  const t0 = Date.UTC(2026, 11, 11, 9, 0);
  const clips = [
    { name: 'a', time: t0, duration: 60, gps: { lat: 25.033, lon: 121.565 } },
    { name: 'b', time: t0 + 10 * 60000, duration: 60, gps: { lat: 25.0335, lon: 121.5655 } },
    { name: 'c', time: t0 + 3 * 3600000, duration: 60, gps: { lat: 24.137, lon: 120.686 } },
    { name: 'd', time: t0 + 3 * 3600000 + 5 * 60000, duration: 60, gps: null },
  ];
  const stops = groupStops(clips, { gapMinutes: 45, distanceM: 500 });
  assert.equal(stops.length, 2);
  assert.deepEqual(stops.map((s) => s.clips.length), [2, 2]);
  assert.ok(haversineM(clips[0].gps, clips[2].gps) > 100000);
  assert.deepEqual(allocateDurations(stops, 60, 'equal'), [30, 30]);
  const weighted = allocateDurations(
    [{ clips: [{ duration: 300 }] }, { clips: [{ duration: 100 }] }], 60, 'weighted');
  assert.deepEqual(weighted, [45, 15]);
});

test('mp4meta: parses mvhd creation time and ©xyz GPS from a synthetic moov', () => {
  const enc = new TextEncoder();
  const box = (type, payload) => {
    const buf = new Uint8Array(8 + payload.length);
    new DataView(buf.buffer).setUint32(0, buf.length);
    buf.set(enc.encode(type), 4); buf.set(payload, 8);
    return buf;
  };
  const mvhd = new Uint8Array(20);
  const macSecs = Math.floor(Date.UTC(2026, 11, 11, 9, 0) / 1000) + 2082844800;
  new DataView(mvhd.buffer).setUint32(4, macSecs);
  const loc = enc.encode('+25.033000+121.565400+10.000/');
  const xyz = new Uint8Array(4 + loc.length);
  new DataView(xyz.buffer).setUint16(0, loc.length); xyz.set(loc, 4);
  // © in latin-1 is 0xA9; build type bytes manually.
  const xyzBox = new Uint8Array(8 + xyz.length);
  new DataView(xyzBox.buffer).setUint32(0, xyzBox.length);
  xyzBox.set([0xa9, 0x78, 0x79, 0x7a], 4); xyzBox.set(xyz, 8);
  const udta = box('udta', xyzBox);
  const moovPayload = new Uint8Array([...box('mvhd', mvhd), ...udta]);
  const out = parseMoov(new DataView(moovPayload.buffer));
  assert.equal(out.createdAt, Date.UTC(2026, 11, 11, 9, 0));
  assert.ok(Math.abs(out.gps.lat - 25.033) < 1e-6);
  assert.ok(Math.abs(out.gps.lon - 121.5654) < 1e-6);
  assert.deepEqual(parseMoov(new DataView(new ArrayBuffer(4))), { createdAt: null, gps: null });
});
