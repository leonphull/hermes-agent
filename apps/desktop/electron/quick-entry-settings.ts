import * as fs from 'node:fs'
import * as path from 'node:path'

import { app, globalShortcut, ipcMain } from 'electron'

import { errorMessage } from './hardening'
import { createQuickEntryShortcut, type QuickEntrySettings, sanitizeQuickEntrySettings } from './quick-entry'

interface QuickEntrySettingsOptions {
  toggleWindow: () => void
  dismissPlainWindow: () => void
  log: (message: string) => void
}

export function createQuickEntrySettings({ toggleWindow, dismissPlainWindow, log }: QuickEntrySettingsOptions) {
  const configPath = path.join(app.getPath('userData'), 'quick-entry.json')
  const shortcut = createQuickEntryShortcut(globalShortcut, toggleWindow)

  function readSettings() {
    try {
      return sanitizeQuickEntrySettings(JSON.parse(fs.readFileSync(configPath, 'utf8')))
    } catch {
      // Missing / unreadable / malformed → shipped defaults (enabled, default chord).
      return sanitizeQuickEntrySettings(undefined)
    }
  }

  function writeSettings(settings: QuickEntrySettings) {
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true })
      fs.writeFileSync(configPath, JSON.stringify(settings, null, 2), 'utf8')
    } catch (error) {
      log(`[quick-entry] write failed: ${errorMessage(error)}`)
    }
  }

  function applySettings(settings: QuickEntrySettings) {
    const state = shortcut.apply(settings)
    if (!settings.enabled) {
      dismissPlainWindow()
    }
    if (state.error === 'taken') {
      log(`[quick-entry] shortcut ${state.shortcut} is already taken by another application`)
    } else if (state.error === 'invalid') {
      log(`[quick-entry] shortcut ${state.shortcut} is not a valid accelerator`)
    }
    return { ...state, enabled: settings.enabled }
  }

  return {
    dispose: shortcut.dispose,
    registerIpc() {
      // Main owns the OS accelerator, so both handlers report the live registration, not just the preference.
      ipcMain.handle('hermes:quick-entry:settings:get', () => {
        const settings = readSettings()
        const state = shortcut.current()
        return {
          enabled: settings.enabled,
          error: state.error,
          registered: state.registered,
          shortcut: settings.enabled ? state.shortcut : settings.shortcut
        }
      })
      ipcMain.handle('hermes:quick-entry:settings:set', (_event, patch) => {
        const current = readSettings()
        const next = sanitizeQuickEntrySettings({
          enabled: patch?.enabled === undefined ? current.enabled : patch.enabled === true,
          shortcut: typeof patch?.shortcut === 'string' && patch.shortcut.trim() ? patch.shortcut : current.shortcut
        })
        writeSettings(next)
        return applySettings(next)
      })
    },
    restore() {
      applySettings(readSettings())
    }
  }
}
