import { useStore } from '@nanostores/react'
import { IconPlayerStop, IconX } from '@tabler/icons-react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

import type { HudDisplayCard, HudDisplayCardKind, HudVoicePhase } from './fast-voice-pipeline'
import { $orbitVoiceNotice } from './orbit-voice-notice'

export interface HudVoiceIndicatorProps {
  phase: HudVoicePhase
  /** Compact visual confirmation card — rendered ONLY when readable text is needed. */
  displayCard?: HudDisplayCard | null
  onStop?: () => void
  onDismissCard?: () => void
}

const PHASE_DOT_CLASS: Record<Exclude<HudVoicePhase, 'idle'>, string> = {
  listening: 'bg-emerald-500 animate-pulse',
  speaking: 'bg-sky-500 animate-pulse',
  thinking: 'bg-amber-500 animate-pulse'
}

const CONVERSATION_PHASE: Record<string, HudVoicePhase> = {
  idle: 'idle',
  listening: 'listening',
  speaking: 'speaking',
  thinking: 'thinking',
  transcribing: 'thinking'
}

const DICTATION_PHASE: Record<string, HudVoicePhase> = {
  idle: 'idle',
  recording: 'listening',
  transcribing: 'thinking'
}

export function deriveHudVoicePhase(
  conversationActive: boolean,
  conversationStatus: string,
  dictationStatus: string
): HudVoicePhase {
  if (conversationActive) {
    return CONVERSATION_PHASE[conversationStatus] ?? 'idle'
  }

  return DICTATION_PHASE[dictationStatus] ?? 'idle'
}

export function resolveHudVoiceStop(
  conversationActive: boolean,
  dictationStatus: string,
  endConversation: () => void,
  cancelDictation: () => void
): (() => void) | undefined {
  if (conversationActive) {
    return endConversation
  }

  return dictationStatus !== 'idle' ? cancelDictation : undefined
}

/**
 * Minimal Skydive-style voice indicator for the pinned HUD ("Less is more").
 *
 * Shows only a compact live status pill (`Listening` / `Thinking` / `Speaking`)
 * while active, plus a compact display card ONLY when readable confirmation
 * (email draft, question, or summary) is explicitly required. Never renders
 * default subtitles or helper walls of text.
 */
export function HudVoiceIndicator({
  displayCard = null,
  onDismissCard,
  onStop,
  phase
}: HudVoiceIndicatorProps) {
  const { t } = useI18n()
  const copy = t.settings.hudVoice
  const notice = useStore($orbitVoiceNotice)
  const cue = notice === 'transcribing' ? t.composer.transcribing : notice === 'ignored' ? t.settings.orbit.ambientIgnored : null

  if (phase === 'idle' && !displayCard) {
    return null
  }

  const phaseLabel: Record<Exclude<HudVoicePhase, 'idle'>, string> = {
    listening: copy.listening,
    speaking: copy.speaking,
    thinking: copy.thinking
  }

  const cardKindLabel: Record<HudDisplayCardKind, string> = {
    draft: copy.cardDraft,
    question: copy.cardQuestion,
    summary: copy.cardSummary
  }

  return (
    <div className="flex min-w-0 flex-col gap-1" data-hud-voice-indicator>
      {phase !== 'idle' && (
        <div
          aria-live="polite"
          className="inline-flex w-fit items-center gap-1.5 rounded-full bg-muted/90 px-2.5 py-0.5 text-xs font-medium text-foreground"
          data-hud-voice-phase={phase}
          role="status"
        >
          <span aria-hidden className={`size-2 shrink-0 rounded-full ${PHASE_DOT_CLASS[phase]}`} />
          <span>{cue ?? phaseLabel[phase]}</span>
          {onStop && (
            <Button
              aria-label={phase === 'speaking' ? copy.stopSpeaking : t.common.cancel}
              className="size-4 p-0"
              onClick={onStop}
              size="icon-xs"
              title={phase === 'speaking' ? copy.stopSpeaking : t.common.cancel}
              type="button"
              variant="ghost"
            >
              <IconPlayerStop aria-hidden className="size-3" />
            </Button>
          )}
        </div>
      )}

      {displayCard && (
        <div
          className="min-w-0 rounded-md border border-border/60 bg-muted/80 px-2.5 py-1.5 text-xs"
          data-hud-voice-card={displayCard.kind}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 rounded bg-background/70 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {cardKindLabel[displayCard.kind]}
              </span>
              <span className="truncate font-medium text-foreground">{displayCard.title}</span>
            </div>
            {onDismissCard && (
              <Button
                aria-label={copy.dismissCard}
                onClick={onDismissCard}
                size="icon-xs"
                title={copy.dismissCard}
                type="button"
                variant="ghost"
              >
                <IconX aria-hidden className="size-3" />
              </Button>
            )}
          </div>
          <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{displayCard.body}</p>
        </div>
      )}
    </div>
  )
}
