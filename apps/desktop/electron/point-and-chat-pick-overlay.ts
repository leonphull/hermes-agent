import { setTimeout as delay } from 'node:timers/promises'

import { BrowserWindow, globalShortcut, ipcMain, type Point, screen } from 'electron'

import { intersectScreenBounds, type PointedContext, type PointedPick, type ScreenBounds } from './point-and-chat'
import type { PointAndChatCapture, PointAndChatInspection, PointAndChatInspector } from './point-and-chat-inspector'

const PICK_EVENT = 'hermes:point-and-chat:pick'
const HOVER_EVENT = 'hermes:point-and-chat:hover'
const HOVER_INTERVAL = 100
const PICK_TIMEOUT = 60_000

const page = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html { color-scheme: light dark; }
body { margin: 0; position: fixed; inset: 0; cursor: crosshair; user-select: none; }
#box { position: absolute; box-sizing: border-box; border: 2px solid #3478f6;
  background: #3478f614; border-radius: 4px; pointer-events: none; }
#label { position: absolute; box-sizing: border-box; background: Canvas; color: CanvasText;
  max-width: min(320px, 90vw); padding: 5px 9px; border-radius: 6px; border: 1px solid GrayText;
  font: menu; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; pointer-events: none; }
</style><div id="box" hidden></div><div id="label" hidden></div>`

export function selectionRect(start: Point, end: Point): ScreenBounds | null {
  const width = Math.abs(start.x - end.x)
  const height = Math.abs(start.y - end.y)

  return width >= 4 && height >= 4 ? { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height } : null
}

interface PickOverlayOptions {
  inspector: Pick<PointAndChatInspector, 'inspect' | 'captureRect' | 'listenForKeys' | 'haptic'>
  preloadPath: string
  onPick: (pick: PointedPick, bounds: ScreenBounds) => void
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

/** Each pick owns its panels, temporary keyboard hook and in-flight native work. */
export function createPointAndChatPicker({ inspector, preloadPath, onPick }: PickOverlayOptions) {
  let stop: (() => void) | null = null

  function start() {
    const life = new AbortController()
    const hover = new AbortController()
    const panels = new Map<number, { window: BrowserWindow; bounds: ScreenBounds }>()
    const shortcuts: string[] = []
    let finishing = false
    let hovering = false
    let last: Point | null = null
    let lastPanel: number | null = null
    let stopKeys: () => void = () => {}
    let poll: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined

    const removePanels = () => {
      clearInterval(poll)
      hover.abort()
      ipcMain.removeListener(PICK_EVENT, onGesture)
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
      if (stop === cancel) {
        stop = null
      }
    }

    async function confirm(point: Point, area: ScreenBounds, selected: ScreenBounds | null) {
      if (finishing) {
        return
      }
      finishing = true
      removePanels()
      try {
        // macOS composites the panel's removal asynchronously. Do not sample
        // the picker itself, even when the AX probe fails immediately.
        const [hit] = await Promise.all([
          inspector.inspect(point, life.signal),
          delay(80, null, { signal: life.signal })
        ])
        if (life.signal.aborted) {
          return
        }
        const context = hit.ok ? hit.context : null
        const { bounds, captureBounds } = resolvePickTarget(context, point, area, selected)
        const crop = captureBounds ? await inspector.captureRect(captureBounds, life.signal) : null
        if (life.signal.aborted) {
          return
        }
        const issue = resolvePickIssue(hit, crop, selected)
        inspector.haptic()
        onPick(
          { context: selected && context ? { ...context, bounds } : context, jpeg: crop?.ok ? crop.jpeg : null, issue },
          bounds
        )
      } catch {
        // Cancellation aborts the compositor settle delay as well as native work.
      } finally {
        cancel()
      }
    }

    function onKey(key: 'cancel' | 'confirm') {
      if (key === 'cancel') {
        cancel()
      } else {
        const point = screen.getCursorScreenPoint()
        const panel = panels.get(screen.getDisplayNearestPoint(point).id)
        if (panel?.window.isVisible()) {
          void confirm(point, panel.bounds, null)
        }
      }
    }

    function onGesture(event: Electron.IpcMainEvent, gesture: unknown, from?: Point, to?: Point) {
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
      const toScreen = ({ x, y }: Point): Point => ({
        x: bounds.x + Math.max(0, Math.min(bounds.width - 1, x)),
        y: bounds.y + Math.max(0, Math.min(bounds.height - 1, y))
      })
      if (![from.x, from.y, to.x, to.y].every(Number.isFinite)) {
        return
      }
      const start = toScreen(from)
      const end = toScreen(to)
      const rect = selectionRect(start, end)
      void confirm(rect ? start : end, bounds, rect)
    }

    async function paintHover() {
      if (hovering || finishing) {
        return
      }
      const point = screen.getCursorScreenPoint()
      const id = screen.getDisplayNearestPoint(point).id
      const panel = panels.get(id)
      if (!panel?.window.isVisible() || (last?.x === point.x && last?.y === point.y)) {
        return
      }
      if (lastPanel !== null && lastPanel !== id) {
        panels.get(lastPanel)?.window.webContents.send(HOVER_EVENT, null)
      }
      lastPanel = id
      last = point
      hovering = true
      try {
        const result = await inspector.inspect(point, hover.signal, true)
        if (finishing || panel.window.isDestroyed()) {
          return
        }
        // Do not paint an old hit if the user moved to a different display.
        if (screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id !== id) {
          return
        }
        const context = result.ok ? result.context : null
        const bounds = context?.bounds && intersectScreenBounds(context.bounds, panel.bounds)
        panel.window.webContents.send(
          HOVER_EVENT,
          bounds && {
            bounds: { ...bounds, x: bounds.x - panel.bounds.x, y: bounds.y - panel.bounds.y },
            label: [context?.appName, context?.windowTitle || context?.role].filter(Boolean).join(' · '),
            point: { x: point.x - panel.bounds.x, y: point.y - panel.bounds.y }
          }
        )
        if (!result.ok && result.code === 'permission-missing') {
          clearInterval(poll)
        }
      } finally {
        hovering = false
      }
    }

    stop = cancel
    ipcMain.on(PICK_EVENT, onGesture)
    try {
      for (const display of screen.getAllDisplays()) {
        const window = new BrowserWindow({
          ...display.bounds,
          enableLargerThanScreen: true,
          focusable: false,
          frame: false,
          fullscreenable: false,
          hasShadow: false,
          hiddenInMissionControl: true,
          movable: false,
          resizable: false,
          show: false,
          skipTaskbar: true,
          transparent: true,
          type: 'panel',
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            devTools: false
          }
        })
        panels.set(display.id, { window, bounds: display.bounds })
        window.setFocusable(false)
        window.setAlwaysOnTop(true, 'screen-saver')
        window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
        window.setBounds(display.bounds)
        window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        window.webContents.on('will-navigate', event => event.preventDefault())
        window.webContents.once('render-process-gone', cancel)
        window.once('closed', () => {
          if (!finishing) {
            cancel()
          }
        })
        window.webContents.once('did-finish-load', () => {
          if (!finishing) {
            window.showInactive()
          }
        })
        void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch(cancel)
      }
      stopKeys = inspector.listenForKeys(onKey, () => {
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
      })
      deadline = setTimeout(cancel, PICK_TIMEOUT)
      poll = setInterval(() => void paintHover(), HOVER_INTERVAL)
    } catch {
      cancel()
    }
  }

  return {
    cancel: () => stop?.(),
    toggle: () => {
      if (stop) {
        stop()
      } else {
        start()
      }
    }
  }
}
