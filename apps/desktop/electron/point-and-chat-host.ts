import * as fs from 'node:fs'
import * as path from 'node:path'

import { app, type BrowserWindow, desktopCapturer, globalShortcut, ipcMain, nativeImage, shell, systemPreferences } from 'electron'

import type { AgentPointer } from './cua-killswitch/controller'
import { errorMessage } from './hardening'
import { linuxOzoneBackend } from './hud-windowing'
import { createOrbitVisionHost } from './orbit-vision-ipc'
import {
  CURSOR_SPEED_MS,
  highlightOverlayBounds,
  isCursorSpeed,
  type OrbitAppIdentity,
  type OrbitPermissions,
  type OrbitPermissionVerification,
  POINT_AND_CHAT_EXTRA_HEIGHT,
  type PointAndChatSettings,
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
  quickEntryWindowBounds
} from './quick-entry'

interface PointAndChatHostOptions {
  appRoot: string
  isMac: boolean
  platform?: NodeJS.Platform
  dismissQuickEntry: () => void
  getMainWindow: () => BrowserWindow | null
  getHudWindow?: () => BrowserWindow | null
  getQuickEntryWindow: () => BrowserWindow | null
  getQuickEntryPresentation: () => QuickEntryPresentation | null
  openPointedHud: (pick: PointedPick, bounds: Electron.Rectangle) => void
  log: (message: string) => void
  onAlwaysOnChanged?: (active: boolean) => void
}

const UNKNOWN_PERMISSIONS: OrbitPermissions = { accessibility: 'unknown', microphone: 'unknown', screen: 'unknown' }

type OrbitPermissionKey = keyof OrbitPermissions

const ORBIT_PERMISSION_KEYS = new Set<OrbitPermissionKey>(['accessibility', 'microphone', 'screen'])

export function resolveOrbitAppTarget(execPath: string, platform: NodeJS.Platform): Omit<OrbitAppIdentity, 'iconDataUrl'> {
  if (platform === 'darwin') {
    const marker = '.app/Contents/MacOS/'
    const idx = execPath.indexOf(marker)
    if (idx > 0) {
      const bundlePath = execPath.slice(0, idx + 4)
      return { appName: path.basename(bundlePath, '.app'), appPath: bundlePath, platform }
    }
  }
  const base = (platform === 'win32' ? path.win32 : path).basename(execPath).replace(/\.exe$/i, '') || 'Hermes'
  return { appName: base, appPath: execPath, platform }
}

async function requestMacPermission(inspector: PointAndChatInspector, permission: OrbitPermissionKey): Promise<void> {
  if (permission === 'microphone') {
    if (systemPreferences.getMediaAccessStatus('microphone') === 'not-determined') {
      await systemPreferences.askForMediaAccess('microphone')
    } else {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
    }
    return
  }
  if (permission === 'screen') {
    // Trigger macOS screen capture registration for the host app so it appears in Privacy -> Screen Recording.
    try {
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
    } catch {
      // Expected when denied; macOS still registers the app entry for System Settings.
    }
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    return
  }
  // Prompt on the host app process itself so macOS lists the running app bundle in Accessibility.
  try {
    systemPreferences.isTrustedAccessibilityClient?.(true)
  } catch {
    // Ignore when unavailable in test environments.
  }
  await inspector.requestPermission()
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
}

async function requestOrbitPermission(
  platform: NodeJS.Platform,
  inspector: PointAndChatInspector,
  permission: OrbitPermissionKey
): Promise<OrbitPermissions> {
  if (platform === 'darwin') {
    await requestMacPermission(inspector, permission)
  } else if (platform === 'win32') {
    if (permission === 'microphone') {
      await shell.openExternal('ms-settings:privacy-microphone')
    } else if (permission === 'accessibility') {
      await shell.openExternal('ms-settings:easeofaccess')
    } else {
      await shell.openExternal('ms-settings:privacy')
    }
  }
  return getOrbitPermissions(platform, inspector)
}

async function getOrbitPermissions(platform: NodeJS.Platform, inspector: PointAndChatInspector): Promise<OrbitPermissions> {
  if (platform === 'darwin') {
    const helperTrusted = await inspector.check()
    const hostTrusted = typeof systemPreferences.isTrustedAccessibilityClient === 'function'
      ? systemPreferences.isTrustedAccessibilityClient(false)
      : null
    const accessibility =
      helperTrusted === true || hostTrusted === true
        ? 'granted'
        : helperTrusted === false || hostTrusted === false
          ? 'denied'
          : 'unknown'
    return {
      accessibility,
      microphone: systemPreferences.getMediaAccessStatus('microphone'),
      screen: systemPreferences.getMediaAccessStatus('screen')
    }
  }
  if (platform === 'win32') {
    let microphone: OrbitPermissions['microphone'] = 'unknown'
    try {
      microphone = systemPreferences.getMediaAccessStatus('microphone')
    } catch {
      // Older Electron/Windows combinations may not expose microphone status.
    }
    return { accessibility: 'granted', microphone, screen: 'granted' }
  }
  const x11 = platform === 'linux' && process.env.DISPLAY && linuxOzoneBackend(process.env, process.argv) === 'x11'
  return x11 ? { ...UNKNOWN_PERMISSIONS, screen: 'granted' } : UNKNOWN_PERMISSIONS
}

const UNVERIFIED_PERMISSIONS: OrbitPermissionVerification = {
  accessibility: { ok: false }, microphone: { ok: false }, screen: { ok: false, needsRestart: false }
}

async function verifyScreen(platform: NodeJS.Platform): Promise<OrbitPermissionVerification['screen']> {
  const ok = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 64, height: 64 } })
    .then(sources => sources.some(source => !source.thumbnail.isEmpty()), () => false)
  const needsRestart = !ok && platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'granted'
  return { ok, needsRestart }
}

async function verifyAccessibility(inspector: PointAndChatInspector, platform: NodeJS.Platform): Promise<boolean> {
  const helperTrusted = await inspector.check().catch(() => null)
  const hostTrusted = platform === 'darwin' && systemPreferences.isTrustedAccessibilityClient?.(false)
  return helperTrusted === true || hostTrusted === true
}

async function verifyOrbitPermissions(platform: NodeJS.Platform, inspector: PointAndChatInspector): Promise<OrbitPermissionVerification> {
  const [screen, accessibility, microphone] = await Promise.all([
    verifyScreen(platform).catch(() => UNVERIFIED_PERMISSIONS.screen),
    verifyAccessibility(inspector, platform).catch(() => false),
    Promise.resolve().then(() => platform === 'linux' || systemPreferences.getMediaAccessStatus('microphone') === 'granted').catch(() => false)
  ])
  // Linux has no Electron microphone permission status. The renderer still has to find an audio input.
  return { accessibility: { ok: accessibility }, microphone: { ok: microphone }, screen }
}

export function createPointAndChatHost(options: PointAndChatHostOptions, hermesHome: string) {
  const platform = options.platform ?? (options.isMac ? 'darwin' : process.platform)
  const configPath = path.join(app.getPath('userData'), 'point-and-chat.json')
  const inspector = new PointAndChatInspector({ appPath: app.getAppPath(), platform })
  let overlay: BrowserWindow | null = null
  let outline: Electron.Rectangle | null = null
  let cursorSpeed = readSettings().cursorSpeed
  let browserPointerWatch: fs.FSWatcher | undefined
  let lastAgentCursor: { x: number; y: number } | null = null

  const isPointAndChatSender = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) =>
    [options.getMainWindow(), options.getHudWindow?.()].some(
      win =>
        win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
    )

  const fencePath = path.join(hermesHome, 'cua-killswitch.json')
  const vision = createOrbitVisionHost({
    configPath: path.join(app.getPath('userData'), 'orbit-vision.json'), platform, fencePath,
    isAllowedSender: event => event.sender === options.getMainWindow()?.webContents && isPointAndChatSender(event),
    isContextSender: isPointAndChatSender
  })

  const annotations = createAnnotationOverlay({
    platform,
    preloadPath: path.join(options.appRoot, 'dist', 'point-and-chat-annotation-preload.js'),
    getCursorTransitionMs: () => CURSOR_SPEED_MS[cursorSpeed],
    isAllowedSender: isPointAndChatSender
  })

  const getExcludeWindowIds = (): number[] => {
    if (platform !== 'darwin') {
      return []
    }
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
    platform,
    preloadPath: path.join(options.appRoot, 'dist', 'point-and-chat-pick-preload.js'),
    getExcludeWindowIds,
    onPick: options.openPointedHud
  })
  const shortcut = createQuickEntryShortcut(globalShortcut, () => {
    // The picker owns its toggle state; an existing HUD must never consume this chord.
    options.dismissQuickEntry()
    picker.toggle()
  })

  function readSettings() {
    try {
      return sanitizePointAndChatSettings(JSON.parse(fs.readFileSync(configPath, 'utf8')), platform)
    } catch {
      return sanitizePointAndChatSettings(undefined, platform)
    }
  }

  function applySettings(settings: PointAndChatSettings) {
    picker.cancel()
    const registration = shortcut.apply(settings)
    return { ...registration, ...settings }
  }

  function clearHighlight() {
    if (overlay && !overlay.isDestroyed()) {
      overlay.destroy()
    }
    overlay = null
    outline = null
  }

  const appTarget = () => resolveOrbitAppTarget(process.execPath, platform)
  let iconPromise: Promise<Electron.NativeImage | null> | undefined
  async function loadAppIcon() {
    try {
      return await app.getFileIcon(appTarget().appPath, { size: 'normal' })
    } catch {
      return null
    }
  }
  const getAppIcon = () => iconPromise ??= loadAppIcon()
  const alwaysOnActive = (settings: PointAndChatSettings) => settings.enabled && settings.alwaysOn !== false

  function registerPermissionIpc() {
    ipcMain.handle('hermes:point-and-chat:permissions:get', async event =>
      isPointAndChatSender(event) ? getOrbitPermissions(platform, inspector) : UNKNOWN_PERMISSIONS
    )
    ipcMain.handle('hermes:point-and-chat:permissions:request', async (event, permission: unknown) => {
      if (!isPointAndChatSender(event) || typeof permission !== 'string' || !ORBIT_PERMISSION_KEYS.has(permission as OrbitPermissionKey)) {
        return UNKNOWN_PERMISSIONS
      }
      return requestOrbitPermission(platform, inspector, permission as OrbitPermissionKey)
    })
    ipcMain.handle('hermes:point-and-chat:permissions:verify', event =>
      isPointAndChatSender(event) ? verifyOrbitPermissions(platform, inspector) : UNVERIFIED_PERMISSIONS
    )
    ipcMain.handle('hermes:point-and-chat:app-identity', async (event): Promise<OrbitAppIdentity> => {
      if (!isPointAndChatSender(event)) {
        return { appName: 'Hermes', appPath: '', iconDataUrl: null, platform }
      }
      let iconDataUrl: string | null = null
      try {
        iconDataUrl = (await getAppIcon())?.toDataURL() ?? null
      } catch {
        // The app path and Finder fallback remain usable without an icon.
      }
      return { ...appTarget(), iconDataUrl }
    })
    ipcMain.handle('hermes:point-and-chat:start-app-drag', async event => {
      if (!isPointAndChatSender(event) || (platform !== 'darwin' && platform !== 'win32')) {
        return false
      }
      const image = await getAppIcon()
      if (!isPointAndChatSender(event)) {
        return false
      }
      event.sender.startDrag({ file: appTarget().appPath, icon: image ?? nativeImage.createEmpty() })
      return true
    })
    ipcMain.handle('hermes:point-and-chat:relaunch', event => {
      if (!isPointAndChatSender(event)) {
        return
      }
      app.relaunch()
      app.exit(0)
    })
    ipcMain.handle('hermes:point-and-chat:reveal-app', event => {
      if (!isPointAndChatSender(event)) {
        return false
      }
      const { appPath } = resolveOrbitAppTarget(process.execPath, platform)
      if (!appPath) {
        return false
      }
      shell.showItemInFolder(appPath)
      return true
    })
  }

  function registerIpc() {
    registerPermissionIpc()
    vision.registerIpc()
    ipcMain.handle('hermes:point-and-chat:settings:get', event => {
      if (!isPointAndChatSender(event)) {
        throw new Error('Untrusted Point and Chat sender')
      }
      return { ...shortcut.current(), ...readSettings() }
    })
    ipcMain.handle('hermes:point-and-chat:settings:set', (event, patch) => {
      if (!isPointAndChatSender(event)) {
        throw new Error('Untrusted Point and Chat sender')
      }
      const current = readSettings()
      const parsed = parseQuickEntryShortcut(patch?.shortcut ?? current.shortcut)
      const speed = patch?.cursorSpeed
      if (!parsed.ok || (speed !== undefined && !isCursorSpeed(speed))) {
        return { ...shortcut.current(), ...current, error: 'invalid' }
      }

      const next: PointAndChatSettings = {
        alwaysOn: typeof patch?.alwaysOn === 'boolean' ? patch.alwaysOn : current.alwaysOn,
        cursorSpeed: speed ?? current.cursorSpeed,
        enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : current.enabled,
        shortcut: parsed.accelerator
      }
      fs.mkdirSync(path.dirname(configPath), { recursive: true })
      fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8')
      cursorSpeed = next.cursorSpeed
      if (alwaysOnActive(next) !== alwaysOnActive(current)) {
        vision.setOrbitActive(alwaysOnActive(next))
        options.onAlwaysOnChanged?.(alwaysOnActive(next))
      }
      return next.enabled === current.enabled && next.shortcut === current.shortcut
        ? { ...shortcut.current(), ...next }
        : applySettings(next)
    })

    ipcMain.handle('hermes:point-and-chat:open-accessibility-settings', async event => {
      if (platform === 'darwin' && isPointAndChatSender(event)) {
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

  function emitAgentCursor(point: AgentPointer | null) {
    if (!point) {
      lastAgentCursor = null
      vision.checkGate()
      annotations.setCursor(null)
      return
    }
    const ttl = point.visualExpiresAt === undefined ? undefined : Math.floor(point.visualExpiresAt - Date.now())
    if (ttl !== undefined && (ttl < 250 || ttl > 2500)) {return}
    const fromX = lastAgentCursor?.x ?? point.x
    const fromY = lastAgentCursor?.y ?? point.y
    lastAgentCursor = { x: point.x, y: point.y }
    annotations.setCursor({
      type: 'cursor',
      x: point.x,
      y: point.y,
      fromX,
      fromY,
      clicking: point.clicking === true
    }, ttl)
  }

  function watchBrowserPointer() {
    if (browserPointerWatch) {
      return
    }
    let lastSeq: string | undefined
    try {
      browserPointerWatch = fs.watch(hermesHome, { persistent: false }, (_event, file) => {
        if (file === 'cua-killswitch.json') {vision.checkGate()}
        if (file !== 'browser-pointer.json' || !readSettings().enabled) {
          return
        }
        try {
          if (fs.existsSync(fencePath) && JSON.parse(fs.readFileSync(fencePath, 'utf8')).state !== 'active') {
            return
          }
          const { seq, expiresAt, visual_expires_at: visualExpiresAt, x, y, clicking } =
            JSON.parse(fs.readFileSync(path.join(hermesHome, file), 'utf8'))
          const now = Date.now()
          const expiry = visualExpiresAt ?? expiresAt
          const ceiling = visualExpiresAt === undefined ? 250 : 2500
          if (
            typeof seq === 'string' &&
            seq &&
            seq !== lastSeq &&
            typeof expiry === 'number' && expiry > now && expiry <= now + ceiling &&
            Number.isFinite(x) &&
            Number.isFinite(y)
          ) {
            lastSeq = seq
            emitAgentCursor({ x, y, clicking: clicking === true, visualExpiresAt })
          }
        } catch {
          // Browser markers are cosmetic. The session and actual pointer are unaffected.
        }
      })
      browserPointerWatch.on('error', () => {
        browserPointerWatch?.close()
        browserPointerWatch = undefined
      })
    } catch {
      // An unavailable local home must not block opening Desktop.
    }
  }

  return {
    annotations,
    emitAgentCursor,
    cancelPicker: picker.cancel,
    clearHighlight,
    dispose() {
      browserPointerWatch?.close()
      browserPointerWatch = undefined
      vision.dispose()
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
    setOrbitVisionActive(active: boolean) {
      vision.setOrbitActive(active || alwaysOnActive(readSettings()))
    },
    restoreSettings() {
      const settings = readSettings()
      applySettings(settings)
      watchBrowserPointer()
      vision.bindPower()
      vision.setOrbitActive(alwaysOnActive(settings))
      options.onAlwaysOnChanged?.(alwaysOnActive(settings))
    },
    showHighlight(win: BrowserWindow) {
      if (!outline) {
        return
      }
      try {
        const next = createPointAndChatOverlay(
          outline, () => overlay === next && !win.isDestroyed() && win.isVisible(), platform
        )
        overlay = next
      } catch (error) {
        options.log(`[point-and-chat] highlight unavailable: ${errorMessage(error)}`)
      }
    }
  }
}
