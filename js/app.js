import {
  clamp, formatTime, parseTranscript, cuesToSrt, remapCues, semanticScores,
  combineScores, selectSegments, selectRallySegments, sportsActivity,
  generateScript, describeSportsSegment, normalize, groupStops, allocateDurations,
} from './core.js';
import { getAnalyzer, getReframer, listAnalyzers } from './plugins.js';
import {
  followParamsAt, trackAt, cropWindow, describeDanceSegment, poseMetrics, makeManualSeed, previewTapToSource,
} from './dance.js';
import { samplePoseTrack, detectPosesAtCurrentFrame } from './pose.js';
import { readMp4Metadata } from './mp4meta.js';
import { runHarness } from './harness.js';
import { Reframer } from './webgl.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), glCanvas = $('glCanvas');

// Analyzer modes are plugins: the selector is populated from the registry,
// so a newly registered analyzer (see docs/PLUGINS.md) appears automatically.
{
  const sel = $('presetSel');
  const current = sel.value || 'sports';
  sel.innerHTML = '';
  for (const a of listAnalyzers()) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = a.name;
    opt.disabled = a.enabled === false;
    sel.appendChild(opt);
  }
  sel.value = getAnalyzer(current)?.enabled !== false ? current : 'sports';
}
const reframer = new Reframer(glCanvas);
const ASPECTS = { '9:16': [540, 960], '16:9': [960, 540], '1:1': [720, 720], '4:5': [720, 900] };

const state = {
  file: null, objectUrl: null, sourceUrl: null, duration: 0,
  visual: [], audio: [], semantic: [], scores: [], cueScores: [],
  sourceCues: [], cues: [], segments: [], rallies: [],
  analyzing: false, cancelAnalysis: false, exporting: false, cancelExport: false,
  previewEnd: null, audioCtx: null, streamDest: null, cuesManual: false,
  loadedFile: null, travelClips: [], stops: [], sourceUrls: new Map(),
  followTrack: null, poseSamples: null,
  danceSeed: null, // picked/manual seed {t, cx, cy, bboxW, bboxH, manual?} or null
  picker: null,    // {t, people, selectedIndex, manualPoint} at pick moment
  pickerVisible: false, // stays open while paused until play/analyze/export/close
};

function params() {
  return {
    mode: +$('modeSel').value, zoom: +$('zoom').value,
    panX: +$('panX').value, panY: +$('panY').value,
    yawDeg: +$('yaw').value, pitchDeg: +$('pitch').value, fovDeg: +$('fov').value,
  };
}
const canvasAspect = () => glCanvas.width / glCanvas.height;
const videoAspect = () => (video.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9);
const followActive = () => !!(state.followTrack?.length && $('followLock')?.checked);
/** Manual slider params, overridden per-frame by the follow track when locked on. */
function effectiveParams() {
  const base = params();
  if (!followActive()) return base;
  return followParamsAt(state.followTrack, video.currentTime, base, {
    canvasAspect: canvasAspect(), videoAspect: videoAspect(),
  });
}
/** Preview-only locked-person box (DOM overlay; never drawn into export canvas). */
function updateLockOverlay(p) {
  const overlay = $('lockOverlay');
  // The person picker overlay takes over the stage at the pick moment.
  if (!$('personPicker').hidden) { overlay.hidden = true; return; }
  const k = state.followTrack?.length ? trackAt(state.followTrack, video.currentTime) : null;
  if (!k) { overlay.hidden = true; return; }
  overlay.hidden = false;
  overlay.style.opacity = followActive() ? '1' : '0.45';
  if (p.mode === 1) { // 360: person is centered by yaw/pitch follow; approximate box
    overlay.style.left = '50%'; overlay.style.top = '50%';
    overlay.style.width = '34%'; overlay.style.height = '62%';
    return;
  }
  const { winW, winH } = cropWindow(p.zoom, canvasAspect(), videoAspect());
  const centerX = 0.5 + p.panX * (0.5 - winW / 2);
  const centerY = 0.5 - p.panY * (0.5 - winH / 2); // source-space center (see dance.panForCenter)
  overlay.style.left = `${clamp(0.5 + (k.cx - centerX) / winW, -0.2, 1.2) * 100}%`;
  overlay.style.top = `${clamp(0.5 + (k.cy - centerY) / winH, -0.2, 1.2) * 100}%`;
  overlay.style.width = `${clamp((k.bboxW || 0.3) / winW, 0.04, 1.4) * 100}%`;
  overlay.style.height = `${clamp((k.bboxH || 0.6) / winH, 0.04, 1.4) * 100}%`;
}
function setAspect() {
  const [w, h] = ASPECTS[$('aspectSel').value];
  glCanvas.width = w; glCanvas.height = h;
}
function syncLabels() {
  $('zoomVal').textContent = (+$('zoom').value).toFixed(2) + 'x';
  $('panXVal').textContent = (+$('panX').value).toFixed(2);
  $('panYVal').textContent = (+$('panY').value).toFixed(2);
  $('yawVal').textContent = $('yaw').value + '°';
  $('pitchVal').textContent = $('pitch').value + '°';
  $('fovVal').textContent = $('fov').value + '°';
  $('subSizeVal').textContent = $('subSize').value + 'px';
  $('subtitleOverlay').style.fontSize = $('subSize').value + 'px';
  if ($('followSmoothVal')) $('followSmoothVal').textContent = $('followSmooth').value + '%';
}
['zoom','panX','panY','yaw','pitch','fov','subSize'].forEach((id) => $(id).addEventListener('input', syncLabels));
// Manual reframing takes over from the follow lock.
['zoom','panX','panY','yaw','pitch','fov'].forEach((id) => $(id).addEventListener('input', () => {
  if (followActive()) $('followLock').checked = false;
}));
$('aspectSel').addEventListener('change', () => {
  setAspect();
  // Follow zoom depends on output aspect; recompute from cached pose samples.
  if ($('presetSel').value === 'dance' && state.poseSamples)
    rescoreAndSelect(true).catch(() => {});
});
setAspect(); syncLabels();

// ---------- loading ----------
function loadSource(src, label) {
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = src.startsWith('blob:') ? src : null;
  state.sourceUrl = src.startsWith('blob:') ? null : src;
  video.src = src;
  $('videoInfo').textContent = `載入中：${label} …`;
  state.segments = []; state.scores = [];
  state.followTrack = null; state.poseSamples = null;
  clearPersonPicker(); // a picked person belongs to the previous video
  renderSegments(); drawTimeline();
}
function loadFile(file) {
  if (!file) return;
  state.file = file; state.loadedFile = file;
  $('ytNote').hidden = true;
  loadSource(URL.createObjectURL(file), `${file.name}（${(file.size / 1048576).toFixed(1)} MB）`);
}
$('fileInput').addEventListener('change', (e) => loadFile(e.target.files[0]));
const dz = $('dropZone');
['dragover','dragenter'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
['dragleave','drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
dz.addEventListener('drop', (e) => loadFile(e.dataTransfer.files[0]));
$('urlBtn').addEventListener('click', () => {
  const url = $('urlInput').value.trim();
  if (!url) return;
  if (/(youtube\.com|youtu\.be)/i.test(url)) { $('ytNote').hidden = false; return; }
  $('ytNote').hidden = true;
  state.file = null;
  loadSource(url, url);
});
video.addEventListener('loadedmetadata', () => {
  state.duration = video.duration || 0;
  $('videoInfo').textContent =
    `已載入：${video.videoWidth}×${video.videoHeight}，長度 ${formatTime(state.duration)}` +
    (video.videoWidth / video.videoHeight >= 1.9 ? '（疑似 360/超廣角，可切換模式）' : '');
  $('analyzeBtn').disabled = false;
  $('exportBtn').disabled = false;
});
video.addEventListener('error', () => {
  $('videoInfo').textContent = '影片載入失敗：格式不支援，或網址不允許 CORS。請改用本機 MP4/WebM 檔。';
});

// ---------- preview ----------
$('playBtn').addEventListener('click', () => { ensureAudioGraph(); video.paused ? video.play() : video.pause(); });
$('seekBar').addEventListener('input', () => {
  if (state.duration) video.currentTime = ($('seekBar').value / 1000) * state.duration;
});
let dragging = null;
glCanvas.addEventListener('pointerdown', (e) => {
  dragging = { startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY,
    at: performance.now(), active: false };
  try { glCanvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
});
glCanvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  // A tap (for dance person-picking) must not nudge the framing: only start
  // reframing once the pointer has clearly moved, then apply the full delta.
  if (!dragging.active &&
      Math.hypot(e.clientX - dragging.startX, e.clientY - dragging.startY) < 7) return;
  dragging.active = true;
  if (followActive()) $('followLock').checked = false; // manual drag overrides follow
  const dx = (e.clientX - dragging.x) / glCanvas.clientWidth, dy = (e.clientY - dragging.y) / glCanvas.clientHeight;
  dragging.x = e.clientX; dragging.y = e.clientY;
  if (+$('modeSel').value === 1) {
    $('yaw').value = clamp(+$('yaw').value - dx * 180, -180, 180);
    $('pitch').value = clamp(+$('pitch').value + dy * 120, -85, 85);
  } else {
    $('panX').value = clamp(+$('panX').value - dx * 2, -1, 1);
    $('panY').value = clamp(+$('panY').value + dy * 2, -1, 1);
  }
  syncLabels();
});
glCanvas.addEventListener('pointerup', (e) => {
  const wasTap = dragging && !dragging.active && performance.now() - dragging.at < 800;
  dragging = null;
  // Dance mode: a simple tap on the preview person seeds the lock directly
  // (no need to open the picker first). Dragging still reframes, as before.
  if (wasTap && $('presetSel').value === 'dance') selectPreviewTap(e);
});
glCanvas.addEventListener('pointercancel', () => { dragging = null; });

function mappedTime(t) {
  let offset = 0;
  for (const seg of state.segments.filter((s) => s.include)) {
    if (t >= seg.start && t <= seg.end) return offset + (t - seg.start);
    offset += seg.end - seg.start;
  }
  return null;
}
function currentSubtitle() {
  if (!$('burnSubs').checked) return '';
  const mt = mappedTime(video.currentTime);
  if (mt != null) return state.cues.find((c) => mt >= c.start && mt <= c.end)?.text || '';
  return state.sourceCues.find((c) => video.currentTime >= c.start && video.currentTime <= c.end)?.text || '';
}
function renderLoop() {
  // Picker stays open while paused (seeking must not make taps vanish);
  // playback/analysis/export close it and the follow overlay takes over.
  if (state.analyzing || state.exporting || !video.paused) state.pickerVisible = false;
  $('personPicker').hidden = !(state.picker && state.pickerVisible);
  const p = effectiveParams();
  try {
    const plugin = getReframer(['flat-crop','equirect-360','ultrawide-pan'][p.mode]);
    plugin.render(reframer, video, p);
  } catch (e) { $('videoInfo').textContent = e.message; }
  updateLockOverlay(p);
  $('subtitleOverlay').textContent = currentSubtitle();
  if (state.duration) {
    $('seekBar').value = String(Math.round((video.currentTime / state.duration) * 1000));
    $('timeLabel').textContent = `${formatTime(video.currentTime)} / ${formatTime(state.duration)}`;
  }
  if (state.previewEnd != null && video.currentTime >= state.previewEnd) {
    video.pause(); state.previewEnd = null;
  }
  requestAnimationFrame(renderLoop);
}
requestAnimationFrame(renderLoop);

// ---------- analysis ----------
function seekTo(t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; video.removeEventListener('seeked', finish); resolve(); } };
    video.addEventListener('seeked', finish);
    video.currentTime = clamp(t, 0, Math.max(0, state.duration - 0.05));
    setTimeout(finish, 2000);
  });
}
async function analyzeVisual(onProgress) {
  return analyzeVisualEl(video, state.duration, onProgress, () => state.cancelAnalysis);
}
function seekEl(el, t, duration) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; el.removeEventListener('seeked', finish); resolve(); } };
    el.addEventListener('seeked', finish);
    el.currentTime = clamp(t, 0, Math.max(0, duration - 0.05));
    setTimeout(finish, 2000);
  });
}
async function analyzeVisualEl(el, duration, onProgress, isCancelled = () => false) {
  const step = duration <= 1800 ? 1 : duration <= 7200 ? 2 : 3;
  const n = Math.ceil(duration);
  const scores = new Array(n).fill(0);
  const c = document.createElement('canvas'); c.width = 96; c.height = 54;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  let prev = null, sampled = 0;
  const totalSamples = Math.ceil(duration / step);
  for (let t = 0; t < duration; t += step) {
    if (isCancelled()) throw new Error('已取消分析');
    await seekEl(el, t + 0.01, duration);
    ctx.drawImage(el, 0, 0, c.width, c.height);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    const gray = new Float32Array(c.width * c.height);
    for (let i = 0; i < gray.length; i++)
      gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    let score = 0;
    if (prev) {
      let diff = 0, changed = 0;
      for (let i = 0; i < gray.length; i++) {
        const d = Math.abs(gray[i] - prev[i]);
        diff += d; if (d > 25) changed++;
      }
      // Mean motion + fraction of strongly-changed pixels (scene change / action).
      score = diff / gray.length / 40 + (changed / gray.length) * 1.5;
    }
    prev = gray;
    for (let s = Math.floor(t); s < Math.min(n, t + step); s++) scores[s] = score;
    sampled++;
    if (sampled % 5 === 0 || sampled === totalSamples) onProgress(sampled / totalSamples, `畫面取樣 ${sampled}/${totalSamples}（每 ${step} 秒）`);
  }
  return scores;
}
async function analyzeAudio(onProgress) {
  const sizeCap = 800 * 1048576;
  let buf;
  if (state.file) {
    if (state.file.size > sizeCap) throw new Error(`檔案 ${(state.file.size / 1048576).toFixed(0)} MB 太大，略過音訊解碼（只用畫面分析）`);
    buf = await state.file.arrayBuffer();
  } else if (state.sourceUrl) {
    const res = await fetch(state.sourceUrl);
    if (!res.ok) throw new Error('無法下載音訊（CORS？），略過音訊分析');
    buf = await res.arrayBuffer();
    if (buf.byteLength > sizeCap) throw new Error('檔案太大，略過音訊解碼（只用畫面分析）');
  } else throw new Error('沒有可解碼的音訊來源');
  onProgress(0, '解碼音訊中（低取樣率，省記憶體）…');
  // Decode at 8 kHz: enough for loudness / ball-hit transients, far less RAM on long files.
  let audioBuf;
  try {
    const offline = new OfflineAudioContext(1, 1, 8000);
    audioBuf = await offline.decodeAudioData(buf);
  } catch {
    const ctx = new AudioContext();
    audioBuf = await ctx.decodeAudioData(buf);
    await ctx.close();
  }
  const n = Math.ceil(state.duration || audioBuf.duration);
  const rms = new Array(n).fill(0), peak = new Array(n).fill(0);
  const ch0 = audioBuf.getChannelData(0);
  const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;
  const perSec = audioBuf.sampleRate;
  for (let s = 0; s < n; s++) {
    const from = Math.floor(s * perSec), to = Math.min(ch0.length, Math.floor((s + 1) * perSec));
    let sum = 0, pk = 0, count = 0;
    for (let i = from; i < to; i += 4) { // stride: RMS estimate, much faster
      const v = ch1 ? (ch0[i] + ch1[i]) / 2 : ch0[i];
      sum += v * v; pk = Math.max(pk, Math.abs(v)); count++;
    }
    rms[s] = count ? Math.sqrt(sum / count) : 0;
    peak[s] = pk;
  }
  // Blend RMS (sustained energy) with peak (transients like ball hits).
  return rms.map((v, i) => v + 0.6 * peak[i]);
}

$('analyzeBtn').addEventListener('click', async () => {
  if (!state.duration || state.analyzing) return;
  state.analyzing = true; state.cancelAnalysis = false;
  $('analyzeBtn').disabled = true; $('cancelAnalyzeBtn').hidden = false;
  const prog = $('analyzeProgress'); prog.hidden = false; prog.value = 0;
  const status = (msg) => { $('analyzeStatus').textContent = msg; };
  const wasTime = video.currentTime;
  video.pause();
  try {
    if ($('presetSel').value === 'dance') {
      // Dance: audio (beat/peaks) + pose sampling. Visual sampling is skipped;
      // it only runs as a fallback if the pose model cannot load.
      try {
        state.audio = await analyzeAudio((p, m) => { prog.value = p * 0.2; status(m); });
      } catch (e) {
        state.audio = [];
        status(`音訊略過（${e.message}），繼續姿態追蹤…`);
      }
      state.poseSamples = null; // force fresh pose sampling on explicit run
      try {
        await rescoreAndSelect(true, {
          allowPoseSampling: true,
          onProgress: (p, m) => { prog.value = 0.2 + p * 0.8; status(m); },
        });
      } catch (e) {
        if (state.cancelAnalysis) throw e;
        status(`${e.message} 已改用一般模式分析（畫面＋音訊）作為 fallback。`);
        state.visual = await analyzeVisual((p, m) => { prog.value = p; status(m); });
        await rescoreAndSelect(true, { forceAnalyzerId: 'general' });
      }
    } else {
      state.visual = await analyzeVisual((p, m) => { prog.value = p * 0.75; status(m); });
      try {
        state.audio = await analyzeAudio((p, m) => { prog.value = 0.75 + p * 0.25; status(m); });
        status('分析完成（畫面＋音訊）。');
      } catch (e) {
        state.audio = [];
        status(`分析完成（僅畫面）：${e.message}`);
      }
      await rescoreAndSelect(true);
    }
    prog.value = 1;
  } catch (e) {
    status(e.message);
  } finally {
    state.analyzing = false;
    $('analyzeBtn').disabled = false; $('cancelAnalyzeBtn').hidden = true;
    await seekTo(wasTime);
  }
});
$('cancelAnalyzeBtn').addEventListener('click', () => { state.cancelAnalysis = true; });

// ---------- scoring & selection ----------
async function rescoreAndSelect(regenScript = false, opts = {}) {
  const analyzerId = opts.forceAnalyzerId || $('presetSel').value;
  const isDance = analyzerId === 'dance';
  if (!isDance && !state.visual.length && !state.audio.length) return;
  if (isDance && !state.poseSamples && !opts.allowPoseSampling) {
    // Never download the pose model just because the preset was selected;
    // only an explicit analysis run may do that.
    $('analyzeStatus').textContent = '跳舞鎖定：按「開始本地分析」載入姿態模型並追蹤舞者（首次需連網下載數 MB）。';
    return;
  }
  const sem = semanticScores(state.sourceCues, $('intent').value, state.duration);
  state.semantic = sem.scores; state.cueScores = sem.cueScores;
  const target = clamp(+$('targetSec').value || 60, 5, 1800);
  const minLen = +$('minLen').value || 4, maxLen = +$('maxLen').value || 25;
  const analyzer = getAnalyzer(analyzerId) || getAnalyzer('general');
  const result = await analyzer.analyze({
    visual: state.visual, audio: state.audio, semantic: state.semantic,
    duration: state.duration, target, minLen, maxLen, intent: $('intent').value,
    // Extended ctx (backward-compatible): async analyzers may sample the
    // video themselves. Pose samples are cached so target/strategy/smoothing
    // changes re-score instantly without re-running detection.
    video,
    options: {
      lockStrategy: $('lockStrategy')?.value || 'largest',
      seed: state.danceSeed,
      smoothing: (+($('followSmooth')?.value ?? 60)) / 100,
      canvasAspect: canvasAspect(), videoAspect: videoAspect(),
    },
    samplePoseTrack: async ({ onProgress, isCancelled } = {}) => {
      if (!state.poseSamples) {
        state.poseSamples = await samplePoseTrack(video, state.duration, {
          onProgress: onProgress || opts.onProgress,
          isCancelled: isCancelled || (() => state.cancelAnalysis),
        });
      }
      return state.poseSamples;
    },
    onProgress: opts.onProgress,
    isCancelled: () => state.cancelAnalysis,
  });
  state.scores = result.scores; state.rallies = result.rallies || [];
  state.segments = result.segments;
  state.followTrack = result.track?.length ? result.track : null;
  if (state.followTrack) $('followLock').checked = true;
  if (result.note) {
    $('analyzeStatus').textContent = isDance
      ? result.note : $('analyzeStatus').textContent + ' ' + result.note;
  }
  state.segments.forEach((seg) => { seg.caption = defaultCaption(seg); });
  state.cuesManual = false;
  renderSegments(); drawTimeline(); refreshCuesFromSource();
  if (regenScript) regenScriptText();
}
function syncDanceOptions() {
  $('danceOptions').hidden = $('presetSel').value !== 'dance';
}
document.querySelectorAll('.preset').forEach((b) => b.addEventListener('click', () => {
  $('targetSec').value = b.dataset.target; rescoreAndSelect(true).catch(() => {});
}));
['targetSec','minLen','maxLen'].forEach((id) =>
  $(id).addEventListener('change', () => rescoreAndSelect(true).catch(() => {})));
$('presetSel').addEventListener('change', () => {
  syncDanceOptions();
  rescoreAndSelect(true).catch((e) => { $('analyzeStatus').textContent = e.message; });
});
['lockStrategy','followSmooth'].forEach((id) =>
  $(id).addEventListener('change', () => rescoreAndSelect(true).catch(() => {})));
$('followSmooth').addEventListener('input', syncLabels);
$('intent').addEventListener('change', () => rescoreAndSelect(true).catch(() => {}));
syncDanceOptions();

// ---------- dance person picker: choose who to lock, up front ----------
// Mapping approach: the picker shows the captured FULL source frame
// fit-to-stage (not the reframed crop), so numbered boxes are simply the
// normalized bbox coordinates — correct under any aspect/crop/360 setting.
// The overlay + thumbnails are DOM only and never enter the export canvas.
const PICK_HINT = '先把預覽拖到舞者清楚入鏡的時間點，再按「選擇要鎖的人」，點選畫面上的人物；沒被框到？直接點他。直接點預覽畫面裡的人也可以。未選擇時依上方鎖定策略自動抓人。';
function clearPersonPicker() {
  state.danceSeed = null;
  state.picker = null;
  state.pickerVisible = false;
  $('personPicker').hidden = true;
  $('pickerBoxes').innerHTML = '';
  $('personThumbs').innerHTML = '';
  $('clearSeedBtn').hidden = true;
  $('pickStatus').textContent = PICK_HINT;
}
function positionHint(cx) { return cx < 0.38 ? '左' : cx > 0.62 ? '右' : '中'; }
function personThumbnail(frame, m) {
  const padX = m.bboxW * 0.18, padY = m.bboxH * 0.08;
  const x0 = clamp(m.minX - padX, 0, 1), x1 = clamp(m.maxX + padX, 0, 1);
  const y0 = clamp(m.minY - padY, 0, 1), y1 = clamp(m.maxY + padY, 0, 1);
  const c = document.createElement('canvas');
  c.width = 144; c.height = 192;
  c.getContext('2d').drawImage(frame,
    x0 * frame.width, y0 * frame.height,
    Math.max(2, (x1 - x0) * frame.width), Math.max(2, (y1 - y0) * frame.height),
    0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.8);
}
function renderPickerPeople() {
  const picker = state.picker;
  const boxes = $('pickerBoxes'), thumbs = $('personThumbs');
  boxes.innerHTML = ''; thumbs.innerHTML = '';
  picker.people.forEach((m, i) => {
    const selected = picker.selectedIndex === i;
    const box = document.createElement('button');
    box.className = 'pickerBox' + (selected ? ' selected' : '');
    box.style.left = `${clamp(m.minX, 0, 1) * 100}%`;
    box.style.top = `${clamp(m.minY, 0, 1) * 100}%`;
    box.style.width = `${clamp(m.bboxW, 0.03, 1) * 100}%`;
    box.style.height = `${clamp(m.bboxH, 0.03, 1) * 100}%`;
    box.innerHTML = `<span>人物 ${i + 1}</span>`;
    box.setAttribute('aria-label', `選擇人物 ${i + 1}（${positionHint(m.cx)}）`);
    box.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation(); // detected-person tap must not become a manual point
      selectPickedPerson(i);
    });
    boxes.appendChild(box);

    const thumb = document.createElement('button');
    thumb.className = 'personThumb' + (selected ? ' selected' : '');
    thumb.innerHTML = `<img alt=""><span>人物 ${i + 1} · ${positionHint(m.cx)}</span>`;
    thumb.querySelector('img').src = personThumbnail(picker.frame, m);
    thumb.addEventListener('click', () => selectPickedPerson(i));
    thumbs.appendChild(thumb);
  });
  if (picker.manualPoint) {
    const marker = document.createElement('div');
    marker.className = 'pickerManualMarker';
    marker.style.left = `${picker.manualPoint.cx * 100}%`;
    marker.style.top = `${picker.manualPoint.cy * 100}%`;
    marker.style.width = `${clamp(state.danceSeed?.bboxW || 0.18, 0.03, 1) * 100}%`;
    marker.style.height = `${clamp(state.danceSeed?.bboxH || 0.55, 0.03, 1) * 100}%`;
    marker.innerHTML = '<span>手動指定</span>';
    boxes.appendChild(marker);
  }
}
async function applyDanceSeed(base) {
  renderPickerPeople();
  $('clearSeedBtn').hidden = false;
  if (state.poseSamples && $('presetSel').value === 'dance') {
    // Analysis already ran: re-lock from cached samples, no re-detection.
    $('pickStatus').textContent = `${base}，用已快取的姿態取樣重新鎖定中…`;
    try {
      await rescoreAndSelect(true);
      $('pickStatus').textContent = `${base}，已重新鎖定並更新選段／跟隨（不需重跑偵測）。`;
    } catch (e) {
      $('pickStatus').textContent = `${base}，但重新鎖定失敗：${e.message}`;
    }
  } else {
    $('pickStatus').textContent = `${base}。按「開始本地分析」後會鎖定此人，並從這個時間點往前、往後追蹤。`;
  }
}
async function selectPickedPerson(i) {
  try {
    const picker = state.picker;
    if (!picker?.people[i]) return;
    picker.selectedIndex = i;
    picker.manualPoint = null;
    const m = picker.people[i];
    state.danceSeed = { t: picker.t, cx: m.cx, cy: m.cy, bboxW: m.bboxW, bboxH: m.bboxH };
    state.pickerVisible = true;
    await applyDanceSeed(`已選擇人物 ${i + 1}（${formatTime(picker.t)} 處）`);
  } catch (e) {
    $('pickStatus').textContent = `選擇人物失敗：${e.message}。可直接點畫面裡的人手動指定。`;
  }
}
async function selectManualPoint(cx, cy) {
  try {
    const picker = state.picker;
    if (!picker) return;
    picker.selectedIndex = -1;
    picker.manualPoint = { cx, cy };
    state.danceSeed = makeManualSeed({ t: picker.t, cx, cy, people: picker.people });
    state.pickerVisible = true;
    $('personPicker').hidden = false;
    // Immediate feedback (marker + status) before any async rescore.
    renderPickerPeople();
    $('clearSeedBtn').hidden = false;
    $('pickStatus').textContent =
      `已手動指定鎖定位置（${formatTime(picker.t)} 處），分析時會追蹤最接近此位置的人`;
    await applyDanceSeed(
      `已手動指定鎖定位置（${formatTime(picker.t)} 處），分析時會追蹤最接近此位置的人`);
  } catch (e) {
    $('pickStatus').textContent = `手動指定失敗：${e.message}。請再點一次畫面裡的人。`;
  }
}
/** Capture the current video frame into the picker (full source frame). */
function capturePickerFrame() {
  const scale = Math.min(1, 1280 / Math.max(1, video.videoWidth));
  const frame = document.createElement('canvas');
  frame.width = Math.max(2, Math.round(video.videoWidth * scale));
  frame.height = Math.max(2, Math.round(video.videoHeight * scale));
  frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  const pickerCanvas = $('pickerFrame');
  pickerCanvas.width = frame.width; pickerCanvas.height = frame.height;
  pickerCanvas.getContext('2d').drawImage(frame, 0, 0);
  return frame;
}
/**
 * Tap on the main WebGL preview (dance mode): seed the lock at the tapped
 * person without opening the picker first, then show the picker overlay
 * with the manual marker so the tap is visibly confirmed.
 */
async function selectPreviewTap(e) {
  try {
    if (!state.duration || !video.videoWidth) {
      $('pickStatus').textContent = '請先載入影片，再直接點預覽畫面裡要鎖的人。';
      return;
    }
    if (state.analyzing || state.exporting) {
      $('pickStatus').textContent = '分析／匯出進行中，完成後再點選要鎖的人。';
      return;
    }
    const rect = glCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const { cx, cy } = previewTapToSource({
      dx: (e.clientX - rect.left) / rect.width,
      dy: (e.clientY - rect.top) / rect.height,
      params: effectiveParams(), canvasAspect: canvasAspect(), videoAspect: videoAspect(),
    });
    video.pause();
    state.previewEnd = null;
    const t = video.currentTime;
    // Reuse detected people when tapping at the same moment the picker
    // already analyzed; otherwise start a fresh manual-only picker.
    if (!state.picker || Math.abs(state.picker.t - t) > 0.35) {
      state.picker = { t, people: [], frame: capturePickerFrame(),
        selectedIndex: -1, manualPoint: null };
    }
    state.pickerVisible = true;
    $('personPicker').hidden = false;
    await selectManualPoint(cx, cy);
  } catch (err) {
    $('pickStatus').textContent = `點選失敗：${err.message}。請按「選擇要鎖的人」再點畫面裡的人。`;
  }
}
// Manual fallback: tapping anywhere on the picker overlay sets a seed point,
// even when the detector missed that dancer entirely (the reported
// group-dance case: only one person boxed, target second-from-right).
// Handler is on the whole overlay (not just the frame) so no tap is silent.
$('personPicker').addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return; // boxes / close handle themselves
  if (!state.picker) {
    $('pickStatus').textContent = '請先按「選擇要鎖的人」，或直接點預覽畫面裡的人。';
    return;
  }
  const rect = $('pickerFrameWrap').getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dx = (e.clientX - rect.left) / rect.width;
  const dy = (e.clientY - rect.top) / rect.height;
  if (dx < 0 || dx > 1 || dy < 0 || dy > 1) {
    // Tapped the dark area / hint below the frame: say so instead of nothing.
    $('pickerHint').textContent = '👆 請點畫面裡的人（上方完整畫面內），沒被框到也可以直接點他';
    $('pickStatus').textContent = '剛才點在畫面外了：請點上方完整畫面裡要鎖的人。';
    return;
  }
  $('pickerHint').textContent = '👆 點選要鎖定的人（或點下方縮圖）；沒被框到？直接點他';
  selectManualPoint(clamp(dx, 0, 1), clamp(dy, 0, 1));
});
$('pickerCloseBtn').addEventListener('pointerdown', (e) => e.stopPropagation());
$('pickerCloseBtn').addEventListener('click', () => {
  state.pickerVisible = false;
  $('personPicker').hidden = true;
  $('pickStatus').textContent = state.danceSeed
    ? '已關閉選人畫面，鎖定選擇保留。按「開始本地分析」即可，或再按「選擇要鎖的人」重新選。'
    : PICK_HINT;
});
// Seeking while the picker is open keeps it (and the seed) — just note that
// the shown frame is still the pick moment.
video.addEventListener('seeked', () => {
  if (state.picker && state.pickerVisible &&
      Math.abs(video.currentTime - state.picker.t) > 0.35) {
    $('pickerHint').textContent =
      `👆 畫面停在 ${formatTime(state.picker.t)} 的選人時刻（鎖定時間不變）；點畫面裡的人可改選，或按右上「關閉」`;
  }
});
$('pickPersonBtn').addEventListener('click', async () => {
  const status = (m) => { $('pickStatus').textContent = m; };
  if (!state.duration || !video.videoWidth) {
    status('請先載入影片，把預覽拖到舞者清楚入鏡的時間點，再選擇要鎖的人。');
    return;
  }
  if (state.analyzing || state.exporting) { status('分析／匯出進行中，完成後再選人。'); return; }
  video.pause();
  state.previewEnd = null;
  $('pickPersonBtn').disabled = true;
  status('偵測目前畫面的人物中…');
  try {
    const { t, poses, frame } = await detectPosesAtCurrentFrame(video, {
      onProgress: (_p, m) => status(m),
    });
    // Number people left-to-right so boxes/thumbnails read naturally.
    const people = poses.map(poseMetrics).filter(Boolean).sort((a, b) => a.cx - b.cx);
    // Even with 0/1 detections, keep the full frame open: the user can tap
    // the missed dancer directly to create a manual seed.
    const pickerCanvas = $('pickerFrame');
    pickerCanvas.width = frame.width; pickerCanvas.height = frame.height;
    pickerCanvas.getContext('2d').drawImage(frame, 0, 0);
    // Keep the previous selection highlighted if re-picking at the same moment.
    const prevSeed = state.danceSeed;
    state.picker = { t, people, frame, selectedIndex: -1, manualPoint: null };
    if (prevSeed && Math.abs(prevSeed.t - t) <= 0.35) {
      if (prevSeed.manual) {
        state.picker.manualPoint = { cx: prevSeed.cx, cy: prevSeed.cy };
      } else {
        let best = -1, bestDist = Infinity;
        people.forEach((m, i) => {
          const d = Math.hypot(m.cx - prevSeed.cx, m.cy - prevSeed.cy);
          if (d < bestDist) { bestDist = d; best = i; }
        });
        if (best >= 0 && bestDist <= 0.25) state.picker.selectedIndex = best;
      }
    }
    renderPickerPeople();
    state.pickerVisible = true;
    $('personPicker').hidden = false;
    document.querySelector('.stageWrap').scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (!people.length) {
      status(`在 ${formatTime(t)} 找到 0 人。沒被框到？直接點他（點畫面上要鎖的人），或換一個舞者全身清楚入鏡的時間點再試。`);
    } else if (people.length === 1) {
      status(`在 ${formatTime(t)} 找到 1 人。請點選要鎖定的人；沒被框到？直接點他（例如右邊第二個），或換個時間點再偵測。`);
    } else {
      status(`在 ${formatTime(t)} 找到 ${people.length} 人，請點選要鎖定的人（畫面上的編號框或下方縮圖）；沒被框到？直接點他。`);
    }
  } catch (e) {
    // Model load / detection failure: strategy-based analysis still works.
    status(`${e.message} 你仍可直接按「開始本地分析」，用上方鎖定策略自動抓人。`);
  } finally {
    $('pickPersonBtn').disabled = false;
  }
});
$('clearSeedBtn').addEventListener('click', async () => {
  const hadCache = !!state.poseSamples;
  clearPersonPicker();
  $('pickStatus').textContent = '已清除選擇，改用上方鎖定策略自動抓人。';
  if (hadCache && $('presetSel').value === 'dance') {
    try { await rescoreAndSelect(true); } catch { /* status already explains */ }
  }
});

function defaultCaption(seg) {
  const cue = state.sourceCues.find((c) => c.end > seg.start && c.start < seg.end);
  if (cue) return cue.text;
  if ($('presetSel').value === 'sports') return describeSportsSegment(seg, normalize(state.audio));
  if ($('presetSel').value === 'dance') return describeDanceSegment(seg);
  const intent = $('intent').value.trim();
  return intent ? `${intent}｜${formatTime(seg.start)}–${formatTime(seg.end)}`
    : `片段 ${formatTime(seg.start)}–${formatTime(seg.end)}`;
}
function includedSegments() { return state.segments.filter((s) => s.include && s.end > s.start); }
function renderSegments() {
  const wrap = $('segmentList');
  wrap.innerHTML = '';
  state.segments.forEach((seg, i) => {
    const div = document.createElement('div'); div.className = 'seg';
    const desc = $('presetSel').value === 'sports'
      ? describeSportsSegment(seg, normalize(state.audio))
      : $('presetSel').value === 'dance' ? describeDanceSegment(seg) : '';
    div.innerHTML = `
      <label class="check"><input type="checkbox" ${seg.include ? 'checked' : ''}> #${i + 1}</label>
      <span>${formatTime(seg.start)}–${formatTime(seg.end)}</span>
      <label>起 <input type="number" step="0.5" min="0" value="${seg.start.toFixed(1)}"></label>
      <label>訖 <input type="number" step="0.5" min="0" value="${seg.end.toFixed(1)}"></label>
      <span class="score">${(seg.score ?? 0).toFixed(2)}</span>
      <span class="reason">${desc}</span>
      <label style="flex:1;min-width:180px">Caption <input type="text" class="captionIn" value=""></label>
      <button class="btn secondary">▶ 預覽</button>`;
    const [check, startIn, endIn] = [div.querySelector('input[type=checkbox]'),
      ...div.querySelectorAll('input[type=number]')];
    check.addEventListener('change', () => { seg.include = check.checked; onSegmentsEdited(); });
    startIn.addEventListener('change', () => { seg.start = clamp(+startIn.value || 0, 0, state.duration); onSegmentsEdited(); renderSegments(); });
    endIn.addEventListener('change', () => { seg.end = clamp(+endIn.value || seg.start, seg.start, state.duration); onSegmentsEdited(); renderSegments(); });
    const capIn = div.querySelector('.captionIn');
    capIn.value = seg.caption || '';
    capIn.addEventListener('input', () => { seg.caption = capIn.value; if (!state.cuesManual) refreshCuesFromSource(); });
    div.querySelector('button').addEventListener('click', async () => {
      ensureAudioGraph(); await ensureSegmentSource(seg); await seekTo(seg.start);
      state.previewEnd = seg.end; video.play();
    });
    wrap.appendChild(div);
  });
  const total = includedSegments().reduce((a, s) => a + s.end - s.start, 0);
  $('segmentSummary').textContent = state.segments.length
    ? `已選 ${includedSegments().length}/${state.segments.length} 段，合計 ${total.toFixed(1)} 秒（目標 ${$('targetSec').value} 秒）。`
    : '尚無片段：先載入影片並開始分析。';
}
function onSegmentsEdited() { renderSummaryOnly(); drawTimeline(); refreshCuesFromSource(); }
function renderSummaryOnly() {
  const total = includedSegments().reduce((a, s) => a + s.end - s.start, 0);
  $('segmentSummary').textContent = `已選 ${includedSegments().length}/${state.segments.length} 段，合計 ${total.toFixed(1)} 秒（目標 ${$('targetSec').value} 秒）。`;
}
function drawTimeline() {
  const c = $('timeline'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#12131a'; ctx.fillRect(0, 0, c.width, c.height);
  if (!state.scores.length || !state.duration) {
    ctx.fillStyle = '#9aa0b0'; ctx.font = '14px sans-serif';
    ctx.fillText('分析後這裡會顯示每秒亮點分數與已選片段', 16, 60);
    return;
  }
  const x = (t) => (t / state.duration) * c.width;
  ctx.fillStyle = 'rgba(62,207,142,.35)';
  for (const seg of includedSegments()) ctx.fillRect(x(seg.start), 0, Math.max(2, x(seg.end) - x(seg.start)), c.height);
  ctx.fillStyle = '#4da3ff';
  const bw = Math.max(1, c.width / state.scores.length);
  state.scores.forEach((v, i) => {
    const h = clamp(v, 0, 1) * (c.height - 18);
    ctx.fillRect(x(i), c.height - h, bw, h);
  });
  ctx.fillStyle = '#e8e9ee'; ctx.font = '12px sans-serif';
  ctx.fillText(`0:00`, 4, 14); ctx.fillText(formatTime(state.duration), c.width - 52, 14);
}
$('timeline').addEventListener('click', (e) => {
  if (!state.duration) return;
  const rect = e.target.getBoundingClientRect();
  seekTo(((e.clientX - rect.left) / rect.width) * state.duration);
});

// ---------- transcript / cues / script ----------
$('transcriptInput').addEventListener('change', async (e) => {
  const file = e.target.files[0]; if (!file) return;
  state.sourceCues = parseTranscript(await file.text(), file.name);
  $('transcriptInfo').textContent = `已匯入 ${state.sourceCues.length} 條字幕（${file.name}）。` +
    (/\.txt$/i.test(file.name) ? ' TXT 無時間軸，已用每行 4 秒合成。' : '');
  if (state.scores.length) rescoreAndSelect(true).catch(() => {}); else refreshCuesFromSource();
});
function refreshCuesFromSource() {
  if (state.sourceCues.length && includedSegments().length) {
    state.cues = remapCues(state.sourceCues, includedSegments());
  } else if (!state.cuesManual && includedSegments().length) {
    let offset = 0;
    state.cues = includedSegments().map((seg) => {
      const cue = { start: offset, end: offset + Math.min(4, seg.end - seg.start),
        text: seg.caption || defaultCaption(seg) };
      offset += seg.end - seg.start;
      return cue;
    });
  }
  renderCues();
}
function renderCues() {
  const wrap = $('cueList'); wrap.innerHTML = '';
  if (!state.cues.length) {
    wrap.innerHTML = '<p class="hint">尚無新片字幕：匯入字幕檔、按「用片段描述產生字幕」，或手動新增。</p>';
    return;
  }
  state.cues.forEach((cue, i) => {
    const div = document.createElement('div'); div.className = 'cue';
    div.innerHTML = `
      <label>起 <input type="number" step="0.1" min="0" value="${cue.start.toFixed(1)}"></label>
      <label>訖 <input type="number" step="0.1" min="0" value="${cue.end.toFixed(1)}"></label>
      <input type="text" value="">
      <button class="btn secondary">刪除</button>`;
    const [sIn, eIn] = div.querySelectorAll('input[type=number]');
    const tIn = div.querySelector('input[type=text]');
    tIn.value = cue.text;
    sIn.addEventListener('change', () => { cue.start = Math.max(0, +sIn.value || 0); });
    eIn.addEventListener('change', () => { cue.end = Math.max(cue.start, +eIn.value || cue.start); });
    tIn.addEventListener('input', () => { cue.text = tIn.value; state.cuesManual = true; });
    div.querySelector('button').addEventListener('click', () => { state.cues.splice(i, 1); state.cuesManual = true; renderCues(); });
    wrap.appendChild(div);
  });
}
$('addCueBtn').addEventListener('click', () => {
  const last = state.cues[state.cues.length - 1];
  const start = last ? last.end : 0;
  state.cues.push({ start, end: start + 3, text: '新字幕' });
  state.cuesManual = true;
  renderCues();
});
$('scriptToCuesBtn').addEventListener('click', () => {
  const segs = includedSegments();
  if (!segs.length) { $('transcriptInfo').textContent = '先完成分析選段，才能用片段描述產生字幕。'; return; }
  let offset = 0;
  state.cues = segs.map((seg) => {
    const cue = {
      start: offset, end: offset + Math.min(3.5, seg.end - seg.start),
      text: seg.caption || defaultCaption(seg),
    };
    offset += seg.end - seg.start;
    return cue;
  });
  state.cuesManual = false;
  renderCues();
  $('transcriptInfo').textContent = `已用片段 caption 產生 ${state.cues.length} 條字幕，可直接編輯文字。`;
});
function regenScriptText() {
  $('scriptText').value = generateScript({
    intent: $('intent').value, target: +$('targetSec').value || 60,
    segments: includedSegments(), cues: state.sourceCues, cueScores: state.cueScores,
    mode: $('presetSel').value,
    signals: { visual: normalize(state.visual), audio: normalize(state.audio), audioNorm: normalize(state.audio) },
  });
}
$('regenScriptBtn').addEventListener('click', regenScriptText);
function download(name, content, type = 'text/plain;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('downloadSrtBtn').addEventListener('click', () =>
  download('dracoreel.srt', cuesToSrt([...state.cues].sort((a, b) => a.start - b.start))));
$('downloadScriptBtn').addEventListener('click', () =>
  download('dracoreel-caption-sheet.md', $('scriptText').value, 'text/markdown;charset=utf-8'));

// Optional LLM refinement: explicit click only, text only, key in localStorage.
for (const id of ['llmEndpoint','llmModel','llmKey']) {
  $(id).value = localStorage.getItem('dracoreel-' + id) || '';
  $(id).addEventListener('change', () => localStorage.setItem('dracoreel-' + id, $(id).value));
}
$('llmBtn').addEventListener('click', async () => {
  const endpoint = $('llmEndpoint').value.trim(), model = $('llmModel').value.trim(), key = $('llmKey').value.trim();
  if (!endpoint || !model || !$('scriptText').value) {
    $('llmStatus').textContent = '請先填 endpoint、model，並產生腳本。'; return;
  }
  $('llmStatus').textContent = '傳送腳本文字中…';
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model, temperature: 0.4,
        messages: [
          { role: 'system', content: '你是影片剪輯助理。用繁體中文精修這份剪輯腳本：保留所有時間戳與片段順序，讓每段描述更像可上字幕的文案，不要捏造未提供的內容。' },
          { role: 'user', content: `使用者需求：${$('intent').value || '（未填）'}\n\n${$('scriptText').value}` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`API 回應 ${res.status}`);
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('API 回應格式不符（需要 OpenAI 相容 chat completions）');
    $('scriptText').value = text;
    $('llmStatus').textContent = '已精修（可再手動編輯）。';
  } catch (e) {
    $('llmStatus').textContent = `精修失敗，本機腳本不受影響：${e.message}`;
  }
});

// ---------- export ----------
function ensureAudioGraph() {
  if (state.audioCtx) { state.audioCtx.resume(); return; }
  try {
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(video);
    src.connect(ctx.destination);
    state.streamDest = ctx.createMediaStreamDestination();
    src.connect(state.streamDest);
    state.audioCtx = ctx;
  } catch { /* e.g. already connected / unsupported: export will be silent */ }
}
function pickMime() {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  return candidates.find((m) => window.MediaRecorder?.isTypeSupported(m)) || '';
}
function drawSubtitle(ctx, w, h, text) {
  if (!text) return;
  const fontPx = Math.round((+$('subSize').value) * (w / 540));
  ctx.font = `700 ${fontPx}px system-ui, "Noto Sans TC", sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  const maxW = w * 0.88, lines = [];
  let line = '';
  for (const ch of text) {
    if (ctx.measureText(line + ch).width > maxW && line) { lines.push(line); line = ch; }
    else line += ch;
  }
  if (line) lines.push(line);
  lines.forEach((l, i) => {
    const y = h * 0.93 - (lines.length - 1 - i) * fontPx * 1.25;
    ctx.lineWidth = Math.max(3, fontPx / 8); ctx.strokeStyle = 'rgba(0,0,0,.85)';
    ctx.strokeText(l, w / 2, y);
    ctx.fillStyle = '#fff'; ctx.fillText(l, w / 2, y);
  });
}
$('exportBtn').addEventListener('click', async () => {
  const segs = includedSegments();
  if (!segs.length) { $('exportStatus').textContent = '尚無已選片段：先分析選段。'; return; }
  if (state.exporting) return;
  ensureAudioGraph();
  const mime = pickMime();
  if (!mime) { $('exportStatus').textContent = '此瀏覽器不支援 MediaRecorder，無法匯出。'; return; }
  const isMp4 = mime.startsWith('video/mp4');
  state.exporting = true; state.cancelExport = false;
  $('exportBtn').disabled = true; $('cancelExportBtn').hidden = false;
  const prog = $('exportProgress'); prog.hidden = false; prog.value = 0;
  $('downloadWrap').innerHTML = '';
  $('exportStatus').textContent = isMp4
    ? '即時錄製中（MP4）…請勿切換分頁。'
    : '此瀏覽器不支援 MP4 錄製，改輸出 WebM。即時錄製中…請勿切換分頁。';

  const out = document.createElement('canvas');
  out.width = glCanvas.width; out.height = glCanvas.height;
  const ctx = out.getContext('2d');
  const stream = out.captureStream(30);
  if (state.streamDest) state.streamDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((r) => { recorder.onstop = r; });

  const total = segs.reduce((a, s) => a + s.end - s.start, 0);
  let exported = 0, raf = 0;
  const drawFrame = () => {
    ctx.drawImage(glCanvas, 0, 0, out.width, out.height);
    drawSubtitle(ctx, out.width, out.height, currentSubtitle());
    raf = requestAnimationFrame(drawFrame);
  };
  try {
    recorder.start(250);
    drawFrame();
    for (const seg of segs) {
      if (state.cancelExport) break;
      await ensureSegmentSource(seg);
      await seekTo(seg.start);
      await video.play();
      const segStartExported = exported;
      while (!state.cancelExport && video.currentTime < seg.end && !video.ended) {
        prog.value = clamp((segStartExported + (video.currentTime - seg.start)) / total, 0, 1);
        await new Promise((r) => setTimeout(r, 50));
      }
      video.pause();
      exported += seg.end - seg.start;
      prog.value = clamp(exported / total, 0, 1);
    }
  } catch (e) {
    $('exportStatus').textContent = `匯出中斷：${e.message}`;
  } finally {
    cancelAnimationFrame(raf);
    if (recorder.state !== 'inactive') recorder.stop();
    await stopped;
    state.exporting = false;
    $('exportBtn').disabled = false; $('cancelExportBtn').hidden = true;
  }
  if (state.cancelExport) { $('exportStatus').textContent = '已取消匯出。'; return; }
  const blob = new Blob(chunks, { type: mime.split(';')[0] });
  const ext = isMp4 ? 'mp4' : 'webm';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dracoreel.${ext}`;
  a.textContent = `⬇ 下載 dracoreel.${ext}（${(blob.size / 1048576).toFixed(1)} MB）`;
  $('downloadWrap').appendChild(a);
  $('exportStatus').textContent = `匯出完成（${ext.toUpperCase()}，約 ${total.toFixed(0)} 秒）。`;
  prog.value = 1;
});
$('cancelExportBtn').addEventListener('click', () => { state.cancelExport = true; video.pause(); });

renderSegments(); renderCues(); drawTimeline();

// ---------- multi-source segments (travel mode) ----------
async function ensureSegmentSource(seg) {
  const file = seg?.source?.file;
  if (!file || state.loadedFile === file) return;
  if (!state.sourceUrls.has(file)) state.sourceUrls.set(file, URL.createObjectURL(file));
  state.loadedFile = file; state.file = file;
  video.src = state.sourceUrls.get(file);
  await new Promise((resolve) => {
    const done = () => { video.removeEventListener('loadedmetadata', done); resolve(); };
    video.addEventListener('loadedmetadata', done);
    setTimeout(done, 5000);
  });
}

// ---------- optional LLM: prompt re-rank + captions (click-only) ----------
async function llmChat(messages) {
  const endpoint = $('llmEndpoint').value.trim(), model = $('llmModel').value.trim(), key = $('llmKey').value.trim();
  if (!endpoint || !model) throw new Error('請先在 Caption 區設定 API endpoint 與 model');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model, temperature: 0.4, messages }),
  });
  if (!res.ok) throw new Error(`API 回應 ${res.status}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error('API 回應格式不符（需要 OpenAI 相容 chat completions）');
  return text;
}
$('llmRerankBtn').addEventListener('click', async () => {
  const segs = includedSegments();
  if (!segs.length) { $('rerankStatus').textContent = '先完成分析選段。'; return; }
  $('rerankStatus').textContent = '傳送 prompt＋片段資訊中…';
  try {
    const meta = segs.map((seg, i) => ({
      i, start: +seg.start.toFixed(1), end: +seg.end.toFixed(1),
      score: +(seg.score ?? 0).toFixed(2), caption: seg.caption || '',
      transcript: state.sourceCues.filter((c) => c.end > seg.start && c.start < seg.end)
        .map((c) => c.text).join(' ').slice(0, 200),
    }));
    const text = await llmChat([
      { role: 'system', content: '你是影片剪輯助理。依使用者 prompt 重新排序片段並為每段寫一句繁體中文 caption。只回 JSON：{"order":[原索引...],"captions":["..."]}，order 必須是全部索引的排列，captions 與 order 同序。不要捏造未提供的內容。' },
      { role: 'user', content: `剪輯需求 prompt：${$('intent').value || '（未填，依分數與內容排）'}\n片段：${JSON.stringify(meta)}` },
    ]);
    const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || '');
    const order = parsed.order, captions = parsed.captions || [];
    if (!Array.isArray(order) || order.length !== segs.length ||
        new Set(order).size !== segs.length || order.some((i) => i < 0 || i >= segs.length))
      throw new Error('API 回傳的排序不合法');
    const reordered = order.map((idx, pos) => {
      const seg = segs[idx];
      if (captions[pos]) seg.caption = String(captions[pos]);
      return seg;
    });
    const excluded = state.segments.filter((s) => !s.include);
    state.segments = [...reordered, ...excluded];
    state.cuesManual = false;
    renderSegments(); drawTimeline(); refreshCuesFromSource(); regenScriptText();
    $('rerankStatus').textContent = '已依 prompt 重排並更新 caption（可再手動編輯）。';
  } catch (e) {
    $('rerankStatus').textContent = `API 重排失敗，保留離線結果：${e.message}`;
  }
});

// ---------- optional LLM harness: LLM plans via local tools (draft, then apply) ----------
const REFRAME_IDS = ['flat-crop', 'equirect-360', 'ultrawide-pan'];
function bucketedScoreSummary() {
  if (!state.scores.length) return [];
  const bucket = Math.max(1, Math.ceil(state.scores.length / 60));
  const out = [];
  for (let i = 0; i < state.scores.length; i += bucket) {
    const slice = state.scores.slice(i, i + bucket);
    out.push(slice.reduce((a, v) => a + v, 0) / slice.length);
  }
  return out;
}
async function captureCandidateThumbnails(candidates) {
  const wasTime = video.currentTime, wasPaused = video.paused;
  const images = [];
  video.pause();
  try {
    for (const seg of candidates.slice(0, 8)) {
      try {
        await seekTo((seg.start + seg.end) / 2);
        const w = Math.min(512, video.videoWidth || 512);
        const h = Math.max(1, Math.round(w * (video.videoHeight / Math.max(1, video.videoWidth))));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(video, 0, 0, w, h);
        images.push(c.toDataURL('image/jpeg', 0.7));
      } catch { /* skip this frame, proceed with the rest */ }
    }
  } finally {
    await seekTo(wasTime);
    if (!wasPaused) video.play().catch(() => {});
  }
  return images;
}
$('harnessBtn').addEventListener('click', async () => {
  const endpoint = $('llmEndpoint').value.trim(), model = $('llmModel').value.trim(),
    key = $('llmKey').value.trim();
  const status = (m) => { $('harnessStatus').textContent = m; };
  if (!endpoint || !model) { status('請先填上方 API endpoint 與 model（Key 視服務而定，本機服務可留空）。'); return; }
  const candidates = includedSegments().length ? includedSegments() : state.segments;
  if (!state.duration || !candidates.length) {
    status('先載入影片並完成本地分析，才有候選片段給 LLM 規劃。'); return;
  }
  if (candidates.some((s) => s.source)) {
    status('Harness 目前用於單支影片；旅遊模式組裝的跨檔案片段請先用離線結果編輯。'); return;
  }
  const logEl = $('harnessLog');
  logEl.hidden = false; logEl.textContent = '';
  $('harnessPlan').hidden = true;
  state.harnessPlan = null;
  $('harnessBtn').disabled = true;
  const appendLog = (line) => { logEl.textContent += line + '\n'; logEl.scrollTop = logEl.scrollHeight; };
  try {
    let images = [];
    if ($('harnessImages').checked) {
      status('擷取候選片段抽樣畫面中…');
      images = await captureCandidateThumbnails(candidates);
      appendLog(images.length
        ? `已擷取 ${images.length} 張抽樣畫面（候選片段中點），將隨規劃請求傳送。`
        : '抽樣畫面擷取失敗，改以純文字 metadata 規劃。');
    }
    status('LLM Harness 規劃中（草稿，不會改動編輯器）…');
    const p = params();
    const { plan, steps } = await runHarness({
      endpoint, model, key,
      maxSteps: clamp(+$('harnessMaxSteps').value || 8, 1, 16),
      onEvent: (e) => appendLog(e.message),
      context: {
        duration: state.duration,
        target: clamp(+$('targetSec').value || 60, 5, 1800),
        intent: $('intent').value,
        analyzerId: $('presetSel').value,
        candidates: candidates.map((s) => ({
          start: s.start, end: s.end, score: s.score ?? 0, caption: s.caption || '',
        })),
        rallies: state.rallies,
        transcriptCues: state.sourceCues,
        transcriptExcerpt: state.sourceCues
          .map((c) => `[${formatTime(c.start)}] ${c.text}`).join('\n').slice(0, 4000),
        scoreSummary: bucketedScoreSummary(),
        currentReframe: { mode: REFRAME_IDS[p.mode], zoom: p.zoom, panX: p.panX,
          panY: p.panY, yawDeg: p.yawDeg, pitchDeg: p.pitchDeg, fovDeg: p.fovDeg },
        aspect: $('aspectSel').value,
        images,
      },
    });
    state.harnessPlan = plan;
    $('harnessSummary').textContent =
      `規劃完成（${steps} 步${plan.truncated ? '，達最大步驟、未呼叫 finish' : ''}）：` +
      `${plan.segments.length} 段、合計 ${plan.totalDuration}s（目標 ${plan.target}s）、` +
      `比例 ${plan.aspect}、構圖 ${plan.reframe.mode || '（不變）'}。` +
      (plan.summary ? `LLM 摘要：${plan.summary}` : '') +
      ' 套用前編輯器不會有任何變更，也不會自動匯出。';
    $('harnessPlan').hidden = false;
    status('草稿規劃已產生，請檢查後套用或捨棄。');
  } catch (e) {
    status(`${e.message}（編輯器維持離線結果）`);
    appendLog(`錯誤：${e.message}`);
  } finally {
    $('harnessBtn').disabled = false;
  }
});
$('harnessApplyBtn').addEventListener('click', () => {
  const plan = state.harnessPlan;
  if (!plan) return;
  $('targetSec').value = plan.target;
  if (ASPECTS[plan.aspect]) { $('aspectSel').value = plan.aspect; setAspect(); }
  const r = plan.reframe || {};
  if (REFRAME_IDS.includes(r.mode)) $('modeSel').value = String(REFRAME_IDS.indexOf(r.mode));
  const sliderFor = { zoom: 'zoom', panX: 'panX', panY: 'panY',
    yawDeg: 'yaw', pitchDeg: 'pitch', fovDeg: 'fov' };
  for (const [key, id] of Object.entries(sliderFor))
    if (typeof r[key] === 'number') $(id).value = r[key];
  syncLabels();
  state.segments = plan.segments.map((s) => ({
    start: s.start, end: s.end, score: s.score ?? 0, include: true,
    caption: s.caption || defaultCaption(s),
  }));
  state.cuesManual = false;
  renderSegments(); drawTimeline(); refreshCuesFromSource(); regenScriptText();
  $('harnessPlan').hidden = true;
  state.harnessPlan = null;
  $('harnessStatus').textContent = '已套用 LLM 規劃。請檢查片段／caption／構圖，確認後再按匯出（不會自動匯出）。';
});
$('harnessDiscardBtn').addEventListener('click', () => {
  state.harnessPlan = null;
  $('harnessPlan').hidden = true;
  $('harnessStatus').textContent = '已捨棄草稿規劃，編輯器維持原狀。';
});

// ---------- travel mode (lite) ----------
const travelVideo = document.createElement('video');
travelVideo.muted = true; travelVideo.playsInline = true; travelVideo.hidden = true;
document.body.appendChild(travelVideo);
function probeClip(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.preload = 'metadata';
    v.onloadedmetadata = () => resolve({ duration: v.duration || 0, width: v.videoWidth, height: v.videoHeight, url });
    v.onerror = () => resolve({ duration: 0, width: 0, height: 0, url });
    v.src = url;
  });
}
function stopDefaultName(stop, i) {
  const d = new Date(stop.startTime);
  const when = isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `停留點 ${i + 1} · ${when} · ${stop.clips.length} 支`;
}
function renderStops() {
  const wrap = $('stopList'); wrap.innerHTML = '';
  state.stops.forEach((stop, i) => {
    if (!stop.name) stop.name = stopDefaultName(stop, i);
    const div = document.createElement('div'); div.className = 'seg';
    const mapLink = stop.gps
      ? ` · <a href="https://www.openstreetmap.org/?mlat=${stop.gps.lat}&mlon=${stop.gps.lon}#map=15/${stop.gps.lat}/${stop.gps.lon}" target="_blank" rel="noopener">地圖</a> (${stop.gps.lat.toFixed(4)}, ${stop.gps.lon.toFixed(4)})`
      : ' · 無 GPS';
    div.innerHTML = `<label style="flex:1;min-width:200px">停留點名稱 <input type="text" value=""></label>
      <span class="reason">${stop.clips.map((c) => `${c.name}（${formatTime(c.duration)}）`).join('、')}${mapLink}</span>`;
    const input = div.querySelector('input');
    input.value = stop.name;
    input.addEventListener('input', () => { stop.name = input.value; });
    wrap.appendChild(div);
  });
  const has = state.stops.length > 0;
  $('travelBuildBtn').disabled = !has;
  $('nominatimBtn').disabled = !state.stops.some((s) => s.gps);
  $('visionBtn').disabled = !has;
}
function regroupStops() {
  state.stops = groupStops(state.travelClips, { gapMinutes: +$('travelGap').value || 45, distanceM: 500 });
  renderStops();
}
$('travelInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  $('travelStatus').textContent = `讀取 ${files.length} 支影片的 metadata…`;
  state.travelClips = [];
  for (const file of files) {
    const [meta, probe] = await Promise.all([readMp4Metadata(file), probeClip(file)]);
    state.travelClips.push({
      file, name: file.name, duration: probe.duration,
      width: probe.width, height: probe.height,
      time: meta.createdAt || file.lastModified, gps: meta.gps,
    });
  }
  regroupStops();
  const withGps = state.travelClips.filter((c) => c.gps).length;
  $('travelStatus').textContent =
    `${files.length} 支影片 → ${state.stops.length} 個停留點（${withGps} 支有 GPS）。編輯名稱後按組裝。`;
});
$('travelGap').addEventListener('change', regroupStops);

$('travelBuildBtn').addEventListener('click', async () => {
  if (!state.stops.length) return;
  const mode = $('travelMode').value;
  const target = clamp(+$('targetSec').value || 60, 5, 1800);
  const budgets = allocateDurations(state.stops, target, mode === 'highlights' ? 'weighted' : 'equal');
  const segments = [];
  $('travelBuildBtn').disabled = true;
  try {
    for (let si = 0; si < state.stops.length; si++) {
      const stop = state.stops[si], budget = budgets[si];
      const caption = stop.name || stopDefaultName(stop, si);
      if (mode === 'excerpt') {
        const clip = [...stop.clips].sort((a, b) => b.duration - a.duration)[0];
        const len = Math.min(budget, clip.duration);
        const start = Math.max(0, (clip.duration - len) / 2);
        segments.push({ start, end: start + len, score: 0.5, include: true, caption,
          source: { file: clip.file, name: clip.name } });
      } else if (mode === 'average') {
        const totalDur = stop.clips.reduce((a, c) => a + c.duration, 0) || 1;
        for (const clip of stop.clips) {
          const len = Math.min(clip.duration, (budget * clip.duration) / totalDur);
          if (len < 1) continue;
          const start = Math.max(0, (clip.duration - len) / 2);
          segments.push({ start, end: start + len, score: 0.5, include: true, caption,
            source: { file: clip.file, name: clip.name } });
        }
      } else { // highlights: quick visual analysis per clip
        const totalDur = stop.clips.reduce((a, c) => a + c.duration, 0) || 1;
        for (const clip of stop.clips) {
          const clipBudget = Math.max(3, (budget * clip.duration) / totalDur);
          if (clip.duration <= clipBudget) {
            segments.push({ start: 0, end: clip.duration, score: 0.6, include: true, caption,
              source: { file: clip.file, name: clip.name } });
            continue;
          }
          $('travelStatus').textContent = `分析 ${clip.name}（${stop.name}）…`;
          if (!state.sourceUrls.has(clip.file))
            state.sourceUrls.set(clip.file, URL.createObjectURL(clip.file));
          travelVideo.src = state.sourceUrls.get(clip.file);
          await new Promise((r) => { travelVideo.onloadedmetadata = r; setTimeout(r, 5000); });
          const visual = await analyzeVisualEl(travelVideo, clip.duration, () => {});
          const scores = combineScores({ visual }, clip.duration);
          const picked = selectSegments(scores,
            { target: clipBudget, minLen: 3, maxLen: Math.max(5, clipBudget), mergeGap: 2 });
          picked.forEach((seg) => segments.push({ ...seg, caption,
            source: { file: clip.file, name: clip.name } }));
        }
      }
    }
    state.segments = segments;
    state.followTrack = null; // travel segments span files; a dance track would be wrong here
    state.sourceCues = []; state.cuesManual = false;
    renderSegments(); refreshCuesFromSource(); regenScriptText();
    $('exportBtn').disabled = false;
    if (segments.length) { await ensureSegmentSource(segments[0]); await seekTo(segments[0].start); }
    const total = segments.reduce((a, s) => a + s.end - s.start, 0);
    $('travelStatus').textContent =
      `已組裝 ${segments.length} 段、合計 ${total.toFixed(1)} 秒（目標 ${target} 秒）。可編輯 caption 後直接匯出（跨檔案依序播放錄製）。`;
    document.getElementById('segmentList').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    $('travelStatus').textContent = `組裝失敗：${e.message}`;
  } finally {
    $('travelBuildBtn').disabled = false;
  }
});

$('nominatimBtn').addEventListener('click', async () => {
  $('travelStatus').textContent = '向 OpenStreetMap 反查地名中（傳送停留點座標）…';
  let done = 0;
  for (const stop of state.stops) {
    if (!stop.gps) continue;
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${stop.gps.lat}&lon=${stop.gps.lon}`,
        { headers: { Accept: 'application/json' } });
      const data = await res.json();
      if (data.display_name) { stop.name = data.display_name.split(',').slice(0, 3).join(', '); done++; }
    } catch { /* keep manual name */ }
  }
  renderStops();
  $('travelStatus').textContent = done ? `已反查 ${done} 個停留點地名（可再編輯）。` : '反查失敗，保留手動名稱。';
});

$('visionBtn').addEventListener('click', async () => {
  $('travelStatus').textContent = '擷取取樣畫面並傳送 API 猜地點中…';
  try {
    for (const stop of state.stops) {
      const clip = stop.clips[0];
      if (!state.sourceUrls.has(clip.file))
        state.sourceUrls.set(clip.file, URL.createObjectURL(clip.file));
      travelVideo.src = state.sourceUrls.get(clip.file);
      await new Promise((r) => { travelVideo.onloadedmetadata = r; setTimeout(r, 5000); });
      await seekEl(travelVideo, Math.min(1, clip.duration / 2), clip.duration);
      const c = document.createElement('canvas');
      c.width = 512; c.height = Math.round(512 * (travelVideo.videoHeight / Math.max(1, travelVideo.videoWidth)));
      c.getContext('2d').drawImage(travelVideo, 0, 0, c.width, c.height);
      const text = await llmChat([{
        role: 'user',
        content: [
          { type: 'text', text: '這是旅遊影片的取樣畫面。猜測拍攝地點，只回一個簡短繁體中文地名（不確定就回「未知地點」）。' },
          { type: 'image_url', image_url: { url: c.toDataURL('image/jpeg', 0.7) } },
        ],
      }]);
      const name = text.trim().split('\n')[0].slice(0, 60);
      if (name && name !== '未知地點') stop.name = name;
    }
    renderStops();
    $('travelStatus').textContent = '已用 API 猜測地點名稱（可能不準，請確認後編輯）。';
  } catch (e) {
    $('travelStatus').textContent = `地點猜測失敗，保留手動名稱：${e.message}`;
  }
});

// ---------- diffusion adapter stub: connectivity check only ----------
$('diffusionPingBtn').addEventListener('click', async () => {
  const endpoint = $('diffusionEndpoint').value.trim();
  if (!endpoint) { $('diffusionStatus').textContent = '先填你的外部服務網址（未設定＝停用）。'; return; }
  $('diffusionStatus').textContent = '檢查連線中…';
  try {
    const res = await fetch(endpoint, { method: 'GET' });
    $('diffusionStatus').textContent =
      `服務有回應（HTTP ${res.status}）。v0.1 僅檢查連線，不處理影片；離線 diffusion 流程見 docs/PLUGINS.md。`;
  } catch {
    $('diffusionStatus').textContent =
      '連不上（或被 CORS 擋下）。請確認服務已啟動且允許此來源；v0.1 不會用它處理影片。';
  }
});
