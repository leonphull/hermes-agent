// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { clearQueue, request, confirm } = vi.hoisted(() => ({ clearQueue: vi.fn(), request: vi.fn(), confirm: vi.fn() }))
vi.mock('@/store/composer-queue', () => ({ clearQueuedPrompts: clearQueue }))

vi.mock('@/store/gateway', async original => ({ ...await original<object>(), requestGatewayForAgent: request }))
vi.mock('@/store/session-states', async original => ({
  ...await original<object>(), knownOwnerForSession: () => ({ connectionId: 'owner-remote', profile: 'research' })
}))
vi.mock('@/lib/guarded-model-switch', () => ({ surfaceModelSwitchConfirm: confirm }))

import { ORBIT_REPLY_NOTE } from '../../../electron/point-and-chat'

import { $orbitReplyMode, $orbitSpeechPaused, $orbitSpeedMode } from './orbit-prefs'
import { useHudInput } from './use-hud-input'

afterEach(() => { cleanup(); vi.resetAllMocks(); $orbitReplyMode.set(null); $orbitSpeechPaused.set(false); $orbitSpeedMode.set('balanced') })

describe('live HUD input routing seam', () => {
  it('uses the owner-scoped correction action for both typed and final voice input', async () => {
    const onSubmit = vi.fn(async () => true)
    let accept!: (accepted: boolean) => void
    const onSteer = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve }))
    const onBargeIn = vi.fn()
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'owner-runtime', queueKey: 'owner-stored', onSubmit, onSteer, onBargeIn
    }), { initialProps: { busy: true } })
    await act(async () => {
      await result.current.dispatch({ text: 'Do not act', isFinal: false })
    })
    expect(onSteer).not.toHaveBeenCalled()
    expect(onBargeIn).not.toHaveBeenCalled()
    let pending!: ReturnType<typeof result.current.submit>
    act(() => { pending = result.current.submit('Typed correction') })
    expect(onSteer).toHaveBeenLastCalledWith('Typed correction', 'interrupt')
    expect(clearQueue).not.toHaveBeenCalled()
    await act(async () => { accept(true); await pending })
    expect(clearQueue).toHaveBeenCalledWith('owner-stored')
    clearQueue.mockClear()
    onBargeIn.mockClear()
    onSteer.mockResolvedValueOnce(false)
    await act(async () => { await result.current.dispatch({ text: 'Final correction', isFinal: true }) })
    // A redirect is shown as the user's own message, so it never carries the hidden Orbit note.
    expect(onSteer).toHaveBeenLastCalledWith('Final correction', 'interrupt')
    expect(onBargeIn).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
    rerender({ busy: false })
    await act(async () => { await result.current.submit('New prompt', { agentNote: '\n\nPointed context', voiceTurn: true }) })
    expect(onSubmit).toHaveBeenLastCalledWith('New prompt', { agentNote: '\n\nPointed context' + ORBIT_REPLY_NOTE, voiceTurn: true })
  })

  it('submits an attachment-only draft intact and propagates a refusal', async () => {
    const onSubmit = vi.fn(async () => false)
    const onSteer = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer }))
    const options = { attachments: [{ id: 'notes', kind: 'file' as const, label: 'notes.txt' }] }

    expect(await result.current.submit('', options)).toBe(false)
    expect(onSubmit).toHaveBeenCalledWith('', { ...options, agentNote: ORBIT_REPLY_NOTE })
    onSubmit.mockResolvedValueOnce(true)
    expect(await result.current.submit('', options)).toBe(true)
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('runs a slash command normally during a turn without clearing its queue', async () => {
    const onSubmit = vi.fn(async () => true)
    const onSteer = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'runtime', onSubmit, onSteer }))

    expect(await result.current.submit('/status')).toBe(true)
    expect(onSubmit).toHaveBeenCalledWith('/status', undefined)
    const { decision } = await result.current.dispatch({ text: '/status', isFinal: true }, { voiceTurn: true })
    expect(decision.route).toBe('prompt.submit')
    expect(onSubmit).toHaveBeenLastCalledWith('/status', { voiceTurn: true })
    expect(onSteer).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
  })

  it('does not redirect a queued admission or change non-HUD policy', async () => {
    const onSubmit = vi.fn(async () => true)
    const onSteer = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ enabled }) => useHudInput({
      enabled, busy: true, sessionId: 'runtime', onSubmit, onSteer
    }), { initialProps: { enabled: true } })
    await result.current.submit('Queued entry', { fromQueue: true })
    expect(onSteer).not.toHaveBeenCalled()
    rerender({ enabled: false })
    await result.current.steer?.('Keep policy', 'steer')
    expect(onSteer).toHaveBeenLastCalledWith('Keep policy', 'steer')
  })
})

describe('local HUD commands', () => {
  it('uses the owner-scoped configuration RPC and never sends the command as a prompt', async () => {
    const onSubmit = vi.fn()
    const onSteer = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'owner-runtime', onSubmit, onSteer }))
    request.mockResolvedValueOnce({ value: 'claude-opus-5.5' }).mockResolvedValueOnce({ value: 'xhigh' })
    expect(await result.current.submit('switch to openrouter/anthropic/claude-opus-5.5')).toBe(true)
    expect((await result.current.dispatch({ text: 'reasoning extra high', isFinal: true })).decision.route).toBe('local-command')
    expect(request.mock.calls).toEqual([
      ['owner-remote', 'research', 'config.set', { session_id: 'owner-runtime', key: 'model', value: 'anthropic/claude-opus-5.5 --provider openrouter --session', confirm_expensive_model: false }],
      ['owner-remote', 'research', 'config.set', { session_id: 'owner-runtime', key: 'reasoning', scope: 'session', value: 'xhigh' }]
    ])
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
  })

  it('keeps the existing model cost confirmation instead of approving it by voice', async () => {
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'owner-runtime', onSubmit: vi.fn(), onSteer: vi.fn() }))
    confirm.mockResolvedValueOnce(false)
    request.mockResolvedValueOnce({ value: 'opus', confirm_required: true, confirm_message: 'Cost warning' })
    await result.current.dispatch({ text: 'wechsel auf Opus', isFinal: true })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmMessage: 'Cost warning', requestConfirmed: expect.any(Function) }))
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][3].confirm_expensive_model).toBe(false)
  })

  it('executes stop via the existing Halt action and invokes Retry and Review as slash actions', async () => {
    const onSubmit = vi.fn(async () => true)
    const onStop = vi.fn(async () => true)
    const onBargeIn = vi.fn()
    const onSteer = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'owner-runtime', onSubmit, onSteer, onBargeIn, onStop }))
    await result.current.submit('stopp')
    expect(onBargeIn).toHaveBeenCalledOnce()
    expect(onStop).toHaveBeenCalledOnce()
    for (const text of ['retry', 'independent review']) {
      expect((await result.current.dispatch({ text, isFinal: true })).decision.route).toBe('local-command')
    }
    expect(onSubmit.mock.calls).toEqual([
      ['/retry', { sessionId: 'owner-runtime', attachments: [] }],
      ['/review', { sessionId: 'owner-runtime', attachments: [] }]
    ])
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('updates HUD-only preferences on final input without consuming draft attachments', async () => {
    const onSubmit = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'owner-runtime', onSubmit, onSteer: vi.fn() }))
    expect((await result.current.dispatch({ text: 'ultrafast mode', isFinal: false })).decision.route).toBe('ignore-partial')
    expect($orbitSpeedMode.get()).toBe('balanced')
    await result.current.dispatch({ text: 'ultrafast mode', isFinal: true })
    expect($orbitSpeedMode.get()).toBe('ultrafast')
    await result.current.submit('pause')
    expect($orbitSpeechPaused.get()).toBe(true)
    await result.current.submit('weiter')
    expect($orbitSpeechPaused.get()).toBe(false)
    expect(await result.current.submit('nur text', { attachments: [{ id: 'notes', kind: 'file', label: 'notes.txt' }] })).toBe(false)
    expect($orbitReplyMode.get()).toBe('text-only')
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
