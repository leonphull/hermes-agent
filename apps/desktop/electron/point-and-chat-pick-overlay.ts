import { setTimeout as delay } from 'node:timers/promises'

import { BrowserWindow, globalShortcut, ipcMain, type Point, screen } from 'electron'

import { linuxOzoneBackend } from './hud-windowing'
import {
  combinePointedPicks,
  intersectScreenBounds,
  type PointedContext,
  type PointedPick,
  type ScreenBounds
} from './point-and-chat'
import type {
  PointAndChatCapture,
  PointAndChatCaptureTarget,
  PointAndChatInspection,
  PointAndChatInspector,
  PointAndChatWarmSession
} from './point-and-chat-inspector'
import { configureOverlayWindow, overlayWindowOptions } from './point-and-chat-overlay-window'

const PICK_EVENT = 'hermes:point-and-chat:pick'
const HOVER_EVENT = 'hermes:point-and-chat:hover'
const PINNED_EVENT = 'hermes:point-and-chat:pinned'
export const HOVER_INTERVAL_MS = 33
const PICK_TIMEOUT = 60_000
const MAX_MULTI_PICKS = 10

const page = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html { color-scheme: light dark; }
body { margin: 0; position: fixed; inset: 0; cursor: crosshair; user-select: none; }
#pinned { position: fixed; inset: 0; pointer-events: none; }
.pinned-box { position: absolute; box-sizing: border-box; border: 2px solid #53c3d8;
  background: #53c3d81a; border-radius: 4px; pointer-events: none; }
.pinned-badge { position: absolute; top: -10px; left: -10px; min-width: 18px; height: 18px;
  padding: 0 4px; border-radius: 999px; background: #53c3d8; color: #0d0d0f;
  font: 600 11px/18px -apple-system, BlinkMacSystemFont, sans-serif; text-align: center; }
#box { position: absolute; box-sizing: border-box; border: 2px solid #3478f6;
  background: #3478f614; border-radius: 4px; pointer-events: none; }
#label { position: absolute; box-sizing: border-box; background: Canvas; color: CanvasText;
  max-width: min(320px, 90vw); padding: 5px 9px; border-radius: 6px; border: 1px solid GrayText;
  font: menu; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; pointer-events: none; }
</style><div id="pinned"></div><div id="box" hidden></div><div id="label" hidden></div>`

export function selectionRect(start: Point, end: Point): ScreenBounds | null {
  const width = Math.abs(start.x - end.x)
  const height = Math.abs(start.y - end.y)

  return width >= 4 && height >= 4 ? { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height } : null
}

/** Extract the macOS CGWindowID from an Electron BrowserWindow mediaSourceId (`window:<id>:0`). */
export function extractMacWindowId(
  win: Pick<BrowserWindow, 'isDestroyed'> & { getMediaSourceId?: () => string }
): number | null {
  if (win.isDestroyed() || typeof win.getMediaSourceId !== 'function') {
    return null
  }
  const match = /^window:(\d+):/.exec(win.getMediaSourceId())
  if (!match) {
    return null
  }
  const id = Number(match[1])
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff ? id : null
}

interface PickOverlayOptions {
  platform?: NodeJS.Platform
  inspector: Pick<PointAndChatInspector, 'inspect' | 'captureRect' | 'listenForKeys' | 'haptic'> &
    Partial<Pick<PointAndChatInspector, 'openSession'>>
  preloadPath: string
  onPick: (pick: PointedPick, bounds: ScreenBounds) => void
  getExcludeWindowIds?: () => number[]
}

function resolvePickIssue(
  hit: PointAndChatInspection,
  crop: PointAndChatCapture | null,
  selected: ScreenBounds | null
): PointedPick['issue'] {
  if (!hit.ok && hit.code === 'permission-missing') {
    return 'accessibility'
  }
  if (crop && !crop.ok) {
    return crop.code
  }
  if (!selected && hit.ok && hit.context.redacted) {
    return 'redacted'
  }
  if (!hit.ok && !crop?.ok) {
    return 'unavailable'
  }
  return undefined
}

function resolvePickTarget(
  context: PointedContext | null,
  point: Point,
  area: ScreenBounds,
  selected: ScreenBounds | null
) {
  const target = selected ?? context?.bounds
  const cropBounds = target && intersectScreenBounds(target, area)
  const bounds = cropBounds ?? { ...point, width: 1, height: 1 }
  // An explicit region is a deliberate pixel selection. A point on a
  // secure/unclassified control must not silently attach those pixels.
  const captureBounds = selected || !context?.redacted ? cropBounds : null
  return { bounds, captureBounds }
}

function formatHoverPayload(
  result: PointAndChatInspection,
  panelBounds: ScreenBounds,
  point: Point,
  accumulatedCount: number
) {
  const context = result.ok ? result.context : null
  const bounds = context?.bounds && intersectScreenBounds(context.bounds, panelBounds)
  if (!bounds) {
    return null
  }
  const baseLabel = [context?.appName, context?.windowTitle || context?.role].filter(Boolean).join(' · ')
  const label = accumulatedCount > 0 && baseLabel ? `${baseLabel} (+${accumulatedCount})` : baseLabel
  return {
    bounds: { ...bounds, x: bounds.x - panelBounds.x, y: bounds.y - panelBounds.y },
    label,
    point: { x: point.x - panelBounds.x, y: point.y - panelBounds.y }
  }
}

function cursorMatchesHover(point: Point, displayId: number): boolean {
  const cursor = screen.getCursorScreenPoint()
  return screen.getDisplayNearestPoint(cursor).id === displayId && Math.hypot(cursor.x - point.x, cursor.y - point.y) <= 2
}

interface OrbitPickerRoute {
  summon: () => void
  togglePicker?: () => void
}

const orbitPickerRoutes = new WeakMap<PickOverlayOptions['onPick'], OrbitPickerRoute>()

/** Bind the host-owned accelerator to Orbit and reserve the picker for an explicit HUD gesture. */
export function bindOrbitPickerRoute(onPick: PickOverlayOptions['onPick'], summon: () => void) {
  const route: OrbitPickerRoute = { summon }
  orbitPickerRoutes.set(onPick, route)
  return { onPick, pick: () => route.togglePicker?.() }
}

/** Each pick owns its panels, warm native helper session, temporary keyboard hook, and in-flight work. */
export function createPointAndChatPicker({
  inspector, preloadPath, onPick, getExcludeWindowIds, platform = process.platform
}: PickOverlayOptions) {
  const isMac = platform === 'darwin'
  const wayland = platform === 'linux' && linuxOzoneBackend(process.env, process.argv) === 'wayland'
  let stop: (() => void) | null = null

  function start() {
    const life = new AbortController()
    const hover = new AbortController()
    const panels = new Map<number, { window: BrowserWindow; bounds: ScreenBounds }>()
    const shortcuts: string[] = []
    const accumulated: Array<{ pick: PointedPick; bounds: ScreenBounds }> = []
    const session: PointAndChatWarmSession | null = inspector.openSession?.() ?? null
    let finishing = false
    let capturing = false
    let queuedCaptures = 0
    let captureQueue: Promise<void> = Promise.resolve()
    // The compositor can still have a frame with these panels after destroy().
    let retiredPanelIds: number[] = []
    let hovering = false
    let pendingHover = false
    let hoverSeq = 0
    let last: Point | null = null
    let lastPanel: number | null = null
    let stopKeys: () => void = () => {}
    let poll: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined

    const inspectPoint = (point: Point, signal: AbortSignal, isHover: boolean) =>
      session ? session.inspect(point, signal, isHover) : inspector.inspect(point, signal, isHover)

    const captureBoundsRect = (bounds: ScreenBounds, target: PointAndChatCaptureTarget) => {
      const excludeWindowIds = [...retiredPanelIds, ...collectPanelWindowIds(), ...(getExcludeWindowIds?.() ?? [])]
      return (session ?? inspector).captureRect(bounds, life.signal, excludeWindowIds, target)
    }

    const triggerHaptic = () => {
      if (session) {
        session.haptic()
      } else {
        inspector.haptic()
      }
    }

    const collectPanelWindowIds = (): number[] => {
      if (!isMac) {
        return []
      }
      const ids: number[] = []
      for (const { window } of panels.values()) {
        const id = extractMacWindowId(window)
        if (id !== null) {
          ids.push(id)
        }
      }
      return ids
    }

    const broadcastPinned = () => {
      for (const { window, bounds } of panels.values()) {
        if (window.isDestroyed()) {
          continue
        }
        const items = accumulated
          .map((entry, idx) => {
            const clipped = intersectScreenBounds(entry.bounds, bounds)
            return clipped
              ? {
                  bounds: { ...clipped, x: clipped.x - bounds.x, y: clipped.y - bounds.y },
                  index: idx + 1
                }
              : null
          })
          .filter((item): item is { bounds: ScreenBounds; index: number } => item !== null)
        window.webContents.send(PINNED_EVENT, items)
      }
    }

    const removePanels = () => {
      clearInterval(poll)
      hoverSeq++
      hover.abort()
      ipcMain.removeListener(PICK_EVENT, onGesture)
      if (panels.size) {
        retiredPanelIds = collectPanelWindowIds()
      }
      for (const { window } of panels.values()) {
        if (!window.isDestroyed()) {
          window.destroy()
        }
      }
      panels.clear()
    }

    const cancel = () => {
      if (life.signal.aborted) {
        return
      }
      life.abort()
      finishing = true
      clearTimeout(deadline)
      stopKeys()
      for (const shortcut of shortcuts) {
        globalShortcut.unregister(shortcut)
      }
      removePanels()
      session?.close()
      if (stop === cancel) {
        stop = null
      }
    }

    const inspectPick = (point: Point) =>
      inspectPoint(point, life.signal, false).catch((): PointAndChatInspection => ({ ok: false, code: 'unavailable' }))

    async function captureSingle(
      point: Point,
      area: ScreenBounds,
      selected: ScreenBounds | null,
      inspection: Promise<PointAndChatInspection>
    ): Promise<{ pick: PointedPick; bounds: ScreenBounds } | null> {
      const hit = await inspection
      if (life.signal.aborted) {
        return null
      }
      const context = hit.ok ? hit.context : null
      const { bounds, captureBounds } = resolvePickTarget(context, point, area, selected)
      const windowId = hit.captureWindowId === undefined ? context?.windowId : hit.captureWindowId
      let crop: PointAndChatCapture | null = null
      if (captureBounds) {
        crop = windowId === undefined
          ? { ok: false, code: 'unavailable' }
          : await captureBoundsRect(captureBounds, { ...point, windowId })
      }
      if (life.signal.aborted) {
        return null
      }
      const issue = resolvePickIssue(hit, crop, selected)
      return {
        pick: {
          context: selected && context ? { ...context, bounds } : context,
          jpeg: crop?.ok ? crop.jpeg : null,
          issue
        },
        bounds
      }
    }

    function addMultiPick(point: Point, area: ScreenBounds, selected: ScreenBounds | null) {
      if (finishing || accumulated.length + queuedCaptures >= MAX_MULTI_PICKS) {
        return
      }
      queuedCaptures++
      capturing = true
      hoverSeq++
      triggerHaptic()
      // Bind the gesture to its window now, not after earlier crops finish.
      const inspection = inspectPick(point)
      captureQueue = captureQueue.then(async () => {
        try {
          if (life.signal.aborted) {
            return
          }
          const captured = await captureSingle(point, area, selected, inspection)
          if (captured && !life.signal.aborted) {
            accumulated.push(captured)
            broadcastPinned()
          }
        } catch {
          // Cancellation aborts native work.
        } finally {
          queuedCaptures--
          capturing = queuedCaptures > 0
        }
      })
    }

    async function confirm(point: Point, area: ScreenBounds, selected: ScreenBounds | null) {
      if (finishing) {
        return
      }
      finishing = true
      triggerHaptic()
      const inspection = inspectPick(point)
      removePanels()
      try {
        // When overlay window IDs are explicitly excluded via SCContentFilter,
        // no compositor settle sleep is needed; otherwise keep the 80ms guard.
        await captureQueue
        if (life.signal.aborted) {
          return
        }
        if (!isMac || !retiredPanelIds.length) {
          await delay(80, null, { signal: life.signal })
        }
        const captured = await captureSingle(point, area, selected, inspection)
        if (!captured || life.signal.aborted) {
          return
        }
        const all = [...accumulated, captured]
        const combined = combinePointedPicks(all.map(entry => entry.pick))
        if (combined) {
          onPick(combined, captured.bounds)
        }
      } catch {
        // Cancellation aborts the compositor settle delay as well as native work.
      } finally {
        cancel()
      }
    }

    async function confirmAccumulated() {
      if (finishing || (!accumulated.length && !queuedCaptures)) {
        return
      }
      finishing = true
      triggerHaptic()
      removePanels()
      try {
        await captureQueue
        if (life.signal.aborted) {
          return
        }
        const combined = combinePointedPicks(accumulated.map(entry => entry.pick))
        const anchor = accumulated[accumulated.length - 1]?.bounds
        if (combined && anchor) {
          onPick(combined, anchor)
        }
      } finally {
        cancel()
      }
    }

    function onKey(key: 'cancel' | 'confirm') {
      if (key === 'cancel') {
        cancel()
      } else if (accumulated.length > 0 || queuedCaptures > 0) {
        void confirmAccumulated()
      } else {
        const point = screen.getCursorScreenPoint()
        const panel = panels.get(screen.getDisplayNearestPoint(point).id)
        if (panel?.window.isVisible()) {
          void confirm(point, panel.bounds, null)
        }
      }
    }

    function onGesture(event: Electron.IpcMainEvent, gesture: unknown, from?: Point, to?: Point, multi?: unknown) {
      const panel = [...panels.values()].find(({ window }) => window.webContents === event.sender)
      if (!panel || event.senderFrame !== event.sender.mainFrame || finishing) {
        return
      }
      if (gesture === 'cancel') {
        cancel()
        return
      }
      if (gesture !== 'confirm' || !from || !to) {
        return
      }
      const { bounds } = panel
      if (wayland) {
        const { width, height } = panel.window.getContentBounds()
        if (width !== bounds.width || height !== bounds.height) {
          cancel()
          onPick({ context: null, issue: 'unavailable', jpeg: null }, bounds)
          return
        }
      }
      const toScreen = ({ x, y }: Point): Point => ({
        x: bounds.x + Math.max(0, Math.min(bounds.width - 1, x)),
        y: bounds.y + Math.max(0, Math.min(bounds.height - 1, y))
      })
      if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
        return
      }
      const startPoint = toScreen(from)
      const endPoint = toScreen(to)
      const rect = selectionRect(startPoint, endPoint)
      if (isMac && multi === true) {
        void addMultiPick(rect ? startPoint : endPoint, bounds, rect)
      } else {
        void confirm(rect ? startPoint : endPoint, bounds, rect)
      }
    }

    async function paintHover() {
      if (finishing || capturing) {
        return
      }
      if (hovering) {
        pendingHover = true
        return
      }
      const point = screen.getCursorScreenPoint()
      const id = screen.getDisplayNearestPoint(point).id
      const panel = panels.get(id)
      if (!panel?.window.isVisible() || (last?.x === point.x && last?.y === point.y)) {
        return
      }
      if (lastPanel !== null && lastPanel !== id) {
        hoverSeq++
        panels.get(lastPanel)?.window.webContents.send(HOVER_EVENT, null)
      }
      lastPanel = id
      last = point
      hovering = true
      const seq = ++hoverSeq
      try {
        const result = await inspectPoint(point, hover.signal, true)
        if (seq !== hoverSeq || finishing || capturing || panel.window.isDestroyed()) {
          return
        }
        // A reply belongs to its cursor position, not merely its display.
        if (!cursorMatchesHover(point, id)) {
          return
        }
        panel.window.webContents.send(HOVER_EVENT, formatHoverPayload(result, panel.bounds, point, accumulated.length))
        if (!result.ok && result.code === 'permission-missing') {
          clearInterval(poll)
        }
      } finally {
        hovering = false
        if (pendingHover && !finishing && !capturing) {
          pendingHover = false
          void paintHover()
        }
      }
    }

    const displays = screen.getAllDisplays()
    if (wayland && displays.length !== 1) {
      // A native Wayland client cannot put an overlay on an identified monitor.
      cancel()
      onPick({ context: null, issue: 'unavailable', jpeg: null }, screen.getPrimaryDisplay().workArea)
      return
    }
    const focusDisplay = !isMac && !wayland ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id : null
    stop = cancel
    ipcMain.on(PICK_EVENT, onGesture)
    try {
      for (const display of displays) {
        const window = new BrowserWindow({
          ...overlayWindowOptions(display.bounds, platform, !isMac),
          ...(wayland && { fullscreenable: true, fullscreen: true }),
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            devTools: false
          }
        })
        panels.set(display.id, { window, bounds: display.bounds })
        configureOverlayWindow(window, platform, 'screen-saver', true)
        if (!wayland) {
          window.setBounds(display.bounds)
        }
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', event => event.preventDefault())
        window.webContents.once('render-process-gone', cancel)
        window.once('closed', () => {
          if (!finishing) {
            cancel()
          }
        })
        window.webContents.once('did-finish-load', () => {
          if (finishing) {
            return
          }
          if (wayland || display.id === focusDisplay) {
            window.show()
          } else {
            window.showInactive()
          }
        })
        void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch(cancel)
      }
      if (isMac) {
        stopKeys = inspector.listenForKeys(onKey, registerFallbackKeys)
        poll = setInterval(() => void paintHover(), HOVER_INTERVAL_MS)
      }
      deadline = setTimeout(cancel, PICK_TIMEOUT)
    } catch {
      cancel()
    }

    function registerFallbackKeys() {
      // When Accessibility is denied, Carbon shortcuts may still be
      // available. Right-click and the original chord always cancel.
      if (finishing) {
        return
      }
      for (const [accelerator, key] of [
        ['Escape', 'cancel'],
        ['Return', 'confirm']
      ] as const) {
        if (globalShortcut.register(accelerator, () => onKey(key))) {
          shortcuts.push(accelerator)
        }
      }
    }
  }

  const togglePicker = () => {
    if (stop) {
      stop()
    } else {
      start()
    }
  }
  const route = orbitPickerRoutes.get(onPick)
  if (route) {
    route.togglePicker = togglePicker
  }
  return { cancel: () => stop?.(), toggle: route?.summon ?? togglePicker }
}
