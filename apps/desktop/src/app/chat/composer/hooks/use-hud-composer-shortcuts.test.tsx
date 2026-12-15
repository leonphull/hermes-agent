// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useHudComposerShortcuts } from './use-hud-composer-shortcuts'

const mocks = vi.hoisted(() => ({ activeTarget: 'main' as string, blocked: false }))
vi.mock('../focus', () => ({ getActiveComposer: () => mocks.activeTarget }))
vi.mock('@/lib/keybinds/composer-focus-keys', () => ({
  composerFocusBlockedBySurface: () => mocks.blocked
}))

function mount(overrides = {}) {
  const options = {
    active: false, disabled: false, enabled: true, focusInput: vi.fn(),
    onEnd: vi.fn(), onStart: vi.fn(), target: 'main' as const, ...overrides
  }
  const hook = renderHook(props => useHudComposerShortcuts(props), { initialProps: options })

  return { ...hook, options }
}

beforeEach(() => {
  mocks.activeTarget = 'main'
  mocks.blocked = false
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('HUD voice/chat quick switch', () => {
  it.each(['metaKey', 'ctrlKey'] as const)('starts the existing call with %s+D, not dictation', modifier => {
    const { options } = mount()
    const event = new KeyboardEvent('keydown', { key: 'd', [modifier]: true, cancelable: true })
    window.dispatchEvent(event)
    expect(options.onStart).toHaveBeenCalledTimes(1)
    expect(options.onEnd).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it('ends an active call even if disabled, then restores typing after commit', () => {
    const { options } = mount({ active: true, disabled: true })
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    expect(options.onEnd).toHaveBeenCalledTimes(1)
    expect(options.onStart).not.toHaveBeenCalled()
    expect(options.focusInput).not.toHaveBeenCalled()
    void act(() => { vi.advanceTimersByTime(20) })
    expect(options.focusInput).toHaveBeenCalledTimes(1)
  })

  it('does not start while disabled and reads fresh call state without remounting', () => {
    const { options, rerender } = mount({ disabled: true })
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(options.onStart).not.toHaveBeenCalled()
    rerender({ ...options, active: true })
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(options.onEnd).toHaveBeenCalledTimes(1)
  })

  it('ignores held-key repeats, IME, shifted chords and plain typing', () => {
    const { options } = mount()
    for (const extra of [
      { metaKey: true, repeat: true }, { ctrlKey: true, isComposing: true },
      { metaKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }, {}
    ]) {
      fireEvent.keyDown(window, { key: 'd', ...extra })
    }
    expect(options.onStart).not.toHaveBeenCalled()
  })

  it('leaves main chat, inactive composers and overlays alone', () => {
    const { options, rerender } = mount({ enabled: false })
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    rerender({ ...options, enabled: true })
    mocks.activeTarget = 'tile:other'
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    mocks.activeTarget = 'main'
    mocks.blocked = true
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    expect(options.onStart).not.toHaveBeenCalled()
  })

  it('does not intercept Escape used by other stop handlers', () => {
    const { options } = mount({ active: true })
    const stop = vi.fn()
    window.addEventListener('keydown', stop)
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(options.onEnd).not.toHaveBeenCalled()
    window.removeEventListener('keydown', stop)
  })

  it('removes its listener and deferred focus when unmounted', () => {
    const { options, unmount } = mount({ active: true })
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    unmount()
    void act(() => { vi.advanceTimersByTime(20) })
    fireEvent.keyDown(window, { key: 'd', metaKey: true })
    expect(options.onEnd).toHaveBeenCalledTimes(1)
    expect(options.focusInput).not.toHaveBeenCalled()
  })
})
