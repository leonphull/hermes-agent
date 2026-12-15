import { useCallback, useMemo } from 'react'

import { isSlashCommandText } from '@/lib/chat-runtime'
import type { BusyInputMode } from '@/store/busy-input-mode'
import type { ComposerAttachment } from '@/store/composer'
import { clearQueuedPrompts } from '@/store/composer-queue'
import { notify } from '@/store/notifications'
import { $sessionStates } from '@/store/session-states'

import { ORBIT_REPLY_NOTE } from '../../../electron/point-and-chat'
import type { ChatBarProps } from '../chat/composer/types'

import { collectOrbitAmbientContext, type OrbitAttachImageBlob } from './orbit-ambient-context'
import { executeOrbitCommand } from './orbit-command-actions'
import { parseOrbitCommand } from './orbit-commands'
import { useOrbitTurnClock } from './orbit-turn-clock'
import { createHudVoiceSteerController, redirectHudSession, type TranscriptEvent } from './voice-steer'


export function isOrbitReflexReadOnly(pointed: { pick: unknown; mode: string }): boolean {
  return Boolean(pointed.pick) && pointed.mode === 'ask'
}

export function resolveHudStopAction(
  hudMode: boolean,
  hudStop: (() => Promise<boolean>) | undefined,
  haltRun: () => void | Promise<void>
): () => void | Promise<void> {
  return hudMode && hudStop ? () => { void hudStop() } : haltRun
}

export function hudBusyInputMode(hudMode: boolean, mode: BusyInputMode | null): BusyInputMode | null {
  return hudMode ? 'interrupt' : mode
}

/** True while the session's own state still reads busy. */
export function hudSessionStillBusy(sessionId: ChatBarProps['sessionId']): boolean {
  return Boolean(sessionId && $sessionStates.get()[sessionId]?.busy)
}

/**
 * The HUD's Halt action. `haltRun` reports a failed gateway stop as a toast and reverts the turn to
 * busy without throwing, so success is read from the session state after the halt settles.
 */
export function createHudStopHandler({ awaitingInput, sessionLoading, haltRun, isBusyAfterStop }: {
  awaitingInput: boolean
  sessionLoading: boolean
  haltRun: () => unknown
  isBusyAfterStop: () => boolean
}): () => Promise<boolean> {
  return async () => {
    if (awaitingInput || sessionLoading) {
      return false
    }
    await haltRun()
    return !isBusyAfterStop()
  }
}

/** Each gesture captures its submit options; concurrent voice/text cannot exchange payloads. */
export function useHudInput({ enabled, agentNames, busy, sessionId, queueKey = sessionId, readOnly = true, onSubmit, onSteer, onBargeIn, onStop, onAttachImageBlob, readAttachments, onRemoveAttachment }: {
  enabled: boolean
  agentNames?: readonly string[]
  busy: boolean
  sessionId: ChatBarProps['sessionId']
  queueKey?: string | null
  /** Ask mode: desktop reflexes are refused. Fail-closed: only an explicit `false` unlocks them. */
  readOnly?: boolean
  onSubmit: ChatBarProps['onSubmit']
  onSteer: ChatBarProps['onSteer']
  onBargeIn?: () => void
  onStop?: () => boolean | Promise<boolean>
  onAttachImageBlob?: OrbitAttachImageBlob
  readAttachments?: () => readonly ComposerAttachment[]
  onRemoveAttachment?: (id: string) => void
}) {
  const { activeToken, begin: beginTurnClock, markStopped: markTurnStopped, timeRedirect } = useOrbitTurnClock(busy)
  // A turn counts as stopped only once the Halt action confirms it, and only the turn that was open
  // when the stop began: a late confirmation must never close a newer turn.
  const stopTurn = useMemo(() => onStop && (async () => {
    const stopToken = activeToken()
    const stopped = await onStop()
    if (stopped === true) {
      markTurnStopped(stopToken)
    }
    return stopped
  }), [activeToken, markTurnStopped, onStop])
  const submitTurn = useCallback<ChatBarProps['onSubmit']>(async (text, options) => {
    if (!enabled || isSlashCommandText(text)) {
      return onSubmit(text, options)
    }
    const clock = beginTurnClock(busy)
    let accepted = false
    try {
      const existing = options?.attachments ?? readAttachments?.() ?? []
      const ambient = await collectOrbitAmbientContext({
        hasExplicitAttachments: existing.length > 0,
        attachImageBlob: onAttachImageBlob,
        readAttachments,
        removeAttachment: onRemoveAttachment
      })
      clock.observed()
      accepted = await onSubmit(text, {
        ...options,
        ...(ambient.attachments ? { attachments: ambient.attachments } : {}),
        agentNote: (options?.agentNote ?? '') + ambient.note + ORBIT_REPLY_NOTE
      })
      return accepted
    } finally {
      clock.sent(accepted)
    }
  }, [beginTurnClock, busy, enabled, onAttachImageBlob, onRemoveAttachment, onSubmit, readAttachments])

  const dispatch = useCallback(async (input: string | TranscriptEvent, options?: Parameters<ChatBarProps['onSubmit']>[1]) => {
    const typed = typeof input === 'string'
    const text = typed ? input : input.text
    const shouldParse = enabled && (typed || (input.isFinal && !input.localCommandsChecked))
    const command = shouldParse ? parseOrbitCommand(typed ? text : input.originalText ?? text, agentNames) : null
    if (command) {
      if (typed && command.type === 'control' && command.action === 'stop') {
        onBargeIn?.()
      }
      const receipt = await executeOrbitCommand(command, { busy, sessionId, onSubmit, onStop: stopTurn, readOnly })
      notify(receipt)
      return {
        accepted: !options?.attachments?.length,
        decision: {
          route: 'local-command' as const, text, status: receipt.message,
          modality: typed ? 'text' as const : 'voice' as const, discardedQueuedActions: false
        }
      }
    }

    let accepted: boolean | undefined
    const controller = createHudVoiceSteerController({
      isBusy: () => busy,
      // Voice already barges in before awaiting this dispatcher.
      onBargeIn: typeof input === 'string' ? onBargeIn : undefined,
      sessionId: () => sessionId,
      discardQueuedActions: () => clearQueuedPrompts(queueKey),
      // The composer's correction action captures the session's owner and recovers runtime IDs.
      // A redirect becomes a visible user message, so the hidden Orbit note rides only on submits.
      redirect: (id, text) => timeRedirect(() => onSteer ? onSteer(text, 'interrupt') : redirectHudSession(id, text)),
      submit: async text => { accepted = await submitTurn(text, options) }
    })
    const decision = typeof input === 'string'
      ? await controller.handleTypedInput(input)
      : await controller.handleTranscript(input)
    return { accepted: accepted ?? (decision.route === 'session.redirect'), decision }
  }, [agentNames, busy, enabled, onBargeIn, onSteer, onSubmit, queueKey, readOnly, sessionId, stopTurn, submitTurn, timeRedirect])

  const submit = useCallback<ChatBarProps['onSubmit']>(async (text, options) => {
    // Send attachments normally, but never send a local command (or clear its draft attachments).
    if (!enabled || options?.fromQueue || (options?.attachments?.length && !parseOrbitCommand(text, agentNames))) {
      return submitTurn(text, options)
    }
    return (await dispatch(text, options)).accepted
  }, [agentNames, dispatch, enabled, submitTurn])

  const steer = useCallback<NonNullable<ChatBarProps['onSteer']>>(async (text, mode, aside) => {
    if (!enabled) {
      return onSteer?.(text, mode, aside) ?? false
    }
    return (await dispatch(text)).accepted !== false
  }, [dispatch, enabled, onSteer])

  return { dispatch, stop: stopTurn, submit, steer: enabled ? steer : onSteer }
}
