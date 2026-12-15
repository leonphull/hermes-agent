import type { BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'

const tucked = vi.hoisted(() => vi.fn())
vi.mock('./hud-placement', () => ({ isNotchTucked: tucked }))
vi.mock('./hud-overlay', () => ({ applyHudElectronOverlay: vi.fn() }))

import { showHudNativeWindow } from './hud-native-window'

it.each([true, false])('keeps focus on the main window when revealing the startup pill (macOS: %s)', isMac => {
  const win = { focus: vi.fn(), show: vi.fn(), showInactive: vi.fn() }
  tucked.mockReturnValue(true)
  showHudNativeWindow(win as unknown as BrowserWindow, isMac, true, false)
  expect(win.showInactive).toHaveBeenCalledOnce()
  expect(win.focus).not.toHaveBeenCalled()
  expect(win.show).not.toHaveBeenCalled()

  tucked.mockReturnValue(false)
  showHudNativeWindow(win as unknown as BrowserWindow, isMac, true, false)
  expect(win.focus).toHaveBeenCalledOnce()
})
