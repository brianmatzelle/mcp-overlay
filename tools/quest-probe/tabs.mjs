// Lists localhost:8765 tabs, releases cameras / XR sessions in each, and closes all but one.
const tabs = (await (await fetch('http://localhost:9222/json')).json()).filter((t) => t.type === 'page')
const evalIn = (tab, expression) => new Promise((resolve) => {
  const ws = new WebSocket(tab.webSocketDebuggerUrl)
  const timer = setTimeout(() => { try { ws.close() } catch {} ; resolve('TIMEOUT') }, 8000)
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id === 1) { clearTimeout(timer); ws.close(); resolve(m.result?.result?.value ?? JSON.stringify(m.result?.exceptionDetails?.exception?.description ?? m.error)) } }
  ws.onerror = () => { clearTimeout(timer); resolve('WS ERROR') }
})
const cleanup = `(async () => {
  const r = { url: location.href, vis: document.visibilityState };
  r.cams = (typeof cams !== 'undefined' && cams) ? cams.map((c) => c.label + ':' + (c.track ? c.track.readyState : c.error)) : null;
  r.hadSession = !!window.__lastSession;
  if (window.__lastSession) { try { await window.__lastSession.end(); r.ended = 'ended now' } catch (e) { r.ended = String(e) } }
  if (typeof closeCameras === 'function') closeCameras();
  return r;
})()`
const mine = tabs.filter((t) => t.url.includes('localhost:8765'))
for (const t of mine) console.log(t.id.slice(0, 8), JSON.stringify(await evalIn(t, cleanup)))
for (const t of mine.slice(1)) console.log('close', t.id.slice(0, 8), await (await fetch('http://localhost:9222/json/close/' + t.id)).text())
console.log('remaining:', (await (await fetch('http://localhost:9222/json')).json()).filter((t) => t.type === 'page').map((t) => t.url))
