// Run a probe in the Quest tab and capture headset screenshots while it is pending.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const [, , expression, maxMsArg] = process.argv
const maxMs = Number(maxMsArg ?? 100000)
const tabs = await (await fetch('http://localhost:9222/json')).json()
const ws = new WebSocket(tabs.find((t) => t.type === 'page' && t.url.includes('localhost:8765')).webSocketDebuggerUrl)
let finished = false
const shot = (name) => {
  try {
    const png = execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 })
    writeFileSync(name + '.png', png)
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', name + '.png', '-vf', 'scale=1376:-1', name + '.jpg'])
    console.log('screenshot saved:', name + '.jpg')
  } catch (e) { console.log('screenshot failed:', e.message.slice(0, 80)) }
}
ws.onopen = () => {
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, userGesture: true, returnByValue: true } }))
  setTimeout(() => { if (!finished) shot('pending-8s') }, 8000)
  setTimeout(() => { if (!finished) shot('pending-30s') }, 30000)
  setTimeout(() => { if (!finished) { console.log('STILL PENDING after', maxMs, 'ms'); process.exit(3) } }, maxMs)
}
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id !== 1) return
  finished = true
  console.log('RESULT', JSON.stringify(m.result?.result?.value ?? m, null, 1))
  ws.close(); process.exit(0)
}
