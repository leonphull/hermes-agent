import { useStore } from '@nanostores/react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { $activeSessionAwaitingInput } from '@/store/prompts'
import { $busy } from '@/store/session'
import { $voiceStreamPaintOwners } from '@/store/voice-stream-paint'

import { useOrbitDrag } from './use-orbit-drag'

export type OrbitVisualState = 'rest' | 'listening' | 'working' | 'awaiting' | 'chat'

export function resolveOrbVisualState(
  tucked: boolean, calling: boolean, busy: boolean, awaiting: boolean
): OrbitVisualState {
  if (awaiting) {
    return 'awaiting'
  }
  if (busy) {
    return 'working'
  }
  if (calling) {
    return 'listening'
  }
  return tucked ? 'rest' : 'chat'
}

export function useOrbitVisualState(tucked: boolean): OrbitVisualState {
  const calling = useStore($voiceStreamPaintOwners) > 0
  const busy = useStore($busy)
  const awaiting = useStore($activeSessionAwaitingInput)
  return resolveOrbVisualState(tucked, calling, busy, awaiting)
}

interface SkydiveVoiceOrbProps {
  compactOrb: boolean
  visualState: OrbitVisualState
  tuckDisabled?: boolean
  onToggleCompactOrb: () => void
}

export function SkydiveVoiceOrb({ compactOrb, visualState, tuckDisabled, onToggleCompactOrb }: SkydiveVoiceOrbProps) {
  const { t } = useI18n()
  const copy = t.orbit.minimalHud
  const pointed = t.settings.pointAndChat
  const status = {
    ready: copy.ready,
    listening: copy.listening,
    working: copy.working,
    awaiting: t.sidebar.row.waitingForAnswer
  }[visualState === 'chat' || visualState === 'rest' ? 'ready' : visualState]
  const { dragging, onClickCapture, onPointerDown, onPointerMove, onPointerUp } = useOrbitDrag()
  const wayland = compactOrb && window.hermesDesktop?.hud?.windowing?.clientPlacement === false

  return (
    <div
      className={wayland ? 'hud-native-drag orbit-native-drag' : undefined}
      data-hud-grabbing={dragging ? '' : undefined}
      data-orbit-state={visualState}
      data-skydive-dock={compactOrb ? 'tucked' : 'inline'}
    >
      <Button
        aria-expanded={!compactOrb}
        aria-label={compactOrb ? pointed.chatMode : pointed.tuck}
        data-notch-handle
        data-skydive-orb={visualState}
        disabled={tuckDisabled}
        onClick={onToggleCompactOrb}
        onClickCapture={onClickCapture}
        onLostPointerCapture={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        size="sm"
        type="button"
        variant="ghost"
      >
        <span aria-hidden data-orbit-dot />
        {visualState === 'listening' && (
          <span aria-hidden data-orbit-wave><i /><i /><i /></span>
        )}
        <span data-orbit-label role="status">{status}</span>
      </Button>
    </div>
  )
}
