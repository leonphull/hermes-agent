import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { isRtlLocale, normalizeLocale, resolveTranslations } from '@/i18n'
import { isSubmitEnter } from '@/lib/ime'
import {
  initialQuickComposerState,
  QUICK_TARGET_CURRENT,
  QUICK_TARGET_NEW,
  type QuickComposerEvent,
  quickComposerReducer,
  quickEntryResultEvent
} from '@/store/quick-entry'

// Native select popups do not reliably inherit the closed control's colors.
// Paint both sides of the contrast pair on every option so Chromium cannot
// combine a dark-theme foreground with an OS-provided light popup surface.
const QUICK_TARGET_OPTION_STYLE = {
  backgroundColor: 'var(--ui-bg-elevated, var(--background))',
  color: 'var(--ui-text-primary, var(--foreground))'
}

/**
 * The Quick Entry composer — the whole renderer surface of the global-hotkey
 * mini window. Deliberately one input plus a session-target picker and nothing
 * else: this is a capture surface, not a second chat.
 *
 * All behavior rides `quickComposerReducer` (pure, unit-tested): submit sends
 * the trimmed text + target through the shell and asks to hide; an empty submit
 * does neither so a stray Enter can't make the window vanish; Escape and losing
 * focus dismiss without sending; a dead gateway disables the input entirely
 * (the reducer refuses the send AND the input paints the reconnect hint).
 *
 * The window itself has no gateway connection. Its view of backend truth — is
 * the gateway up, which recent sessions exist — is pushed in by the primary
 * renderer through main (`onState`), and its text goes back the same road to
 * the primary renderer's normal prompt-submit path.
 */
export function QuickEntryApp() {
  const inputRef = useRef<HTMLInputElement>(null)
  const submitIdRef = useRef(0)

  const stateRef = useRef(initialQuickComposerState)
  const [state, setState] = useState(initialQuickComposerState)
  const [locale, setLocale] = useState(() => normalizeLocale(navigator.language))
  const [permissionOpenFailed, setPermissionOpenFailed] = useState(false)
  const [openingPermission, setOpeningPermission] = useState(false)

  // Apply the pure transition in the event handler, not during React's render.
  // StrictMode may call a React reducer twice, but a send must run only once.
  const dispatch = useCallback(function dispatch(event: QuickComposerEvent) {
    const current = stateRef.current
    const { send, state: next } = quickComposerReducer(current, event)
    stateRef.current = next
    setState(next)
    const api = window.hermesDesktop?.quickEntry

    if (send && event.type === 'submit') {
      const submitId = event.submitId ?? 0
      void api?.submit(send).then(
        result => {
          dispatch(quickEntryResultEvent(result, submitId))

          if (!result.ok && stateRef.current.visible) {
            requestAnimationFrame(() => inputRef.current?.focus())
          }
        },
        () => dispatch(quickEntryResultEvent({ code: 'timeout', ok: false }, submitId))
      )
    } else if (
      event.type === 'clear-context' ||
      (event.type === 'shown' && event.pointedContext && !next.pointedContext)
    ) {
      api?.clearContext?.()
    } else if (event.type !== 'blur' && !next.visible && current.visible) {
      api?.dismiss()
    }
  }, [])

  // Re-summoned by the chord: the shell reuses the window, so reset the draft
  // and take the keyboard back for a fresh capture. Also adopt gateway-state
  // pushes (connection + recent sessions) relayed from the primary renderer.
  useEffect(() => {
    const api = window.hermesDesktop?.quickEntry

    const offShown = api?.onShown(presentation => {
      setPermissionOpenFailed(false)
      dispatch({ ...presentation, type: 'shown' })
      requestAnimationFrame(() => inputRef.current?.focus())
    })

    const offHidden = api?.onHidden?.(() => dispatch({ type: 'blur' }))
    const offState = api?.onState(payload => {
      if (payload?.locale) {
        setLocale(normalizeLocale(payload.locale))
      }
      dispatch({
        connected: payload?.connected === true,
        sessions: Array.isArray(payload?.sessions) ? payload.sessions : [],
        type: 'state'
      })
    })

    const offLateResult = api?.onLateResult(payload => {
      dispatch({
        message: payload?.result?.message ?? 'Hermes could not deliver the prompt.',
        ok: payload?.result?.ok === true,
        type: 'late-result'
      })
    })

    api?.ready?.()
    inputRef.current?.focus()

    return () => {
      offShown?.()
      offHidden?.()
      offState?.()
      offLateResult?.()
    }
  }, [dispatch])

  const copy = resolveTranslations(locale).settings.pointAndChat
  const context = state.pointedContext
  const snippet = context?.redacted ? copy.redacted : context?.text.replace(/\s+/g, ' ')
  const contextLabel =
    context &&
    [context.appName || context.bundleId, context.windowTitle || context.subrole || context.role, snippet]
      .filter(Boolean)
      .join(' · ')
  const openAccessibilitySettings = async () => {
    setPermissionOpenFailed(false)
    setOpeningPermission(true)
    try {
      await window.hermesDesktop?.pointAndChat?.openAccessibilitySettings()
    } catch {
      setPermissionOpenFailed(true)
    } finally {
      setOpeningPermission(false)
    }
  }

  return (
    <div
      dir={isRtlLocale(locale) ? 'rtl' : 'ltr'}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          dispatch({ type: 'dismiss' })
        }
      }}
      style={{
        alignItems: 'center',
        background: 'transparent',
        display: 'flex',
        height: '100vh',
        justifyContent: 'center',
        padding: 12,
        width: '100vw'
      }}
    >
      <div
        style={{
          background: 'var(--ui-bg-elevated, var(--background))',
          border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.35))',
          borderRadius: 12,
          // Shadow budget is capped by the 12px transparent padding around the
          // card: extent (offset + blur) beyond 12px gets clipped by the native
          // window bounds, slicing the gradient into a hard edge.
          // 2 + 8 = 10px stays inside the padding and fades out cleanly.
          boxShadow: '0 2px 8px rgba(0,0,0,0.22)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          maxHeight: '100%',
          overflowY: 'auto',
          padding: '10px 14px',
          width: '100%'
        }}
      >
        {context ? (
          <div className="flex min-w-0 items-center gap-1 self-start rounded-md bg-(--ui-bg-quaternary) ps-2 text-xs text-(--ui-text-secondary) max-w-full">
            <span className="truncate" dir="auto" title={contextLabel || copy.context}>
              {contextLabel || copy.context}
            </span>
            <Button
              aria-label={copy.clearContext}
              onClick={() => {
                dispatch({ type: 'clear-context' })
                inputRef.current?.focus()
              }}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <span aria-hidden>×</span>
            </Button>
          </div>
        ) : state.pointAndChatPermissionMissing ? (
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-(--ui-text-secondary)">
            <span role="status">{permissionOpenFailed ? copy.permissionOpenFailed : copy.permissionMissing}</span>
            {window.hermesDesktop?.pointAndChat && (
              <Button
                loading={openingPermission}
                onClick={() => void openAccessibilitySettings()}
                size="inline"
                type="button"
                variant="textStrong"
              >
                {copy.openAccessibilitySettings}
              </Button>
            )}
          </div>
        ) : state.pointAndChatUnavailable ? (
          <div className="text-xs text-(--ui-text-secondary)" role="status">
            {copy.unavailable}
          </div>
        ) : null}
        <div style={{ alignItems: 'center', display: 'flex', gap: 10 }}>
          <span
            aria-hidden
            style={{
              color: 'var(--muted-foreground, #8a8a8a)',
              flexShrink: 0,
              fontSize: 15,
              lineHeight: 1,
              userSelect: 'none'
            }}
          >
            ›
          </span>
          <input
            aria-label="Quick Entry"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            disabled={!state.connected}
            onChange={event => dispatch({ draft: event.target.value, type: 'edit' })}
            onKeyDown={event => {
              if (isSubmitEnter(event) && !event.shiftKey) {
                event.preventDefault()
                dispatch({ submitId: ++submitIdRef.current, type: 'submit' })
              }
            }}
            placeholder={state.connected ? 'Ask Hermes…' : 'Not connected — open Hermes to reconnect'}
            ref={inputRef}
            spellCheck={false}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--foreground, #eee)',
              flex: 1,
              fontFamily: 'inherit',
              fontSize: 15,
              minWidth: 0,
              opacity: state.connected ? 1 : 0.55
            }}
            value={state.draft}
          />
        </div>
        <div style={{ alignItems: 'center', display: 'flex', gap: 8 }}>
          <label
            htmlFor="quick-entry-target"
            style={{
              color: 'var(--muted-foreground, #8a8a8a)',
              flexShrink: 0,
              fontSize: 11,
              userSelect: 'none'
            }}
          >
            Send to
          </label>
          <select
            aria-label="Target session"
            disabled={!state.connected}
            id="quick-entry-target"
            onChange={event => dispatch({ target: event.target.value, type: 'target' })}
            style={{
              background: 'transparent',
              border: '1px solid var(--ui-stroke-secondary, rgba(127,127,127,0.35))',
              borderRadius: 6,
              color: 'var(--foreground, #eee)',
              fontSize: 11,
              maxWidth: 320,
              padding: '2px 6px'
            }}
            value={state.target}
          >
            <option style={QUICK_TARGET_OPTION_STYLE} value={QUICK_TARGET_CURRENT}>
              Current chat
            </option>
            <option style={QUICK_TARGET_OPTION_STYLE} value={QUICK_TARGET_NEW}>
              New session
            </option>
            {state.sessions.map(session => (
              <option key={session.id} style={QUICK_TARGET_OPTION_STYLE} value={session.id}>
                {session.title}
              </option>
            ))}
          </select>
        </div>
        {state.error ? (
          <div role="alert" style={{ color: 'var(--destructive, #ef4444)', fontSize: 11 }}>
            {state.error}
          </div>
        ) : null}
      </div>
    </div>
  )
}
