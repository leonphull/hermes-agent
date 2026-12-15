import { useStore } from '@nanostores/react'
import { IconPlayerPause, IconPlayerPlay, IconPlayerStop } from '@tabler/icons-react'
import { useEffect } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  $cuaControl,
  $cuaInterruptError,
  handleCuaEscapeKey,
  pauseCuaControl,
  resumeCuaControl,
  stopCuaControl,
  syncCuaActivityFromMessages
} from '@/store/cua-control'
import { $busy, $messages } from '@/store/session'

/**
 * Minimal Skydive-style floating pill for live Computer Use (CuaDriver) control.
 *
 * Visible only while Computer Use is active (`moving` / `thinking`) or `paused`.
 * Shows live state + crisp `Pause` / `Resume` / `Stop` controls with no helper text.
 */
export function CuaControlBar() {
  const { t } = useI18n()
  const control = useStore($cuaControl)
  const interruptError = useStore($cuaInterruptError)

  useEffect(() => {
    const sync = () => {
      syncCuaActivityFromMessages($messages.get(), $busy.get())
    }

    if ($busy.get()) {
      sync()
    }

    const offBusy = $busy.listen(sync)
    const offMessages = $messages.listen(sync)
    const offSafety = window.hermesDesktop?.hud?.onCuaSafety?.(action => {
      if (action === 'stop') {
        stopCuaControl('double-esc')
      } else {
        pauseCuaControl('mouse-takeover')
      }
    })

    return () => {
      offBusy()
      offMessages()
      offSafety?.()
    }
  }, [])

  const visible = control.status === 'moving' || control.status === 'thinking' || control.status === 'paused'

  useEffect(() => {
    if (!visible) {
      return
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat) {
        return
      }

      if (handleCuaEscapeKey(Date.now())) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    window.addEventListener('keydown', onKeyDown, true)

    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [visible])

  if (!visible) {
    return interruptError ? (
      <div role="alert">
        {interruptError}
        <Button onClick={() => stopCuaControl('user')} size="xs" type="button" variant="destructive">
          {t.settings.cuaControl.stop}
        </Button>
      </div>
    ) : null
  }

  const copy = t.settings.cuaControl
  const isPaused = control.status === 'paused'
  const stateLabel =
    control.status === 'moving' ? copy.moving : control.status === 'paused' ? copy.paused : copy.thinking
  const dotClass =
    control.status === 'moving'
      ? 'bg-emerald-500 animate-pulse'
      : control.status === 'paused'
        ? 'bg-amber-500'
        : 'bg-sky-500 animate-pulse'

  return (
    <div className="pointer-events-none flex justify-center px-2 pt-1.5" data-hud-cua-pill-wrap>
      <div
        aria-label={copy.ariaLabel}
        className="pointer-events-auto inline-flex items-center gap-2 rounded-full border border-border/80 bg-popover/95 px-2.5 py-1 text-xs shadow-md backdrop-blur-md"
        data-cua-status={control.status}
        data-hud-cua-pill
        role="region"
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <span aria-hidden className={`size-2 rounded-full ${dotClass}`} />
          <span data-cua-state-label>{stateLabel}</span>
        </span>
        <div className="flex items-center gap-1">
          {isPaused ? (
            <Button
              aria-label={copy.resume}
              className="h-6 rounded-full px-2 text-xs"
              data-cua-action="resume"
              onClick={resumeCuaControl}
              size="xs"
              type="button"
              variant="secondary"
            >
              <IconPlayerPlay aria-hidden className="size-3" />
              {copy.resume}
            </Button>
          ) : (
            <Button
              aria-label={copy.pause}
              className="h-6 rounded-full px-2 text-xs"
              data-cua-action="pause"
              onClick={() => pauseCuaControl('user')}
              size="xs"
              type="button"
              variant="secondary"
            >
              <IconPlayerPause aria-hidden className="size-3" />
              {copy.pause}
            </Button>
          )}
          <Button
            aria-label={copy.stop}
            className="h-6 rounded-full px-2 text-xs"
            data-cua-action="stop"
            onClick={() => stopCuaControl('user')}
            size="xs"
            type="button"
            variant="destructive"
          >
            <IconPlayerStop aria-hidden className="size-3" />
            {copy.stop}
          </Button>
        </div>
      </div>
    </div>
  )
}
