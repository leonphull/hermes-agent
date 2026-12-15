import { useEffect, useMemo, useRef, useState } from 'react'

import { translateNow } from '@/i18n'
import { type ChatMessage, chatMessageText } from '@/lib/chat-messages'
import { notifyError } from '@/store/notifications'
import { sessionOwnerRouteFromScope } from '@/store/session-request-router'
import { knownOwnerForSession } from '@/store/session-states'
import { $autoSpeakReplies } from '@/store/voice-prefs'

import { useComposerScope } from '../chat/composer/scope'
import type { ChatBarProps } from '../chat/composer/types'

import { createFastVoicePipeline, type FastVoicePipeline, type HudVoicePhase } from './fast-voice-pipeline'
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

export function useHudVoicePipeline({ enabled, sessionId, callActive, dispatch, failureLabel, onTranscribeAudio }: {
  enabled: boolean
  sessionId: string | null | undefined
  callActive: boolean
  dispatch?: (event: TranscriptEvent) => Promise<HudVoiceSteerDecision>
  onTranscribeAudio: ChatBarProps['onTranscribeAudio']
  failureLabel: string
}) {
  const { $messages } = useComposerScope()
  const [phase, setPhase] = useState<HudVoicePhase>('idle')
  const latest = useRef({ dispatch, failureLabel })
  latest.current = { dispatch, failureLabel }
  const pipeline = useMemo(() => createFastVoicePipeline({
    dispatchUtterance: event => {
      if (!latest.current.dispatch) {
        throw new Error('HUD transcript dispatcher unavailable')
      }
      return latest.current.dispatch(event)
    },
    onPhaseChange: setPhase,
    onError: error => notifyError(error, latest.current.failureLabel)
  }, { owner: sessionOwnerRouteFromScope(knownOwnerForSession(sessionId)) }), [sessionId])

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

    baseline()
    const offAutoSpeak = $autoSpeakReplies.listen(autoSpeak => {
      if (!callActive) {
        if (autoSpeak) {
          baseline()
        } else {
          pipeline.bargeIn('escape')
        }
      }
    })
    const offMessages = $messages.listen(messages => {
      if (!callActive && !$autoSpeakReplies.get()) {
        return
      }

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
        const previousText = cursor?.text ?? ''
        let token = cursor?.token
        if (adoptedStoredText(message, cursor?.message) || !text.startsWith(previousText)) {
          if (token !== undefined) {
            pipeline.rebaseAssistantStream(text, token)
          }
        } else if (text.length > previousText.length) {
          token ??= pipeline.beginAssistantStream(previousText)
          pipeline.pushAssistantDelta(text.slice(previousText.length), token)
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
      offMessages()
      window.removeEventListener('input', onInput)
      window.removeEventListener('keydown', onKey)
      pipeline.bargeIn('escape')
    }
  }, [$messages, callActive, enabled, pipeline])

  const transcribe = enabled && onTranscribeAudio
    ? (audio: Blob, owner?: Parameters<NonNullable<ChatBarProps['onTranscribeAudio']>>[1]) =>
        pipeline.transcribe(audio, () => onTranscribeAudio(audio, owner), owner)
    : onTranscribeAudio
  return { pipeline, phase, transcribe }
}
