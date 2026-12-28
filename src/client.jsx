import { TaskActivity } from './client-task-activity.jsx'
import { SleepCounter } from './client-sleep.jsx'
import { SoundOutput } from './client-sound.jsx'
import { soundConversationNode } from './sound-output.js'
import { createNativeActivity, createNativeBadgeStore, nativeAction, nativeBadgeView, nativeTime, nativeUsageText } from './client-native-activity.js'
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createSketchSessionRegistry, createSketchWorkspaceRegistry } from './sketch-session-state.js'
import { withComposerSession, openComposerSession, createSessionOpeners } from './client-session-compat.js'
import { ComposerImagePreviews, MessageImagePreviews, IMAGE_PREVIEWS_CSS } from './client-image-previews.jsx'
import { draftModelDirectory, nativeComposerAttachments, needsSubscriptionImageEnhancement } from './composer-attachment-native.js'
import { imageConversationNode } from './image-conversation-node.js'
import { CodexImageToolRow, CodexImageOutput } from './client-images.jsx'
import { ImageWorkspace } from './image-workspace.jsx'
import { SketchWorkspaceHost } from './sketch-workspace.jsx'
import { attachImageFiles, appendImagePrompt } from './image-composer.js'
import { createSketchTrigger, createImageTrigger } from './sketch-trigger.js'
import { dictionaries } from './client-languages.js'
import { STYLE } from './client-styles.js'
import { createAnnotatedImageReference } from './image-edit-reference.js'
import { DeferredImageViewer } from './client-deferred-image-viewer.jsx'
import { SubscriptionImageViewerService } from './subscription-image-viewer.js'
import { createPreferenceController } from './preference-controller.js'
import { createSessionPreferenceController } from './client-session-preferences.js'
import { createDefaultModelController } from './default-model-controller.js'
import { createAccountStatusController } from './account-status-controller.js'
import { NS, CHANNEL, unwrap, QUICK_QUOTA_REFRESH_EVENT, QUOTA_PREFERENCE_EVENT } from './client-shared.js'
import { createSubscriptionRpcClient } from './rpc-contract.js'
import { CodexComposerQuota } from './client-composer-quota.jsx'
import { CodexSpeedShortcut } from './client-speed-shortcut.jsx'
import { CodexModelOptionsOverlay, CodexNativeModelOptions, CodexModelLabel, createModelOptionsMenu } from './client-model-select.jsx'
import { registerModelPickerExtensions } from './client-model-picker-slot.js'
import { quotaUsageController } from './client-quota.jsx'
import { VoiceCallButton } from './client-voice-call.jsx'
import { CodexSection, ProjectAction } from './client-section.jsx'
import { CONNECTOR_CSS, registerConnectorMenu } from './client-connector-routing.jsx'
import { registerSubscriptionSettings, subscriptionSettingsOpener } from './subscription-settings-entry.js'
import { registerOptionalKeyedSlot, registerOptionalSingleSlot } from './client-optional-slot.js'
import { createClientIncidentDiagnostics } from './client-incident-diagnostics.js'
import { createHostDiagnostics } from './diagnostic-host.js'
import { restoreVoiceConversation } from './voice-browser.js'
import { ComposerPrediction, PREDICTION_CSS } from './client-predictions.jsx'

export const inject = [
  'slots', 'locale', 'connection', 'remote', 'modelDirectories', 'conversation', 'uiConversation', 'sessions',
]

// Keep DSH's model picker and its child label slot together. Subscription-only actions use the additive right slot.
function ComposerRight(props) {
  const { sessionId, optionsMenu } = props
  const activity = useRef(null)
  useLayoutEffect(() => () => optionsMenu.clearSession(sessionId), [optionsMenu, sessionId])
  return <>
    {props.available && sessionId && <NativeButton key={'native:' + sessionId} {...props} />}
    <TaskActivity activity={activity} key={sessionId} {...props} />
    <SleepCounter {...props} />
    <CodexComposerQuota {...props} activity={activity} />
    <VoiceCallButton {...props} />
    <CodexSpeedShortcut {...props} />
  </>
}

export function apply(ctx) {
  if (new URL(window.location.href).searchParams.has('codexVoiceSession')) ctx.inject(['uiWorkspace', 'sessions'], scope => scope.effect(() => {
    const sessions = scope.get('sessions'), controller = new AbortController()
    let attempted = false
    const restore = () => {
      if (attempted || (typeof sessions.list?.getSnapshot === 'function' && sessions.list.getSnapshot().phase !== 'ready')) return
      attempted = true
      void restoreVoiceConversation({ href: window.location.href, workspace: scope.get('uiWorkspace'), history: window.history, sessions, signal: controller.signal }).catch(() => { /* retain an unavailable target for a deliberate retry */ })
    }
    const unsubscribe = sessions.list?.subscribe?.(restore) ?? (() => {})
    restore()
    return () => { controller.abort(); unsubscribe() }
  }, 'codex-subscription: browser voice conversation'))
  const incidents = createClientIncidentDiagnostics()
  const diagnostics = createHostDiagnostics(incidents)
  ctx.effect(() => diagnostics.register(ctx.slots), 'codex-subscription: host inspection')
  const imageViewer = new SubscriptionImageViewerService()
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'codex-subscription: copy')
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-codex-subscription'
    tag.textContent = STYLE + IMAGE_PREVIEWS_CSS + PREDICTION_CSS + CONNECTOR_CSS
    document.head.append(tag)
    return () => tag.remove()
  }, 'codex-subscription: style')
  const rpc = createSubscriptionRpcClient(ctx.get('connection').rpc, incidents)
  const nativeActivity = createNativeActivity(rpc)
  installNativeBadges(ctx, rpc)
  const preference = createPreferenceController(rpc)
  const sessionPreferences = createSessionPreferenceController(rpc)
  const optionsMenu = createModelOptionsMenu()
  const quotaUsage = quotaUsageController(rpc)
  ctx.effect(() => {
    let mode = preference.getSnapshot().quickQuotaMode
    return preference.subscribe(() => {
      const next = preference.getSnapshot().quickQuotaMode
      if (next !== mode) {
        mode = next
        quotaUsage.invalidate({ preserveUsage: true })
        window.dispatchEvent(new Event(QUOTA_PREFERENCE_EVENT))
      }
    })
  }, 'codex-subscription: quota preference snapshot')
  const defaultModel = createDefaultModelController(rpc)
  ctx.effect(() => {
    let previous = JSON.stringify(preference.getSnapshot(), (key,value) => key.startsWith('image') || key === '' ? value : undefined)
    return preference.subscribe(() => {
      const next = JSON.stringify(preference.getSnapshot(), (key,value) => key.startsWith('image') || key === '' ? value : undefined)
      if (next !== previous) imageViewer.close()
      previous = next
    })
  }, 'codex-subscription: image controls')
  const accountStatus = createAccountStatusController(rpc)
  ctx.effect(() => {
    void preference.load()
    void accountStatus.load()
    const disposeReset = ctx.on('connection/reset', () => {
      optionsMenu.set(undefined)
      sessionPreferences.reload()
      window.dispatchEvent(new Event(QUICK_QUOTA_REFRESH_EVENT))
      void preference.load()
      void preference.refreshModels()
      void accountStatus.reload()
    })
    return () => {
      disposeReset?.()
      optionsMenu.set(undefined)
      sessionPreferences.dispose()
      preference.dispose()
      defaultModel.dispose()
      accountStatus.dispose()
    }
  }, 'codex-subscription: preferences and account status')
  const t = ctx.locale.bind(NS)
  registerSubscriptionSettings(ctx, { preference, rpc, accountStatus, t, diagnostics, defaultModel, webSettingsContext: ctx }, CodexSection, ProjectAction)
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'codex-subscription-model-options', inject: () => ({ optionsMenu }),
  }, CodexModelOptionsOverlay))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'codex-subscription-image-viewer', order: 20,
    inject: () => ({ service: imageViewer, t }),
  }, DeferredImageViewer))
  const sessions = ctx.get('sessions')
  // The quota readout and the voice button sit in the composer's right slot. They register on the root context, like the
  // composer's other entries, so DSH's composer always finds them (a session scope can be a different slot registry).
  const rootDirectories = ctx.get('modelDirectories')
  // The host's directory service reads remote.session from the context that asked for it; the root context does not inject it,
  // so once the session-scoped install below has run, its instance is the one to use.
  let scopedDirectories
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'codex-subscription-quota', order: 15,
    locale: NS,
    inject: sessionId => ({
      sessionId,
      sessionPreferences,
      optionsMenu,
      available: sessions.subagentAddress(sessionId) === undefined,
      preference,
      rpc: rpc,
      nativeActivity,
      t,
      openSettings: subscriptionSettingsOpener(ctx),
      directory: (scopedDirectories ?? rootDirectories).directoryFor(sessionId).store,
    }),
  }, ComposerRight))
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'codex-subscription-prediction', order: 20,
    inject: sessionId => ({ sessionId, preference, rpc, t, accountStatus,
      directory: (scopedDirectories ?? rootDirectories).directoryFor(sessionId).store,
    }),
  }, ComposerPrediction))
  const installDirectorySlots = scope => {
    scope.effect(() => diagnostics.register(scope.slots), 'codex-subscription: scoped host inspection')
    const modelDirectories = scope.get('modelDirectories')
    scopedDirectories = modelDirectories
    scope.effect(() => () => { if (scopedDirectories === modelDirectories) scopedDirectories = undefined }, 'codex-subscription: scoped model directories')
    registerConnectorMenu(scope.slots, sessionId => ({
      rpc, sessionId, t, preference, available: sessions.subagentAddress(sessionId) === undefined,
      directory: modelDirectories.directoryFor(sessionId).store,
    }))
    registerModelPickerExtensions(scope.slots, preference, sessionId => {
      const directory = modelDirectories.directoryFor(sessionId)
      const available = sessions.subagentAddress(sessionId) === undefined
      return {
        rpc, sessionId, sessionPreferences, available, directory: directory.store, preference, t, optionsMenu, resolveText: text => ctx.locale.resolveText(text),
      }
    }, CodexNativeModelOptions, CodexModelLabel)
  }
  if (ctx.get('remote.session') === undefined) installDirectorySlots(ctx)
  else ctx.inject(['remote.session'], installDirectorySlots)
  const conversation = ctx.get('conversation')
  const uiConversation = ctx.get('uiConversation')
  const sketchOpeners = createSessionOpeners()
  const sketchSessions = createSketchSessionRegistry()
  const sketchWorkspaces = createSketchWorkspaceRegistry()
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(); imageViewer.close(); sketchOpeners.clear(); sketchSessions.dispose() }, 'codex-subscription: sketch sessions')
  ctx.inject(['inputTriggers'], triggerContext => triggerContext.effect(() => triggerContext.get('inputTriggers').registerSource(createSketchTrigger({
    name: () => t('triggerSketchName'), description: () => t('triggerSketchHint'),
    enabled: () => { const value = preference.getSnapshot(); return value.imageSketchAgent && value.imageSketch && value.imageEditing },
    consume: (sessionId, span) => {
      const actx = sessions.scope(sessionId)
      return sketchWorkspaces.visible(sessionId) && actx?.bail(actx, 'slash/input-insert-text', { text: '@sketch ', span }) === true
    },
  })), 'codex-subscription: Sketch trigger'))
  ctx.inject(['inputTriggers'], triggerContext => triggerContext.effect(() => triggerContext.get('inputTriggers').registerSource(createImageTrigger({
    name: () => t('triggerImageName'), description: () => t('triggerImageHint'),
    enabled: () => { const value = preference.getSnapshot(); return value.imageShortcut && (value.imageGeneration || value.imageEditing) },
    open: () => {},
    consume: (sessionId, span) => {
      const actx = sessions.scope(sessionId)
      return sketchWorkspaces.visible(sessionId) && actx?.bail(actx, 'slash/input-insert-text', { text: t('imageInlinePrompt'), span }) === true
    },
  })), 'codex-subscription: Image trigger'))
  const sessionInput = sessionId => {
    const actx = sessions.scope(sessionId)
    if (!actx || !conversation.input?.for) throw new Error('Image composer is unavailable')
    return conversation.input.for(actx)
  }
  const openSketchImage = sessionId => async (src, name) => {
    const settings = preference.getSnapshot(), open = sketchOpeners.get(sessionId)
    if (!settings.imageSketch || !settings.imageEditing || !open || !sketchWorkspaces.visible(sessionId)) throw Error('Sketch unavailable')
    const response = await fetch(src, { signal: lifetime.signal })
    if (!response.ok) throw Error('Image unavailable')
    const blob = await response.blob()
    if (blob.size > 20 * 1024 * 1024) throw Error('Image too large')
    lifetime.signal.throwIfAborted()
    const liveOpen = sketchOpeners.get(sessionId)
    if (!liveOpen || !sketchWorkspaces.visible(sessionId) || !preference.getSnapshot().imageSketch || !preference.getSnapshot().imageEditing) throw Error('Sketch unavailable')
    imageViewer.close()
    liveOpen('sketch', document.activeElement, new File([blob], name || 'image.png', {type:blob.type || 'image/png'}))
  }
  const attachForEdit = sessionId => async (src, filename, draft, annotations = [], referenceName, sourceInDraft = false, extraFiles, operation = {}) => {
    // Official image tools pass their own files (possibly none) and always carry an instruction.
    const tool = Array.isArray(extraFiles)
    if (!preference.getSnapshot().imageEditing) throw new Error('Image editing is disabled')
    return withComposerSession(sessions, sessionId, async actx => {
      const signal = operation.signal ? AbortSignal.any([lifetime.signal, operation.signal]) : lifetime.signal
      signal.throwIfAborted()
      const blob = typeof src === 'function' ? await src({ signal }) : await fetch(src, { signal }).then(response => {
        if (!response.ok) throw new Error('Could not read generated image')
        return response.blob()
      })
      signal.throwIfAborted()
      const files = sourceInDraft ? [] : [new File([blob], filename, { type: blob.type || 'image/png' })]
      if (annotations.length > 0) {
        const reference = await createAnnotatedImageReference(blob, annotations)
        files.push(new File([reference], referenceName, { type: 'image/png' }))
      }
      if (tool) files.push(...extraFiles)
      signal.throwIfAborted()
      const input = conversation.input.for(actx)
      if (!preference.getSnapshot().imageEditing) throw new Error('Image editing is disabled')
      const ids = input.state.getSnapshot().attachmentIds
      if (operation.ordered) {
        const current = input.state.getSnapshot()
        if (!Array.isArray(ids) || ids.length || current.phase !== 'plain' || current.occurrences?.length)
          throw Object.assign(Error('Composer has attachments'),{code:'DRAFT_OCCUPIED'})
      }
      if (operation.sourceId && Array.isArray(ids) && !ids.includes(operation.sourceId)) throw new Error('The source attachment was removed')
      if (files.length) attachImageFiles(conversation, input, files, sessionId, { uploadImages: sessions.subagentAddress(sessionId) === undefined })
      openComposerSession(sessions, ctx.get('uiWorkspace'), sessionId)
      // Preserve text typed while the asynchronous image preparation ran.
      if (sourceInDraft && !annotations.length && !tool) return
      if (!input.state.getSnapshot().draft.trim()) input.setDraft(draft)
      else if (annotations.length || tool) {
        if (!input.state.getSnapshot().occurrences?.length) appendImagePrompt(input, draft)
        else input.notify('info', draft)
      }
    })
  }
  const nativeAttachments = () => nativeComposerAttachments(ctx.slots.entries('conversation.input.attachments'), ComposerImagePreviews)
  const watchNativeAttachments = callback => ctx.slots.subscribe('conversation.input.attachments',callback)
  const nativeTranslate = ctx.locale.bind('conversation')
  // Use the host's attachment presentation slots; restore its own renderer when
  // enhancement is off. Intake, validation and draft ownership stay with DSH.
  for (const [name, component] of [
    ['conversation.input.attachments', ComposerImagePreviews],
    ['conversation.chat.message.images', MessageImagePreviews],
    ['conversation.chat.user.images', MessageImagePreviews],
    ['tool.call.images', MessageImagePreviews],
    ['conversation.trajectory.images', MessageImagePreviews],
  ]) registerOptionalSingleSlot(ctx.slots, {
    name, priority: -10,
    inject: sessionId => ({ preference, t, sessionId,
        directory: component === ComposerImagePreviews ? draftModelDirectory(sessionId, scopedDirectories ?? rootDirectories) : undefined,
        nativeAttachments, watchNativeAttachments, nativeTranslate, service: imageViewer, openSketchImage: openSketchImage(sessionId), attachForEdit: attachForEdit(sessionId) }),
  }, component, () => needsSubscriptionImageEnhancement(preference.getSnapshot()) && (component !== ComposerImagePreviews || nativeAttachments()), sync => preference.subscribe(sync), incidents)
  const attachSketch = (sessionId, blob) => {
    const current = preference.getSnapshot()
    if (!current.imageSketch || !current.imageEditing) throw new Error('Sketch editing is disabled')
    attachImageFiles(conversation, sessionInput(sessionId), [new File([blob], 'sketch-reference.png', { type: 'image/png' })], sessionId, { uploadImages: sessions.subagentAddress(sessionId) === undefined })
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'codex-sketch-workspaces', order: 21,
    inject: () => ({ preference, rpc, t, workspaces: sketchWorkspaces, sketchSessions, openers: sketchOpeners, attachSketch }),
  }, SketchWorkspaceHost))
  const openSketch = (id, source) => sketchOpeners.get(id)?.('sketch', source)
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left', id: 'codex-image-workspace', order: 30,
    inject: sessionId => ({ preference, t, sessionId, workspaces: sketchWorkspaces, openSketch }),
  }, ImageWorkspace))
  ctx.effect(() => uiConversation.events.register(soundConversationNode), 'codex-subscription: Sound player')
  registerOptionalKeyedSlot(ctx.slots, {
    name: 'conversation.chat.node', key: soundConversationNode.kind,
    inject: sessionId => ({ sessionId, rpc, t }),
  }, SoundOutput, incidents)
  const imageProps = sessionId => ({
      sessionId,
      rpc: rpc,
      t,
      preference,
      loadImage: attachment => uiConversation.imageUrl(sessionId, attachment),
      getImageViewer: () => {
        try {
          return ctx.get('nativeImageViewer')
        } catch {
          return undefined
        }
      },
      getInternalImageViewer: () => imageViewer,
      openSketchImage: openSketchImage(sessionId),
      attachForEdit: attachForEdit(sessionId),
  })
  ctx.effect(() => uiConversation.events.register(imageConversationNode), 'codex-subscription: image results in chat')
  registerOptionalKeyedSlot(ctx.slots, {
    name: 'conversation.chat.node', key: 'codex-image-output', inject: imageProps,
  }, CodexImageOutput, incidents)
  registerOptionalKeyedSlot(ctx.slots, {
    name: 'tool.call.toolview', key: 'codex_image_generate', locale: NS,
    inject: imageProps,
  }, CodexImageToolRow, incidents)
}

const nativeButtonStyle = {
  font: 'inherit', fontSize: 12, cursor: 'pointer', color: 'inherit', background: 'transparent',
  border: '1px solid color-mix(in srgb,currentColor 22%,transparent)', borderRadius: 7, padding: '4px 9px',
}
const nativeDetailStyle = { fontSize: 12, opacity: 0.8 }
const cliSources = { global: '全局', profile: '专用', dsh: '捆绑' }

function NativeRow({ row, rpc, sessionId, refresh, time, error }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [preview, setPreview] = useState('')
  const quiet = !row.end && time - row.last >= 60000
  const color = error && !row.end ? '#888' : row.status === '失败' ? '#df6357'
    : quiet ? '#cd8d22' : row.status === '已取消' ? '#888' : row.end ? '#269d76' : '#428cec'
  const usage = nativeUsageText(row)
  async function act(stop) {
    if (stop && !window.confirm('仅终止此 Codex 子任务？\n' + row.label)) return
    setBusy(true)
    setMessage('')
    try {
      const answer = await nativeAction(rpc, sessionId, row.id, stop)
      if (stop) {
        if (!answer) setMessage('无法取消，任务可能已结束')
        refresh()
      } else setPreview(answer || '没有可显示的文本结果')
    } catch {
      setMessage('请求未确认，请刷新状态')
    } finally {
      setBusy(false)
    }
  }
  return <article style={{ padding: '12px 0', borderTop: '1px solid color-mix(in srgb,currentColor 14%,transparent)', overflowWrap: 'anywhere' }}>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 7 }}>
      <span style={{ color }}>●</span>
      <strong style={{ flex: 1 }}>{row.name || row.label}</strong>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{nativeTime((row.end || time) - row.start)}</span>
    </div>
    {row.name && <div>{row.label}</div>}
    <div style={nativeDetailStyle}>
      {[row.model, row.effort, row.version && 'CLI ' + row.version, row.version && cliSources[row.source]].filter(Boolean).join(' · ')}
    </div>
    <div style={{ margin: '5px 0', fontWeight: 550 }}>
      {error && !row.end ? '连接中断 · 下方为上次状态' : row.status || row.phase}
      {row.issue && ' · ' + row.issue}
      {quiet && !error && ' · ' + Math.floor((time - row.last) / 1000) + ' 秒无新活动'}
    </div>
    <div style={nativeDetailStyle}>
      {row.calls} 次工具调用{usage && ' · ' + usage}
      {!row.end && ' · 最近 ' + new Date(row.last).toLocaleTimeString()}
    </div>
    <div style={{ marginTop: 7 }}>
      {!row.end && <button type="button" style={nativeButtonStyle} disabled={busy || row.stopping || error}
        onClick={() => act(true)}>{row.stopping ? '取消中…' : '终止任务'}</button>}
      {row.status === '完成' && <button type="button" style={nativeButtonStyle} disabled={busy}
        onClick={() => preview ? setPreview('') : act(false)}>{preview ? '收起结果' : '结果预览'}</button>}
      {message && <span role="alert">{message}</span>}
      {preview && <div style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto', padding: 8 }}>{preview}</div>}
    </div>
    <details style={{ marginTop: 6, fontSize: 12 }}>
      <summary style={{ cursor: 'pointer' }}>活动记录</summary>
      {row.events.map((event, i) => <div key={i}>{new Date(event.at).toLocaleTimeString()} {event.text}</div>)}
      {!!row.end && <div>{new Date(row.end).toLocaleTimeString()} {row.status}</div>}
    </details>
  </article>
}

function NativeButton({ rpc, sessionId, nativeActivity }) {
  const subscribe = useCallback(fn => nativeActivity.subscribe(sessionId, fn), [nativeActivity, sessionId])
  const { rows, loading, time, error } = useSyncExternalStore(subscribe, () => nativeActivity.read(sessionId))
  const refresh = () => nativeActivity.refresh(sessionId)
  const dialog = useRef(null)
  const [open, setOpen] = useState(false)
  const active = rows.filter(row => !row.end)
  const count = active.length
  const label = 'Codex 子任务' + (error ? ' · 状态不可用' : count ? ' · ' + count + ' 个运行中'
    : rows[0]?.status === '失败' ? ' · 最近任务失败' : '')
  return <>
    <button type="button" className="codexActivityButton" style={{ position: 'relative', flexShrink: 0 }}
      title={label} aria-label={label} aria-expanded={open} aria-haspopup="dialog"
      onClick={() => { refresh(); setOpen(true); dialog.current.showModal() }}>
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="7" y="1.8" width="6" height="4.7" rx="1.3" />
        <path d="M10 6.5V10M4.5 13.5V11a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v2.5" />
        <rect x="1.8" y="13.5" width="5.4" height="4.7" rx="1.2" />
        <rect x="12.8" y="13.5" width="5.4" height="4.7" rx="1.2" />
      </svg>
      {count > 0 && !error && <sup aria-hidden="true" style={{
        position: 'absolute', top: -3, right: -3, display: 'grid', placeItems: 'center', padding: '0 2px',
        boxSizing: 'border-box', height: 12, minWidth: 12, borderRadius: 7, background: '#2563eb',
        color: '#fff', font: '600 9px/12px system-ui', pointerEvents: 'none',
      }}>{count}</sup>}
    </button>
    <dialog ref={dialog} aria-label="Codex 子任务" onClose={() => setOpen(false)}
      onClick={event => { if (event.target === dialog.current) dialog.current.close() }}
      style={{ margin: 'auto', padding: 0, border: '1px solid #8886', borderRadius: 14, width: 'min(420px,92vw)',
        maxHeight: '78dvh', overflowY: 'auto', background: 'var(--color-bg,Canvas)',
        color: 'var(--color-text,CanvasText)', boxShadow: '0 12px 50px #0003' }}>
      {open && <section style={{ fontSize: 13, lineHeight: 1.6, padding: '12px 16px', textAlign: 'left', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <strong style={{ flex: 1, fontSize: 15 }}>Codex 子任务</strong>
          <button type="button" style={nativeButtonStyle} onClick={refresh}>刷新</button>
          <button type="button" style={nativeButtonStyle} onClick={() => dialog.current.close()}>关闭</button>
        </div>
        <div role="status" style={nativeDetailStyle}>
          {error ? '状态暂不可用 · 正在重连' : loading ? '正在连接…' : count + ' 运行中 · 当前会话 · 本次服务启动以来'}
        </div>
        {!error && !loading && !rows.length && <p>暂无 Codex 独立子任务。派发后这里会自动更新。</p>}
        {[...active, ...rows.filter(row => row.end)].map(row =>
          <NativeRow key={row.id} row={row} rpc={rpc} sessionId={sessionId} refresh={refresh} time={time} error={error} />)}
      </section>}
    </dialog>
  </>
}

function installNativeBadges(ctx, rpc) {
  ctx.inject(['betterSidebar'], scope => scope.effect(() => {
    const sidebar = scope.get('betterSidebar')
    if (typeof sidebar?.registerAgentCardBadge !== 'function') return () => {}
    const store = createNativeBadgeStore(rpc)
    function CodexBadge({ sessionId }) {
      const subscribe = useCallback(fn => store.subscribe(sessionId, fn), [sessionId])
      const view = nativeBadgeView(useSyncExternalStore(subscribe, () => store.read(sessionId)))
      if (!view) return null
      return <span title={view.title} aria-label={view.title} style={{
        display: 'inline-block', fontSize: 10, lineHeight: 1, fontVariantNumeric: 'tabular-nums',
        fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: view.color,
      }}>{view.text}</span>
    }
    try {
      const unregister = sidebar.registerAgentCardBadge({ id: 'codex-subscription-status', Component: CodexBadge })
      return () => { store.dispose(); unregister() }
    } catch {
      store.dispose()
      console.warn('Codex task badges unavailable; use the composer button')
      return () => {}
    }
  }, 'Codex subscription: task card status'))
}
