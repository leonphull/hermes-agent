import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { translateNow } from '@/i18n'
import { type ChatMessage, chatMessageText } from '@/lib/chat-messages'
import { notifyError } from '@/store/notifications'
import { sessionOwnerRouteFromScope } from '@/store/session-request-router'
import { knownOwnerForSession } from '@/store/session-states'
import { $autoSpeakReplies } from '@/store/voice-prefs'

import type { HandsFreeVoiceIngress } from '../chat/composer/hooks/voice-conversation-listener'
import { useComposerScope } from '../chat/composer/scope'
import type { ChatBarProps } from '../chat/composer/types'

import { createFastVoicePipeline, type FastVoicePipeline, type HudDisplayCard, type HudVoicePhase } from './fast-voice-pipeline'
import { evaluateOrbitAddressing, type OrbitAddressingOptions } from './orbit-addressing-gate'
import { parseOrbitCommand } from './orbit-commands'
import {
  $orbitClearCards,
  $orbitMicSensitivity,
  $orbitReplyMode,
  $orbitSpeechPaused,
  $orbitSpeedMode,
  orbitMicThresholdMultiplier,
  orbitSpeaksReplies
} from './orbit-prefs'
import { deriveHudVoicePhase } from './voice-indicator'
import type { HudVoiceSteerDecision, TranscriptEvent } from './voice-steer'

export function reportHudVoiceError(error: unknown): void {
  notifyError(error, translateNow('assistant.thread.readAloudFailed'))
}

export function useHudCapturePhase(enabled: boolean, pipeline: FastVoicePipeline, phase: HudVoicePhase, callActive: boolean, callStatus: string, dictationStatus: string): HudVoicePhase {
  useEffect(() => {
    if (!enabled) {
      return
    }
    if (dictationStatus === 'recording') {
      pipeline.startListening()
    } else if (!callActive && dictationStatus === 'idle' && pipeline.getState().phase === 'listening') {
      pipeline.bargeIn('escape')
    }
  }, [callActive, dictationStatus, enabled, pipeline])
  return phase === 'idle'
    ? deriveHudVoicePhase(callActive, callStatus, dictationStatus)
    : phase
}

interface SpeechCursor {
  message: ChatMessage
  text: string
  token?: number
}

// A reconnect can paint stored text into the same pending bubble before its
// stream catches up. Do not send that projection (or a backfilled part) to TTS.
function adoptedStoredText(message: ChatMessage, previous?: ChatMessage): boolean {
  return message.parts.some((part, index) => {
    if (part.type !== 'text') {
      return false
    }
    const before = previous?.parts[index]
    const previousStoredEnd = before?.type === 'text' ? before.storedTail?.end : undefined
    return (part.storedTail !== undefined && part.storedTail.end !== previousStoredEnd) ||
      (message.completedAt === undefined && part.sourceRowId !== undefined && part.sourceRowId !== before?.sourceRowId)
  })
}

function updateSpeechCursor(pipeline: FastVoicePipeline, message: ChatMessage, text: string, cursor?: SpeechCursor): number | undefined {
  const previous = cursor?.text ?? ''
  let token = cursor?.token
  if (adoptedStoredText(message, cursor?.message) || !text.startsWith(previous)) {
    if (token !== undefined) {
      pipeline.rebaseAssistantStream(text, token)
    }
  } else if (text.length > previous.length) {
    token ??= pipeline.beginAssistantStream(previous)
    pipeline.pushAssistantDelta(text.slice(previous.length), token)
  }
  return token
}

export function useHudVoicePipeline({ enabled, agentNames, sessionId, callActive, dispatch, failureLabel, onTranscribeAudio, addressingOptions }: {
  enabled: boolean
  agentNames?: readonly string[]
  sessionId: string | null | undefined
  callActive: boolean
  dispatch?: (event: TranscriptEvent) => Promise<HudVoiceSteerDecision>
  onTranscribeAudio: ChatBarProps['onTranscribeAudio']
  failureLabel: string
  addressingOptions?: OrbitAddressingOptions
}) {
  const { $messages } = useComposerScope()
  const [phase, setPhase] = useState<HudVoicePhase>('idle')
  const [card, setCard] = useState<HudDisplayCard | null>(null)
  const addressing = useMemo(() => ({ agentNames, sessionId, listening: callActive && enabled, lastTurn: -Infinity }), [agentNames, sessionId, callActive, enabled])
  const latest = useRef({ dispatch, failureLabel, addressingOptions, addressing })
  latest.current = { dispatch, failureLabel, addressingOptions, addressing }
  const admitFinal = useCallback((text: string, awaitingConfirmation = false): string | Promise<string> => {
    const context = latest.current.addressing
    const result = evaluateOrbitAddressing(text, {
      alwaysOn: enabled,
      agentNames: context.agentNames,
      awaitingConfirmation,
      lastAgentTurnMs: performance.now() - context.lastTurn
    }, latest.current.addressingOptions)
    return 'cleanedText' in result
      ? result.cleanedText
      : result.then(decision => latest.current.addressing === context ? decision.cleanedText : '')
  }, [enabled])
  const pipeline = useMemo(() => createFastVoicePipeline({
    admitFinal: event => event.alwaysOn ? admitFinal(event.text) : event.text,
    dispatchUtterance: event => {
      if (!latest.current.dispatch) {
        throw new Error('HUD transcript dispatcher unavailable')
      }
      return latest.current.dispatch(event)
    },
    onPhaseChange: setPhase,
    onDisplayCard: setCard,
    onError: error => notifyError(error, latest.current.failureLabel)
  }, { owner: sessionOwnerRouteFromScope(knownOwnerForSession(sessionId)), speedMode: $orbitSpeedMode.get }), [admitFinal, sessionId])

  useEffect(() => {
    if (!enabled) {
      return
    }

    const onInput = () => pipeline.bargeIn('typing')
    const onKey = (event: KeyboardEvent) => { pipeline.handleKeyDown(event) }
    window.addEventListener('input', onInput)
    window.addEventListener('keydown', onKey)
    let activeSince: number
    const seen = new Set<string>()
    const cursors = new Map<string, SpeechCursor>()
    const baseline = () => {
      activeSince = Date.now() / 1000
      cursors.clear()
      for (const message of $messages.get()) {
        if (message.role !== 'assistant' || message.hidden) {
          continue
        }
        if (message.pending) {
          cursors.set(message.id, { message, text: chatMessageText(message) })
        } else {
          seen.add(message.id)
        }
      }
    }

    const speaks = () => orbitSpeaksReplies(callActive)
    const onSpeechMode = () => {
      if (!speaks()) {
        pipeline.bargeIn('escape')
      }
      baseline()
    }

    baseline()
    const offClearCards = $orbitClearCards.listen(() => pipeline.dismissDisplayCard())
    const offReplyMode = $orbitReplyMode.listen(onSpeechMode)
    const offSpeechPaused = $orbitSpeechPaused.listen(onSpeechMode)
    const offAutoSpeak = $autoSpeakReplies.listen(autoSpeak => {
      if (!callActive && $orbitReplyMode.get() === null && !$orbitSpeechPaused.get()) {
        if (autoSpeak) {
          baseline()
        } else {
          pipeline.bargeIn('escape')
        }
      }
    })
    const offMessages = $messages.listen(messages => {
      for (const message of messages) {
        if (message.role !== 'assistant' || message.hidden || seen.has(message.id)) {
          continue
        }

        const cursor = cursors.get(message.id)
        // A live non-streaming completion has a local settle stamp. A durable
        // row first seen through hydration has no such stamp.
        const liveCompletion = message.completedAt !== undefined && (message.timestamp ?? message.completedAt) >= activeSince
        if (!message.pending && !cursor && !liveCompletion) {
          seen.add(message.id)
          continue
        }

        const text = chatMessageText(message)
        const token = speaks() ? updateSpeechCursor(pipeline, message, text, cursor) : undefined
        if (addressing.listening && !message.pending && text.trim() && !adoptedStoredText(message, cursor?.message)) {
          addressing.lastTurn = performance.now()
        }

        if (message.pending) {
          cursors.set(message.id, { message, text, token })
        } else {
          seen.add(message.id)
          cursors.delete(message.id)
          if (token !== undefined) {
            void pipeline.endAssistantStream(undefined, token)
          }
        }
      }
    })
    return () => {
      offAutoSpeak()
      offClearCards()
      offReplyMode()
      offSpeechPaused()
      offMessages()
      window.removeEventListener('input', onInput)
      window.removeEventListener('keydown', onKey)
      pipeline.bargeIn('escape')
      pipeline.dismissDisplayCard()
    }
  }, [$messages, addressing, callActive, enabled, pipeline])

  const transcribe = enabled && onTranscribeAudio
    ? (audio: Blob, owner?: Parameters<NonNullable<ChatBarProps['onTranscribeAudio']>>[1]) =>
        pipeline.transcribe(audio, () => onTranscribeAudio(audio, owner), owner)
    : onTranscribeAudio
  const handsFree = useMemo<HandsFreeVoiceIngress | undefined>(() => enabled ? {
    admitFinal,
    runLocalCommand: originalText => parseOrbitCommand(originalText, latest.current.addressing.agentNames)
      ? pipeline.pushTranscript({ text: originalText, isFinal: true }).then(decision => decision.route === 'local-command')
      : false,
    silencePauseMs: pipeline.silencePauseMs,
    speechThresholdMultiplier: () => orbitMicThresholdMultiplier($orbitMicSensitivity.get()),
    speaks: () => orbitSpeaksReplies(true)
  } : undefined, [admitFinal, enabled, pipeline])
  return { admitFinal, card, handsFree, pipeline, phase, transcribe }
}
