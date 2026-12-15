import { useStore } from '@nanostores/react'
import { IconMessageCircle, IconMicrophone } from '@tabler/icons-react'
import { useCallback } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { $activeProfile, $profiles, defaultAgentDisplayName, profileLabel, switchProfile } from '@/store/profile'
import { $activeSessionAwaitingInput } from '@/store/prompts'
import { $busy } from '@/store/session'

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
  const busy = useStore($busy)
  const awaiting = useStore($activeSessionAwaitingInput)
  const activeProfile = useStore($activeProfile)
  const profiles = useStore($profiles)
  const copy = t.settings.pointAndChat
  const visualState = resolveOrbVisualState(busy, awaiting)

  const currentProfile = profiles.find(entry => entry.name === activeProfile)
  const activeLabel = currentProfile ? profileLabel(currentProfile) : defaultAgentDisplayName(activeProfile)

  const cycleProfile = useCallback(() => {
    if (profiles.length < 2) {
      return
    }
    const index = profiles.findIndex(entry => entry.name === activeProfile)
    const next = profiles[(index + 1) % profiles.length]
    if (next && next.name !== activeProfile) {
      void switchProfile(next.name)
    }
  }, [activeProfile, profiles])

  return (
    <div
      className="pointer-events-auto flex items-center gap-2 self-start px-2 pt-1.5"
      data-hud-mode={compactOrb ? 'orb' : 'chat'}
      data-skydive-dock
    >
      <button
        aria-label={copy.voiceOrb}
        aria-pressed={compactOrb}
        className="flex size-11 shrink-0 items-center justify-center gap-0.5 rounded-full border transition-transform active:scale-95"
        data-skydive-orb={visualState}
        onClick={onToggleCompactOrb}
        title={copy.voiceOrb}
        type="button"
      >
        <span aria-hidden className="skydive-orb-bar" />
        <span aria-hidden className="skydive-orb-bar" />
        <span aria-hidden className="skydive-orb-bar" />
        <span aria-hidden className="skydive-orb-bar" />
      </button>

      <div
        className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs"
        data-skydive-pill
      >
        <Button
          aria-label={copy.switchProfile}
          className="h-6 rounded-full px-2 text-xs font-medium"
          data-skydive-profile
          disabled={profiles.length < 2}
          onClick={cycleProfile}
          size="xs"
          title={copy.switchProfile}
          type="button"
          variant="ghost"
        >
          {activeLabel}
        </Button>

        {visualState === 'active' && (
          <span className="px-1 text-xs font-medium text-muted-foreground" data-skydive-state>
            {copy.agentWorking}
          </span>
        )}

        <Button
          aria-pressed={!compactOrb}
          className="h-6 rounded-full px-2.5 text-xs"
          data-skydive-mode-toggle
          onClick={onToggleCompactOrb}
          size="xs"
          type="button"
          variant={compactOrb ? 'secondary' : 'ghost'}
        >
          {compactOrb ? (
            <>
              <IconMessageCircle aria-hidden className="size-3.5" />
              {copy.chatMode}
            </>
          ) : (
            <>
              <IconMicrophone aria-hidden className="size-3.5" />
              {copy.orbMode}
            </>
          )}
        </Button>
      </div>
    </div>
  )
}
