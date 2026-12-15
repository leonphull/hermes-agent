import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { $cuaControl, $cuaInterruptError, stopCuaControl } from '@/store/cua-control'
import { $activeSessionAwaitingInput } from '@/store/prompts'

import type { VoiceStatus } from '../chat/composer/types'

import { CuaControlBar } from './cua-control-bar'
import { useHudControls } from './pointed-context'
import { SkydiveVoiceOrb } from './skydive-voice-orb'

export const ORBIT_STOP_REQUEST = 'hermes:orbit-stop-request'

export function OrbitActions({ busy, canSubmit, conversationActive, disabled, hasComposerPayload, voiceStatus, onListen, onStopVoice, onStopRun }: {
  busy: boolean
  canSubmit: boolean
  disabled: boolean
  hasComposerPayload: boolean
  conversationActive: boolean
  voiceStatus: VoiceStatus
  onListen: () => void
  onStopVoice: () => void
  onStopRun: () => void
}) {
  const { t } = useI18n()
  const hud = useHudControls()
  const { status } = useStore($cuaControl)
  const error = useStore($cuaInterruptError)
  const awaiting = useStore($activeSessionAwaitingInput)
  const stopCua = status === 'moving' || status === 'thinking' || status === 'paused' || Boolean(error)
  const stopRun = busy && !awaiting && !stopCua
  const listening = conversationActive || voiceStatus !== 'idle'
  const canStop = stopRun || stopCua || listening
  const picker = window.hermesDesktop?.hud?.pick
  const stop = () => {
    if (stopCua) {
      stopCuaControl('user')
    } else if (stopRun) {
      onStopRun()
    }
    if (listening) {
      onStopVoice()
    }
  }
  useEffect(() => {
    if (!hud || !canStop) {
      return
    }
    window.addEventListener(ORBIT_STOP_REQUEST, stop)
    return () => window.removeEventListener(ORBIT_STOP_REQUEST, stop)
  })
  return (
    <div data-orbit-actions>
      {hud?.tuck && (
        <SkydiveVoiceOrb compactOrb={false} onToggleCompactOrb={hud.tuck} tuckDisabled={hud.tuckDisabled} visualState={hud.visualState ?? 'chat'} />
      )}
      {error && <span role="alert">{error}</span>}
      <CuaControlBar />
      {picker && (
        <Button aria-label={t.orbit.minimalHud.pick} onClick={() => void picker()} size="icon-sm" title={t.orbit.minimalHud.pick} type="button" variant="ghost">
          <Codicon name="screen-full" />
        </Button>
      )}
      {canStop ? (
        <Button
          aria-label={t.composer.stop}
          onClick={stop}
          size="icon-sm"
          title={t.composer.stop}
          type="button"
          variant="ghost"
        >
          <Codicon name="debug-stop" />
        </Button>
      ) : (
        <Button aria-label={t.settings.orbit.listen} disabled={disabled} onClick={onListen} size="icon-sm" title={t.settings.orbit.listen} type="button" variant="ghost">
          <Codicon name="mic" />
        </Button>
      )}
      {hud?.openInChat && (
        <Button aria-label={t.settings.pointAndChat.openInChat} onClick={hud.openInChat} size="icon-sm" title={t.settings.pointAndChat.openInChat} type="button" variant="ghost">
          <Codicon name="link-external" />
        </Button>
      )}
      {hasComposerPayload && (
        <Button aria-label={t.composer.send} disabled={!canSubmit} size="icon-sm" title={t.composer.send} type="submit" variant="ghost">
          <Codicon name="arrow-up" />
        </Button>
      )}
    </div>
  )
}
