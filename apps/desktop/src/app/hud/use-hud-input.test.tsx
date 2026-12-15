// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { clearQueue } = vi.hoisted(() => ({ clearQueue: vi.fn() }))
vi.mock('@/store/composer-queue', () => ({ clearQueuedPrompts: clearQueue }))

import { useHudInput } from './use-hud-input'

afterEach(() => { cleanup(); vi.clearAllMocks() })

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
    expect(onSteer).toHaveBeenLastCalledWith('Final correction', 'interrupt')
    expect(onBargeIn).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
    rerender({ busy: false })
    await act(async () => { await result.current.submit('New prompt', { voiceTurn: true }) })
    expect(onSubmit).toHaveBeenLastCalledWith('New prompt', { voiceTurn: true })
  })

  it('submits an attachment-only draft intact and propagates a refusal', async () => {
    const onSubmit = vi.fn(async () => false)
    const onSteer = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer }))
    const options = { attachments: [{ id: 'notes', kind: 'file' as const, label: 'notes.txt' }] }

    expect(await result.current.submit('', options)).toBe(false)
    expect(onSubmit).toHaveBeenCalledWith('', options)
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
