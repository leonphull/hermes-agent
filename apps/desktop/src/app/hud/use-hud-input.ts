import { useCallback } from 'react'

import type { BusyInputMode } from '@/store/busy-input-mode'
import { clearQueuedPrompts } from '@/store/composer-queue'

import type { ChatBarProps } from '../chat/composer/types'

import { createHudVoiceSteerController, type TranscriptEvent } from './voice-steer'

export function hudBusyInputMode(hudMode: boolean, mode: BusyInputMode | null): BusyInputMode | null {
  return hudMode ? 'interrupt' : mode
}

/** Each gesture captures its submit options; concurrent voice/text cannot exchange payloads. */
export function useHudInput({ enabled, busy, sessionId, queueKey = sessionId, onSubmit, onSteer, onBargeIn }: {
  enabled: boolean
  busy: boolean
  sessionId: ChatBarProps['sessionId']
  queueKey?: string | null
  onSubmit: ChatBarProps['onSubmit']
  onSteer: ChatBarProps['onSteer']
  onBargeIn?: () => void
}) {
  const dispatch = useCallback(async (input: string | TranscriptEvent, options?: Parameters<ChatBarProps['onSubmit']>[1]) => {
    let accepted: boolean | undefined
    const controller = createHudVoiceSteerController({
      isBusy: () => busy,
      // Voice already barges in before awaiting this dispatcher.
      onBargeIn: typeof input === 'string' ? onBargeIn : undefined,
      sessionId: () => sessionId,
      discardQueuedActions: () => clearQueuedPrompts(queueKey),
      // The composer's correction action captures the session's owner and recovers runtime IDs.
      redirect: onSteer ? (_id, text) => onSteer(text, 'interrupt') : undefined,
      submit: async text => { accepted = await onSubmit(text, options) }
    })
    const decision = typeof input === 'string'
      ? await controller.handleTypedInput(input)
      : await controller.handleTranscript(input)
    return { accepted: accepted ?? (decision.route === 'session.redirect'), decision }
  }, [busy, onBargeIn, onSteer, onSubmit, queueKey, sessionId])

  const submit = useCallback<ChatBarProps['onSubmit']>(async (text, options) => {
    // The correction RPC carries text only; attachments need normal admission.
    if (!enabled || options?.fromQueue || options?.attachments?.length) {
      return onSubmit(text, options)
    }
    return (await dispatch(text, options)).accepted
  }, [dispatch, enabled, onSubmit])

  const steer = useCallback<NonNullable<ChatBarProps['onSteer']>>(async (text, mode, aside) => {
    if (!enabled) {
      return onSteer?.(text, mode, aside) ?? false
    }
    return (await dispatch(text)).accepted !== false
  }, [dispatch, enabled, onSteer])

  return { dispatch, submit, steer: enabled ? steer : onSteer }
}
