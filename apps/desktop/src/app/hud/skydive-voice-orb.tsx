import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { useEffect, useState } from 'react'

import { AgentOrb } from '@/components/ui/agent-orb'
import { Button } from '@/components/ui/button'
import { controlVariants } from '@/components/ui/control'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useI18n } from '@/i18n'
import { iconSize, Settings } from '@/lib/icons'
import { $focusedAgentOwner } from '@/store/focused-agent'
import { notifyError } from '@/store/notifications'
import { $activeGatewayProfile, $profiles, defaultAgentDisplayName, profileLabel } from '@/store/profile'
import { $activeSessionAwaitingInput } from '@/store/prompts'
import { $busy, $currentModel, $messages } from '@/store/session'
import { $voiceStreamPaintOwners } from '@/store/voice-stream-paint'

import { ORBIT_NOTCH_WIDTH } from '../../../electron/hud-geometry'
import { type CursorSpeed, isCursorSpeed } from '../../../electron/point-and-chat'

import { $orbitVoiceNotice } from './orbit-voice-notice'
import { useOrbitDrag } from './use-orbit-drag'

function HudCursorSpeed() {
  const { t } = useI18n()
  const copy = t.settings.pointAndChat
  const api = window.hermesDesktop?.pointAndChat
  const [speed, setSpeed] = useState<CursorSpeed | null>(null)
  const [pending, setPending] = useState(false)

  useEffect(() => {
    let live = true
    void api?.getSettings().then(result => {
      if (live) {
        setSpeed(result.cursorSpeed)
      }
    }, error => {
      if (live) {
        notifyError(error, copy.settingsFailed)
      }
    })
    return () => { live = false }
  }, [api, copy.settingsFailed])

  if (!api) {
    return null
  }
  return (
    <label>
      {copy.cursorSpeed}
      <select
        aria-label={copy.cursorSpeed}
        className={controlVariants({ size: 'sm' })}
        data-skydive-speed
        disabled={!speed || pending}
        onChange={async event => {
          const cursorSpeed = event.currentTarget.value
          if (!isCursorSpeed(cursorSpeed)) {
            return
          }
          setPending(true)
          try {
            const result = await api.setSettings({ cursorSpeed })
            if (result.cursorSpeed !== cursorSpeed) {
              throw new Error(copy.settingsFailed)
            }
            setSpeed(result.cursorSpeed)
          } catch (error) {
            notifyError(error, copy.settingsFailed)
          } finally {
            setPending(false)
          }
        }}
        value={speed ?? 'balanced'}
      >
        <option value="deliberate">{copy.cursorSpeedDeliberate}</option>
        <option value="balanced">{copy.cursorSpeedBalanced}</option>
        <option value="fast">{copy.cursorSpeedFast}</option>
      </select>
    </label>
  )
}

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

// A primitive label keeps the orbit off the transcript's per-flush render cycle.
const $activeStep = computed($messages, messages => {
  const last = messages.findLast(message => message.role === 'assistant' && !message.hidden)
  const step = last?.parts.findLast(part => part.type === 'tool-call' && part.result === undefined)
  return step?.type === 'tool-call' ? step.toolName.replaceAll('_', ' ') : ''
})

interface SkydiveVoiceOrbProps {
  compactOrb: boolean
  visualState: OrbitVisualState
  tuckDisabled?: boolean
  onToggleCompactOrb: () => void
}

export function SkydiveVoiceOrb({ compactOrb, visualState, tuckDisabled, onToggleCompactOrb }: SkydiveVoiceOrbProps) {
  const { t } = useI18n()
  const copy = t.settings.pointAndChat
  const owner = useStore($focusedAgentOwner)
  const gateway = useStore($activeGatewayProfile)
  const activeProfile = owner?.profile ?? gateway
  const profiles = useStore($profiles)
  const model = useStore($currentModel)
  const step = useStore($activeStep)
  const profile = profiles.find(entry => entry.name === activeProfile)
  const profileName = profile ? profileLabel(profile) : defaultAgentDisplayName(activeProfile)
  const { dragging, onClickCapture, onPointerDown, onPointerMove, onPointerUp } = useOrbitDrag()
  const wayland = window.hermesDesktop?.hud?.windowing?.clientPlacement === false
  const identity = [profileName, model || profile?.model].filter(Boolean).join(' · ')
  const notice = useStore($orbitVoiceNotice)
  const listening = notice === 'transcribing' ? t.composer.transcribing : notice === 'ignored' ? t.settings.orbit.ambientIgnored : t.settings.hudVoice.listening
  const awaiting = t.sidebar.row.waitingForAnswer
  const status = { listening, working: step || copy.agentWorking, awaiting, rest: '', chat: '' }[visualState]

  return (
    <div
      className={wayland ? 'hud-native-drag orbit-native-drag' : undefined}
      data-hud-grabbing={dragging ? '' : undefined}
      data-orbit-state={visualState}
      data-skydive-dock
      style={compactOrb && visualState !== 'chat' && !window.hermesDesktop?.hud?.setTucked
        ? { width: ORBIT_NOTCH_WIDTH[visualState] }
        : undefined}
    >
      <Button
        aria-expanded={!compactOrb}
        aria-label={compactOrb ? copy.chatMode : copy.tuck}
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
        <AgentOrb connectionId={owner?.connectionId} profile={activeProfile} size={24} />
        {visualState === 'listening' && (
          <>
            <span aria-hidden data-orbit-wave><i /><i /><i /></span>
            <span aria-hidden data-orbit-label>{status}</span>
          </>
        )}
        {visualState === 'working' && (
          <>
            <span aria-hidden data-orbit-label title={status}>{status}</span>
            <span aria-hidden data-orbit-stop />
          </>
        )}
        {visualState === 'awaiting' && <span aria-hidden data-orbit-label title={status}>{status}</span>}
        {visualState === 'chat' && <span data-orbit-label title={identity}>{identity}</span>}
      </Button>
      <span className="sr-only" role="status">{status}</span>
      {!compactOrb && (
        <Popover>
          <PopoverTrigger asChild>
            <Button aria-label={t.commandCenter.settings} data-orbit-settings size="xs" type="button" variant="ghost">
              <Settings aria-hidden className={iconSize.sm} />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label={t.commandCenter.settings} data-orbit-popover variant="menu">
            <label>
              {copy.switchProfile}
              <select
                aria-label={copy.switchProfile}
                className={controlVariants({ size: 'sm' })}
                data-skydive-profile
                disabled={profiles.length < 1}
                onChange={event => {
                  const selected = event.currentTarget.value
                  if (selected !== activeProfile && profiles.some(entry => entry.name === selected)) {
                    // Main retires this renderer's call, pending audio and session together.
                    void window.hermesDesktop?.hud?.open({ profile: selected, sessionId: null }).catch(error =>
                      notifyError(error, t.composer.switchProfileFailed(selected))
                    )
                  }
                }}
                value={activeProfile}
              >
                {!profile && <option value={activeProfile}>{profileName}</option>}
                {profiles.map(entry => <option key={entry.name} value={entry.name}>{profileLabel(entry)}</option>)}
              </select>
            </label>
            <HudCursorSpeed />
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
