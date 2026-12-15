import * as fs from 'node:fs'
import * as path from 'node:path'

import { app, type BrowserWindow, globalShortcut, ipcMain, screen, shell } from 'electron'

import { errorMessage } from './hardening'
import { hudBoundsBelowPick } from './hud-geometry'
import {
  highlightOverlayBounds,
  POINT_AND_CHAT_EXTRA_HEIGHT,
  type PointedPick,
  quickEntryBoundsNearTarget,
  type QuickEntryPresentation,
  sanitizePointAndChatSettings
} from './point-and-chat'
import { createAnnotationOverlay } from './point-and-chat-annotation-overlay'
import { PointAndChatInspector } from './point-and-chat-inspector'
import { createPointAndChatOverlay } from './point-and-chat-overlay'
import { createPointAndChatPicker, extractMacWindowId } from './point-and-chat-pick-overlay'
import {
  createQuickEntryShortcut,
  parseQuickEntryShortcut,
  QUICK_ENTRY_WINDOW_HEIGHT,
  type QuickEntrySettings,
  quickEntryWindowBounds
} from './quick-entry'

interface PointAndChatHostOptions {
  appRoot: string
  isMac: boolean
  dismissQuickEntry: () => void
  getMainWindow: () => BrowserWindow | null
  getHudWindow?: () => BrowserWindow | null
  getQuickEntryWindow: () => BrowserWindow | null
  getQuickEntryPresentation: () => QuickEntryPresentation | null
  openPointedHud: (pick: PointedPick, bounds: Electron.Rectangle) => void
  log: (message: string) => void
}

export function createPointAndChatHost(options: PointAndChatHostOptions) {
  const configPath = path.join(app.getPath('userData'), 'point-and-chat.json')
  const inspector = new PointAndChatInspector({ appPath: app.getAppPath() })
  let overlay: BrowserWindow | null = null
  let outline: Electron.Rectangle | null = null

  const annotations = createAnnotationOverlay({
    preloadPath: path.join(options.appRoot, 'dist', 'point-and-chat-annotation-preload.js'),
    isAllowedSender: event =>
      [options.getMainWindow(), options.getHudWindow?.()].some(win =>
        Boolean(
          win &&
          !win.isDestroyed() &&
          event.sender === win.webContents &&
          event.senderFrame === win.webContents.mainFrame
        )
      )
  })

  const getExcludeWindowIds = (): number[] => {
    const ids: number[] = [...annotations.getWindowIds()]
    for (const win of [overlay, options.getHudWindow?.() ?? null, options.getQuickEntryWindow()]) {
      if (win) {
        const id = extractMacWindowId(win)
        if (id !== null) {
          ids.push(id)
        }
      }
    }
    return ids
  }

  const picker = createPointAndChatPicker({
    inspector,
    preloadPath: path.join(options.appRoot, 'dist', 'point-and-chat-pick-preload.js'),
    getExcludeWindowIds,
    onPick(pick, bounds) {
      const { workArea } = screen.getDisplayMatching(bounds)
      options.openPointedHud(pick, hudBoundsBelowPick(bounds, workArea))
    }
  })
  const shortcut = createQuickEntryShortcut(globalShortcut, () => {
    options.dismissQuickEntry()
    picker.toggle()
  })

  function readSettings() {
    try {
      return sanitizePointAndChatSettings(JSON.parse(fs.readFileSync(configPath, 'utf8')))
    } catch {
      return sanitizePointAndChatSettings(undefined)
    }
  }

  function applySettings(settings: QuickEntrySettings) {
    picker.cancel()
    const registration = shortcut.apply({ ...settings, enabled: options.isMac && settings.enabled })
    return { ...registration, enabled: settings.enabled }
  }

  function clearHighlight() {
    if (overlay && !overlay.isDestroyed()) {
      overlay.destroy()
    }
    overlay = null
    outline = null
  }

  function registerIpc() {
    ipcMain.handle('hermes:point-and-chat:settings:get', () => ({ ...shortcut.current(), ...readSettings() }))
    ipcMain.handle('hermes:point-and-chat:settings:set', (_event, patch) => {
      const current = readSettings()
      const parsed = parseQuickEntryShortcut(patch?.shortcut ?? current.shortcut)
      if (!parsed.ok) {
        return { ...shortcut.current(), ...current, error: 'invalid' }
      }

      const next = {
        enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : current.enabled,
        shortcut: parsed.accelerator
      }
      fs.mkdirSync(path.dirname(configPath), { recursive: true })
      fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8')
      return applySettings(next)
    })

    ipcMain.handle('hermes:point-and-chat:open-accessibility-settings', async () => {
      if (options.isMac) {
        // Never prompt on boot or when taking a snapshot. This IPC is an explicit user action.
        await inspector.requestPermission()
        await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
      }
    })

    ipcMain.on('hermes:quick-entry:clear-context', event => {
      const win = options.getQuickEntryWindow()
      const presentation = options.getQuickEntryPresentation()
      if (!win || event.sender !== win.webContents || !presentation?.pointedContext) {
        return
      }

      clearHighlight()
      delete presentation.pointedContext
      const bounds = win.getBounds()
      const height = Math.min(bounds.height, QUICK_ENTRY_WINDOW_HEIGHT)
      // Shrink the transparent hit area without moving the card's center.
      win.setBounds({ ...bounds, height, y: bounds.y + Math.floor((bounds.height - height) / 2) })
    })

    annotations.registerIpc()
  }

  return {
    annotations,
    cancelPicker: picker.cancel,
    clearHighlight,
    dispose() {
      shortcut.dispose()
      picker.cancel()
      annotations.dispose()
    },
    placeQuickEntry(presentation: QuickEntryPresentation, workArea: Electron.Rectangle) {
      const base = quickEntryWindowBounds(workArea, Object.keys(presentation).length ? POINT_AND_CHAT_EXTRA_HEIGHT : 0)
      const target = presentation.pointedContext?.bounds
      outline = target ? highlightOverlayBounds(target, workArea) : null
      return target && outline ? quickEntryBoundsNearTarget(target, workArea, base) : base
    },
    registerIpc,
    restoreSettings() {
      applySettings(readSettings())
    },
    showHighlight(win: BrowserWindow) {
      if (!outline) {
        return
      }
      try {
        const next = createPointAndChatOverlay(outline, () => overlay === next && !win.isDestroyed() && win.isVisible())
        overlay = next
      } catch (error) {
        options.log(`[point-and-chat] highlight unavailable: ${errorMessage(error)}`)
      }
    }
  }
}
