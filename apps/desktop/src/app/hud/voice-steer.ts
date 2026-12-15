import { isSlashCommandText } from '@/lib/chat-runtime'
import { requestGatewayForAgent } from '@/store/gateway'
import { sessionOwnerRouteFromScope } from '@/store/session-request-router'
import { knownOwnerForSession } from '@/store/session-states'

export type HudVoiceModality = 'voice' | 'text'

export type HudSteerRoute = 'ignore-empty' | 'ignore-partial' | 'ignore-ambient' | 'local-command' | 'prompt.submit' | 'session.redirect'

export interface TranscriptEvent {
  text: string
  /** Hard safety gate: only finalized end-of-turn utterances may dispatch or steer. */
  isFinal: boolean
  /** An ungated hands-free final. Omitted for explicit input or an admitted recorder final. */
  alwaysOn?: boolean
  /** Original words when admission removed a wake name. Commands still need that evidence. */
  originalText?: string
  /** The recorder already handled local commands before routing the cleaned prompt. */
  localCommandsChecked?: boolean
  confidence?: number
  source?: 'manual' | 'stt-stream' | 'whisper-clip'
}

export interface HudVoiceSteerDecision {
  route: HudSteerRoute
  text: string
  status?: string
  modality: HudVoiceModality
  /** True when a mid-action redirect supersedes any unexecuted queued actions. */
  discardedQueuedActions: boolean
}

export interface HudVoiceSteerState {
  modality: HudVoiceModality
  lastPartial: string
  redirectCount: number
  submitCount: number
}

export interface HudVoiceSteerDeps {
  /** Whether the active HUD session currently has an in-flight turn or action. */
  isBusy: () => boolean
  /** Active HUD session ID (null/undefined when starting a fresh session). */
  sessionId: () => null | string | undefined
  /** Route mid-action steering through `session.redirect`. */
  redirect?: (sessionId: string, text: string) => Promise<boolean> | boolean
  /** Submit a normal prompt in the same HUD session (never opens the main window). */
  submit: (text: string, modality: HudVoiceModality) => Promise<void> | void
  /** Discard unexecuted queued actions when redirecting mid-action. */
  discardQueuedActions?: () => void
  /** Immediately cancel active TTS playback on user speech or typing. */
  onBargeIn?: () => void
}

export interface HudVoiceSteerController {
  handleTranscript: (event: TranscriptEvent) => Promise<HudVoiceSteerDecision>
  handleTypedInput: (text: string) => Promise<HudVoiceSteerDecision>
  getState: () => HudVoiceSteerState
  reset: () => void
}

/**
 * Default canonical gateway redirect for mid-action HUD steering.
 * Routes through `session.redirect` on the session owner route so the backend
 * discards any unexecuted queued actions and adopts the user's new instruction.
 */
export async function redirectHudSession(
  sessionId: string,
  text: string
): Promise<boolean> {
  const owner = sessionOwnerRouteFromScope(knownOwnerForSession(sessionId))
  if (!owner) {
    return false
  }
  const response = await requestGatewayForAgent<{ status?: string }>(
    owner.connectionId, owner.profile, 'session.redirect', { session_id: sessionId, text }
  )

  return response?.status === 'redirected' || response?.status === 'queued'
}

/**
 * Pure routing decision for a voice transcript in the pinned HUD.
 *
 * Hard safety invariant: partial / interim STT transcripts NEVER trigger
 * clicks, tool calls, redirects, or submissions.
 */
export function decideHudVoiceSteer(
  event: TranscriptEvent,
  busy: boolean,
  hasSession: boolean
): HudVoiceSteerDecision {
  if (event.isFinal !== true) {
    return {
      discardedQueuedActions: false,
      modality: 'voice',
      route: 'ignore-partial',
      text: ''
    }
  }

  const text = event.text.trim()

  if (!text) {
    return {
      discardedQueuedActions: false,
      modality: 'voice',
      route: 'ignore-empty',
      text: ''
    }
  }

  if (busy && hasSession && !isSlashCommandText(text)) {
    return {
      discardedQueuedActions: true,
      modality: 'voice',
      route: 'session.redirect',
      text
    }
  }

  return {
    discardedQueuedActions: false,
    modality: 'voice',
    route: 'prompt.submit',
    text
  }
}

/**
 * Unified Voice + Text controller for the pinned HUD session.
 * Lets the user switch seamlessly between speaking and typing inside the same
 * HUD session without opening the main window, enforces the partial-transcript
 * safety gate, and routes mid-action steering through `session.redirect`.
 */
export function createHudVoiceSteerController(deps: HudVoiceSteerDeps): HudVoiceSteerController {
  let modality: HudVoiceModality = 'voice'
  let lastPartial = ''
  let redirectCount = 0
  let submitCount = 0

  const doRedirect = async (sessionId: string, text: string): Promise<boolean> => {
    if (deps.redirect) {
      return Boolean(await deps.redirect(sessionId, text))
    }

    return redirectHudSession(sessionId, text)
  }

  const dispatchFinal = async (
    text: string,
    nextModality: HudVoiceModality
  ): Promise<HudVoiceSteerDecision> => {
    const trimmed = text.trim()

    if (!trimmed) {
      return {
        discardedQueuedActions: false,
        modality: nextModality,
        route: 'ignore-empty',
        text: ''
      }
    }

    modality = nextModality
    lastPartial = ''
    deps.onBargeIn?.()

    const currentSessionId = deps.sessionId()?.trim() || null
    const busy = deps.isBusy()

    if (busy && currentSessionId && !isSlashCommandText(trimmed)) {
      const redirected = await doRedirect(currentSessionId, trimmed)

      if (redirected) {
        deps.discardQueuedActions?.()
        redirectCount += 1

        return {
          discardedQueuedActions: true,
          modality: nextModality,
          route: 'session.redirect',
          text: trimmed
        }
      }
    }

    submitCount += 1
    await deps.submit(trimmed, nextModality)

    return {
      discardedQueuedActions: false,
      modality: nextModality,
      route: 'prompt.submit',
      text: trimmed
    }
  }

  return {
    async handleTranscript(event: TranscriptEvent): Promise<HudVoiceSteerDecision> {
      const decision = decideHudVoiceSteer(event, deps.isBusy(), Boolean(deps.sessionId()?.trim()))

      if (decision.route === 'ignore-partial') {
        lastPartial = event.text

        return decision
      }

      if (decision.route === 'ignore-empty') {
        lastPartial = ''

        return decision
      }

      return dispatchFinal(decision.text, 'voice')
    },

    async handleTypedInput(text: string): Promise<HudVoiceSteerDecision> {
      return dispatchFinal(text, 'text')
    },

    getState(): HudVoiceSteerState {
      return {
        lastPartial,
        modality,
        redirectCount,
        submitCount
      }
    },

    reset(): void {
      lastPartial = ''
      redirectCount = 0
      submitCount = 0
    }
  }
}
