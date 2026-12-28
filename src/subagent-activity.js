import { randomUUID } from 'node:crypto'

// Cordis wraps method reads per caller. Shadow only this instance, never its prototype.
export function installNativeActivityBridge(service, monitor, warn) {
  const key = 'listDescendants'
  let enabled = false,
    own
  async function list(...args) {
    const rows = await Reflect.apply(original, this, args)
    if (!enabled || !Array.isArray(rows)) return rows
    let result = rows
    for (const [i, row] of rows.entries()) {
      if (
        row?.kind !== 'child' ||
        row.mode !== 'external' ||
        row.activity !== 'inactive' ||
        !monitor.ownsRunning(row.parentId, row.id)
      )
        continue
      if (result === rows) result = rows.slice()
      result[i] = { ...row, activity: 'running' }
    }
    return result
  }
  let original
  function dispose() {
    enabled = false
    try {
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== list) return
      if (own) Object.defineProperty(service, key, own)
      else Reflect.deleteProperty(service, key)
    } catch {
      warn('Codex activity bridge disabled but not detached')
    }
  }
  try {
    own = Object.getOwnPropertyDescriptor(service, key)
    let desc = own
    for (let obj = Object.getPrototypeOf(service); obj && !desc; obj = Object.getPrototypeOf(obj))
      desc = Object.getOwnPropertyDescriptor(obj, key)
    original = desc?.value
    if (typeof original !== 'function' || !desc.writable || own?.configurable === false) throw Error()
    Object.defineProperty(service, key, {
      configurable: true,
      writable: true,
      enumerable: own?.enumerable ?? false,
      value: list,
    })
    enabled = true
  } catch {
    warn('Codex activity bridge unavailable; using badges only')
    return () => {}
  }
  return dispose
}
export function createNativeMonitor() {
  const sessions = new Map()
  const clean = (s, n = 96) =>
    typeof s !== 'string'
      ? ''
      : s
          .slice(0, n + 256)
          .replace(
            /(?:bearer\s+|(?:key|token|password|secret)\s*[:=]\s*)\S+|(?:sk-|ghp_|eyJ)[\w.~-]{8,}|[\w-]{40,}/gi,
            '[已隐藏]',
          )
          .replace(/[\x00-\x08\x0b-\x1f\u202a-\u202e]/g, '')
          .slice(0, n)
  const tools = new Map(
    Object.entries({
      commandExecution: '命令',
      fileChange: '文件变更',
      webSearch: '网络搜索',
      mcpToolCall: 'MCP 工具',
      dynamicToolCall: '工具',
      imageView: '查看图片',
      imageGeneration: '生成图片',
      collabAgentToolCall: '协作工具',
    }),
  )
  function describe(item) {
    if (item.type === 'commandExecution') {
      const s = String(item.command || '').slice(0, 180)
      const cmd = s
        .match(
          /(?:^|[\s'"/])(python3?|node|npm|pnpm|git|ls|rg|grep|cat|sed|find|cargo|go|pytest|bash|sh)(?=\s|$)/g,
        )
        ?.at(-1)
        ?.replace(/[^a-z0-9]/g, '')
      const read = item.commandActions?.some((a) => a.type === 'read')
      return (read ? '读取文件' : '执行命令') + (cmd ? ' · ' + cmd : '')
    }
    return (
      tools.get(item.type) +
      (item.type === 'fileChange' && Array.isArray(item.changes) ? ' · ' + item.changes.length + ' 项' : '')
    )
  }
  function fault(e) {
    const s = String(e?.message ?? e ?? '')
    return /model.not.found|unsupported.model|model.*not supported/i.test(s)
      ? '模型不可用'
      : /quota|429|rate.limit/i.test(s)
        ? '额度或限流'
        : /auth|login|401|403|token/i.test(s)
          ? '授权失败'
          : /timeout|timed out/i.test(s)
            ? '请求超时'
            : /network|connect|socket|proxy/i.test(s)
              ? '网络连接异常'
              : /runtime|spawn|could not start/i.test(s)
                ? 'CLI 启动失败'
                : undefined
  }
  function begin(request, controller, signal) {
    const sid = request.parent?.session?.id
    if (typeof sid !== 'string' || !sid) return
    if (!sessions.has(sid)) {
      if (sessions.size >= 64)
        for (const [k, list] of sessions)
          if (!list.some((a) => !a.row.end)) {
            sessions.delete(k)
            break
          }
      sessions.set(sid, [])
    }
    const list = sessions.get(sid),
      now = Date.now()
    const row = {
      id: randomUUID(),
      label: clean(request.label) || 'Codex 子任务',
      start: now,
      last: now,
      calls: 0,
      events: [],
    }
    const rec = { row, controller }
    list.unshift(rec)
    for (let i = list.length - 1; i >= 24; i--) if (list[i].row.end) list.splice(i, 1)
    const running = new Map()
    function phase(text, fields) {
      if (row.end || row.stopping) return
      row.last = Date.now()
      Object.assign(row, fields)
      if (row.phase !== text) {
        row.phase = text
        row.events.push({ at: row.last, text })
        if (row.events.length > 24) row.events.shift()
      }
    }
    phase('正在启动')
    const abort = () => {
      if (!row.end) {
        phase('正在取消')
        row.stopping = true
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    return {
      phase,
      bind(id) {
        rec.child = id
      },
      notify(method, p) {
        if (row.end || row.stopping) return
        const item = p?.item
        if (method === 'turn/started') phase('执行中', { started: true })
        else if (method === 'thread/tokenUsage/updated') {
          const input = p?.tokenUsage?.last?.inputTokens,
            windowSize = p?.tokenUsage?.modelContextWindow
          row.lastInput = Number.isSafeInteger(input) && input >= 0 ? input : undefined
          row.modelWindow = Number.isSafeInteger(windowSize) && windowSize > 0 ? windowSize : undefined
          const n = p?.tokenUsage?.total?.totalTokens
          if (Number.isSafeInteger(n) && n >= 0) {
            row.tokens = n
            row.last = Date.now()
          }
        } else if (method === 'item/started' || method === 'item/completed') {
          if (!item) return
          row.last = Date.now()
          if (tools.has(item.type)) {
            const text = describe(item)
            if (method === 'item/started') {
              if (!running.has(item.id)) row.calls++
              running.set(item.id, text)
              phase(text)
            } else {
              if (!running.delete(item.id)) row.calls++
              phase(text + (['failed', 'declined'].includes(item.status) ? ' · 未成功' : ' · 已结束'))
              phase([...running.values()].at(-1) || '执行中')
            }
          } else if (item.type === 'agentMessage' && method === 'item/started') phase('生成答复')
        } else if (
          method === 'item/agentMessage/delta' ||
          method === 'item/commandExecution/outputDelta' ||
          method === 'item/fileChange/outputDelta' ||
          method === 'item/reasoning/summaryTextDelta'
        )
          row.last = Date.now()
        else if (method === 'error' && !p?.willRetry) row.issue = fault(p?.error)
        else if (method === 'turn/completed') {
          if (p?.turn?.error) row.issue = fault(p.turn.error)
          phase('正在收尾')
        }
      },
      end(result, error) {
        if (row.end) return
        signal.removeEventListener('abort', abort)
        delete rec.controller
        const reason = result?.stopReason
        row.status =
          reason === 'completed' ? '完成' : reason === 'aborted' || signal.aborted ? '已取消' : '失败'
        if (row.status === '失败')
          row.issue =
            fault(error) ||
            row.issue ||
            (reason === 'max-tokens'
              ? '达到输出上限'
              : reason === 'refusal'
                ? '模型拒绝'
                : row.phase + '阶段出错')
        else delete row.issue
        row.end = Date.now()
        row.stopping = false
        if (reason === 'completed' && Array.isArray(result.output))
          rec.preview = clean(
            result.output
              .filter((b) => b?.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text)
              .join('\n'),
            1200,
          )
      },
    }
  }
  return {
    begin,
    ownsRunning(parent, id) {
      return (
        typeof id === 'string' &&
        id.length > 0 &&
        typeof parent === 'string' &&
        sessions.get(parent)?.some((a) => a.child === id && !a.row.end) === true
      )
    },
    name(sid, id, name) {
      const rec = sessions.get(sid)?.find((a) => a.child === id)
      if (rec && name) rec.row.name = clean(name, 48)
    },
    badges(ids) {
      if (!Array.isArray(ids) || ids.length > 128) return []
      const keys = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 512))
      const now = Date.now(),
        out = []
      for (const list of sessions.values())
        for (const { child, row } of list) {
          if (!keys.delete(child)) continue
          const {
            phase,
            status,
            model,
            effort,
            calls,
            tokens,
            lastInput,
            modelWindow,
            end,
            issue,
            stopping,
            started,
            verified,
          } = row
          out.push({
            child,
            phase,
            status,
            model,
            effort,
            calls,
            tokens,
            lastInput,
            modelWindow,
            end,
            issue,
            stopping,
            started,
            verified,
            elapsed: Math.max(0, (end || now) - row.start),
            silent: Math.max(0, now - row.last),
          })
          if (!keys.size) return out
        }
      return out
    },
    read(sid) {
      return (sessions.get(sid) || []).map((a) => a.row)
    },
    result(sid, id) {
      return sessions.get(sid)?.find((a) => a.row.id === id)?.preview || ''
    },
    cancel(sid, id) {
      const c = sessions.get(sid)?.find((a) => a.row.id === id)?.controller
      if (!c || c.signal.aborted) return false
      c.abort()
      return true
    },
  }
}
