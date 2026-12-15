import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { AgentOrb } from '@/components/ui/agent-orb'
import { Button } from '@/components/ui/button'
import { controlVariants } from '@/components/ui/control'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { ChevronUp, iconSize, Mic } from '@/lib/icons'
import { $focusedAgentOwner } from '@/store/focused-agent'
import { notifyError } from '@/store/notifications'
import { $activeGatewayProfile, $profiles, defaultAgentDisplayName, profileLabel } from '@/store/profile'
import { $activeSessionAwaitingInput } from '@/store/prompts'
import { $busy } from '@/store/session'
import { $voiceStreamPaintOwners } from '@/store/voice-stream-paint'

import { type CursorSpeed, isCursorSpeed } from '../../../electron/point-and-chat'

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
  )
}

export type SkydiveOrbVisualState = 'idle' | 'active' | 'awaiting'

export function resolveOrbVisualState(busy: boolean, awaiting: boolean): SkydiveOrbVisualState {
  if (awaiting) {
    return 'awaiting'
  }
  return busy ? 'active' : 'idle'
}

export function SkydiveVoiceOrb({
  compactOrb,
  onToggleCompactOrb
}: {
  compactOrb: boolean
  onToggleCompactOrb: () => void
}) {
  const { t } = useI18n()
  const calling = useStore($voiceStreamPaintOwners) > 0
  const busy = useStore($busy)
  const awaiting = useStore($activeSessionAwaitingInput)
  const owner = useStore($focusedAgentOwner)
  const gateway = useStore($activeGatewayProfile)
  const activeProfile = owner?.profile ?? gateway
  const profiles = useStore($profiles)
  const copy = t.settings.pointAndChat
  const visualState = resolveOrbVisualState(busy, awaiting)
  const orb = <AgentOrb connectionId={owner?.connectionId} profile={activeProfile} size={compactOrb ? 16 : 32} />

  if (compactOrb) {
    return (
      <div
        data-calling={calling ? '' : undefined}
        data-skydive-dock
        data-skydive-orb={visualState}
        onMouseEnter={onToggleCompactOrb}
      >
        <Button
          aria-label={calling ? copy.alwaysOn : copy.chatMode}
          data-notch-handle
          onClick={onToggleCompactOrb}
          size="xs"
          type="button"
          variant="ghost"
        >
          {orb}
          {calling && <Mic aria-hidden className={iconSize.sm} />}
        </Button>
      </div>
    )
  }

  return (
    <div data-skydive-dock>
      <Tip label={copy.tuck} placement="control">
        <Button
          aria-label={copy.tuck}
          data-skydive-orb={visualState}
          onClick={onToggleCompactOrb}
          size="sm"
          type="button"
          variant="ghost"
        >
          {orb}
          <ChevronUp aria-hidden className={iconSize.sm} />
        </Button>
      </Tip>
      <select
        aria-label={copy.switchProfile}
        className={controlVariants({ size: 'sm' })}
        data-skydive-profile
        disabled={profiles.length < 1}
        onChange={event => {
          const profile = event.currentTarget.value
          if (profile !== activeProfile && profiles.some(entry => entry.name === profile)) {
            // Main replaces the HUD renderer, retiring this call, pending audio and session together.
            void window.hermesDesktop?.hud?.open({ profile, sessionId: null }).catch(error =>
              notifyError(error, t.composer.switchProfileFailed(profile))
            )
          }
        }}
        value={activeProfile}
      >
        {!profiles.some(entry => entry.name === activeProfile) && (
          <option value={activeProfile}>{defaultAgentDisplayName(activeProfile)}</option>
        )}
        {profiles.map(entry => <option key={entry.name} value={entry.name}>{profileLabel(entry)}</option>)}
      </select>
      <HudCursorSpeed />
      {busy && <span role="status">{copy.agentWorking}</span>}
    </div>
  )
}
