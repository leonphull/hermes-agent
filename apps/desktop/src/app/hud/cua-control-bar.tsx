import { useStore } from '@nanostores/react'
import { IconPlayerPause, IconPlayerPlay } from '@tabler/icons-react'
import { useEffect } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  $cuaControl,
  handleCuaEscapeKey,
  pauseCuaControl,
  resumeCuaControl,
  stopCuaControl,
  syncCuaActivityFromMessages
} from '@/store/cua-control'
import { $busy, $messages } from '@/store/session'

/** Keep global Escape and mouse takeover working even when Orbit is tucked. */
export function useCuaSafetySync() {
  const control = useStore($cuaControl)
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

}

export function CuaControlBar() {
  const { t } = useI18n()
  const { status } = useStore($cuaControl)
  if (status !== 'moving' && status !== 'thinking' && status !== 'paused') {
    return null
  }
  const paused = status === 'paused'
  const label = paused ? t.settings.cuaControl.resume : t.settings.cuaControl.pause
  return (
    <Button
      aria-label={label}
      data-cua-action={paused ? 'resume' : 'pause'}
      onClick={paused ? resumeCuaControl : () => pauseCuaControl('user')}
      size="icon-sm"
      title={label}
      type="button"
      variant="ghost"
    >
      {paused ? <IconPlayerPlay aria-hidden /> : <IconPlayerPause aria-hidden />}
    </Button>
  )
}
