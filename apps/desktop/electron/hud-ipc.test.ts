import { type BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

const { on, handle } = vi.hoisted(() => ({ on: vi.fn(), handle: vi.fn() }))
vi.mock('electron', () => ({
  ipcMain: { on, handle },
  screen: { getDisplayMatching: () => ({ bounds: { x: -1200, y: -10, width: 1200, height: 930 }, workArea: { x: -1200, y: 20, width: 1200, height: 900 } }) }
}))

import { registerHudIpc } from './hud-ipc'

const original = { x: -780, y: 440, width: 650, height: 334 }
function makeHud(platform: NodeJS.Platform) {
  let bounds = original
  const win = {
    getBounds: () => bounds,
    isDestroyed: () => false,
    isFocused: () => false,
    isResizable: () => false,
    setBounds: vi.fn((next: Electron.Rectangle) => { bounds = next }),
    setResizable: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    webContents: { mainFrame: {} }
  }
  const startOrbitPicker = vi.fn()
  registerHudIpc({
    isMac: platform === 'darwin',
    platform,
    getTranslucencyState: vi.fn(),
    getHudWindow: () => win as unknown as BrowserWindow,
    startOrbitPicker, openHudWindow: vi.fn(), closeHudWindow: vi.fn(), resetHudLayout: vi.fn(), setHudSessionId: vi.fn()
  })
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const invoke = handle.mock.calls.find(([channel]) => channel === 'hermes:hud:tuck')![1]
  const ignore = on.mock.calls.find(([channel]) => channel === 'hermes:hud:ignore-mouse')![1]
  return { win, invoke, ignore, event, startOrbitPicker }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it.each([
  ['darwin', '', true],
  ['win32', '', true],
  ['linux', 'x11', true],
  ['linux', 'wayland', true]
] as const)('applies Orbit tuck capabilities on %s %s', (platform, session, placed) => {
  vi.stubEnv('XDG_SESSION_TYPE', session)
  const { win, invoke, ignore, event } = makeHud(platform)
  expect(invoke({ ...event, senderFrame: {} }, true, 'rest')).toBe(false)
  expect(invoke(event, true, 'invalid')).toBe(false)
  for (const [mode, width] of [['rest', 108], ['listening', 158], ['working', 204], ['awaiting', 204]] as const) {
    expect(invoke(event, true, mode)).toBe(placed)
    if (placed) {
      expect(win.getBounds()).toEqual({
        x: session === 'wayland' ? original.x : (platform === 'darwin' ? -600 : original.x + original.width / 2) - width / 2,
        y: platform === 'darwin' ? 20 : original.y, width, height: 36
      })
    }
  }
  expect(invoke(event, false)).toBe(placed)
  if (platform !== 'darwin') {
    expect(win.getBounds()).toEqual(original)
  }
  if (session === 'x11') {
    ignore(event, true)
    ignore(event, false)
    expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled()
  } else if (placed) {
    expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[false], [true, { forward: true }]])
  } else {
    expect(win.setBounds).not.toHaveBeenCalled()
  }
})

it('only starts explicit picking from the expanded HUD main frame', () => {
  const { event, invoke, startOrbitPicker } = makeHud('win32')
  const pick = handle.mock.calls.find(([channel]) => channel === 'hermes:hud:pick')![1]
  expect(pick({ ...event, senderFrame: {} })).toBe(false)
  expect(startOrbitPicker).not.toHaveBeenCalled()
  expect(pick(event)).toBe(true)
  expect(startOrbitPicker).toHaveBeenCalledOnce()
  expect(invoke(event, true)).toBe(true)
  expect(pick(event)).toBe(false)
  expect(startOrbitPicker).toHaveBeenCalledOnce()
})
