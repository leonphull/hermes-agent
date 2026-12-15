import { BrowserWindow } from 'electron'

import type { ScreenBounds } from './point-and-chat'
import { configureOverlayWindow, overlayWindowOptions, showPassiveOverlay } from './point-and-chat-overlay-window'

// A bare, sandboxed page: no preload, script, network, or captured content.
const outline = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html { color-scheme: light dark; }
body { margin: 0; position: fixed; inset: 0; border-radius: 6px;
  border: 2px solid Highlight; box-shadow: inset 0 0 0 1px Canvas; }
</style>`

export function createPointAndChatOverlay(bounds: ScreenBounds, isActive: () => boolean, platform = process.platform): BrowserWindow {
  const overlay = new BrowserWindow({
    ...overlayWindowOptions(bounds, platform),
    webPreferences: { contextIsolation: true, devTools: false, nodeIntegration: false, sandbox: true }
  })
  configureOverlayWindow(overlay, platform, 'floating')
  // Eliminate native minimum-size adjustments for tiny AX targets.
  overlay.setBounds(bounds)
  overlay.once('ready-to-show', () => {
    if (isActive()) {
      showPassiveOverlay(overlay, platform)
    }
  })
  void overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(outline)}`).catch(() => {
    if (!overlay.isDestroyed()) {
      overlay.destroy()
    }
  })

  return overlay
}
