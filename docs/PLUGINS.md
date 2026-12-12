# Plugin 介面 / Plugins

DracoReel 的重新構圖（reframing）與分析（analyzer）都是 plugin。
內建實作在 `js/plugins.js`，介面刻意保持小，方便社群擴充。

## Reframer plugin

```js
import { registerReframer } from './plugins.js';

registerReframer({
  id: 'my-reframer',                 // 唯一 id
  name: '我的構圖模式',               // UI 顯示名稱
  mode: 0,                           // 內建 WebGL shader mode（自訂渲染可忽略）
  params: [                          // 參數 schema（UI 滑桿由此產生）
    { key: 'zoom', label: '縮放', min: 1, max: 4, step: 0.05, default: 1 },
    { key: 'panX', label: '平移 X', min: -1, max: 1, step: 0.01, default: 0 },
  ],
  // render(reframer, video, params)：把 video 畫到 reframer.canvas。
  // 內建三種（flat-crop / equirect-360 / ultrawide-pan）直接呼叫
  // reframer.draw(video, {...params, mode})；自訂 plugin 可以用自己的
  // WebGL / Canvas2D 邏輯，只要畫進同一個 canvas，匯出就會燒入。
  render: (reframer, video, params) => reframer.draw(video, { ...params, mode: 0 }),
});
```

參數物件 `params` 目前包含：`mode, zoom, panX, panY, yawDeg, pitchDeg, fovDeg`。

## Analyzer plugin

分析模式（運動／一般／跳舞鎖定人、之後的 Four Square）都是 analyzer plugin；旅遊模式
是多檔流程，內部重用同一套選段邏輯。UI 的「分析模式」選單由 registry 自動產生：註冊一個新的 analyzer
就會自動出現在選單裡，不用改 HTML。載入方式是在 `js/app.js`（或
`js/plugins.js`）加一行 import 你的 plugin 檔，範例見
`examples/my-analyzer.js`。

```js
import { registerAnalyzer } from './plugins.js';
import { selectSegments } from './core.js';

registerAnalyzer({
  id: 'my-analyzer',
  name: '我的分析器',
  enabled: true,
  // ctx: { visual, audio, semantic, duration, target, minLen, maxLen, intent,
  //        video?, options?, samplePoseTrack?, onProgress?, isCancelled? }
  //   visual/audio/semantic 是每秒一筆的分數陣列（可能為空）。
  //   擴充欄位（向後相容）：video 是影片元素；options 是 UI 選項
  //   （lockStrategy/smoothing/canvasAspect/videoAspect）；
  //   samplePoseTrack({onProgress,isCancelled}) 由 app 提供、回傳姿態取樣
  //   [{t, poses:[landmarks]}]（結果會被快取）；analyze 可以是 async。
  // 回傳: { scores, segments: [{start,end,score,include}], rallies?, track?, note? }
  //   track（選用）是跟隨關鍵幀 [{t,cx,cy,scale,bboxW,bboxH}]：app 會在
  //   預覽與匯出時依影片時間插值，覆寫 pan/zoom（360 模式覆寫 yaw/pitch/FOV）。
  analyze(ctx) {
    const scores = ctx.visual; // 換成你的邏輯
    return {
      scores,
      segments: selectSegments(scores, { target: ctx.target, minLen: ctx.minLen, maxLen: ctx.maxLen }),
      note: '',
    };
  },
});
```

## 跳舞鎖定人 analyzer（track 回傳型範例）

內建 `dance` analyzer 是「回傳 track」的完整範例，分三層：

- `js/pose.js`（瀏覽器專用）：懶載入 MediaPipe Tasks Vision
  PoseLandmarker（CDN bundle＋WASM＋full 模型、lite fallback，釘版 0.10.14），
  **只在使用者選跳舞模式並按分析／選人時**才下載（數 MB，之後快取）；
  依影片長度自適應取樣（≤3 分鐘 4fps、更長 2fps、上限約 1200 個取樣），
  `numPoses: 8`、偵測/存在信心門檻 0.3，GPU delegate 失敗自動退 CPU。
  多人強化：picker 用 1280px 全圖＋左/右/中重疊分塊偵測；分析取樣用
  960px 全圖，找不到至少 2 人時才加左右分塊。分塊 landmarks 映射回
  全圖座標後以中心距離／bbox IoU 合併去重（`mergePoseDetections`）。
  載入失敗丟出明確錯誤，app 會 fallback 到一般模式。影片畫面不離開裝置。
- `js/dance.js`（純邏輯，Node 可測）：landmarks → 中心/bbox/肢體幅度、
  加權動作能量（手腕/腳踝/頭權重高）、鎖定策略（最大/中心/最左/最右）＋
  最近鄰保持（不跳到另一位舞者，失去 >2 秒才重新抓人）、每秒舞段評分。
  `lockTrack(samples, {strategy, seed})` 另支援使用者指定人物：
  `seed = {t, cx, cy, bboxW, bboxH, manual?}`（picker 點選的偵測人物，
  或偵測漏框時直接點目標產生的手動位置 seed），
  在最接近 `seed.t` 的取樣中錨定離 seed 中心最近、且在 gate 內的人
  （一般 seed 預設 0.25，手動 seed 放寬到 0.35），
  再往前＋往後雙向追蹤；gate 內無人時 fallback 到策略抓人並在
  `seedInfo`／分析 note 標明。身分判斷純靠位置、非臉部辨識。
  （動作＋幅度＋音訊節拍＋語意，未偵測秒數懲罰）、跟隨關鍵幀平滑
  （EMA＋死區＋pan/zoom 速度上限、間隙插值、依 bbox 高度自動 zoom）。
- `js/plugins.js` 的 `dance` analyzer 把兩者接起來：
  `samples = await ctx.samplePoseTrack(...)` →
  `analyzeDanceSamples(samples, {...})` → `{scores, segments, track, note}`。
  姿態取樣結果由 app 快取，改目標長度/鎖定策略/平滑度、或分析後才選人，
  都會即時重算、不重跑偵測。選人 UI（app 層）：暫停預覽 →
  `detectPosesAtCurrentFrame`（`js/pose.js`）偵測目前畫面 → 在完整來源畫面
  （fit-to-frame，不受裁切/比例影響）上疊編號框＋人物縮圖並顯示找到人數；
  點框/縮圖產生偵測 seed，點畫面其他位置（沒被框到的人）產生手動 seed
  與十字標記；框、縮圖與標記都是 DOM overlay，不燒入匯出。

誠實邊界：只鎖一人；全身入鏡、光線足夠時最好；遮擋、快速旋轉、多人交叉
可能短暫失去追蹤，指定人物是位置 seed 而非臉部辨識，長時間遮擋仍可能換人；
跟隨是裁切式構圖，舞者貼近畫面邊緣時 pan 會飽和。

## LLM Harness（選用，`js/harness.js`）

架構：**LLM 是規劃者，本地工具是手，草稿先行、使用者確認才套用。**

- `runHarness({endpoint, model, key, fetchFn, context, maxSteps, onEvent})`
  跑 OpenAI 風格 tool-calling 迴圈（預設最多 8 步、硬上限 16），
  回傳 `{plan, log, steps}`。它**不碰編輯器狀態**：所有工具只改一份
  draft plan（segments／captions／reframe／aspect／target／summary），
  UI 顯示摘要後由使用者按「套用此規劃」或「捨棄」；永不自動匯出。
- 工具清單：`list_candidates`、`get_transcript({start,end})`、
  `set_segments({segments:[{start,end,caption,reason}]})`、
  `set_caption({index,caption})`、
  `set_reframe({mode,zoom,panX,panY,yawDeg,pitchDeg,fovDeg,aspect})`、
  `set_target({seconds})`、`finish({summary})`。
  所有參數都會驗證與 clamp：片段時間限制在 `[0, duration]`、最短 0.5 秒、
  重疊合併、依時間排序；總長超過 target 的 1.2 倍會在工具結果中警告 LLM。
- context 包含：duration、target、使用者 prompt、analyzerId、候選片段、
  rally 區間、分數摘要（分桶平均）、字幕稿節錄、目前構圖與比例；
  使用者勾選時才附最多 8 張候選片段中點抽樣畫面（vision model）。
- **Fallback**：端點／模型不支援 tools（本機服務常見）時，自動改用
  JSON 規劃模式：解析模型回傳的
  `{"segments":[...],"reframe":{},"aspect":"9:16","target":60,"summary":"..."}`
  成同一份草稿；兩者都失敗就拋出明確錯誤，編輯器保留離線結果。
- 接法：任何 OpenAI 相容 chat completions 端點——OpenAI
  `https://api.openai.com/v1/chat/completions`、本機 Ollama
  `http://localhost:11434/v1/chat/completions`、LM Studio
  `http://localhost:1234/v1/chat/completions`（本機服務 key 可留空）。
  Tool calling 支援度依模型而異，JSON fallback 是保底。
- 隱私／費用：只在使用者點擊時傳送 prompt＋片段 metadata＋字幕節錄
  （勾選才加抽樣圖）；永不傳送影片檔；key 只存 localStorage、永不寫入 log。
  雲端 API 可能依 token／圖片計費，步驟越多費用越高。
- 誠實限制：LLM 只看得到 metadata／字幕／抽樣畫面，看不到完整影片，
  本地訊號（動態、音訊、語意）沒抓到的內容它判斷不了；系統 prompt 明確
  要求它不要捏造資料外的事件。

## Diffusion 重新構圖（為什麼不是內建 plugin）

用 diffusion model 做 outpainting（例如把 16:9 擴成 9:16 時「補」出畫面外內容）
有三個根本問題，所以 v0.1 **不假裝支援**，只提供外部服務連線檢查：

1. **它發明像素**：補出來的內容不是真的拍到的，對運動／紀錄影片是造假風險。
2. **太重**：影片 diffusion 需要 GPU、逐幀／逐段離線處理，瀏覽器即時跑不動。
3. **時間一致性**：逐幀生成容易閃爍、變形，需要專門的 video model 與後處理。

合理用法：使用者自架 GPU 服務（例如 ComfyUI 或自己的 API），把選好的片段
離線送去處理，再把結果拿回來。UI 的「實驗性：Diffusion 重新構圖」區就是
這個 adapter 的入口（v0.1 只檢查連線，不傳影片）。預設構圖永遠是真實的
裁切／WebGL 投影，不發明內容。

## Four Square 分析器（規格，尚未實作）

UI 分析器選單裡有一個停用的「Four Square（即將推出）」入口。預計規格：

- **場景**：四個方格（quadrant）的球場，每格一名玩家，球落地／出界淘汰、遞補。
- **需要的能力**：
  - 場地偵測：四格邊界（可先讓使用者手動標四個角，半自動）。
  - 玩家追蹤：瀏覽器內 pose tracking（可重用跳舞模式的 `js/pose.js`
    MediaPipe 取樣與 `js/dance.js` 鎖定邏輯，擴充為多人），判斷每名玩家在哪一格、何時被淘汰。
  - 球偵測：小目標高速移動，純前端偵測可靠度低；可能需要使用者 GPU 服務
    或接受「以音訊峰值＋玩家反應」近似彈跳事件。
- **事件模型**：彈跳（bounce）、淘汰（elimination）、遞補（rotation）、
  長來回（rally）→ 依事件重要性選段，caption 自動寫「第 X 格淘汰」等。
- **誠實邊界**：在 pose/ball 偵測可靠度驗證前，不會宣稱能自動判讀規則。

歡迎依上面的 analyzer 介面實作並送 PR。
