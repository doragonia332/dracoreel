# DracoReel — 本地優先自動剪片

> 龍囤寶藏，DracoReel 囤精華。— Doragonia 出品

把很長的影片（360／超廣角／固定機位運動／跳舞／旅遊短片）剪成 30 秒／60 秒精華，
附 caption／字幕，輸出新的 MP4。全程在瀏覽器本地執行，影片不上傳。

**線上版**：https://doragonia332.github.io/dracoreel/

**動機範例**：一支 2 小時 7 分鐘的固定機位廣角網球影片（球場全景、兩人對打），
大部分時間是撿球、走動的死時間，真正精彩的來回只佔一小部分。
這個工具就是為「長影片 → 精華」而做：偵測來回進行中的區間、避開死時間、
裁切到球場動作區、加上 caption，輸出直式短片。

## 快速開始

不需要 build。任選一種：

```bash
# 方法 1：本地伺服器（推薦）
cd dracoreel
python3 -m http.server 8000
# 開 http://localhost:8000
```

方法 2：GitHub Pages — 把 repo 推上 GitHub，Settings → Pages → 從 `main` 分支根目錄發布即可（純靜態站）。

> 直接用 `file://` 開 `index.html` 會因 ES module CORS 限制失敗，請用本地伺服器或 Pages。

## 使用流程

1. **載入影片**：拖放本機檔案，或貼上允許 CORS 的 MP4/WebM 直連網址。
   YouTube 網址會被擋下並說明原因（見「限制」）。
2. **重新構圖（WebGL）**：平面裁切（zoom＋pan X/Y）、360 等距圓柱→透視
   （拖曳轉視角、yaw/pitch/FOV）、超廣角水平平移；輸出比例 9:16／16:9／1:1／4:5。
   預覽畫面就是匯出畫面，構圖會燒入。
3. **剪輯需求 prompt（選填）**：寫下你想要的內容。離線時關鍵詞加權選段與 caption；
   留空＝純訊號剪輯。
4. **本地分析**：取樣畫面算場景變化／動作分數，解碼音訊算每秒能量與峰值，
   匯入字幕後再加語意分數（關鍵詞、TF-IDF 顯著詞、對話密度、情緒標記）。
   - **運動／固定機位預設**：持續動作＋音訊能量視為 rally 進行中，
     低活動死時間被懲罰；優先選完整 rally（前後各加 1 秒），依強度／長度／
     音訊峰值排序填滿 30s/60s。啟發式偵測，不做球體／姿勢追蹤。
   - **一般預設**：畫面＋音量＋字幕語意綜合亮點選段。
   - **跳舞鎖定人**：瀏覽器內姿態追蹤（MediaPipe PoseLandmarker，首次使用
     需連網下載數 MB 模型，之後快取；影片不離開電腦）鎖定一位舞者
     （可先把預覽拖到舞者入鏡處，按「👆 選擇要鎖的人」點選畫面上的編號框
     或人物縮圖指定要鎖誰；多人偵測用 full 模型＋重疊分塊裁切合併去重，
     若目標沒被框到（例如右邊第二個），直接點他即可手動指定位置，
     也可以不開選人畫面、直接點預覽畫面裡的人（輕點；拖曳仍是構圖）；
     未指定時依最大／最靠近中心／最左／最右策略
     自動抓人。指定後從點選時間點往前、往後以最近鄰追蹤同一人、不跳人；
     以位置判斷、非臉部辨識），
     依動作能量＋肢體幅度＋音訊節拍選段，鏡頭以平滑跟隨（死區＋速度上限、
     可調平滑度）自動 pan/zoom 讓舞者保持在畫面中，預覽有鎖定框（不燒入
     匯出），匯出同樣跟隨；360 模式改以 yaw/pitch 跟隨。手動拖曳構圖會
     自動解除跟隨。限制：只鎖一人、全身入鏡效果最好，遮擋／快速旋轉可能
     短暫失去追蹤（超過 2 秒依策略重新抓人）。
5. **選段編輯**：每段可勾選／取消、改起訖秒數、點預覽、改 caption。
   目標長度 30s／60s／自訂，改了會自動重選。
6. **Caption／字幕**：每段一條可編輯 caption（來自字幕檔、訊號描述、
   prompt/API 或手動），燒入匯出，也可下載對應新時間軸的 `.srt` 與
   caption／片段表 `.md`。匯入 SRT/VTT/TXT（TXT 無時間軸，每行合成 4 秒）。
7. **匯出**：即時播放錄製選段（60 秒精華約需 60 秒），含構圖、燒入字幕、原音訊。
   瀏覽器支援時輸出 MP4（H.264/AAC），否則自動改 WebM 並提示。

### 旅遊模式

匯入多支短片 → 讀取拍攝時間（MP4 `mvhd`，否則檔案時間）與 GPS（`©xyz`，若有）
→ 依時間間隔（預設 45 分鐘）／GPS 距離分組「停留點」→ 編輯停留點名稱 →
三種組裝：**精華模式**（每停留點分析選段）、**整段摘錄**（每點一段連續摘錄）、
**平均分配**（總長平均分給各點）。Caption 自動填停留點名稱。
有 GPS 時提供地圖連結；反查地名（OpenStreetMap Nominatim）與 API 猜地點
（傳送取樣畫面）都是**點擊才傳送**的 opt-in。
沒有 GPS 又不用 opt-in 服務時，只能依時間分組，無法可靠知道地點名稱——請手動命名。

### 選用 API（預設關閉）

可設定 OpenAI 相容 API（endpoint/model/key，key 只存 localStorage）：
依 prompt 重排片段＋寫 caption、精修 caption 表、旅遊地點猜測。
**只在你點擊按鈕時傳送**（文字或取樣畫面），永不自動傳送，失敗自動保留離線結果。

#### LLM Harness（LLM 當規劃者，本地工具當手）

先完成本地分析，再按「用 LLM Harness 規劃剪輯」：LLM 讀你的剪輯需求
prompt、候選片段 metadata、分數摘要與字幕稿節錄，透過工具呼叫
（`list_candidates`、`get_transcript`、`set_segments`、`set_caption`、
`set_reframe`、`set_target`、`finish`）一步步規劃選段、caption 與構圖。
所有工具只改**草稿規劃**——你按「套用此規劃」才會套進編輯器，也不會
自動匯出；按「捨棄」就完全不動。可選附上候選片段中點的抽樣畫面給
vision model（預設關閉，勾選才傳送圖片，可能產生費用）。最大步驟預設
8（上限 16）。

接法（都是 OpenAI 相容 chat completions 端點）：

- OpenAI：endpoint `https://api.openai.com/v1/chat/completions`，填 model 與 key
- 本機 Ollama：`http://localhost:11434/v1/chat/completions`（key 可留空）
- 本機 LM Studio：`http://localhost:1234/v1/chat/completions`（key 可留空）

工具呼叫（tool calling）支援度依模型／服務而異：若端點拒絕 tools 或模型
只回文字，harness 會自動改用「JSON 規劃」模式解析回傳；兩者都不行就
報錯並保留離線結果。誠實限制：LLM 只看得到 metadata／字幕稿／（勾選時）
抽樣畫面，**看不到完整影片**，本地訊號沒抓到的內容它也判斷不了；規劃
品質取決於你選的模型。傳送內容只有 prompt＋片段 metadata＋字幕節錄
（＋勾選時的抽樣圖），永不傳送影片檔；雲端 API 可能依 token／圖片計費。

## 架構

```
index.html          UI（繁體中文、深色編輯器風格）
css/style.css
js/core.js          純邏輯（無 DOM）：字幕解析/重映射、語意評分、選段、
                    rally 偵測、旅遊分組、caption 表產生 — Node 可測
js/webgl.js         WebGL 重新構圖渲染器（平面/360/超廣角 shader）
js/plugins.js       Reframer / Analyzer plugin registry 與內建實作
js/harness.js       選用 LLM harness：工具呼叫迴圈、草稿規劃、JSON fallback
js/dance.js         跳舞鎖定純邏輯：姿態指標、鎖定/保持、舞段評分、跟隨平滑
js/pose.js          MediaPipe 姿態取樣（懶載入 CDN，僅跳舞模式首次使用時下載）
js/mp4meta.js       最小 MP4 box 解析（mvhd 時間、©xyz GPS）
js/app.js           UI 綁定、分析管線、匯出（MediaRecorder）
tests/              Node 單元測試：node --test tests/*.test.mjs
samples/sample.srt  測試用字幕
docs/PLUGINS.md     Plugin 介面、diffusion 說明、Four Square 規格
```

構圖與分析都是 plugin，見 [docs/PLUGINS.md](docs/PLUGINS.md)。

## 誠實的限制

- **YouTube**：瀏覽器 CORS 與 YouTube 條款不允許網頁直接下載，本工具不做
  YouTube 下載／爬取。請載入你自己有權使用的影片檔。
- **匯出是即時錄製**（MediaRecorder），不是離線轉檔；匯出期間請勿切換分頁。
  MP4 錄製支援度依瀏覽器而異（Chrome 較佳），不支援時輸出 WebM。
- **超長／超大檔案**：畫面分析以 1–3 秒間隔取樣（2 小時影片約數千次 seek，
  需要幾分鐘，可取消）；音訊解碼在檔案 >800 MB 時略過（只用畫面分析）。
- **語意分析是啟發式**（關鍵詞＋TF-IDF＋密度＋情緒標記），不是雲端 AI；
  要更聰明請用選用 API。
- **Whisper 語音轉字幕未內建**（模型大、相容性不一），v0.1 請匯入字幕檔。
- **Diffusion 構圖不內建**：會發明像素、太重、時間一致性差；只提供外部
  GPU 服務（如 ComfyUI）連線檢查的 adapter 入口，見 docs/PLUGINS.md。
- **運動偵測是啟發式**：不追蹤球；固定機位、動作與擊球聲明顯時效果最好。
- **跳舞鎖定**：姿態模型首次需連網下載（數 MB）；只鎖一人，全身入鏡最好。
  多人偵測已強化（full 模型、最多 8 人、較低信心門檻、較大畫面、重疊
  分塊偵測合併），但密集站位／遮擋仍可能漏框；此時可直接點目標手動指定。
  自己選人是位置 seed、非臉部辨識，長時間遮擋／快速旋轉／多人交叉仍可能
  短暫失去或（罕見）換人；跟隨構圖以裁切為主，
  舞者太靠近畫面邊緣時 pan 會到上限、無法完全置中。
- **旅遊地點**：無 GPS 時無法自動知道地名（見上）。
- **LLM Harness**：LLM 只看 metadata／字幕節錄／（勾選時）抽樣畫面，
  看不到完整影片；工具呼叫支援度依模型而異，不支援時退回 JSON 規劃。

## 隱私

本地優先：核心功能不需網路、不上傳影片。會連網的只有你主動點擊的選用功能
（跳舞模式首次下載姿態模型、LLM Harness、API 精修／重排、Nominatim 反查、API 猜地點、diffusion 連線檢查），
UI 上都有標示傳送內容。Harness 永不傳送影片檔；抽樣畫面預設不傳、勾選才傳。

## Roadmap

- 瀏覽器內 Whisper（transformers.js，實驗性、明確標示）自動產生字幕
- Four Square 分析器（pose tracking＋事件模型，規格見 docs/PLUGINS.md）
- 球體追蹤強化運動偵測；跳舞鎖定支援多人切換（指定舞者已支援）
- ffmpeg.wasm 離線匯出（非即時、可精確裁切與轉檔）
- Diffusion 外部服務完整流程（送段→取回→接回時間軸）
- MP4 `loci` GPS 解析、旅遊地圖內嵌顯示

## 授權

MIT，見 [LICENSE](LICENSE)。

---

# DracoReel — Local-first automatic video clipping (English)

Turn long videos (360 / ultra-wide / fixed-camera sports / dance / travel clips) into
30s/60s highlight reels with captions, exported as a new MP4. Everything runs
locally in the browser; your video never leaves your machine.

**Motivating example:** a 2h07m fixed wide-angle tennis recording — mostly dead
time (ball pickup, walking), with the good rallies scattered throughout. This
tool detects rally-like intervals, skips dead time, crops to the action, adds
captions, and exports a vertical short.

## Quick start

No build step.

```bash
cd dracoreel
python3 -m http.server 8000   # open http://localhost:8000
```

Or publish via GitHub Pages (static site, repo root). Opening via `file://`
fails due to ES-module CORS — use a local server or Pages.

## Workflow

1. **Load** a local file (drag & drop) or a CORS-enabled MP4/WebM URL.
   YouTube URLs are rejected with an explanation (see Limitations).
2. **Reframe (WebGL):** flat crop (zoom + pan X/Y), 360 equirectangular →
   perspective (drag to look around, yaw/pitch/FOV), ultra-wide pan;
   output 9:16 / 16:9 / 1:1 / 4:5. The preview canvas is the export source.
3. **Optional editing prompt:** keywords weight segment scoring and captions
   offline; empty = pure signal-based editing.
4. **Local analysis:** frame sampling for scene/motion scores, audio decoding
   for per-second energy/peaks, optional transcript semantics (keyword
   relevance, TF-IDF salience, speech density, excitement markers).
   - **Sports / fixed-camera preset:** sustained motion + audio energy =
     rally in progress; low-activity dead time is penalized; whole rallies
     (with 1s padding) are ranked by intensity/duration/audio peaks to fill
     the budget. Heuristic — no ball/pose tracking.
   - **General preset:** combined visual + audio + semantic highlight scores.
   - **Dance person-lock:** in-browser pose tracking (MediaPipe
     PoseLandmarker; first use downloads a few-MB model from CDN, then
     cached; video never leaves your machine) locks onto one dancer.
     Scrub to a moment where the dancers are visible and tap
     "👆 選擇要鎖的人" to pick exactly who to lock (numbered boxes on the
     full frame + person thumbnails). Group detection uses the full model
     plus overlapping tile crops merged/de-duplicated; if your dancer is not
     boxed (e.g. second from right), tap them directly for a manual seed —
     or simply tap the person in the main preview (a tap seeds, a drag reframes).
     Tracking then runs both forward and
     backward from the pick moment. Without a pick it acquires by strategy
     (largest/center/leftmost/rightmost). Either way nearest-neighbor
     persistence keeps the lock from jumping between dancers; identity is
     position-based, not face recognition. Scores segments by motion energy +
     limb extent + audio beat, and smoothly follows with auto pan/zoom
     (dead-zone + speed clamp, adjustable smoothing; yaw/pitch in 360 mode).
     A lock box shows in preview only (never burned into export); export
     follows the same track. Manual reframing releases the lock. Limits:
     single person, best with full body in frame; occlusion/fast spins may
     lose the track briefly (re-acquires by strategy after >2s).
5. **Edit segments:** include/exclude, adjust start/end, preview, edit caption.
   30s/60s/custom target re-runs selection.
6. **Captions:** one editable caption per segment (transcript, signal
   description, prompt/API, or manual), burned into export; download remapped
   `.srt` and a caption/segment sheet `.md`. Import SRT/VTT/TXT.
7. **Export:** realtime playback recording (a 60s reel takes ~60s) with
   reframing, burned captions and original audio. MP4 (H.264/AAC) when the
   browser supports it, otherwise WebM with a clear message.

### Travel mode

Import multiple clips → read capture time (MP4 `mvhd`, else file time) and GPS
(`©xyz` when present) → group into stops by time gap (45 min default) and/or
GPS distance → edit stop names → assemble via highlights (per-stop analysis),
single excerpt per stop, or equal split of the total target. Captions default
to stop names. Map links when GPS exists; reverse-geocoding (Nominatim) and
vision-LLM place guessing are explicit click-only opt-ins. Without GPS or an
opt-in service the app can group by time but cannot reliably know place names.

### Optional API (off by default)

OpenAI-compatible endpoint/model/key (key in localStorage only): prompt-based
re-ranking + caption writing, caption-sheet refinement, travel place guessing.
Sent **only on your click**, never automatically; failures keep offline results.

#### LLM harness (LLM as planner, local tools as hands)

After local analysis, "用 LLM Harness 規劃剪輯" lets the LLM read your prompt,
candidate metadata, score summary and transcript excerpt, then plan segments,
captions and reframing step by step via tool calls (`list_candidates`,
`get_transcript`, `set_segments`, `set_caption`, `set_reframe`, `set_target`,
`finish`). Tools only mutate a **draft plan** — nothing changes in the editor
until you click apply, and it never auto-exports. Sampled frames for vision
models are opt-in (off by default; sending images may cost money). Max steps
default 8, hard cap 16.

Endpoints (any OpenAI-compatible chat-completions URL): OpenAI
(`https://api.openai.com/v1/chat/completions`), local Ollama
(`http://localhost:11434/v1/chat/completions`, key optional), LM Studio
(`http://localhost:1234/v1/chat/completions`, key optional). Tool-calling
support varies by model/server; if tools are rejected or the model replies in
plain text, the harness falls back to parsing a JSON plan, and if that fails
too it errors and keeps the offline result. Honest limit: the LLM sees only
metadata / transcript excerpt / (opt-in) sampled frames, **not the full
video** — it cannot judge what local signals didn't capture. The video file
is never sent; cloud APIs may charge per token/image.

## Architecture

See the tree above. Reframing and analysis are plugins — see
[docs/PLUGINS.md](docs/PLUGINS.md). Pure logic lives in `js/core.js`, the
optional LLM harness loop in `js/harness.js`, dance person-lock logic in
`js/dance.js` (+ lazy MediaPipe sampling in `js/pose.js`); all unit-tested with
`node --test tests/*.test.mjs`.

## Honest limitations

- **YouTube:** browser CORS + YouTube ToS prevent direct download; this tool
  does no YouTube downloading/scraping. Load your own file.
- **Export is realtime** (MediaRecorder), not offline transcoding; MP4 support
  varies by browser (Chrome best), otherwise WebM.
- **Very long/large files:** visual sampling every 1–3s (a 2h video takes a
  few minutes, cancellable); audio decoding is skipped above 800 MB.
- **Semantics are heuristic**, not cloud AI; use the optional API for more.
- **No built-in Whisper** in v0.1 — import a transcript instead.
- **No built-in diffusion reframing** — it invents pixels, is too heavy for
  in-browser realtime, and has temporal-consistency issues; only an external
  GPU-service adapter stub (connectivity check) is provided.
- **Sports detection is heuristic** (no ball tracking); works best with a
  fixed camera and clear motion/ball-hit audio.
- **Dance lock** needs a one-time model download; single person, full body
  in frame works best. Multi-person detection is strengthened (full model,
  up to 8 poses, lower thresholds, larger frames, overlapping tiles), but
  dense formations/occlusion can still miss someone — tap them manually then.
  The person pick is a position seed, not face
  recognition, so long occlusion/fast spins/crossing dancers may briefly
  lose (rarely switch) the lock; near frame edges pan saturates.
- **Travel place names** need GPS or an opt-in service.

## Privacy

Local-first: core features need no network and upload nothing. Network calls
happen only for click-only optional features, labelled in the UI with exactly
what is sent.

## Roadmap

In-browser Whisper (experimental), Four Square analyzer (spec in
docs/PLUGINS.md), ball tracking, multi-dancer switching (picking a dancer is supported), ffmpeg.wasm offline export, full
diffusion external-service flow, MP4 `loci` GPS, embedded travel map.

## License

MIT — see [LICENSE](LICENSE).
