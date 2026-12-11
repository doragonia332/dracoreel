// Example analyzer plugin — copy this file, change the logic, then load it by
// adding one import line in js/app.js (or js/plugins.js):
//
//   import '../examples/my-analyzer.js';
//
// It will appear in the 分析模式 selector automatically; no HTML edit needed.
// See docs/PLUGINS.md for the full contract.
import { registerAnalyzer } from '../js/plugins.js';
import { selectSegments, combineScores } from '../js/core.js';

registerAnalyzer({
  id: 'my-analyzer',
  name: '我的分析器（範例：音量優先）',
  enabled: true,
  // ctx: { visual, audio, semantic, duration, target, minLen, maxLen, intent }
  //   visual/audio/semantic: per-second score arrays (may be empty).
  //   intent: the user's optional prompt text.
  // Return: { scores, segments: [{start,end,score,include}], rallies?, note? }
  analyze(ctx) {
    // Example logic: weight audio twice as much as visuals.
    const base = combineScores(
      { visual: ctx.visual, audio: ctx.audio, semantic: ctx.semantic },
      ctx.duration,
    );
    const scores = base.map((v, i) => Math.min(1, v + 0.5 * (ctx.audio[i] || 0)));
    return {
      scores,
      segments: selectSegments(scores, {
        target: ctx.target, minLen: ctx.minLen, maxLen: ctx.maxLen, mergeGap: 2,
      }),
      note: '範例分析器：音量優先選段。',
    };
  },
});
