import fs from 'node:fs'
import path from 'node:path'

import { app, BrowserWindow, globalShortcut, ipcMain, screen } from 'electron'

import { CuaKillSwitchController } from './cua-killswitch/controller'
import { createOrbitClockLedger, registerOrbitClocksIpc } from './orbit-clocks'
import { registerOrbitReflexIpc } from './orbit-reflex'
import { registerUserDeviceIpc } from './user-device/ipc'

export interface OrbitMainIpcDeps {
  bundledToolsDir?: string
  findOnPath: (command: string) => string | null
  getHudWindow: () => BrowserWindow | null
  getMainWindow: () => BrowserWindow | null
  hermesHome: string
  onAgentPointer: (point: Parameters<NonNullable<ConstructorParameters<typeof CuaKillSwitchController>[0]['onAgentPointer']>>[0]) => void
  rememberLog: (line: string) => void
}

function focusedOwnWindow(): BrowserWindow | null {
  const win = BrowserWindow.getFocusedWindow()
  return win && !win.isDestroyed() ? win : null
}

function isWindowMainFrame(event: Electron.IpcMainInvokeEvent, win: BrowserWindow | null): boolean {
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame)
}

export function registerOrbitMainIpc(deps: OrbitMainIpcDeps) {
  const fencePath = path.join(deps.hermesHome, 'cua-killswitch.json')
  const cuaKillSwitch = new CuaKillSwitchController({
    hermesHome: deps.hermesHome,
    shortcuts: globalShortcut,
    cursor: () => screen.getCursorScreenPoint(),
    apply: action => userDeviceIpc.setCuaSafetyAction(action),
    notify: action => {
      deps.getHudWindow()?.webContents.send('hermes:hud:cua-safety-changed', action)
    },
    onAgentPointer: deps.onAgentPointer
  })

  const userDeviceIpc = registerUserDeviceIpc({
    bundledToolsDir: deps.bundledToolsDir,
    findOnPath: deps.findOnPath,
    hermesHome: deps.hermesHome,
    onCuaActivity: () => cuaKillSwitch.applySafety('start'),
    onCuaPointer: (point, options) => cuaKillSwitch.expectedPointer(point, options),
    rememberLog: deps.rememberLog
  })
  if (fs.existsSync(fencePath)) {
    userDeviceIpc.setCuaSafetyAction('stop')
  }

  const orbitClockLedger = createOrbitClockLedger(path.join(app.getPath('userData'), 'orbit-clocks.jsonl'))
  registerOrbitClocksIpc(
    ipcMain,
    orbitClockLedger,
    event => isWindowMainFrame(event, deps.getHudWindow()) || isWindowMainFrame(event, deps.getMainWindow())
  )
  registerOrbitReflexIpc(ipcMain, {
    platform: process.platform,
    fencePath,
    safetyStatus: () => cuaKillSwitch.status(),
    findOnPath: deps.findOnPath,
    isAllowedSender: event => isWindowMainFrame(event, deps.getHudWindow()),
    // Key reflexes must reach the app below the HUD, never Hermes itself.
    isSelfFocused: () => focusedOwnWindow() !== null,
    yieldFocus: () => focusedOwnWindow()?.blur(),
    record: entry => {
      try {
        orbitClockLedger.record(entry)
      } catch (error) {
        // Latency telemetry never fails the action it measures.
        deps.rememberLog(`[orbit-clocks] record failed: ${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}`)
      }
    }
  })

  return { cuaKillSwitch, userDeviceIpc, orbitClockLedger }
}
