import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createSecureServer } from 'node:http2'
import { createServer as createHttpsServer } from 'node:https'
import { connect } from 'node:net'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { ProxyAgent } from 'undici'

import { createModelSseProxyPool } from '../src/model-sse-proxy-pool.js'
import { createCodexNetworkTransport } from '../src/oauth-network.js'

const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
// Public test-only key and certificate. Only the test dispatcher trusts it;
// the loopback proxy never connects to the real chatgpt.com.
const key = readFileSync(new URL('./fixtures/model-sse-tls/loopback-key.pem', import.meta.url))
const cert = readFileSync(new URL('./fixtures/model-sse-tls/loopback-cert.pem', import.meta.url))
const event = value => `data: ${value}\n\n`

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function createTunnel(t, port) {
  const sockets = new Set(), requests = []
  const proxy = createServer()
  proxy.on('connect', (req, downstream, head) => {
    requests.push(req.url)
    if (req.url !== 'chatgpt.com:443') { downstream.destroy(); return }
    const upstream = connect(port, '127.0.0.1')
    for (const [socket, peer] of [[downstream, upstream], [upstream, downstream]]) {
      sockets.add(socket)
      socket.on('error', () => peer.destroy())
      socket.on('close', () => { sockets.delete(socket); peer.destroy() })
    }
    upstream.once('connect', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(downstream)
      downstream.pipe(upstream)
    })
  })
  const url = `http://127.0.0.1:${await listen(proxy)}`
  const close = async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => proxy.close(resolve))
  }
  t.after(close)
  return { url, requests }
}

async function fixture(t, { h2, respond }) {
  const requests = [], sessions = new Set(), sockets = new Set()
  const serve = async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    requests.push({ body, version: req.httpVersion, path: req.url, method: req.method })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (!respond?.(body, res)) res.end(event(body))
  }
  const origin = (h2 ? createSecureServer : createHttpsServer)({ key, cert, keepAliveTimeout: 30_000 }, (req, res) => {
    void serve(req, res).catch(error => res.destroy(error))
  })
  origin.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  origin.on('session', session => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  const port = await listen(origin)
  t.after(async () => {
    for (const session of sessions) session.destroy()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => origin.close(resolve))
  })
  const proxy = await createTunnel(t, port)
  const env = { HTTPS_PROXY: proxy.url }
  const observations = []
  const modelProxyPool = createModelSseProxyPool({
    createProxyAgent: options => new ProxyAgent({ ...options, requestTls: { ...options.requestTls, ca: cert } }),
    onProtocol: value => observations.push(value),
  })
  const network = createCodexNetworkTransport({ env, modelProxyPool })
  t.after(() => network.dispose())
  const fetchModel = (body, signal) => network.run('model', fetch => fetch(endpoint, {
    method: 'POST', headers: { accept: 'text/event-stream' }, body, signal,
  }), { requestFetch: true })
  return { requests, sessions, observations, proxy, env, createProxy: () => createTunnel(t, port), fetchModel, network }
}

for (const [h2, version] of [[true, '2.0'], [false, '1.1']]) {
  test(`model SSE negotiates HTTP/${version} and reuses one CONNECT tunnel across requests`, { timeout: 5000 }, async t => {
    const { requests, observations, proxy, fetchModel } = await fixture(t, { h2 })
    for (const body of ['first', 'second']) {
      const response = await fetchModel(body)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), event(body))
      // Let Undici publish the HTTP/1.1 client's drain event before the next turn.
      await nextTurn()
    }
    assert.deepEqual(requests, ['first', 'second'].map(body => ({ body, version, method: 'POST', path: new URL(endpoint).pathname })))
    assert.deepEqual(proxy.requests, ['chatgpt.com:443'])
    assert.deepEqual(observations, [1, 2].map(requestNumber => ({ socketId: 1, protocol: h2 ? 'h2' : 'http/1.1', requestNumber })))
  })
}

test('abort an active HTTP/2 SSE stream without interrupting its sibling or retiring the tunnel', { timeout: 5000 }, async t => {
  const sibling = Promise.withResolvers()
  const { requests, proxy, fetchModel } = await fixture(t, {
    h2: true,
    respond(body, res) {
      if (!['cancel', 'sibling'].includes(body)) return false
      res.write(event('first chunk'))
      if (body === 'sibling') sibling.resolve(res)
      return true
    },
  })
  assert.equal(await (await fetchModel('warm up')).text(), event('warm up'))
  const controller = new AbortController()
  const cancelled = await fetchModel('cancel', controller.signal)
  const reader = cancelled.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), event('first chunk'))
  const other = await fetchModel('sibling')
  const readSibling = other.text()
  // Undici may give concurrent non-idempotent POSTs independent connections.
  const tunnelCount = proxy.requests.length
  controller.abort()
  await assert.rejects(reader.read(), { name: 'AbortError' })
  const siblingRes = await sibling.promise
  siblingRes.end(event('completed'))
  assert.equal(await readSibling, event('first chunk') + event('completed'))
  await nextTurn()
  assert.equal(await (await fetchModel('after abort')).text(), event('after abort'))
  assert.deepEqual(requests.map(request => request.version), Array(4).fill('2.0'))
  assert.equal(proxy.requests.length, tunnelCount)
})

test('a peer closing its HTTP/2 session permits a new tunnel for the next request', { timeout: 5000 }, async t => {
  const { sessions, requests, proxy, fetchModel } = await fixture(t, { h2: true })
  const connections = channel('undici:client:connected')
  let clientSocket
  const noteConnection = ({ socket, connectParams }) => {
    if (connectParams.hostname === 'chatgpt.com' && socket.alpnProtocol === 'h2') clientSocket = socket
  }
  connections.subscribe(noteConnection)
  t.after(() => connections.unsubscribe(noteConnection))
  assert.equal(await (await fetchModel('before close')).text(), event('before close'))
  assert.equal(sessions.size, 1)
  assert.ok(clientSocket)
  const [session] = sessions
  // The server may close before CONNECT forwards GOAWAY to the client.
  // This tests recovery after disconnect, not a POST racing with GOAWAY.
  const clientClosed = new Promise(resolve => clientSocket.once('close', resolve))
  const serverClosed = once(session, 'close')
  session.close()
  await Promise.all([serverClosed, clientClosed])
  await nextTurn()
  assert.equal(await (await fetchModel('after close')).text(), event('after close'))
  assert.deepEqual(requests.map(request => request.body), ['before close', 'after close'])
  assert.deepEqual(proxy.requests, ['chatgpt.com:443', 'chatgpt.com:443'])
})

test('proxy changes drain existing streams without sharing a tunnel across routes', { timeout: 5000 }, async t => {
  const held = Promise.withResolvers()
  const { proxy, env, createProxy, fetchModel, network } = await fixture(t, {
    h2: true,
    respond(body, res) {
      if (body !== 'hold') return false
      res.write(event('still running'))
      held.resolve(res)
      return true
    },
  })
  const previous = await fetchModel('hold')
  const next = await createProxy()
  env.HTTPS_PROXY = next.url
  assert.equal(await (await fetchModel('new route')).text(), event('new route'))
  assert.deepEqual(proxy.requests, ['chatgpt.com:443'])
  assert.deepEqual(next.requests, ['chatgpt.com:443'])
  const oldResponse = await held.promise
  oldResponse.end(event('old route finished'))
  assert.equal(await previous.text(), event('still running') + event('old route finished'))
  await network.dispose()
  await assert.rejects(fetchModel('after dispose'), error => /pool is closed/.test(error.cause?.message ?? error.message))
  assert.equal(next.requests.length, 1)
})
