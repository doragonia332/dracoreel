// Plugin registries. See docs/PLUGINS.md for how to add your own.
//
// Reframer plugin: { id, name, mode, params: [{key,label,min,max,step,default}],
//                    render(reframer, video, params) }
//   `mode` is the WebGL shader mode for built-ins; custom plugins may ignore
//   it and draw however they like (they receive the Reframer instance).
// Analyzer plugin: { id, name, enabled, analyze(ctx) -> {scores, segments, track?, note?} }
//   ctx: { visual, audio, semantic, duration, target, minLen, maxLen, intent,
//          video?, options?, samplePoseTrack?, onProgress?, isCancelled? }
//   analyze may be async. `track` (optional) is follow keyframes
//   [{t, cx, cy, scale, bboxW, bboxH}] the render path uses to follow a subject.
import { selectSegments, selectRallySegments, sportsActivity, combineScores, normalize, clamp } from './core.js';
import { analyzeDanceSamples } from './dance.js';

const reframers = new Map();
const analyzers = new Map();
export function registerReframer(plugin) { reframers.set(plugin.id, plugin); return plugin; }
export function registerAnalyzer(plugin) { analyzers.set(plugin.id, plugin); return plugin; }
export const listReframers = () => [...reframers.values()];
export const listAnalyzers = () => [...analyzers.values()];
export const getReframer = (id) => reframers.get(id);
export const getAnalyzer = (id) => analyzers.get(id);

const slider = (key, label, min, max, step, def) => ({ key, label, min, max, step, default: def });

registerReframer({
  id: 'flat-crop', name: '平面裁切（固定機位／一般）', mode: 0,
  params: [slider('zoom', '縮放', 1, 4, 0.05, 1), slider('panX', '平移 X', -1, 1, 0.01, 0), slider('panY', '平移 Y', -1, 1, 0.01, 0)],
  render: (r, video, p) => r.draw(video, { ...p, mode: 0 }),
});
registerReframer({
  id: 'equirect-360', name: '360 等距圓柱 → 透視', mode: 1,
  params: [slider('yawDeg', 'Yaw', -180, 180, 1, 0), slider('pitchDeg', 'Pitch', -85, 85, 1, 0), slider('fovDeg', 'FOV', 30, 120, 1, 75)],
  render: (r, video, p) => r.draw(video, { ...p, mode: 1 }),
});
registerReframer({
  id: 'ultrawide-pan', name: '超廣角水平平移裁切', mode: 2,
  params: [slider('zoom', '縮放', 1, 4, 0.05, 1), slider('panX', '平移 X', -1, 1, 0.01, 0), slider('panY', '平移 Y', -1, 1, 0.01, 0)],
  render: (r, video, p) => r.draw(video, { ...p, mode: 2 }),
});
// Diffusion reframing is intentionally NOT a built-in reframer: it invents
// pixels and cannot run realtime in-browser. See the external-endpoint
// adapter in the UI and docs/PLUGINS.md.

registerAnalyzer({
  id: 'sports', name: '運動／固定機位（rally 偵測）', enabled: true,
  analyze({ visual, audio, semantic, duration, target, minLen, maxLen }) {
    let scores = sportsActivity(visual, audio, duration);
    if (semantic?.some((v) => v > 0))
      scores = scores.map((v, i) => clamp(v + 0.25 * (semantic[i] || 0), 0, 1));
    const { segments, rallies } = selectRallySegments(scores, normalize(audio),
      { target, minDur: minLen, maxLen, pad: 1, maxGap: 3 });
    return {
      scores, rallies,
      segments: segments.length ? segments : selectSegments(scores, { target, minLen, maxLen, mergeGap: 2 }),
      note: rallies.length ? `偵測到 ${rallies.length} 個 rally 區間，選了 ${segments.length} 段。`
        : '未偵測到明確 rally，改用一般亮點選段。',
    };
  },
});
registerAnalyzer({
  id: 'general', name: '一般（場景＋音量＋字幕語意）', enabled: true,
  analyze({ visual, audio, semantic, duration, target, minLen, maxLen }) {
    const scores = combineScores({ visual, audio, semantic }, duration);
    return { scores, rallies: [], segments: selectSegments(scores, { target, minLen, maxLen, mergeGap: 2 }), note: '' };
  },
});
registerAnalyzer({
  id: 'dance', name: '跳舞鎖定人（姿態追蹤跟隨）', enabled: true,
  // Pose sampling is provided by the app (ctx.samplePoseTrack) so this
  // registry stays free of DOM/MediaPipe; pure track logic lives in dance.js.
  async analyze(ctx) {
    if (!ctx.samplePoseTrack)
      throw new Error('跳舞鎖定需要姿態取樣（ctx.samplePoseTrack）：請按「開始本地分析」載入姿態模型。');
    const samples = await ctx.samplePoseTrack({
      onProgress: ctx.onProgress, isCancelled: ctx.isCancelled,
    });
    return analyzeDanceSamples(samples, {
      duration: ctx.duration, target: ctx.target, minLen: ctx.minLen, maxLen: ctx.maxLen,
      audio: ctx.audio, semantic: ctx.semantic,
      strategy: ctx.options?.lockStrategy || 'largest',
      // User-picked person seed {t, cx, cy, bboxW, bboxH} (person picker);
      // null = acquire by strategy. See dance.buildLockedTrack.
      seed: ctx.options?.seed || null,
      smoothing: ctx.options?.smoothing ?? 0.6,
      canvasAspect: ctx.options?.canvasAspect, videoAspect: ctx.options?.videoAspect,
    });
  },
});
registerAnalyzer({
  id: 'four-square', name: 'Four Square（即將推出）', enabled: false,
  analyze() { throw new Error('Four Square 分析尚未實作，見 docs/PLUGINS.md 的規格。'); },
});
