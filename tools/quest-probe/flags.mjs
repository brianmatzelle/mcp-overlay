// Navigate the probe tab to chrome://flags, list flags whose text mentions camera / webxr / passthrough, then go back.
const tabs = await (await fetch('http://localhost:9222/json')).json()
// Only ever drive a tab that is already ours; other tabs are whatever the headset's owner was browsing.
const tab = tabs.find((t) => t.type === 'page' && (t.url.includes('localhost:8765') || t.url === 'about:blank#quest-probe'))
if (!tab) { console.error('No probe tab open in the Quest browser (open http://localhost:8765/ there once)'); process.exit(2) }
const ws = new WebSocket(tab.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })) })
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
setTimeout(() => { console.log('TIMEOUT'); process.exit(3) }, 50000)
ws.onopen = async () => {
  const nav = await send('Page.navigate', { url: 'chrome://flags' })
  console.log('navigate:', JSON.stringify(nav.result ?? nav.error).slice(0, 160))
  await wait(4000)
  const expr = `(() => {
    const out = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
        if (el.tagName === 'FLAGS-EXPERIMENT' || el.classList?.contains('experiment')) {
          const txt = (el.shadowRoot ?? el).textContent.replace(/\\s+/g, ' ').trim();
          const sel = (el.shadowRoot ?? el).querySelector('select');
          out.push({ txt: txt.slice(0, 260), state: sel ? sel.options[sel.selectedIndex]?.textContent.trim() : null });
        }
      }
    };
    walk(document);
    const hits = out.filter((o) => /camera|webxr|passthrough|xr /i.test(o.txt));
    return { url: location.href, title: document.title, totalFlags: out.length, hits };
  })()`
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
  console.log(JSON.stringify(r.result?.result?.value ?? r, null, 1))
  await send('Page.navigate', { url: 'http://localhost:8765/' })
  await wait(800)
  ws.close(); process.exit(0)
}
