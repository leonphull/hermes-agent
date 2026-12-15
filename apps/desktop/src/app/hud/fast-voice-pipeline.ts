import type { OwnerScope } from '@/api/client'
import { cutSentences, cutSpeechChunks, sanitizeTextForSpeech } from '@/lib/speech-text'
import { fetchVoiceClientConfig, transcribeAudioWithConfig, type VoiceClientConfig } from '@/lib/voice-client-direct'
import { playSpeechText, stopVoicePlayback } from '@/lib/voice-playback'

import { decideHudVoiceSteer, type HudVoiceSteerDecision, type TranscriptEvent } from './voice-steer'

export type OrbitSpeedMode = 'deliberate' | 'balanced' | 'fast' | 'ultrafast'

const VOICE_PAUSE_MS: Record<OrbitSpeedMode, number> = { deliberate: 450, balanced: 360, fast: 260, ultrafast: 260 }

export function resolveVoiceSilencePauseMs(mode: OrbitSpeedMode = 'balanced'): number {
  return VOICE_PAUSE_MS[mode]
}

export type HudVoicePhase = 'idle' | 'listening' | 'speaking' | 'thinking'

export type HudDisplayCardKind = 'draft' | 'question' | 'summary'

export interface HudDisplayCard {
  kind: HudDisplayCardKind
  title: string
  body: string
}

export type HudBargeInReason = 'escape' | 'speech' | 'typing'

export interface ResolvedSttRoute {
  mode: 'direct' | 'relay'
  provider: string
  endpoint: null | string
  streaming: boolean
}

export interface FastVoicePipelineConfig {
  owner?: OwnerScope
  speedMode?: () => OrbitSpeedMode
  /** Shortest sentence emitted on its own; defaults to Hermes's sentence chunker threshold. */
  minSentenceChars?: null | number
  /** Allow the first chunk to cut on a clause boundary for even faster time-to-first-audio. */
  useFirstClauseFastStart?: boolean
}

export interface FastVoicePipelineDeps {
  /** Optional admission runs before playback, actions or model dispatch. */
  admitFinal?: (event: TranscriptEvent) => string | Promise<string>
  /** Probe Hermes's existing STT/TTS config (e.g. local Spark Whisper or gateway relay). */
  fetchVoiceConfig?: (owner?: OwnerScope) => Promise<null | VoiceClientConfig>
  /** Dispatch a finalized utterance to the active Frontier model session (or `session.redirect`). */
  dispatchUtterance: (event: TranscriptEvent) => Promise<HudVoiceSteerDecision>
  /** Synthesize and play one sentence; must honor `signal` for instant barge-in. */
  speakSentence?: (sentence: string, signal: AbortSignal) => Promise<void>
  /** Hard stop for any active audio output on barge-in. */
  stopSpeech?: () => void
  onError?: (error: unknown) => void
  onPhaseChange?: (phase: HudVoicePhase) => void
  onDisplayCard?: (card: HudDisplayCard | null) => void
  onSentenceSpoken?: (sentence: string, index: number) => void
}

export interface FastVoicePipelineState {
  phase: HudVoicePhase
  spokenSentences: readonly string[]
  displayCard: HudDisplayCard | null
  sttRoute: ResolvedSttRoute | null
  bargeInCount: number
}

export interface FastVoicePipeline {
  silencePauseMs: () => number
  resolveSttRoute: (owner?: OwnerScope) => Promise<ResolvedSttRoute>
  transcribe: (audio: Blob, relay: () => Promise<string>, owner?: OwnerScope) => Promise<string>
  startListening: () => void
  pushTranscript: (event: TranscriptEvent) => Promise<HudVoiceSteerDecision>
  beginAssistantStream: (baselineText?: string) => number
  pushAssistantDelta: (delta: string, streamGeneration: number) => string[]
  rebaseAssistantStream: (baselineText: string, streamGeneration: number) => void
  endAssistantStream: (displayCard: HudDisplayCard | null | undefined, streamGeneration: number) => Promise<void>
  bargeIn: (reason: HudBargeInReason) => void
  handleKeyDown: (event: { key: string }) => boolean
  dismissDisplayCard: () => void
  getState: () => FastVoicePipelineState
}

interface FencedSpeechText {
  prose: string
  fenceTail: string
}

/** Drop code before its punctuation can become a speech boundary. Keep only the
 * opening line and the last partial line of an open block for the next delta. */
function stripSpeechFences(text: string, flush: boolean): FencedSpeechText {
  const lines = text.matchAll(/^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})([^\r\n]*)(\r?\n|$)/gm)
  let opening: RegExpExecArray | undefined
  let prose = ''
  let offset = 0

  for (const line of lines) {
    if (!opening) {
      opening = line
      prose += text.slice(offset, line.index)
    } else if (line[1][0] === opening[1][0] && line[1].length >= opening[1].length && !line[2].trim() && (line[3] || flush)) {
      opening = undefined
      prose += '\n'
      offset = line.index + line[0].length
    }
  }

  if (!opening) {
    return { prose: prose + text.slice(offset), fenceTail: '' }
  }

  const partialLine = opening[3] ? text.slice(text.lastIndexOf('\n') + 1) : ''
  return { prose, fenceTail: flush ? '' : opening[0] + partialLine }
}

// A cursor can start mid-fence; carry the delimiter, not the old prose.
function speechFenceContext(baselineText: string): string {
  const { fenceTail, prose } = stripSpeechFences(baselineText, false)
  const lastLine = prose.slice(prose.lastIndexOf('\n') + 1)
  return fenceTail || (lastLine.match(/^[ \t]*(?:>[ \t]*)*(?:`{1,2}|~{1,2})$/)?.[0] ?? '')
}

/** Extract complete, speakable sentences while preserving the streaming tail. */
export function extractSpeakableSentences(
  buffer: string,
  flush: boolean,
  options?: { firstChunk?: boolean; minSentenceChars?: null | number }
): { sentences: string[]; rest: string } {
  const { prose, fenceTail } = stripSpeechFences(buffer, flush)
  const { rest, sentences: rawSentences } = options?.firstChunk
    ? cutSpeechChunks(prose, flush, options.minSentenceChars, true)
    : cutSentences(prose, flush, options?.minSentenceChars)

  const sentences = rawSentences.map(sentence => sanitizeTextForSpeech(sentence)).filter(Boolean)

  return { rest: rest + fenceTail, sentences }
}

/**
 * Resolve the STT route from Hermes's existing dictation / Whisper config
 * without requiring a separate Live-API subscription.
 */
export function selectSttRoute(config: null | VoiceClientConfig): ResolvedSttRoute {
  if (config?.stt.mode === 'direct') {
    return {
      endpoint: config.stt.base_url || null,
      mode: 'direct',
      provider: config.stt.provider || 'whisper',
      streaming: Boolean(config.stt.streaming_conversation || config.stt.streaming)
    }
  }

  return {
    endpoint: null,
    mode: 'relay',
    provider: 'hermes-relay',
    streaming: Boolean(config?.stt.streaming_conversation || config?.stt.streaming)
  }
}

async function defaultSpeakSentence(
  sentence: string,
  signal: AbortSignal,
  owner?: OwnerScope
): Promise<void> {
  if (signal.aborted) {
    return
  }

  const onAbort = () => stopVoicePlayback()
  signal.addEventListener('abort', onAbort, { once: true })

  try {
    await playSpeechText(sentence, {
      ...owner,
      source: 'voice-conversation'
    })
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Fonio-style low-latency voice pipeline for the pinned HUD:
 * Fast STT (local/remote Whisper) → Frontier LLM stream → Sentence-Stream TTS
 * with instant barge-in cancellation on user speech, typing, or Escape.
 */
export function createFastVoicePipeline(
  deps: FastVoicePipelineDeps,
  config: FastVoicePipelineConfig = {}
): FastVoicePipeline {
  const fetchConfig = deps.fetchVoiceConfig ?? fetchVoiceClientConfig
  const stopSpeech = deps.stopSpeech ?? stopVoicePlayback
  const speakSentence =
    deps.speakSentence ??
    ((sentence: string, signal: AbortSignal) => defaultSpeakSentence(sentence, signal, config.owner))

  let phase: HudVoicePhase = 'idle'
  let sttRoute: ResolvedSttRoute | null = null
  let displayCard: HudDisplayCard | null = null
  let buffer = ''
  let generation = 0
  let firstChunkPending = true
  let bargeInCount = 0
  let spokenSentences: string[] = []
  let activeAbort: AbortController | null = null
  let queue: string[] = []
  let draining: Promise<void> | null = null

  const setPhase = (next: HudVoicePhase) => {
    if (phase === next) {
      return
    }

    phase = next
    deps.onPhaseChange?.(next)
  }

  const setDisplayCard = (next: HudDisplayCard | null) => {
    displayCard = next
    deps.onDisplayCard?.(next)
  }

  const startDrain = (ownGeneration: number) => {
    if (draining) {
      return
    }

    const controller = activeAbort ?? new AbortController()
    activeAbort = controller

    draining = (async () => {
      try {
        while (queue.length > 0 && ownGeneration === generation && !controller.signal.aborted) {
          const nextSentence = queue.shift()

          if (!nextSentence) {
            continue
          }

          setPhase('speaking')
          const index = spokenSentences.length
          spokenSentences = [...spokenSentences, nextSentence]
          deps.onSentenceSpoken?.(nextSentence, index)

          await speakSentence(nextSentence, controller.signal)
        }
      } catch (error) {
        if (ownGeneration === generation) {
          queue = []
          buffer = ''
          generation += 1
          draining = null
          setPhase('idle')
          deps.onError?.(error)
        }
      } finally {
        if (ownGeneration === generation) {
          draining = null
        }
      }
    })()
  }

  const enqueueSentences = (sentences: string[], ownGeneration: number) => {
    if (sentences.length === 0 || ownGeneration !== generation) {
      return
    }

    firstChunkPending = false
    queue.push(...sentences)
    startDrain(ownGeneration)
  }

  const bargeIn = (reason: HudBargeInReason) => {
    generation += 1
    bargeInCount += 1
    buffer = ''
    queue = []
    firstChunkPending = true

    if (activeAbort) {
      activeAbort.abort()
      activeAbort = null
    }

    draining = null
    stopSpeech()
    setPhase(reason === 'speech' ? 'listening' : 'idle')
  }

  const resolveStt = async (owner?: OwnerScope) => {
    const voiceConfig = await fetchConfig(owner ?? config.owner).catch(() => null)
    const route = selectSttRoute(voiceConfig)
    sttRoute = route
    return { route, voiceConfig }
  }

  return {
    silencePauseMs: () => resolveVoiceSilencePauseMs(config.speedMode?.()),

    async resolveSttRoute(owner?: OwnerScope): Promise<ResolvedSttRoute> {
      return (await resolveStt(owner)).route
    },

    async transcribe(audio, relay, owner): Promise<string> {
      const { route, voiceConfig } = await resolveStt(owner)
      return route.mode === 'direct'
        ? (await transcribeAudioWithConfig(audio, voiceConfig)) ?? relay()
        : relay()
    },

    startListening(): void {
      // Invalidate even a thinking stream: its first sentence may still be in flight.
      bargeIn('speech')
    },

    async pushTranscript(event: TranscriptEvent): Promise<HudVoiceSteerDecision> {
      const gate = decideHudVoiceSteer(event, false, false)
      if (gate.route === 'ignore-partial' || gate.route === 'ignore-empty') {
        return gate
      }
      const beforeAdmission = generation
      let text: string
      try {
        const admission = deps.admitFinal?.(event) ?? gate.text
        text = typeof admission === 'string' ? admission : await admission
      } catch {
        return { ...gate, route: 'ignore-ambient', text: '' }
      }
      if (!text.trim() || beforeAdmission !== generation) {
        return { ...gate, route: 'ignore-ambient', text: '' }
      }
      bargeIn('speech')
      const ownGeneration = generation
      // Transcription is done. Returning the recorder to idle is not a cancel.
      setPhase('thinking')

      try {
        const decision = await deps.dispatchUtterance({ ...event, text, ...(text !== event.text && { originalText: event.text }) })
        if (ownGeneration === generation && (decision.route.startsWith('ignore-') || decision.route === 'local-command')) {
          setPhase('idle')
        }
        return decision
      } catch (error) {
        if (ownGeneration === generation) {
          setPhase('idle')
        }
        throw error
      }
    },

    beginAssistantStream(baselineText = ''): number {
      generation += 1
      buffer = speechFenceContext(baselineText)
      queue = []
      spokenSentences = []
      firstChunkPending = true

      if (activeAbort) {
        activeAbort.abort()
      }

      activeAbort = new AbortController()
      draining = null
      setPhase('thinking')
      return generation
    },

    pushAssistantDelta(delta: string, ownGeneration: number): string[] {
      if (!delta || ownGeneration !== generation) {
        return []
      }

      const { rest, sentences } = extractSpeakableSentences(buffer + delta, false, {
        firstChunk: Boolean(config.useFirstClauseFastStart && firstChunkPending),
        minSentenceChars: config.minSentenceChars
      })

      buffer = rest
      enqueueSentences(sentences, ownGeneration)

      return sentences
    },

    rebaseAssistantStream(baselineText, ownGeneration): void {
      if (ownGeneration === generation) {
        buffer = speechFenceContext(baselineText)
      }
    },

    async endAssistantStream(nextCard: HudDisplayCard | null | undefined, ownGeneration: number): Promise<void> {
      if (ownGeneration !== generation) {
        return
      }

      if (nextCard !== undefined) {
        setDisplayCard(nextCard)
      }

      const { sentences } = extractSpeakableSentences(buffer, true, {
        minSentenceChars: config.minSentenceChars
      })

      buffer = ''
      enqueueSentences(sentences, ownGeneration)

      if (draining) {
        await draining
      }

      if (ownGeneration === generation) {
        setPhase('idle')
      }
    },

    bargeIn,

    handleKeyDown(event: { key: string }): boolean {
      if (event.key !== 'Escape' || phase === 'idle') {
        return false
      }

      bargeIn('escape')

      return true
    },

    dismissDisplayCard(): void {
      setDisplayCard(null)
    },

    getState(): FastVoicePipelineState {
      return {
        bargeInCount,
        displayCard,
        phase,
        spokenSentences,
        sttRoute
      }
    }
  }
}
