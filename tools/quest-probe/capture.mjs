// Usage: node capture.mjs <outDir> [optsJson] [bannerText] [bannerMs]
// Drives calib.html on the Quest over CDP: reloads the page, runs runCapture(opts) with a user gesture,
// pulls the big JSON result back in chunks, and writes it plus the JPEG frames into outDir.
// bannerText is shown in the page for bannerMs before the capture starts (a cue for whoever wears the headset).
import fs from 'node:fs'
import path from 'node:path'

const [, , outDir, optsJson = '{}', bannerText = '', bannerMs = '0'] = process.argv
const URL_ = 'http://localhost:8765/calib.html'
fs.mkdirSync(outDir, { recursive: true })

const tabs = await (await fetch('http://localhost:9222/json')).json()
const pages = tabs.filter((t) => t.type === 'page')
// Only ever drive a tab that is already ours; other tabs are whatever the headset's owner was browsing.
const tab = pages.find((t) => t.url.includes('calib.html')) ?? pages.find((t) => t.url.includes('localhost:8765')) ?? pages.find((t) => t.url === 'about:blank#quest-probe')
if (!tab) { console.error('No tab to use. Open', URL_, 'once in the Quest browser, then run this again.'); process.exit(2) }

const ws = new WebSocket(tab.webSocketDebuggerUrl)
let nextId = 1
const waiting = new Map()
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++
  waiting.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && waiting.has(msg.id)) {
    const w = waiting.get(msg.id); waiting.delete(msg.id)
    msg.error ? w.reject(new Error(JSON.stringify(msg.error))) : w.resolve(msg.result)
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    console.log('[console.' + msg.params.type + ']', msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
  } else if (msg.method === 'Log.entryAdded') {
    console.log('[log.' + msg.params.entry.level + ']', msg.params.entry.text)
  }
}
const evaluate = async (expression, extra = {}) => {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...extra })
  if (res.exceptionDetails) throw new Error('page exception: ' + (res.exceptionDetails.exception?.description ?? JSON.stringify(res.exceptionDetails)))
  return res.result.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const timer = setTimeout(() => { console.error('TIMEOUT'); process.exit(3) }, 180000)

await new Promise((r) => { ws.onopen = r })
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable')
await send('Page.navigate', { url: URL_ + '?t=' + Date.now() })
for (let i = 0; i < 40; i++) {
  await sleep(250)
  try { if (await evaluate('typeof runCapture === "function" && document.readyState === "complete"')) break } catch {}
}
console.log('visibility:', await evaluate('document.visibilityState'))
if (bannerText) { await evaluate(`banner(${JSON.stringify(bannerText)})`); await sleep(Number(bannerMs)) }
const summary = await evaluate(`runCapture(${optsJson})`, { userGesture: true })
console.log('SUMMARY', JSON.stringify(summary))

const len = await evaluate('window.__resultJson ? window.__resultJson.length : 0')
let json = ''
const CHUNK = 1_000_000
for (let a = 0; a < len; a += CHUNK) json += await evaluate(`window.__resultJson.slice(${a}, ${a + CHUNK})`)
if (json.length !== len) { console.error('length mismatch', json.length, len); process.exit(4) }
const result = JSON.parse(json)

// Pull the JPEGs out into files and replace them by file names in the JSON.
const saveJpeg = (f, name) => {
  if (!f || !f.jpeg) return
  fs.writeFileSync(path.join(outDir, name), Buffer.from(f.jpeg.split(',')[1], 'base64'))
  f.jpeg = name
}
;(result.preSessionFrames ?? []).forEach((f, i) => saveJpeg(f, `pre-cam${i}.jpg`))
;(result.postSessionFrames ?? []).forEach((f, i) => saveJpeg(f, `post-cam${i}.jpg`))
;(result.samples ?? []).forEach((s, si) => (s.frames ?? []).forEach((f, i) => saveJpeg(f, `s${si}-cam${i}.jpg`)))
fs.writeFileSync(path.join(outDir, 'capture.json'), JSON.stringify(result))
console.log('wrote', path.join(outDir, 'capture.json'), (len / 1e6).toFixed(1) + ' MB raw')
clearTimeout(timer)
ws.close()
process.exit(0)
