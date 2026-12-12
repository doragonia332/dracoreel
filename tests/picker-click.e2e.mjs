// Browser regression test for 「點畫面沒反應」: tapping the preview / picker
// in dance mode must create a manual seed with visible feedback.
// Run: node tests/picker-click.e2e.mjs   (needs ffmpeg + Chrome/Chromium;
// set CHROME_BIN to override. Skips cleanly when unavailable.)
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const pw = join(homedir(), '.cache/ms-playwright');
  try {
    for (const dir of readdirSync(pw).sort().reverse()) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux/headless_shell']) {
        const candidate = join(pw, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch { /* no playwright cache */ }
  return ['google-chrome', 'chromium', 'chromium-browser']
    .find((b) => spawnSync('which', [b]).status === 0);
}
const chromeBin = findChrome();
if (!chromeBin || spawnSync('ffmpeg', ['-version']).status !== 0) {
  console.log('SKIP picker-click e2e: Chrome or ffmpeg not available');
  process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), 'dracoreel-e2e-'));
const videoPath = join(tmp, 'dance.webm');
const ff = spawnSync('ffmpeg', ['-y', '-f', 'lavfi',
  '-i', 'testsrc2=size=640x360:rate=15:duration=6',
  '-c:v', 'libvpx', '-b:v', '400k', videoPath], { stdio: 'ignore' });
assert.equal(ff.status, 0, 'ffmpeg synthetic video');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer((req, res) => {
  const path = join(root, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  try {
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream' });
    res.end(readFileSync(path));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const dbgPort = 19000 + Math.floor(Math.random() * 2000);
const chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${join(tmp, 'profile')}`, 'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, msgId = 0;
const pending = new Map(); const pageErrors = [];
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await cdp('Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || 'evaluate failed');
  return result.value;
}
async function waitFor(expression, label, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await evaluate(expression)) return; } catch { /* page loading */ }
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${label}; pickStatus=` +
    await evaluate(`document.getElementById('videoInfo')?.textContent + ' | ' + document.getElementById('pickStatus')?.textContent`));
}

try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* chrome not up yet */ }
    if (!target) await sleep(200);
  }
  assert.ok(target, 'chrome page target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails.exception?.description || 'page error');
    }
  };
  await cdp('Runtime.enable'); await cdp('Page.enable'); await cdp('DOM.enable');
  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await waitFor(`[...document.getElementById('presetSel').options].some(o => o.value === 'dance')`, 'dance option');
  await evaluate(`(() => { const s = document.getElementById('presetSel');
    s.value = 'dance'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const { root: doc } = await cdp('DOM.getDocument');
  const { nodeId } = await cdp('DOM.querySelector', { nodeId: doc.nodeId, selector: '#fileInput' });
  await cdp('DOM.setFileInputFiles', { nodeId, files: [videoPath] });
  await evaluate(`document.getElementById('fileInput')
    .dispatchEvent(new Event('change', { bubbles: true }))`);
  await waitFor(`document.getElementById('videoInfo').textContent.includes('已載入')`, 'video loaded');
  await evaluate(`(async () => { const v = document.getElementById('video');
    v.pause(); v.currentTime = 2; await new Promise(r => setTimeout(r, 400)); v.pause(); })()`);

  // 1) Tap the main preview (right side): must seed + show picker marker.
  await evaluate(`(() => { const c = document.getElementById('glCanvas');
    const r = c.getBoundingClientRect();
    const x = r.left + r.width * 0.8, y = r.top + r.height * 0.5;
    for (const type of ['pointerdown', 'pointerup'])
      c.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: x, clientY: y }));
  })()`);
  await waitFor(`document.getElementById('pickStatus').textContent.includes('已手動指定')`, 'preview tap seed');
  let state1 = await evaluate(`(() => ({
    pickerHidden: document.getElementById('personPicker').hidden,
    marker: document.querySelector('.pickerManualMarker')?.style.left,
    clearVisible: !document.getElementById('clearSeedBtn').hidden,
  }))()`);
  assert.equal(state1.pickerHidden, false, 'picker opens after preview tap');
  assert.ok(state1.marker, 'manual marker shown');
  assert.equal(state1.clearVisible, true);

  // 2) Tap inside picker overlay at 25% width: marker moves there.
  await evaluate(`(() => { const w = document.getElementById('pickerFrameWrap');
    const r = w.getBoundingClientRect();
    w.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2,
      clientX: r.left + r.width * 0.25, clientY: r.top + r.height * 0.5 }));
  })()`);
  await waitFor(`Math.abs(parseFloat(document.querySelector('.pickerManualMarker').style.left) - 25) < 2`,
    'overlay tap moves marker');

  // 3) Tap outside the frame (dark hint area): feedback, not silence.
  await evaluate(`(() => { const p = document.getElementById('personPicker');
    const r = p.getBoundingClientRect();
    p.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 3,
      clientX: r.left + r.width / 2, clientY: r.bottom - 5 }));
  })()`);
  await waitFor(`document.getElementById('pickStatus').textContent.includes('畫面外')`, 'outside tap hint');

  // 4) Seeking while paused keeps the picker open (old 0.35s rule hid it).
  await evaluate(`(async () => { const v = document.getElementById('video');
    v.currentTime = 4.5; await new Promise(r => setTimeout(r, 500)); v.pause(); })()`);
  assert.equal(await evaluate(`document.getElementById('personPicker').hidden`), false,
    'picker survives seek while paused');

  // 5) Close button hides it; seed choice is retained (clear button visible).
  await evaluate(`document.getElementById('pickerCloseBtn').click()`);
  await sleep(300);
  assert.equal(await evaluate(`document.getElementById('personPicker').hidden`), true);
  assert.equal(await evaluate(`document.getElementById('clearSeedBtn').hidden`), false);

  // 6) A drag on the preview reframes instead of seeding.
  const before = await evaluate(`document.getElementById('pickStatus').textContent`);
  await evaluate(`(() => { const c = document.getElementById('glCanvas');
    const r = c.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 4, clientX: x, clientY: y }));
    c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 4, clientX: x + 80, clientY: y }));
    c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 4, clientX: x + 80, clientY: y }));
  })()`);
  await sleep(300);
  assert.equal(await evaluate(`document.getElementById('pickStatus').textContent`), before,
    'drag does not seed');
  assert.notEqual(await evaluate(`document.getElementById('panX').value`), '0', 'drag reframes');

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('; ')}`);
  console.log('PASS picker-click e2e: preview tap, overlay tap, outside hint, seek, close, drag');
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill(); server.close();
}
