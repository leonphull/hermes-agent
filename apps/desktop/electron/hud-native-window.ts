import { BrowserWindow, type BrowserWindowConstructorOptions, type WebPreferences } from 'electron'

import { applyHudElectronOverlay } from './hud-overlay'
import { isNotchTucked } from './hud-placement'

export function createHudNativeWindow(
  bounds: Pick<BrowserWindowConstructorOptions, 'height' | 'width' | 'x' | 'y'>,
  isMac: boolean,
  title: string,
  webPreferences: WebPreferences
): BrowserWindow {
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 1,
    minHeight: 1,
    acceptFirstMouse: isMac,
    title,
    frame: false,
    transparent: true,
    // NOT resizable. A transparent frameless window on Windows keeps a
    // system-level edge resize hot-zone while `resizable` is on — the OS
    // interprets pointer capture near the edge as a resize gesture, so the
    // window grows a few px every drag (worse at >100% DPI scaling). The
    // composer drag calls setPosition, which must move the window, not resize
    // it. Resizing is done by the renderer's edge/corner handles through
    // `hermes:hud:set-bounds`, which flips resizable on for the call — the
    // same pattern the pet overlay uses for its wheel-scale.
    resizable: false,
    // Allow AppKit to move the notch to a pick on another display.
    enableLargerThanScreen: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Keep the interactive macOS HUD as an ordinary NSWindow. NSPanel defaults
    // hidesOnDeactivate to true, which removes the HUD while the user works in
    // another app; the floating/all-spaces setup below supplies overlay behavior.
    skipTaskbar: !isMac,
    hasShadow: false,
    alwaysOnTop: true,
    // Clips the vibrancy layer to the HUD's silhouette rather than a hard
    // rectangle — the frost stops where the window's corners do.
    roundedCorners: true,
    // Vibrancy must keep rendering while the window is BLURRED: streaming under
    // another app is the whole feature, and the default 'followWindow' kills
    // the frost the moment something else takes focus.
    visualEffectState: 'active',
    hiddenInMissionControl: isMac,
    show: false,
    backgroundColor: '#00000000',
    // The full chat webPreferences — this window streams a real transcript, so
    // it needs everything a chat window needs (preload bridge, autoplay for
    // voice, the shared throttling contract).
    webPreferences
  })

  applyHudElectronOverlay(win, process.platform)
  win.setHiddenInMissionControl?.(true)

  // Linux intentionally starts on ONE virtual desktop. During a renderer
  // grab, hermes:hud:workspace-transfer temporarily makes the X11 window
  // sticky; releasing it assigns the HUD to KDE's then-current desktop.

  return win
}

export function toggleNativeOrbit(win: BrowserWindow | null, summon: () => void): void {
  if (win?.isFocused() && !isNotchTucked(win)) {
    win.webContents.send('hermes:hud:request-tuck')
  } else {
    summon()
  }
}

export function showHudNativeWindow(win: BrowserWindow, isMac: boolean, tuckedAtLaunch: boolean, explicitOpen: boolean): void {
  if (tuckedAtLaunch && isNotchTucked(win)) {
    win.showInactive()
    return
  }
  if (isMac) {
    win.showInactive()
    if (explicitOpen || tuckedAtLaunch) {
      win.focus()
    }
    return
  }
  win.show()
  win.focus()
}
