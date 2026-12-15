import { EventEmitter } from 'node:events'

import { type BrowserWindow, screen } from 'electron'
import { expect, it, vi } from 'vitest'

import { bindNotchDisplay, hudLaunchBounds, isNotchTucked, moveOrbitWindow, placeOpenHud, setNotchTucked } from './hud-placement'

const displays = vi.hoisted(() => ({
  cursor: { x: 0, y: 30, width: 1440, height: 870 },
  target: { x: -1200, y: -200, width: 1200, height: 900 }
}))

vi.mock('electron', async () => {
  const events = await import('node:events')
  return {
    screen: Object.assign(new events.EventEmitter(), {
      getCursorScreenPoint: () => ({ x: 20, y: 50 }),
      getDisplayNearestPoint: () => ({ bounds: { ...displays.cursor, y: 0 }, workArea: displays.cursor }),
      getDisplayMatching: ({ x }: { x: number }) => x < 0
        ? { bounds: { ...displays.target, y: -224 }, workArea: displays.target }
        : { bounds: { ...displays.cursor, y: 0 }, workArea: displays.cursor }
    })
  }
})

const pick = { x: -400, y: 100, width: 80, height: 50 }

it('docks below the notch but floats by the pick on a non-notched external display', () => {
  expect(hudLaunchBounds(true, () => pick)).toEqual({ x: 410, y: 30, width: 620, height: 480 })
  expect(hudLaunchBounds(true, () => null, pick)).toEqual({ x: -670, y: 162, width: 620, height: 320 })
  expect(hudLaunchBounds(false, () => null, pick)).toEqual({ x: -670, y: 162, width: 620, height: 320 })
})

it('expands on the target display, releases the handle and retires display listeners on close', () => {
  let bounds = displays.cursor
  const setBounds = vi.fn((next: Electron.Rectangle) => { bounds = next })
  const win = Object.assign(new EventEmitter(), {
    getBounds: () => bounds,
    isDestroyed: () => false,
    isFocused: () => false,
    isResizable: () => true,
    setBounds,
    setIgnoreMouseEvents: vi.fn(),
    webContents: { send: vi.fn() }
  }) as unknown as BrowserWindow

  bindNotchDisplay(win)
  expect(setNotchTucked(win, true)).toBe(true)
  expect(isNotchTucked(win)).toBe(true)
  expect(bounds).toEqual({ x: 666, y: 30, width: 108, height: 36 })
  expect(setNotchTucked(win, true, 'listening')).toBe(true)
  screen.emit('display-metrics-changed')
  expect(bounds).toEqual({ x: 641, y: 30, width: 158, height: 36 })
  expect(win.setIgnoreMouseEvents).toHaveBeenCalledExactlyOnceWith(false)
  setBounds.mockImplementationOnce(() => { throw new Error('placement failed') })
  expect(placeOpenHud(win, true, pick)).toBe(false)
  expect(isNotchTucked(win)).toBe(true)
  expect(win.webContents.send).not.toHaveBeenCalled()
  const focus = vi.fn(() => {
    expect(bounds.x).toBe(-670)
    expect(win.webContents.send).not.toHaveBeenCalled()
  })
  expect(placeOpenHud(win, true, pick, focus)).toBe(true)
  expect(focus).toHaveBeenCalledExactlyOnceWith(win)
  expect(isNotchTucked(win)).toBe(false)
  expect(win.webContents.send).toHaveBeenCalledWith('hermes:hud:expand')
  expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
  screen.emit('display-removed')
  expect(bounds).toEqual({ x: -910, y: 308, width: 620, height: 320 })
  win.emit('closed')
  setBounds.mockClear()
  screen.emit('display-metrics-changed')
  screen.emit('display-removed')
  expect(setBounds).not.toHaveBeenCalled()
})


it('keeps the dragged anchor after a 108 → 158 → 204 → 108 morph, including an edge clamp', () => {
  let bounds = displays.cursor
  const win = {
    getBounds: () => bounds, isFocused: () => false, isResizable: () => true,
    setBounds: (next: Electron.Rectangle) => { bounds = next }, setIgnoreMouseEvents: vi.fn()
  } as unknown as BrowserWindow
  expect(setNotchTucked(win, true)).toBe(true)
  moveOrbitWindow(win, { x: 1395, y: 200 }, { x: 1380, y: 200 })
  expect(bounds).toEqual({ x: 1332, y: 200, width: 108, height: 36 })
  expect(setNotchTucked(win, true, 'listening')).toBe(true)
  expect(bounds.x).toBe(1282)
  expect(setNotchTucked(win, true, 'working')).toBe(true)
  expect(bounds.x).toBe(1236)
  expect(setNotchTucked(win, true, 'rest')).toBe(true)
  expect(bounds).toEqual({ x: 1332, y: 200, width: 108, height: 36 })
  moveOrbitWindow(win, { x: 700, y: 420 }, { x: 700, y: 420 })
  expect(setNotchTucked(win, true, 'working')).toBe(true)
  expect(bounds).toEqual({ x: 598, y: 420, width: 204, height: 36 })
})
