import '../redesign/portal-hud.css'

import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { $cuaControl } from '@/store/cua-control'
import { $activeSessionAwaitingInput } from '@/store/prompts'
import { $busy } from '@/store/session'

import type { OrbitNotchMode } from '../../../electron/hud-geometry'
import { requestComposerFocus } from '../chat/composer/focus'
import { WiredPane } from '../contrib/wiring'

import { useHudClickThrough } from './click-through'
import { useCuaSafetySync } from './cua-control-bar'
import { openHudSessionInChat, useHudGoto, useReportHudSession } from './handoff'
import { ORBIT_STOP_REQUEST } from './orbit-actions'
import { $orbitReply } from './orbit-reply'
import { HudControlsProvider } from './pointed-context'
import { hudResizeDirections, useHudResizeHandle } from './resize-handle'
import { SkydiveVoiceOrb, useOrbitVisualState } from './skydive-voice-orb'

export function HudShell() {
  const { t } = useI18n()
  const [peek, setPeek] = useState(false)
  const [compactOrb, setCompactOrb] = useState(() => window.hermesDesktop?.hud?.initialTucked === true)
  const cuaControl = useStore($cuaControl)
  const cuaSafetyVisible = cuaControl.status !== 'idle'
  const orbTucked = compactOrb && !cuaSafetyVisible
  const visualState = useOrbitVisualState(orbTucked)
  const notchMode = visualState === 'chat' ? 'rest' : visualState
  const tuckRequest = useRef(0)
  const nativeTuckedRef = useRef(compactOrb)
  const nativeNotchMode = useRef<OrbitNotchMode | null>(null)
  const notchResizeRequest = useRef(0)
  const setTucked = useCallback((value: boolean, mode: OrbitNotchMode = 'rest') => {
    const request = ++tuckRequest.current
    nativeTuckedRef.current = value
    notchResizeRequest.current += 1
    nativeNotchMode.current = mode
    setCompactOrb(value)
    const rollback = () => {
      if (request === tuckRequest.current) {
        nativeTuckedRef.current = !value
        setCompactOrb(!value)
      }
    }
    const invoke = window.hermesDesktop?.hud?.setTucked
    const result = mode === 'rest' ? invoke?.(value) : invoke?.(value, mode)
    void result?.then(ok => {
      if (!ok) {
        rollback()
      }
    }, rollback)
  }, [])
  const expand = useCallback(() => {
    setPeek(false)
    setTucked(false)
    requestComposerFocus('main')
  }, [setTucked])
  const tuck = useCallback(() => {
    if (!cuaSafetyVisible) {
      setPeek(false)
      setTucked(true, notchMode)
    }
  }, [cuaSafetyVisible, notchMode, setTucked])

  useEffect(() => {
    if (cuaSafetyVisible && nativeTuckedRef.current) {
      setTucked(false)
    }
  }, [cuaSafetyVisible, setTucked])

  const resizeTuckedNotch = useCallback((mode: OrbitNotchMode) => {
    if (nativeTuckedRef.current && nativeNotchMode.current !== mode) {
      // Resize the native hit target without changing tuck intent or retrying failed IPC in a loop.
      const request = ++notchResizeRequest.current
      nativeNotchMode.current = mode
      const rollback = () => {
        if (request === notchResizeRequest.current) {
          nativeNotchMode.current = null
        }
      }
      void window.hermesDesktop?.hud?.setTucked?.(true, mode).then(ok => {
        if (!ok) {
          rollback()
        }
      }, rollback)
    }
  }, [])
  useEffect(() => {
    if (orbTucked) {
      resizeTuckedNotch(notchMode)
    }
  }, [notchMode, orbTucked, resizeTuckedNotch])

  // Main has already placed the window on the requested display. Invalidate
  // any outstanding tuck reply without issuing a second native resize.
  const revealPlacedHud = useCallback(() => {
    setPeek(false)
    tuckRequest.current += 1
    nativeTuckedRef.current = false
    setCompactOrb(false)
    if (document.hasFocus()) {
      requestComposerFocus('main')
    }
  }, [])

  useEffect(() => window.hermesDesktop?.hud?.onExpand?.(revealPlacedHud), [revealPlacedHud])
  useEffect(() => window.hermesDesktop?.hud?.onTuckRequested?.(tuck), [tuck])
  const awaiting = useStore($activeSessionAwaitingInput)
  useEffect(() => {
    if (awaiting && nativeTuckedRef.current) {
      setTucked(false)
    }
  }, [awaiting, setTucked])

  // A reply to a turn started from the tucked bar gets a short, non-activating peek.
  useEffect(() => $busy.listen(busy => {
    if (!busy && nativeTuckedRef.current && $orbitReply.get()) {
      setPeek(true)
      setTucked(false)
    }
  }), [setTucked])
  useEffect(() => {
    if (!peek) {
      return
    }
    const timer = setTimeout(tuck, 5500)
    const keepOpen = () => setPeek(false)
    window.addEventListener('focus', keepOpen)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', keepOpen)
    }
  }, [peek, tuck])
  const controls = useMemo(() => ({
    expand: revealPlacedHud, tuck, tuckDisabled: cuaSafetyVisible, visualState,
    openInChat: openHudSessionInChat, openPanel: !orbTucked
  }), [cuaSafetyVisible, orbTucked, revealPlacedHud, tuck, visualState])
  useReportHudSession()
  useHudGoto(useNavigate())
  useCuaSafetySync()

  const rootRef = useRef<HTMLDivElement>(null)
  const hud = window.hermesDesktop?.hud
  useHudClickThrough(rootRef, compactOrb && Boolean(hud?.setTucked))

  // Edge/corner resize frame. The window is created non-resizable so dragging can
  // never be misread as a resize gesture (the Windows transparent-frameless
  // growth bug); the handle is the one sanctioned way to change size, driving
  // the same flip-resizable-for-the-call pattern the pet overlay uses.
  const { resizing: hudResizing, onPointerDown: onHudResizePointerDown } = useHudResizeHandle()
  const hudWindowing = hud?.windowing
  const resizeDirections = compactOrb || window.hermesDesktop?.platform === 'darwin'
    ? []
    : hudResizeDirections(hudWindowing?.clientPlacement !== false)
  // Linux X11 cannot ignore-mouse; a visible band that also ignores the
  // pointer just eats the click. The stylesheet keys off this.
  const hudInput = hudWindowing?.solid ? 'solid' : 'click-through'

  useEffect(() => {
    const style = document.createElement('style')
    style.textContent = 'html,body,#root{background:transparent !important;}'
    document.head.appendChild(style)
    document.documentElement.setAttribute('data-hud-window', '')

    return () => {
      style.remove()
      document.documentElement.removeAttribute('data-hud-window')
    }
  }, [])

  return (
    <div
      className="relative flex h-screen w-screen flex-col overflow-hidden"
      data-hud-awaiting={awaiting ? '' : undefined}
      data-hud-input={hudInput}
      data-hud-mode={orbTucked ? 'orb' : 'chat'}
      data-hud-shell
      data-notch-tucked={orbTucked ? '' : undefined}
      data-orbit-peek={peek ? '' : undefined}
      ref={rootRef}
    >
      {orbTucked && (
        <div data-orbit-compact>
          <SkydiveVoiceOrb compactOrb onToggleCompactOrb={expand} visualState={visualState} />
          {(visualState === 'listening' || visualState === 'working') && (
            <Button
              aria-label={t.composer.stop}
              onClick={() => window.dispatchEvent(new Event(ORBIT_STOP_REQUEST))}
              size="icon-sm"
              title={t.composer.stop}
              type="button"
              variant="ghost"
            >
              <Codicon name="debug-stop" />
            </Button>
          )}
        </div>
      )}
      <div className={orbTucked ? 'hidden' : 'relative flex min-h-0 flex-1 flex-col'} data-hud-chat-pane>
        <HudControlsProvider value={controls}>
          <WiredPane part="chatRoutes" />
        </HudControlsProvider>
      </div>
      {resizeDirections.map(direction => (
        <div
          aria-hidden
          data-hud-grabbing={hudResizing ? '' : undefined}
          data-hud-resize={direction}
          key={direction}
          onPointerDown={event => onHudResizePointerDown(event, direction)}
        />
      ))}
    </div>
  )
}
