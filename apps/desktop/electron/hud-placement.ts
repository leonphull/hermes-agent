import { type BrowserWindow, screen } from 'electron'

import { applyHudResetBounds, defaultHudBounds, hudBoundsBelowPick, notchBounds, type OrbitNotchMode } from './hud-geometry'
import { snapHudBounds } from './hud-snap'

const tucked = new WeakMap<BrowserWindow, OrbitNotchMode>()

export function isNotchTucked(win: BrowserWindow): boolean {
  return tucked.has(win)
}

function workArea(target?: Electron.Rectangle) {
  return target
    ? screen.getDisplayMatching(target).workArea
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
}

function belowPickBounds(target: Electron.Rectangle) {
  return hudBoundsBelowPick(target, workArea(target))
}

export function hudLaunchBounds(isMac: boolean, readSaved: () => Electron.Rectangle | null, target?: Electron.Rectangle) {
  if (isMac) {
    return notchBounds(workArea(target), false)
  }
  if (target) {
    return belowPickBounds(target)
  }

  // Remembered spot first — validated against the LIVE displays so a HUD
  // parked on an unplugged monitor comes back on-screen instead of lost.
  const saved = readSaved()

  if (saved) {
    const onScreen = screen.getAllDisplays().some(d => {
      const a = d.workArea

      return (
        saved.x < a.x + a.width - 40 &&
        saved.x + saved.width > a.x + 40 &&
        saved.y < a.y + a.height - 40 &&
        saved.y + saved.height > a.y + 40
      )
    })

    if (onScreen) {
      return saved
    }
  }

  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const area = display?.workArea

  return defaultHudBounds(area)
}

function placeNotch(win: BrowserWindow, compact: boolean, target?: Electron.Rectangle, orbit: OrbitNotchMode = 'rest'): boolean {
  if (!applyHudResetBounds(win, notchBounds(workArea(target), compact, orbit))) {
    return false
  }
  if (compact) {
    if (!tucked.has(win)) {
      win.setIgnoreMouseEvents(false)
      if (win.isFocused()) {
        win.blur()
      }
    }
    tucked.set(win, orbit)
  } else if (tucked.delete(win)) {
    win.setIgnoreMouseEvents(true, { forward: true })
  }
  return true
}

export function setNotchTucked(win: BrowserWindow, compact: boolean, orbit?: OrbitNotchMode): boolean {
  return placeNotch(win, compact, win.getBounds(), orbit)
}

export function placeOpenHud(
  win: BrowserWindow,
  isMac: boolean,
  target?: Electron.Rectangle,
  focus?: (win: BrowserWindow) => void
): boolean {
  const placed = isMac
    ? placeNotch(win, false, target)
    : !target || applyHudResetBounds(win, belowPickBounds(target))

  // The expand listener requests the caret only in a focused document.
  focus?.(win)
  if (isMac && placed) {
    win.webContents.send('hermes:hud:expand')
  }
  return placed
}

export function bindNotchDisplay(win: BrowserWindow): void {
  const reposition = () => {
    if (!win.isDestroyed()) {
      applyHudResetBounds(win, notchBounds(workArea(win.getBounds()), tucked.has(win), tucked.get(win)))
    }
  }
  screen.on('display-metrics-changed', reposition)
  screen.on('display-removed', reposition)
  win.once('closed', () => {
    screen.off('display-metrics-changed', reposition)
    screen.off('display-removed', reposition)
  })
}

export function snapHudToPointer(win: BrowserWindow, isMac: boolean): void {
  if (isMac) {
    placeOpenHud(win, isMac)
    return
  }
  const cursor = screen.getCursorScreenPoint()
  const bounds = win.getBounds()
  const display = screen.getDisplayNearestPoint(cursor)
  const area = display?.workArea ?? bounds
  const anchor = { x: Math.round(bounds.width / 2), y: 48 }

  const origin = snapHudBounds(
    cursor,
    anchor,
    { width: bounds.width, height: bounds.height },
    win.webContents.getZoomFactor(),
    area
  )

  // setBounds — NOT setPosition alone: on Windows, a transparent frameless
  // window silently grows ~1px per setPosition call (see move-by handler).
  // On native Wayland the compositor ignores the position half; the snap
  // shortcut is therefore a documented no-op there.
  win.setBounds({
    x: origin.x,
    y: origin.y,
    width: bounds.width,
    height: bounds.height
  })
}
