// DSH 0.4 chooses local vs external before calling provider.start(). Route only
// our own requests at that boundary, after tool authorization and preflight.
export function installMixedRouting(service, provider, switcher, routes, warn, isEnabled = () => true) {
  const key = 'startActivation'
  const noop = () => {}
  if (typeof service?.resolveMaxDepth !== 'function' || typeof service.getProvider !== 'function') return noop
  let own, original, enabled = false
  async function activate(spec, ...rest) {
    const opts = spec?.agentOptions
    if (enabled && spec?.provider === provider.name && spec.delivery === 'parent' &&
        opts?.provider && opts.provider !== 'openai-codex' && opts.model && this.getProvider(provider.name) === provider && isEnabled()) {
      const allowed = routes()
      if (!Array.isArray(allowed) || !allowed.some(r => r.provider === opts.provider && r.model === opts.model))
        throw new Error('Native subtask route not authorized by DSH')
      if (this.getProvider('spawn')?.continuable !== true) throw new Error('Native DSH spawn unavailable')
      const maxDepth = Math.min(spec.maxDepth ?? Infinity, switcher.nativeDepth(this))
      if (!Number.isSafeInteger(maxDepth)) throw new Error('Native DSH depth limit unavailable')
      spec = { ...spec, provider: 'spawn', maxDepth }
    }
    return Reflect.apply(original, this, [spec, ...rest])
  }
  try {
    own = Object.getOwnPropertyDescriptor(service, key)
    let desc = own
    for (let p = Object.getPrototypeOf(service); p && !desc; p = Object.getPrototypeOf(p))
      desc = Object.getOwnPropertyDescriptor(p, key)
    original = desc?.value
    if (typeof original !== 'function' || !desc.writable || own?.configurable === false) throw Error()
    Object.defineProperty(service, key, { configurable: true, writable: true, enumerable: own?.enumerable ?? false, value: activate })
    enabled = true
  } catch {
    warn('Mixed subtask routing unavailable; retaining Codex-only behavior')
    return noop
  }
  return () => {
    enabled = false
    if (Object.getOwnPropertyDescriptor(service, key)?.value !== activate) return
    if (own) Object.defineProperty(service, key, own)
    else Reflect.deleteProperty(service, key)
  }
}
