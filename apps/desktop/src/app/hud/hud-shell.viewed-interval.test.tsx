// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../contrib/wiring', async () => {
  const { useHudControls } = await import('./pointed-context')
  const { SkydiveVoiceOrb } = await import('./skydive-voice-orb')
  return { WiredPane: function MockOrbitComposer() {
    const hud = useHudControls()
    return hud?.openPanel && hud.tuck ? <SkydiveVoiceOrb compactOrb={false} onToggleCompactOrb={hud.tuck} tuckDisabled={hud.tuckDisabled} visualState={hud.visualState ?? 'chat'} /> : null
  } }
})

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, { ResizeObserver: ResizeObserverStub })

import { resetCuaControl, startCuaActivity } from '@/store/cua-control'

import { HudShell } from './hud-shell'

describe('HudShell native compact state', () => {
  beforeEach(() => {
    vi.spyOn(window.document, 'hasFocus').mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('tucks natively, ignores hover, and expands on click or shortcut', () => {
    const setTucked = vi.fn(async () => true)
    let expand = () => {}
    const previous = window.hermesDesktop
    const hud = { setTucked, onExpand: (fn: () => void) => { expand = fn } }
    Object.assign(window, { hermesDesktop: { hud } })
    try {
      const { container } = render(<MemoryRouter><HudShell /></MemoryRouter>)
      const shell = container.querySelector('[data-hud-shell]')!
      const pane = shell.querySelector('[data-hud-chat-pane]')
      expect(shell.getAttribute('data-hud-mode')).toBe('chat')
      const tuck = () => fireEvent.click(shell.querySelector('[data-skydive-orb]')!)
      tuck()
      expect(shell.hasAttribute('data-notch-tucked')).toBe(true)
      expect(setTucked).toHaveBeenLastCalledWith(true)
      expect(shell.querySelector('[data-hud-resize]')).toBeNull()
      const handle = shell.querySelector('[data-notch-handle]')!
      fireEvent.mouseEnter(handle)
      expect(setTucked).toHaveBeenCalledTimes(1)
      expect(shell.hasAttribute('data-notch-tucked')).toBe(true)
      fireEvent.click(handle)
      expect(setTucked).toHaveBeenLastCalledWith(false)
      tuck()
      setTucked.mockClear()
      act(() => expand())
      act(() => expand())
      expect(setTucked).not.toHaveBeenCalled()
      expect(shell.hasAttribute('data-notch-tucked')).toBe(false)
      expect(shell.querySelector('[data-hud-chat-pane]')).toBe(pane)
    } finally {
      Object.assign(window, { hermesDesktop: previous })
    }
  })

  it('untucks the native HUD window when CUA activity starts so CuaControlBar is never clipped', () => {
    const setTucked = vi.fn(async () => true)
    const previous = window.hermesDesktop
    Object.assign(window, { hermesDesktop: { hud: { setTucked } } })
    try {
      const { container } = render(<MemoryRouter><HudShell /></MemoryRouter>)
      const shell = container.querySelector('[data-hud-shell]')!
      fireEvent.click(shell.querySelector('[data-skydive-orb]')!)
      expect(setTucked).toHaveBeenLastCalledWith(true)
      expect(shell.hasAttribute('data-notch-tucked')).toBe(true)

      act(() => {
        startCuaActivity('moving')
      })

      expect(setTucked).toHaveBeenLastCalledWith(false)
      expect(shell.hasAttribute('data-notch-tucked')).toBe(false)
    } finally {
      act(() => {
        resetCuaControl()
      })
      Object.assign(window, { hermesDesktop: previous })
    }
  })

  it.each(['false', 'reject'])('does not retry a rejected native untuck (%s)', async failure => {
    const setTucked = vi.fn(async (value: boolean) => {
      if (!value && failure === 'reject') {
        throw new Error('native untuck rejected')
      }
      return value
    })
    const previous = window.hermesDesktop
    Object.assign(window, { hermesDesktop: { hud: { setTucked } } })
    try {
      const { container } = render(<StrictMode><MemoryRouter><HudShell /></MemoryRouter></StrictMode>)
      const shell = container.querySelector('[data-hud-shell]')!
      fireEvent.click(shell.querySelector('[data-skydive-orb]')!)
      await act(async () => {
        await Promise.resolve()
      })
      setTucked.mockClear()

      act(() => {
        startCuaActivity('moving')
      })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(setTucked).toHaveBeenCalledTimes(1)
      expect(setTucked).toHaveBeenCalledWith(false)

      // Clicking the orb while CUA safety bar is active must never tuck the native window
      setTucked.mockClear()
      fireEvent.click(shell.querySelector('[data-skydive-orb]')!)
      expect(setTucked).not.toHaveBeenCalled()
    } finally {
      act(() => {
        resetCuaControl()
      })
      Object.assign(window, { hermesDesktop: previous })
    }
  })

})
