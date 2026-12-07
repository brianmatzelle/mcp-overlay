// What can DevTools-over-adb actually do on the Quest browser? Each test is time-boxed.
import { writeFileSync } from 'node:fs'
const open = (url) => new Promise((res, rej) => {
  const ws = new WebSocket(url); let id = 0; const pending = new Map()
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
  ws.onerror = (e) => rej(new Error('ws error'))
  ws.onopen = () => res({
    send: (method, params = {}, ms = 8000) => Promise.race([
      new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }),
      new Promise((r) => setTimeout(() => r({ error: { message: 'no reply in ' + ms + 'ms' } }), ms)),
    ]),
    close: () => ws.close(),
  })
})
const show = (label, m) => console.log(label.padEnd(34), m.error ? 'FAILED: ' + m.error.message : 'ok ' + (m.note ?? ''))
const tabs = await (await fetch('http://localhost:9222/json')).json()
const page = await open(tabs.find((t) => t.type === 'page' && t.url.includes('localhost:8765')).webSocketDebuggerUrl)
const ev = async (expression) => (await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value

console.log('page visibility:', await ev('document.visibilityState'))

// 1. Screenshot of the page content
const shot = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 }, 10000)
if (shot.result?.data) { writeFileSync('page-shot.jpg', Buffer.from(shot.result.data, 'base64')); shot.note = '(' + Buffer.from(shot.result.data, 'base64').length + ' bytes -> page-shot.jpg)' }
show('Page.captureScreenshot', shot)

// 2. Synthetic mouse click on a page element
const rect = await ev(`(() => { window.__clicks = 0; const el = document.querySelector('h1'); el.onclick = () => window.__clicks++; const r = el.getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 } })()`)
for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: rect.x, y: rect.y, button: 'left', clickCount: 1 })
const clicks = await ev('window.__clicks')
show('Input.dispatchMouseEvent (click)', clicks > 0 ? { note: '(click registered)' } : { error: { message: 'click did not register, clicks=' + clicks } })

// 3. Synthetic keyboard input
await ev(`(() => { window.__keys = ''; addEventListener('keydown', (e) => window.__keys += e.key) })()`)
await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a' }); await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a' })
const keys = await ev('window.__keys')
show('Input.dispatchKeyEvent', keys ? { note: '(key registered)' } : { error: { message: 'key did not register' } })

// 4. Browser-level: pre-grant permissions for an origin
const ver = await (await fetch('http://localhost:9222/json/version')).json()
try {
  const browser = await open(ver.webSocketDebuggerUrl)
  show('Browser.grantPermissions (camera)', await browser.send('Browser.grantPermissions', { origin: 'http://localhost:8765', permissions: ['videoCapture', 'audioCapture'] }))
  const targets = await browser.send('Target.getTargets')
  show('Target.getTargets', targets.error ? targets : { note: '(' + targets.result.targetInfos.length + ' targets)' })
  browser.close()
} catch (e) { console.log('browser endpoint'.padEnd(34), 'FAILED:', e.message) }
page.close(); process.exit(0)
