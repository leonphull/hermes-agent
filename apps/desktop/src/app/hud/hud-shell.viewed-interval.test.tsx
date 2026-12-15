// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../contrib/wiring', () => ({ WiredPane: () => null }))

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, { ResizeObserver: ResizeObserverStub })

import { resetCuaControl, startCuaActivity } from '@/store/cua-control'

import { HudShell } from './hud-shell'

const EDGE_POLL_MS = 300

/** Count callbacks of the edge-measure poll only (the transcript band arms an
 *  unrelated 500ms mount probe), so the assertion is about this timer. */
function countEdgePollFires(): { fires: number } {
  const counter = { fires: 0 }
  const real = window.setInterval.bind(window)

  vi.spyOn(window, 'setInterval').mockImplementation(((cb: TimerHandler, ms?: number, ...rest: unknown[]) => {
    if (typeof cb !== 'function' || ms !== EDGE_POLL_MS) {
      return real(cb, ms, ...rest)
    }

    return real(
      () => {
        counter.fires += 1
        cb()
      },
      ms,
      ...rest
    )
  }) as typeof window.setInterval)

  return counter
}

let visibility: DocumentVisibilityState = 'visible'
let focused = true

describe('HudShell edge poll', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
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

  // #88275: the window's screen position only moves while someone can see the
  // window, so the 300ms edge poll must park while the document is hidden and
  // run while it is viewed — an ungated interval keeps the idle renderer hot.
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

  it('parks while the window is hidden and runs while it is viewed', async () => {
    visibility = 'hidden'
    focused = false
    const hidden = countEdgePollFires()

    render(
      <MemoryRouter>
        <HudShell />
      </MemoryRouter>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })

    expect(hidden.fires).toBe(0)

    cleanup()
    vi.mocked(window.setInterval).mockRestore()

    visibility = 'visible'
    focused = true
    const viewed = countEdgePollFires()

    render(
      <MemoryRouter>
        <HudShell />
      </MemoryRouter>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })

    expect(viewed.fires).toBeGreaterThan(0)
  })
})
