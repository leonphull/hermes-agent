import { readFileSync } from 'node:fs'

import { type BrowserWindow, screen } from 'electron'

import { applyHudResetBounds, defaultHudBounds, hasDisplayNotch, hudBoundsBelowPick, notchBounds, type OrbitNotchMode } from './hud-geometry'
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

function displayFor(target?: Electron.Rectangle) {
  return target ? screen.getDisplayMatching(target) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

function expandedOnDisplay(display: Electron.Display, isMac: boolean, target?: Electron.Rectangle): Electron.Rectangle {
  const area = display.workArea
  if (isMac && hasDisplayNotch(display)) {
    return notchBounds(area, false)
  }
  if (target) {
    return hudBoundsBelowPick(target, area)
  }
  return { ...area, ...defaultHudBounds(area) } as Electron.Rectangle
}

function compactOnDisplay(display: Electron.Display, expanded: Electron.Rectangle, isMac: boolean, orbit: OrbitNotchMode) {
  const area = display.workArea
  const compact = notchBounds(area, true, orbit)
  return isMac && hasDisplayNotch(display) ? compact : anchorBounds(area, compact, {
    x: expanded.x + expanded.width / 2, y: expanded.y
  })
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
  const display = displayFor(target)
  if (isMac || target) {
    return expandedOnDisplay(display, isMac, target)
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

  return defaultHudBounds(display.workArea)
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
  const display = displayFor(bounds)
  const area = display.workArea
  const place = (next: Electron.Rectangle) => clientPlacement
    ? keepDraggedAnchor(win, area, next)
    : { ...next, x: bounds.x, y: bounds.y }
  if (!compact) {
    const expanded = previous?.expanded
    return !expanded || placeExpanded(win, place(expanded), ignoreMouse)
  }
  if (!applyHudResetBounds(win, place(compactOnDisplay(display, previous?.expanded ?? bounds, isMac, orbit)))) {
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
  const display = displayFor(target ?? (draggedAnchor.has(win) ? win.getBounds() : undefined))
  const area = display.workArea
  const bounds = clientPlacement && (isMac || target) && expandedOnDisplay(display, isMac, target)
  const placement = bounds && (target ? bounds : keepDraggedAnchor(win, area, bounds))
  const placed = placement
    ? placeExpanded(win, placement, ignoreMouse)
    : setNotchTucked(win, false, undefined, { isMac, ignoreMouse, clientPlacement })

  // The expand listener requests the caret only in a focused document.
  focus?.(win)
  if (placed && target) {
    draggedAnchor.delete(win)
  }
  if (placed && (isMac || wasTucked || focus)) {
    win.webContents.send('hermes:hud:expand')
  }
  return placed
}

export function bindNotchDisplay(win: BrowserWindow, anchorExpanded = true): void {
  const reposition = () => {
    const state = tucked.get(win)
    if (!win.isDestroyed() && (state || anchorExpanded)) {
      const display = displayFor(win.getBounds())
      const expanded = anchorExpanded ? expandedOnDisplay(display, true) : state?.expanded
      if (!expanded) {
        return
      }
      const bounds = state ? compactOnDisplay(display, expanded, anchorExpanded, state.orbit) : expanded
      if (applyHudResetBounds(win, keepDraggedAnchor(win, display.workArea, bounds)) && state) {
        state.expanded = expanded
      }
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
    applyHudResetBounds(win, compactOnDisplay(display, compact.expanded, false, compact.orbit))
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
