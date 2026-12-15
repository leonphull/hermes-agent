import { type BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

import { configureOverlayWindow, overlayWindowOptions, showPassiveOverlay } from './point-and-chat-overlay-window'

const bounds = { x: -1200, y: 0, width: 1200, height: 900 }

afterEach(() => vi.unstubAllEnvs())

it.each(['darwin', 'linux', 'win32'] as const)('applies %s overlay flags and input policy', platform => {
  const options = overlayWindowOptions(bounds, platform)
  expect(options).toMatchObject({ ...bounds, focusable: false, frame: false, movable: false, resizable: false, skipTaskbar: true, transparent: true })
  expect(options.type).toBe(platform === 'darwin' ? 'panel' : undefined)
  expect(options.enableLargerThanScreen).toBe(platform === 'darwin' ? true : undefined)
  expect(options.hiddenInMissionControl).toBe(platform === 'darwin' ? true : undefined)
  const win = { setAlwaysOnTop: vi.fn(), setIgnoreMouseEvents: vi.fn(), setVisibleOnAllWorkspaces: vi.fn() }
  configureOverlayWindow(win as unknown as BrowserWindow, platform, 'floating')
  expect(win.setAlwaysOnTop).toHaveBeenCalledExactlyOnceWith(true, platform === 'darwin' ? 'floating' : 'screen-saver')
  expect(win.setIgnoreMouseEvents).toHaveBeenCalledExactlyOnceWith(true)
  const workspaces = {
    darwin: [[true, { visibleOnFullScreen: true, skipTransformProcessType: true }]],
    linux: [[true]],
    win32: []
  }
  expect(win.setVisibleOnAllWorkspaces.mock.calls).toEqual(workspaces[platform])
})

it('shows a non-focusable native Wayland overlay without calling showInactive', () => {
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
  const win = { show: vi.fn(), showInactive: vi.fn() }
  showPassiveOverlay(win as unknown as BrowserWindow, 'linux')
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.showInactive).not.toHaveBeenCalled()
})
