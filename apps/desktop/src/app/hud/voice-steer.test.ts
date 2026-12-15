import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requestGatewayForActiveRouteMock, ownerMock } = vi.hoisted(() => ({
  requestGatewayForActiveRouteMock: vi.fn(),
  ownerMock: vi.fn(() => ({ connectionId: 'owner-remote', profile: 'research' }))
}))

vi.mock('@/store/session-states', () => ({ knownOwnerForSession: ownerMock }))

vi.mock('@/store/gateway', () => ({
  requestGatewayForAgent: requestGatewayForActiveRouteMock
}))

import { createHudVoiceSteerController, decideHudVoiceSteer, redirectHudSession } from './voice-steer'

beforeEach(() => {
  requestGatewayForActiveRouteMock.mockReset()
})

describe('HUD voice-steer safety & unified routing', () => {
  it('never dispatches, redirects, or submits on partial/interim STT transcripts', async () => {
    const redirect = vi.fn(async () => true)
    const submit = vi.fn()
    const discardQueuedActions = vi.fn()
    const onBargeIn = vi.fn()

    const controller = createHudVoiceSteerController({
      discardQueuedActions,
      isBusy: () => true,
      onBargeIn,
      redirect,
      sessionId: () => 'sess-hud-1',
      submit
    })

    const partial1 = await controller.handleTranscript({ isFinal: false, text: 'Click the red' })
    const partial2 = await controller.handleTranscript({ isFinal: false, text: 'Click the red send button' })

    expect(partial1.route).toBe('ignore-partial')
    expect(partial2.route).toBe('ignore-partial')
    expect(redirect).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
    expect(discardQueuedActions).not.toHaveBeenCalled()
    expect(onBargeIn).not.toHaveBeenCalled()
    expect(controller.getState().lastPartial).toBe('Click the red send button')

    // Pure decision helper enforces the exact same invariant when idle or busy.
    expect(decideHudVoiceSteer({ isFinal: false, text: 'Open mail' }, false, true).route).toBe('ignore-partial')
    expect(decideHudVoiceSteer({ isFinal: false, text: 'Stop now' }, true, true).route).toBe('ignore-partial')
  })

  it('routes finalized mid-action speech via session.redirect and discards queued actions', async () => {
    requestGatewayForActiveRouteMock.mockResolvedValueOnce({ status: 'redirected' })
    const submit = vi.fn()
    const discardQueuedActions = vi.fn()
    const onBargeIn = vi.fn()

    const controller = createHudVoiceSteerController({
      discardQueuedActions,
      isBusy: () => true,
      onBargeIn,
      sessionId: () => 'sess-hud-42',
      submit
    })

    const decision = await controller.handleTranscript({
      isFinal: true,
      source: 'whisper-clip',
      text: '  Stop clicking and summarize the invoice instead.  '
    })

    expect(decision).toEqual({
      discardedQueuedActions: true,
      modality: 'voice',
      route: 'session.redirect',
      text: 'Stop clicking and summarize the invoice instead.'
    })
    expect(onBargeIn).toHaveBeenCalledTimes(1)
    expect(discardQueuedActions).toHaveBeenCalledTimes(1)
    expect(requestGatewayForActiveRouteMock).toHaveBeenCalledExactlyOnceWith('owner-remote', 'research', 'session.redirect', {
      session_id: 'sess-hud-42',
      text: 'Stop clicking and summarize the invoice instead.'
    })
    expect(submit).not.toHaveBeenCalled()
    expect(controller.getState().redirectCount).toBe(1)
  })

  it('switches seamlessly between speaking and typing in the same HUD session', async () => {
    let busy = false
    const redirect = vi.fn(async () => true)
    const submit = vi.fn()

    const controller = createHudVoiceSteerController({
      isBusy: () => busy,
      redirect,
      sessionId: () => 'sess-hud-shared',
      submit
    })

    const voiceTurn = await controller.handleTranscript({ isFinal: true, text: 'Draft a reply to Anna' })
    expect(voiceTurn.route).toBe('prompt.submit')
    expect(voiceTurn.modality).toBe('voice')
    expect(submit).toHaveBeenCalledWith('Draft a reply to Anna', 'voice')
    expect(controller.getState().modality).toBe('voice')

    // User types a mid-action correction in the same HUD session while busy.
    busy = true
    const typedSteer = await controller.handleTypedInput('Make it shorter and friendly')
    expect(typedSteer.route).toBe('session.redirect')
    expect(typedSteer.modality).toBe('text')
    expect(redirect).toHaveBeenCalledExactlyOnceWith('sess-hud-shared', 'Make it shorter and friendly')
    expect(controller.getState().modality).toBe('text')

    // Back to voice once idle.
    busy = false
    const voiceFollowUp = await controller.handleTranscript({ isFinal: true, text: 'Send it' })
    expect(voiceFollowUp.route).toBe('prompt.submit')
    expect(voiceFollowUp.modality).toBe('voice')
    expect(controller.getState().submitCount).toBe(2)
  })

  it('retains queued actions until acceptance, including refusal and errors', async () => {
    const discardQueuedActions = vi.fn()
    let accept!: (accepted: boolean) => void
    const redirect = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve }))
    const controller = createHudVoiceSteerController({
      isBusy: () => true, sessionId: () => 'owner-runtime', redirect,
      discardQueuedActions, submit: vi.fn()
    })
    const pending = controller.handleTypedInput('Change direction')
    expect(discardQueuedActions).not.toHaveBeenCalled()
    accept(false)
    await pending
    expect(discardQueuedActions).not.toHaveBeenCalled()
    redirect.mockRejectedValueOnce(new Error('offline'))
    await expect(controller.handleTypedInput('Retry')).rejects.toThrow('offline')
    expect(discardQueuedActions).not.toHaveBeenCalled()
  })

  it('requires literal true rather than a truthy final marker', async () => {
    const submit = vi.fn()
    const controller = createHudVoiceSteerController({ isBusy: () => false, sessionId: () => 's', submit })
    await controller.handleTranscript({ text: 'Do not send', isFinal: 'true' as unknown as boolean })
    expect(submit).not.toHaveBeenCalled()
  })

  it('returns false from redirectHudSession when gateway rejects redirect', async () => {
    requestGatewayForActiveRouteMock.mockResolvedValueOnce({ status: 'idle' })

    const ok = await redirectHudSession('sess-1', 'never mind')
    expect(ok).toBe(false)
  })
})
