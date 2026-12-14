import { BrowserWindow } from 'electron'

import type { ScreenBounds } from './point-and-chat'

// A bare, sandboxed page: no preload, script, network, or captured content.
const outline = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html { color-scheme: light dark; }
body { margin: 0; position: fixed; inset: 0; border-radius: 6px;
  border: 2px solid Highlight; box-shadow: inset 0 0 0 1px Canvas; }
</style>`

export function createPointAndChatOverlay(bounds: ScreenBounds, isActive: () => boolean): BrowserWindow {
  const overlay = new BrowserWindow({
    ...bounds,
    focusable: false,
    frame: false,
    fullscreenable: false,
    hasShadow: false,
    hiddenInMissionControl: true,
    movable: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    transparent: true,
    type: 'panel',
    webPreferences: { contextIsolation: true, devTools: false, nodeIntegration: false, sandbox: true }
  })
  overlay.setIgnoreMouseEvents(true)
  overlay.setAlwaysOnTop(true, 'floating')
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  // Eliminate native minimum-size adjustments for tiny AX targets.
  overlay.setBounds(bounds)
  overlay.once('ready-to-show', () => {
    if (isActive()) {
      overlay.showInactive()
    }
  })
  void overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(outline)}`).catch(() => {
    if (!overlay.isDestroyed()) {
      overlay.destroy()
    }
  })

  return overlay
}
