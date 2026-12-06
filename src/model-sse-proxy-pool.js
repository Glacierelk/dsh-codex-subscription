import { channel } from 'node:diagnostics_channel'
import { Pool, ProxyAgent } from 'undici'

const IDLE_MS = 60_000

/** CONNECT pools for the host's Codex model SSE fetch, owned by one plugin instance. */
export function createModelSseProxyPool({ createProxyAgent = options => new ProxyAgent(options), onProtocol } = {}) {
  let current
  let closed = false
  const retiring = new Set()
  const observedSockets = new WeakMap()
  const requests = channel('undici:client:sendHeaders')
  let socketSequence = 0, subscribed = false
  // Diagnostics only: never read or record URLs, headers, payloads or credentials.
  const observeRequest = ({ socket, request }) => {
    const value = observedSockets.get(socket)
    if (!value || request?.method !== 'POST' || value.requests >= 12) return
    try { onProtocol({ socketId: value.id, protocol: value.protocol, requestNumber: ++value.requests }) } catch {}
  }
  const factory = (origin, options) => new Pool(origin, {
    ...options,
    connect(params, callback) {
      return options.connect(params, (error, socket) => {
        if (!error && socket) observedSockets.set(socket, {
          id: ++socketSequence, protocol: socket.alpnProtocol === 'h2' ? 'h2' : 'http/1.1', requests: 0,
        })
        callback(error, socket)
      })
    },
  })

  function retire(entry, force = false) {
    if (entry.drain && (!force || entry.destroying)) return entry.drain
    if (current === entry) current = undefined
    clearTimeout(entry.idle)
    retiring.add(entry)
    entry.destroying = force
    const operation = force ? entry.agent.destroy() : entry.agent.close()
    const drain = Promise.resolve(operation).catch(() => {}).finally(() => {
      if (entry.drain === drain) retiring.delete(entry)
    })
    entry.drain = drain
    return drain
  }

  function shutdown(force) {
    closed = true
    if (subscribed) { requests.unsubscribe(observeRequest); subscribed = false }
    if (current) retire(current, force)
    return Promise.all([...retiring].map(entry => force ? retire(entry, true) : entry.drain))
  }

  return {
    dispatch(uri, options, handler, signal) {
      signal?.throwIfAborted()
      if (closed) throw new Error('Codex model SSE proxy pool is closed')
      if (current?.uri !== uri) {
        // A new proxy must get its own tunnel; let streams on the old route finish.
        if (current) retire(current)
        current = {
          uri,
          agent: createProxyAgent({
            uri,
            // ALPN applies to TLS inside the CONNECT tunnel, not to the proxy.
            requestTls: { allowH2: true },
            // Leave room for parallel POSTs without marking inference idempotent.
            connections: 4,
            keepAliveTimeout: IDLE_MS,
            keepAliveMaxTimeout: IDLE_MS,
            ...(onProtocol ? { factory } : {}),
          }),
          active: new Set(),
        }
        if (onProtocol && !subscribed) { requests.subscribe(observeRequest); subscribed = true }
      }
      const entry = current
      clearTimeout(entry.idle)
      const request = { started: false, signal }
      entry.active.add(request)
      const abort = () => {
        // Before the origin request starts, fetch may not yet own an abortable
        // stream. Keep the old prompt cleanup for a silent CONNECT, but only
        // when there is no other live request on this pool.
        if (!request.started && entry.active.has(request) && [...entry.active].every(item => item.signal?.aborted)) {
          void retire(entry, true)
        }
      }
      const settle = () => {
        if (!entry.active.delete(request)) return
        signal?.removeEventListener('abort', abort)
        if (current === entry && entry.active.size === 0) {
          entry.idle = setTimeout(() => { if (current === entry) void retire(entry) }, IDLE_MS)
          entry.idle.unref()
        }
      }
      // Support both dispatcher handler shapes used by Node fetch / Undici.
      // Keep the original receiver (including handlers with private fields).
      const observed = new Proxy(handler, {
        get(target, key) {
          const method = Reflect.get(target, key, target)
          if (typeof method !== 'function') return method
          if (key === 'onConnect' || key === 'onRequestStart') return (...args) => {
            request.started = true
            return Reflect.apply(method, target, args)
          }
          if (key === 'onComplete' || key === 'onError' || key === 'onResponseEnd' || key === 'onResponseError') return (...args) => {
            settle()
            return Reflect.apply(method, target, args)
          }
          return method.bind(target)
        },
      })
      signal?.addEventListener('abort', abort, { once: true })
      try { return entry.agent.dispatch(options, observed) }
      catch (error) { settle(); throw error }
    },
    close: () => shutdown(false),
    destroy: () => shutdown(true),
  }
}
