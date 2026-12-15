import { readFileSync } from 'node:fs'

import { type BrowserWindow, screen } from 'electron'

import { applyHudResetBounds, defaultHudBounds, hudBoundsBelowPick, notchBounds, type OrbitNotchMode } from './hud-geometry'
import { snapHudBounds } from './hud-snap'

interface TuckedHud {
  orbit: OrbitNotchMode
  expanded: Electron.Rectangle
}

const tucked = new WeakMap<BrowserWindow, TuckedHud>()
const draggedAnchor = new WeakMap<BrowserWindow, Electron.Point>()

function anchorBounds(area: Electron.Rectangle, bounds: Electron.Rectangle, anchor: Electron.Point): Electron.Rectangle {
  const width = Math.min(bounds.width, area.width)
  const height = Math.min(bounds.height, area.height)
  return {
    width, height,
    x: Math.round(Math.max(area.x, Math.min(anchor.x - width / 2, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(anchor.y, area.y + area.height - height)))
  }
}

function keepDraggedAnchor(win: BrowserWindow, area: Electron.Rectangle, bounds: Electron.Rectangle): Electron.Rectangle {
  const anchor = draggedAnchor.get(win)
  return anchor ? anchorBounds(area, bounds, anchor) : bounds
}

export function moveOrbitWindow(win: BrowserWindow, anchor: Electron.Point, cursor: Electron.Point): void {
  const bounds = win.getBounds()
  const area = screen.getDisplayNearestPoint(cursor).workArea
  win.setBounds(anchorBounds(area, bounds, anchor))
  // Keep the intended centre (not the width-dependent clamp) across morphs.
  draggedAnchor.set(win, anchor)
}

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

export function readHudState(statePath: string): Electron.Rectangle | null {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))

    if (
      [raw?.x, raw?.y, raw?.width, raw?.height].every(v => Number.isFinite(v)) &&
      raw.width >= 380 &&
      raw.height >= 160
    ) {
      return raw
    }
  } catch {
    // First run / unreadable — fall through to defaults.
  }

  return null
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

function placeExpanded(win: BrowserWindow, bounds: Electron.Rectangle, ignoreMouse: boolean): boolean {
  if (!applyHudResetBounds(win, bounds)) {
    return false
  }
  if (tucked.delete(win) && ignoreMouse) {
    win.setIgnoreMouseEvents(true, { forward: true })
  }
  return true
}

export function setNotchTucked(
  win: BrowserWindow, compact: boolean, orbit: OrbitNotchMode = 'rest',
  { isMac = true, ignoreMouse = true, clientPlacement = true } = {}
): boolean {
  const previous = tucked.get(win)
  const bounds = win.getBounds()
  const area = workArea(bounds)
  const place = (next: Electron.Rectangle) => clientPlacement
    ? keepDraggedAnchor(win, area, next)
    : { ...next, x: bounds.x, y: bounds.y }
  if (!compact) {
    const expanded = isMac ? notchBounds(area, false) : previous?.expanded
    return !expanded || placeExpanded(win, place(expanded), ignoreMouse)
  }
  if (!applyHudResetBounds(win, place(notchBounds(area, true, orbit)))) {
    return false
  }
  if (!previous) {
    // X11 cannot reliably restore the native input region after ignoring events.
    if (ignoreMouse) {
      win.setIgnoreMouseEvents(false)
    }
    if (win.isFocused()) {
      win.blur()
    }
  }
  tucked.set(win, { orbit, expanded: previous?.expanded ?? bounds })
  return true
}

export function placeOpenHud(
  win: BrowserWindow,
  isMac: boolean,
  target?: Electron.Rectangle,
  focus?: (win: BrowserWindow) => void,
  ignoreMouse = true,
  clientPlacement = true
): boolean {
  const wasTucked = isNotchTucked(win)
  const area = workArea(target ?? (draggedAnchor.has(win) ? win.getBounds() : undefined))
  const bounds = isMac ? notchBounds(area, false) : clientPlacement && target && belowPickBounds(target)
  const placement = bounds && (target ? bounds : keepDraggedAnchor(win, area, bounds))
  const placed = placement
    ? placeExpanded(win, placement, ignoreMouse)
    : setNotchTucked(win, false, undefined, { isMac, ignoreMouse, clientPlacement })

  // The expand listener requests the caret only in a focused document.
  focus?.(win)
  if (placed && target) {
    draggedAnchor.delete(win)
  }
  if (placed && (isMac || wasTucked)) {
    win.webContents.send('hermes:hud:expand')
  }
  return placed
}

export function bindNotchDisplay(win: BrowserWindow, anchorExpanded = true): void {
  const reposition = () => {
    const state = tucked.get(win)
    if (!win.isDestroyed() && (state || anchorExpanded)) {
      const area = workArea(win.getBounds())
      applyHudResetBounds(win, keepDraggedAnchor(win, area, notchBounds(area, Boolean(state), state?.orbit)))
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
  draggedAnchor.delete(win)
  if (isMac) {
    placeOpenHud(win, isMac)
    return
  }
  const cursor = screen.getCursorScreenPoint()
  const bounds = win.getBounds()
  const display = screen.getDisplayNearestPoint(cursor)
  const area = display?.workArea ?? bounds
  const compact = tucked.get(win)
  if (compact) {
    applyHudResetBounds(win, notchBounds(area, true, compact.orbit))
    return
  }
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
