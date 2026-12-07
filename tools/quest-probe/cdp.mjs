// Usage: node cdp.mjs <urlSubstring> <expression> [timeoutMs]
// Evaluates an expression (with a simulated user gesture) in the Quest browser tab whose URL
// contains urlSubstring, and prints the awaited result plus any console/log output.
const [, , urlPart, expression, timeoutArg] = process.argv
const timeoutMs = Number(timeoutArg ?? 90000)

const tabs = await (await fetch('http://localhost:9222/json')).json()
const tab = tabs.find((t) => t.type === 'page' && t.url.includes(urlPart))
if (!tab) {
  console.error('no tab matching', urlPart, '- open tabs:', tabs.map((t) => t.url))
  process.exit(2)
}

const ws = new WebSocket(tab.webSocketDebuggerUrl)
const done = (code) => { try { ws.close() } catch {} ; process.exit(code) }
setTimeout(() => { console.error('TIMEOUT after', timeoutMs, 'ms'); done(3) }, timeoutMs)

ws.onopen = () => {
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.enable' }))
  ws.send(JSON.stringify({ id: 2, method: 'Log.enable' }))
  ws.send(JSON.stringify({
    id: 3,
    method: 'Runtime.evaluate',
    params: { expression, awaitPromise: true, userGesture: true, returnByValue: true },
  }))
}
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.method === 'Runtime.consoleAPICalled') {
    console.log('[console.' + msg.params.type + ']', msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
  } else if (msg.method === 'Log.entryAdded') {
    console.log('[log.' + msg.params.entry.level + ']', msg.params.entry.text)
  } else if (msg.id === 3) {
    if (msg.error) console.log('CDP ERROR', JSON.stringify(msg.error))
    else if (msg.result.exceptionDetails) console.log('EXCEPTION', JSON.stringify(msg.result.exceptionDetails.exception?.description ?? msg.result.exceptionDetails))
    else console.log('RESULT', JSON.stringify(msg.result.result.value, null, 2))
    setTimeout(() => done(0), 500)
  }
}
ws.onerror = (e) => { console.error('WS error', e.message ?? e); done(4) }
