import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron'

import { linuxOzoneBackend } from './hud-windowing'

export function overlayWindowOptions(
  bounds: Rectangle,
  platform: NodeJS.Platform,
  interactive = false
): BrowserWindowConstructorOptions {
  return {
    ...bounds,
    focusable: interactive,
    frame: false,
    fullscreenable: false,
    hasShadow: false,
    movable: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    transparent: true,
    ...(platform === 'darwin' && { type: 'panel', enableLargerThanScreen: true, hiddenInMissionControl: true })
  }
}

export function configureOverlayWindow(
  win: BrowserWindow,
  platform: NodeJS.Platform,
  macLevel: 'floating' | 'screen-saver',
  interactive = false
): void {
  if (!interactive) {
    win.setIgnoreMouseEvents(true)
  }
  win.setAlwaysOnTop(true, platform === 'darwin' ? macLevel : 'screen-saver')
  if (platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  } else if (platform === 'linux') {
    try {
      win.setVisibleOnAllWorkspaces(true)
    } catch {
      // Sticky windows depend on the compositor or window manager.
    }
  }
}

// BrowserWindow.showInactive() is not supported on native Wayland. These
// windows are non-focusable at construction, including on the show() path.
export function showPassiveOverlay(win: BrowserWindow, platform: NodeJS.Platform): void {
  if (platform === 'linux' && linuxOzoneBackend(process.env, process.argv) === 'wayland') {
    win.show()
  } else {
    win.showInactive()
  }
}
