// Usage: node run-app.mjs <url> [seconds] [shotDir] [--research] [--unworn]
//
// Opens the app in the Quest browser, presses its "Enter AR" button with a simulated user gesture,
// prints the page's console for <seconds> (default 30), saves headset screenshots into shotDir
// (if given; about one every 6 s) and prints how well the session kept its frame rate. Then it
// leaves the page, so the session ends and the cameras are released.
//
// The microphone is never used. By default the page's audio getUserMedia is made to fail, so the
// app's voice connection never starts.
//
//   --research  Stand in for the voice server inside the page: the app gets a silent microphone and
//               a pretend /ws/voice socket, so nothing is streamed anywhere. The camera frames the app
//               sends are kept in the page; one is run through Garvis's /detect here, and the answer is
//               handed back dressed up as a research-visible-objects result for that frame. This shows
//               the research cards without Deepgram, Claude or ElevenLabs. Garvis must be on port 8000.
//   --unworn    Override the proximity sensor for the run, for a headset resting where it can see the
//               room. It is restored afterwards.
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'

const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')))
const [url, secondsArg = '30', shotDir] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
if (!url) { console.error('usage: node run-app.mjs <url> [seconds] [shotDir] [--research] [--unworn]'); process.exit(2) }
const seconds = Number(secondsArg)
const research = flags.has('--research')
const unworn = flags.has('--unworn')
const GARVIS = process.env.GARVIS_URL ?? 'http://127.0.0.1:8000'
if (shotDir) fs.mkdirSync(shotDir, { recursive: true })
const run = promisify(execFile)

// Only ever drive a tab that is already ours: one on the app's origin, or the parking page a previous
// run left behind. Other tabs are whatever the headset's owner was browsing.
const PARKED = 'about:blank#quest-probe'
const tabs = (await (await fetch('http://localhost:9222/json')).json()).filter((t) => t.type === 'page')
const tab = tabs.find((t) => t.url.startsWith(new URL(url).origin)) ?? tabs.find((t) => t.url === PARKED)
if (!tab) { console.error('No tab to use. Open', url, 'once in the Quest browser, then run this again.'); process.exit(2) }

const ws = new WebSocket(tab.webSocketDebuggerUrl)
let nextId = 1
const waiting = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++
  waiting.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
const t0 = Date.now()
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + 's'
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && waiting.has(msg.id)) {
    const w = waiting.get(msg.id); waiting.delete(msg.id)
    msg.error ? w.reject(new Error(JSON.stringify(msg.error))) : w.resolve(msg.result)
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    console.log(stamp(), '[' + msg.params.type + ']', msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
  } else if (msg.method === 'Log.entryAdded') {
    console.log(stamp(), '[browser ' + msg.params.entry.level + ']', msg.params.entry.text)
  } else if (msg.method === 'Runtime.exceptionThrown') {
    console.log(stamp(), '[EXCEPTION]', msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text)
  }
}
const evaluate = async (expression, extra = {}) => {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...extra })
  if (res.exceptionDetails) throw new Error('page exception: ' + (res.exceptionDetails.exception?.description ?? JSON.stringify(res.exceptionDetails)))
  return res.result.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shot = async (name) => {
  try {
    const { stdout: png } = await run('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })
    if (png.length < 1000) { console.log(stamp(), 'screenshot empty (headset asleep?)'); return }
    fs.writeFileSync(path.join(shotDir, name + '.png'), png)
    console.log(stamp(), 'screenshot', name + '.png')
  } catch (e) { console.log(stamp(), 'screenshot failed:', String(e.message).slice(0, 80)) }
}

// ---- scripts that run in the page before the app's own code

/** No microphone: audio requests fail. */
const BLOCK_MIC = `(() => {
  const md = navigator.mediaDevices; if (!md || md.__micHandled) return;
  const real = md.getUserMedia.bind(md);
  md.getUserMedia = (c) => (c && c.audio ? Promise.reject(new DOMException('microphone blocked for this unattended run', 'NotAllowedError')) : real(c));
  md.__micHandled = 'blocked';
})()`

/** A silent microphone and a pretend voice server, both inside the page. */
const FAKE_VOICE = `(() => {
  const md = navigator.mediaDevices; if (!md || md.__micHandled) return;
  const real = md.getUserMedia.bind(md);
  md.getUserMedia = (c) => (c && c.audio ? Promise.resolve(new AudioContext().createMediaStreamDestination().stream) : real(c));
  md.__micHandled = 'silent';

  const fake = (window.__fakeGarvis = { socket: null, latest: null, frames: 0, audioChunks: 0, other: [] });
  class FakeVoiceSocket {
    constructor(url) {
      this.url = url; this.readyState = 0; this.binaryType = 'blob';
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      fake.socket = this;
      setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(new Event('open')); }, 50);
    }
    send(data) {
      if (typeof data !== 'string') { fake.audioChunks++; return; }   // microphone audio: dropped here
      try {
        const m = JSON.parse(data);
        if (m.type === 'camera_frame') { fake.latest = m; fake.frames++; } else fake.other.push(m.type);
      } catch {}
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose && this.onclose(new Event('close')); }
    addEventListener() {} removeEventListener() {}
  }
  fake.deliver = (message) => { const s = fake.socket; if (s && s.onmessage) s.onmessage({ data: JSON.stringify(message) }); return !!(s && s.onmessage); };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args) { return /\\/ws\\/voice(\\?|$)/.test(String(args[0])) ? new FakeVoiceSocket(String(args[0])) : new target(...args); },
  });
})()`

/**
 * Times every XR frame (the gap since the previous one, and how long the page's own work took) and
 * the calls that can hold a frame up: copying a video frame, JPEG encoding, reading pixels back.
 */
const FRAME_STATS = `(() => {
  if (!window.XRSession || window.__xrFrameStats) return;
  const s = (window.__xrFrameStats = { starts: [], work: [], lastTime: -1, callbacks: 0, calls: [], rate: null });
  const original = XRSession.prototype.requestAnimationFrame;
  XRSession.prototype.requestAnimationFrame = function (callback) {
    const session = this;
    return original.call(this, (time, frame) => {
      const start = performance.now();
      s.callbacks++;
      const fresh = time !== s.lastTime;   // several callbacks can share one XR frame
      if (fresh && s.starts.length < 100000) { s.starts.push(start); s.work.push(0); s.lastTime = time; s.rate = session.frameRate ?? null; }
      try { return callback(time, frame); } finally { s.work[s.work.length - 1] += performance.now() - start; }
    });
  };
  const timeCalls = (proto, name, label) => {
    if (!proto || !proto[name]) return;
    const real = proto[name];
    proto[name] = function (...args) {
      const a = performance.now();
      try { return real.apply(this, args); } finally { if (s.calls.length < 50000) s.calls.push([a, performance.now() - a, label(this, args)]); }
    };
  };
  timeCalls(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype, 'drawImage', (c) => 'drawImage to a ' + c.canvas.width + 'x' + c.canvas.height + ' canvas');
  timeCalls(window.HTMLCanvasElement && HTMLCanvasElement.prototype, 'toDataURL', (c) => 'toDataURL of a ' + c.width + 'x' + c.height + ' canvas');
  timeCalls(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, 'readPixels', (c, a) => 'readPixels ' + a[2] + 'x' + a[3]);
})()`

/** Summary of FRAME_STATS, leaving out the first 2 s (shader compiles, camera start). */
const FRAME_SUMMARY = `(() => {
  const s = window.__xrFrameStats; if (!s || s.starts.length < 200) return null;
  const from = s.starts[0] + 2000;
  const first = s.starts.findIndex((t) => t >= from);
  const quantiles = (a) => { const b = [...a].sort((x, y) => x - y); const at = (p) => b[Math.min(b.length - 1, Math.floor(p * b.length))]; return { n: b.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: b[b.length - 1] }; };
  const gapList = []; for (let i = first + 1; i < s.starts.length; i++) gapList.push(s.starts[i] - s.starts[i - 1]);
  const gaps = quantiles(gapList);
  const calls = s.calls.filter((c) => c[0] >= from);
  // A late frame is one that came more than 1.5 periods after the one before. Which of them had a timed call in the gap?
  let late = 0, lateWithCall = 0, lost = 0;
  for (let i = first + 1; i < s.starts.length; i++) {
    const gap = s.starts[i] - s.starts[i - 1];
    if (gap <= 1.5 * gaps.p50) continue;
    late++; lost += Math.round(gap / gaps.p50) - 1;
    if (calls.some((c) => c[0] + c[1] > s.starts[i - 1] && c[0] < s.starts[i])) lateWithCall++;
  }
  const byLabel = {};
  for (const [, d, label] of calls) (byLabel[label] ??= []).push(d);
  return {
    rate: s.rate, callbacksPerFrame: s.callbacks / s.starts.length, seconds: (s.starts[s.starts.length - 1] - from) / 1000,
    gaps, work: quantiles(s.work.slice(first)), late, lateWithCall, lost,
    calls: Object.entries(byLabel).map(([label, d]) => ({ label, ...quantiles(d), total: d.reduce((x, y) => x + y, 0) })),
  };
})()`

/** --research: take the newest camera frame the app sent, find objects in it, answer as the research tool would. */
async function fakeResearch() {
  const frame = await evaluate('window.__fakeGarvis && window.__fakeGarvis.latest')
  if (!frame) { console.log(stamp(), 'research: the app has not sent a camera frame yet'); return false }
  const response = await fetch(GARVIS + '/detect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_base64: frame.frame, confidence: 0.4, max_detections: 8 }),
  })
  const found = await response.json()
  if (!found.success || !found.detections?.length) { console.log(stamp(), 'research: nothing detected in frame', frame.frame_id); return false }
  const objects = found.detections.map((d, i) => ({
    id: d.id ?? i, class: d.class, confidence: d.confidence, bbox: d.bbox,
    identification: { name: 'Test ' + d.class, brand: 'stand-in card', model: null, color: '', category: 'test', description: '' },
    enrichment: { summary: '', price_estimate: { range_low: '$1', range_high: '$2', currency: 'USD', note: 'made up' }, specs: {}, search_query: d.class },
  }))
  await sleep(2500) // the real tool takes a few seconds; the head may have moved on by then
  const text = JSON.stringify({ success: true, count: objects.length, image_size: found.image_size, objects })
  const message = { type: 'mcp_tool_result', tool_name: 'research-visible-objects', content: [{ type: 'text', text }], frame_id: frame.frame_id }
  const delivered = await evaluate(`window.__fakeGarvis.deliver(${JSON.stringify(message)})`)
  console.log(stamp(), `research: frame ${frame.frame_id} (${found.image_size?.width}x${found.image_size?.height}),`,
    objects.map((o) => o.class).join(', '), delivered ? '-> delivered' : '-> NOT delivered (no voice socket)')
  return delivered
}

const adbBroadcast = (action) => execFileSync('adb', ['shell', 'am', 'broadcast', '-a', action], { stdio: 'ignore' })

await new Promise((r) => { ws.onopen = r })
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable')
const injected = []
for (const source of [research ? FAKE_VOICE : BLOCK_MIC, FRAME_STATS]) {
  injected.push((await send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier)
}
if (unworn) { adbBroadcast('com.oculus.vrpowermanager.prox_close'); await sleep(3000) }
try {
  await send('Page.navigate', { url })
  for (let i = 0; i < 60; i++) {
    await sleep(250)
    try { if (await evaluate(`document.readyState === 'complete' && !!document.querySelector('canvas') && [...document.querySelectorAll('button')].some((b) => /enter ar/i.test(b.textContent))`)) break } catch {}
  }
  // The button exists before the 3D canvas has hooked itself up to the XR store; pressing it then
  // fails with "not connected to three.js". Give it a moment.
  await sleep(3000)
  console.log(stamp(), 'page loaded; visibility', await evaluate('document.visibilityState'), '; microphone:', await evaluate('navigator.mediaDevices.__micHandled'))
  await evaluate(`[...document.querySelectorAll('button')].find((b) => /enter ar/i.test(b.textContent)).click()`, { userGesture: true })
  console.log(stamp(), 'pressed Enter AR')

  const end = Date.now() + seconds * 1000
  const shots = (async () => {
    if (!shotDir) return
    await sleep(4000)
    // A screenshot takes about 5 s to pull over USB.
    while (Date.now() < end - 6000) { await shot('t' + String(Math.round((Date.now() - t0) / 1000)).padStart(3, '0')); await sleep(1000) }
  })()
  if (research) {
    await sleep(8000)
    for (let attempt = 0; attempt < 5 && Date.now() < end - 8000; attempt++) {
      if (await fakeResearch().catch((e) => { console.log(stamp(), 'research failed:', e.message); return false })) break
      await sleep(2000)
    }
    console.log(stamp(), 'voice stand-in:', JSON.stringify(await evaluate('(({ frames, audioChunks, other }) => ({ frames, audioChunks, other }))(window.__fakeGarvis)')))
  }
  await shots
  await sleep(Math.max(0, end - Date.now()))

  const f = await evaluate(FRAME_SUMMARY).catch((e) => { console.log(stamp(), 'frame timing failed:', e.message); return null })
  if (f) {
    const ms = (x) => x.toFixed(1)
    console.log(stamp(), `XR frames: ${f.gaps.n} in ${f.seconds.toFixed(1)} s = ${(f.gaps.n / f.seconds).toFixed(1)} fps; session.frameRate ${f.rate ?? 'not reported'};`,
      `gap median ${ms(f.gaps.p50)} ms, 95% ${ms(f.gaps.p95)}, 99% ${ms(f.gaps.p99)}, worst ${ms(f.gaps.max)}; ${f.callbacksPerFrame.toFixed(2)} callbacks per frame`)
    console.log(stamp(), `late frames (gap over 1.5x the median): ${f.late} (${((100 * f.late) / f.gaps.n).toFixed(1)}%), about ${f.lost} frames missed;`,
      `${f.lateWithCall} of them had one of the calls below in the gap`)
    console.log(stamp(), `page work per frame: median ${ms(f.work.p50)} ms, 95% ${ms(f.work.p95)}, 99% ${ms(f.work.p99)}, worst ${ms(f.work.max)}`)
    for (const c of f.calls.sort((x, y) => y.total - x.total)) {
      console.log(stamp(), `  ${c.label}: ${c.n} calls, median ${ms(c.p50)} ms, 95% ${ms(c.p95)}, worst ${ms(c.max)}, ${ms(c.total / f.seconds)} ms per second`)
    }
  } else {
    console.log(stamp(), 'no XR frames were timed: the session did not start')
  }
} finally {
  // Leaving the page ends the XR session and releases the cameras.
  for (const identifier of injected) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {})
  await send('Page.navigate', { url: PARKED }).catch(() => {})
  await sleep(500)
  if (unworn) adbBroadcast('com.oculus.vrpowermanager.automation_disable')
  ws.close()
}
process.exit(0)
