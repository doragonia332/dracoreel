// Browser-only pose sampling via MediaPipe Tasks Vision (PoseLandmarker).
//
// Loaded lazily and ONLY when the user runs the dance analyzer: the first
// run downloads the WASM runtime + lite model (a few MB) from CDN. The
// offline core never touches this module. Video frames stay on-device;
// detection runs locally in the browser.
import { clamp } from './core.js';
import { poseSamplePlan } from './dance.js';

const TASKS_VISION_VERSION = '0.10.14';
const BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/vision_bundle.mjs`;
const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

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
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'IMAGE',
    numPoses: 4,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  try {
    return await PoseLandmarker.createFromOptions(fileset, options('GPU'));
  } catch {
    try {
      return await PoseLandmarker.createFromOptions(fileset, options('CPU'));
    } catch (e) {
      throw new Error(`姿態模型建立失敗（GPU/CPU 都不行）：${e.message}。請換 Chrome 再試，或改用一般／運動模式。`);
    }
  }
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

/**
 * Detect poses on the video's CURRENT frame (person picker).
 * Caller pauses first; the video is not seeked. Returns
 * {t, poses: [landmarks, ...], frame} where frame is the downscaled canvas
 * the detection ran on (for cropping person thumbnails; landmarks are
 * normalized, so they map onto it directly).
 */
export async function detectPosesAtCurrentFrame(video, { onProgress } = {}) {
  if (!video?.videoWidth || video.readyState < 2)
    throw new Error('影片尚未載入完成，無法偵測人物。請先載入影片並拖到舞者清楚入鏡的時間點。');
  const landmarker = await loadPoseLandmarker(onProgress);
  const scale = Math.min(1, 640 / video.videoWidth);
  const frame = document.createElement('canvas');
  frame.width = Math.max(2, Math.round(video.videoWidth * scale));
  frame.height = Math.max(2, Math.round(video.videoHeight * scale));
  frame.getContext('2d', { willReadFrequently: true })
    .drawImage(video, 0, 0, frame.width, frame.height);
  let poses = [];
  try {
    const result = landmarker.detect(frame);
    poses = (result?.landmarks || []).map((pose) =>
      pose.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility })));
  } catch (e) {
    throw new Error(`人物偵測失敗：${e.message}。可換個時間點重試，或直接用鎖定策略分析。`);
  }
  return { t: video.currentTime, poses, frame };
}

/**
 * Seek through the video sampling poses.
 * Returns [{t, poses: [landmarks, ...]}] with plain {x,y,visibility} points.
 * Caller is responsible for pausing first and restoring playback position.
 */
export async function samplePoseTrack(video, duration, { onProgress, isCancelled = () => false } = {}) {
  if (!video?.videoWidth) throw new Error('影片尚未載入，無法做姿態追蹤。');
  const landmarker = await loadPoseLandmarker(onProgress);
  if (isCancelled()) throw new Error('已取消分析');
  const { interval, samples: total } = poseSamplePlan(duration);
  // Downscale for detection speed; landmarks are normalized so framing is unaffected.
  const scale = Math.min(1, 640 / video.videoWidth);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const samples = [];
  for (let i = 0; i < total; i++) {
    if (isCancelled()) throw new Error('已取消分析');
    const t = Math.min(duration - 0.05, i * interval);
    await seekVideo(video, t, duration);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    let poses = [];
    try {
      const result = landmarker.detect(canvas);
      poses = (result?.landmarks || []).map((pose) =>
        pose.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility })));
    } catch {
      poses = []; // a single bad frame should not kill the whole analysis
    }
    samples.push({ t, poses });
    if (i % 4 === 0 || i === total - 1)
      onProgress?.((i + 1) / total, `姿態追蹤取樣 ${i + 1}/${total}（每 ${interval.toFixed(2)} 秒）`);
  }
  return samples;
}
