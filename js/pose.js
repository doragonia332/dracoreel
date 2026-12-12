// Browser-only pose sampling via MediaPipe Tasks Vision (PoseLandmarker).
//
// Loaded lazily and ONLY when the user runs the dance analyzer or person
// picker: the first run downloads the WASM runtime + pose model (several MB)
// from CDN. The offline core never touches this module. Video frames stay
// on-device; detection runs locally in the browser.
//
// Group dances need stronger multi-person detection than a single small
// full-frame pass: use the full model (lite fallback), up to 8 poses, lower
// confidence thresholds, larger frames, and overlapping tile crops whose
// landmarks are mapped back and de-duplicated (pure helpers in dance.js).
import { clamp } from './core.js';
import { POSE_TILES, mapTileLandmarks, mergePoseDetections, poseSamplePlan } from './dance.js';

const TASKS_VISION_VERSION = '0.10.14';
const BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/vision_bundle.mjs`;
const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;
// Standard Google MediaPipe model URLs. Full is materially better for
// several smaller dancers; lite remains a load fallback.
export const POSE_MODEL_URLS = Object.freeze([
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task',
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
]);

let landmarkerPromise = null;

async function createLandmarker(onProgress) {
  onProgress?.(0, '載入姿態模型中（首次需連網下載數 MB，之後瀏覽器會快取）…');
  let vision;
  try {
    vision = await import(/* @vite-ignore */ BUNDLE_URL);
  } catch (e) {
    throw new Error(`姿態模型載入失敗（CDN 連不上？）：${e.message}。跳舞鎖定需要首次連網下載模型；離線時請改用一般／運動模式。`);
  }
  const { FilesetResolver, PoseLandmarker } = vision;
  let fileset;
  try {
    fileset = await FilesetResolver.forVisionTasks(WASM_URL);
  } catch (e) {
    throw new Error(`姿態模型 WASM 載入失敗：${e.message}。請檢查網路後重試，或改用一般／運動模式。`);
  }
  const options = (modelAssetPath, delegate) => ({
    baseOptions: { modelAssetPath, delegate },
    runningMode: 'IMAGE',
    numPoses: 8,
    minPoseDetectionConfidence: 0.3,
    minPosePresenceConfidence: 0.3,
    minTrackingConfidence: 0.3,
  });
  const failures = [];
  for (const modelUrl of POSE_MODEL_URLS) {
    for (const delegate of ['GPU', 'CPU']) {
      try {
        return await PoseLandmarker.createFromOptions(fileset, options(modelUrl, delegate));
      } catch (e) {
        failures.push(`${modelUrl.includes('_full/') ? 'full' : 'lite'}/${delegate}: ${e.message}`);
      }
    }
  }
  throw new Error(`姿態模型建立失敗（full/lite、GPU/CPU 都不行）：${failures.at(-1) || '未知錯誤'}。請換 Chrome 再試，或改用一般／運動模式。`);
}

export function loadPoseLandmarker(onProgress) {
  if (!landmarkerPromise) {
    landmarkerPromise = createLandmarker(onProgress).catch((e) => {
      landmarkerPromise = null; // allow retry after a transient network failure
      throw e;
    });
  }
  return landmarkerPromise;
}

function seekVideo(video, t, duration) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; video.removeEventListener('seeked', finish); resolve(); } };
    video.addEventListener('seeked', finish);
    video.currentTime = clamp(t, 0, Math.max(0, duration - 0.05));
    setTimeout(finish, 2000);
  });
}

function frameCanvas(video, maxWidth) {
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const frame = document.createElement('canvas');
  frame.width = Math.max(2, Math.round(video.videoWidth * scale));
  frame.height = Math.max(2, Math.round(video.videoHeight * scale));
  frame.getContext('2d', { willReadFrequently: true })
    .drawImage(video, 0, 0, frame.width, frame.height);
  return frame;
}

const plainPoses = (result) => (result?.landmarks || []).map((pose) =>
  pose.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility })));

/**
 * Detect one tile. Crops are upscaled back toward the source-frame width so
 * a dancer in a 60%-wide tile is presented to the model larger than in the
 * full frame. Returned landmarks are already in full-frame coordinates.
 */
function detectTile(landmarker, frame, tile, scratch) {
  const sx = tile.x0 * frame.width;
  const sy = tile.y0 * frame.height;
  const sw = Math.max(2, (tile.x1 - tile.x0) * frame.width);
  const sh = Math.max(2, (tile.y1 - tile.y0) * frame.height);
  // Keep the tile's aspect ratio; only upscale, never beyond 1.8x.
  const scale = clamp(frame.width / sw, 1, 1.8);
  scratch.width = Math.max(2, Math.round(sw * scale));
  scratch.height = Math.max(2, Math.round(sh * scale));
  scratch.getContext('2d', { willReadFrequently: true })
    .drawImage(frame, sx, sy, sw, sh, 0, 0, scratch.width, scratch.height);
  return plainPoses(landmarker.detect(scratch))
    .map((pose) => mapTileLandmarks(pose, tile));
}

/**
 * Full-frame detection, optionally followed by overlapping tiles.
 * `alwaysTiles`: picker uses full+left+right+center on one frame.
 * Otherwise tiles run only when full-frame finds fewer than two people,
 * keeping long-video sampling cost bounded.
 */
function detectPosesMerged(landmarker, frame, { alwaysTiles = false } = {}) {
  const scratch = document.createElement('canvas');
  const full = detectTile(landmarker, frame, POSE_TILES[0], scratch);
  let poses = mergePoseDetections([full]);
  if (!alwaysTiles && poses.length >= 2) return poses;

  const tiles = alwaysTiles
    ? POSE_TILES.slice(1)
    : POSE_TILES.filter((tile) => tile.id === 'left' || tile.id === 'right');
  const groups = [full];
  for (const tile of tiles) {
    try {
      groups.push(detectTile(landmarker, frame, tile, scratch));
    } catch {
      // A failed crop should not discard successful full/other-tile poses.
    }
  }
  poses = mergePoseDetections(groups);
  return poses;
}

/**
 * Detect poses on the video's CURRENT frame (person picker).
 * Caller pauses first; the video is not seeked. Picker detection uses up to
 * 1280px plus all overlapping tiles because this one frame decides who the
 * user can tap. Returns {t, poses, frame}; frame is for thumbnails/manual
 * seed sizing and normalized landmarks map onto it directly.
 */
export async function detectPosesAtCurrentFrame(video, { onProgress } = {}) {
  if (!video?.videoWidth || video.readyState < 2)
    throw new Error('影片尚未載入完成，無法偵測人物。請先載入影片並拖到舞者清楚入鏡的時間點。');
  const landmarker = await loadPoseLandmarker(onProgress);
  const frame = frameCanvas(video, 1280);
  let poses = [];
  try {
    poses = detectPosesMerged(landmarker, frame, { alwaysTiles: true });
  } catch (e) {
    throw new Error(`人物偵測失敗：${e.message}。可換個時間點重試，或直接用鎖定策略分析。`);
  }
  return { t: video.currentTime, poses, frame };
}

/**
 * Seek through the video sampling poses.
 * Returns [{t, poses: [landmarks, ...]}] with plain {x,y,visibility} points.
 * Caller is responsible for pausing first and restoring playback position.
 * Sampling frames are up to 960px; half-frame tiles are added adaptively
 * only for samples where the full frame finds fewer than two people.
 */
export async function samplePoseTrack(video, duration, { onProgress, isCancelled = () => false } = {}) {
  if (!video?.videoWidth) throw new Error('影片尚未載入，無法做姿態追蹤。');
  const landmarker = await loadPoseLandmarker(onProgress);
  if (isCancelled()) throw new Error('已取消分析');
  const { interval, samples: total } = poseSamplePlan(duration);
  const samples = [];
  for (let i = 0; i < total; i++) {
    if (isCancelled()) throw new Error('已取消分析');
    const t = Math.min(duration - 0.05, i * interval);
    await seekVideo(video, t, duration);
    const frame = frameCanvas(video, 960);
    let poses = [];
    try {
      poses = detectPosesMerged(landmarker, frame);
    } catch {
      poses = []; // a single bad frame should not kill the whole analysis
    }
    samples.push({ t, poses });
    if (i % 4 === 0 || i === total - 1)
      onProgress?.((i + 1) / total, `姿態追蹤取樣 ${i + 1}/${total}（每 ${interval.toFixed(2)} 秒）`);
  }
  return samples;
}
