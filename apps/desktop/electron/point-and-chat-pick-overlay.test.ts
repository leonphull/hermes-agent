import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    options: Electron.BrowserWindowConstructorOptions
    webContents: { mainFrame: object; send: ReturnType<typeof vi.fn> }
    isDestroyed: () => boolean
    show: ReturnType<typeof vi.fn>
  }>,
  cursor: { x: 100, y: 100 },
  gesture: undefined as
    | ((event: unknown, gesture: string, from: object, to: object, multi: boolean) => void)
    | undefined
}))

vi.mock('electron', () => ({
  BrowserWindow: class {
    destroyed = false
    webContents = {
      mainFrame: {},
      send: vi.fn(),
      setWindowOpenHandler() {},
      on() {},
      once: (event: string, callback: () => void) => {
        if (event === 'did-finish-load') {
          callback()
        }
      }
    }
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      state.windows.push(this)
    }
    isDestroyed() {
      return this.destroyed
    }
    isVisible() {
      return !this.destroyed
    }
    destroy() {
      this.destroyed = true
    }
    getMediaSourceId() {
      return 'window:1000:0'
    }
    setFocusable() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    showInactive() {}
    show = vi.fn()
    getContentBounds() { return { x: 0, y: 0, width: 1000, height: 800 } }
    once() {}
    loadURL() {
      return Promise.resolve()
    }
  },
  globalShortcut: { register: () => true, unregister: () => {} },
  ipcMain: {
    on: (_channel: string, callback: typeof state.gesture) => {
      state.gesture = callback
    },
    removeListener: () => {
      state.gesture = undefined
    }
  },
  screen: {
    getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 } }],
    getCursorScreenPoint: () => state.cursor,
    getDisplayNearestPoint: () => ({ id: 1 })
  }
}))

import type { PointedPick } from './point-and-chat'
import type { PointAndChatInspection, PointAndChatInspector } from './point-and-chat-inspector'
import {
  bindOrbitPickerRoute,
  createPointAndChatPicker,
  extractMacWindowId,
  HOVER_INTERVAL_MS,
  selectionRect
} from './point-and-chat-pick-overlay'

function setupPicker(
  inspect: (point: { x: number; y: number }) => Promise<PointAndChatInspection>,
  getExcludeWindowIds?: () => number[],
  captureRect: PointAndChatInspector['captureRect'] = async () => ({ ok: true, jpeg: 'data:image/jpeg;base64,AA==' }),
  platform: NodeJS.Platform = 'darwin'
) {
  let key: (value: 'cancel' | 'confirm') => void = () => {}
  const onPick = vi.fn()
  const capture = vi.fn(captureRect)
  const picker = createPointAndChatPicker({
    platform,
    preloadPath: '/picker.js',
    onPick,
    getExcludeWindowIds,
    inspector: {
      inspect,
      captureRect: capture,
      haptic: vi.fn(),
      listenForKeys: callback => {
        key = callback
        return () => {}
      }
    }
  })
  picker.toggle()
  const gesture = (x: number, multi = true) => {
    const sender = state.windows[0].webContents
    state.gesture?.({ sender, senderFrame: sender.mainFrame }, 'confirm', { x, y: 100 }, { x, y: 100 }, multi)
  }
  return { picker, onPick, gesture, captureRect: capture, confirm: () => key('confirm') }
}

const hit = (x: number): PointAndChatInspection => ({
  ok: true,
  context: {
    appName: 'TextEdit',
    bundleId: 'com.apple.TextEdit',
    pid: 42,
    windowId: 7,
    windowTitle: 'Draft',
    role: 'AXTextArea',
    subrole: '',
    text: String(x),
    redacted: false,
    bounds: { x, y: 100, width: 80, height: 40 }
  }
})

async function flush() {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve()
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  state.windows = []
  state.cursor = { x: 100, y: 100 }
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('picker asynchronous ordering', () => {
  it.each(['Return', 'plain click'])('drains three rapid Cmd picks before finalizing with %s', async finalizer => {
    const releases: Array<() => void> = []
    const inspect = vi.fn(
      (point: { x: number; y: number }) =>
        new Promise<PointAndChatInspection>(resolve => releases.push(() => resolve(hit(point.x))))
    )
    const { picker, gesture, confirm, onPick } = setupPicker(inspect)
    try {
      gesture(100)
      await flush()
      gesture(200)
      gesture(300)
      if (finalizer === 'Return') {
        confirm()
      } else {
        gesture(400, false)
      }
      expect(onPick).not.toHaveBeenCalled()
      expect(releases).toHaveLength(finalizer === 'Return' ? 3 : 4)
      for (const release of releases.slice(1).reverse()) {
        release()
      }
      await flush()
      expect(onPick).not.toHaveBeenCalled()
      releases[0]()
      await flush()
      expect(onPick).toHaveBeenCalledTimes(1)
      const delivered = onPick.mock.calls[0][0] as PointedPick
      expect([delivered, ...(delivered.extraPicks ?? [])].map(pick => pick.context?.text)).toEqual(
        finalizer === 'Return' ? ['100', '200', '300'] : ['100', '200', '300', '400']
      )
    } finally {
      picker.cancel()
    }
  })

  it('does not attach a replacement window to a queued pick when the window changes before capture', async () => {
    let frontWindowId = 7
    let releaseFirst = () => {}
    const inspect = vi.fn(async ({ x }: { x: number }) => {
      const result = hit(x)
      if (result.ok) {
        result.context.windowId = frontWindowId
      }
      if (x === 100) {
        await new Promise<void>(resolve => { releaseFirst = resolve })
      }
      return result
    })
    const capture: PointAndChatInspector['captureRect'] = async (bounds, _signal, _excluded, target) =>
      target && target.windowId !== frontWindowId
        ? { ok: false, code: 'unavailable' }
        : { ok: true, jpeg: `window-${frontWindowId}-x-${bounds.x}` }
    const { picker, gesture, confirm, onPick } = setupPicker(inspect, undefined, capture)
    try {
      gesture(100)
      await flush()
      gesture(200)
      await flush()
      frontWindowId = 88
      confirm()
      releaseFirst()
      await flush()
      expect(onPick).toHaveBeenCalledTimes(1)
      expect(onPick.mock.calls[0][0]).toMatchObject({
        context: { windowId: 7 }, jpeg: null, issue: 'unavailable',
        extraPicks: [{ context: { windowId: 7 }, jpeg: null, issue: 'unavailable' }]
      })
    } finally {
      picker.cancel()
    }
  })

  it.each([true, false])('excludes overlays created after a gesture (multi=%s)', async multi => {
    let release = () => {}
    let overlayIds = [2001, 2002]
    const { picker, gesture, confirm, captureRect } = setupPicker(async ({ x }) => {
      await new Promise<void>(resolve => { release = resolve })
      return hit(x)
    }, () => overlayIds)
    try {
      gesture(100, multi)
      await flush()
      overlayIds = [2001, 2003, 2004]
      if (multi) {
        confirm()
      }
      release()
      await flush()
      expect(captureRect).toHaveBeenCalledTimes(1)
      expect(captureRect.mock.calls[0][2]).toEqual([1000, 2001, 2003, 2004])
    } finally {
      picker.cancel()
    }
  })

  it('discards a late hover at x=100 after the cursor moves to x=220 on the same display', async () => {
    let release: (result: PointAndChatInspection) => void = () => {}
    const inspect = vi.fn(
      () =>
        new Promise<PointAndChatInspection>(resolve => {
          release = resolve
        })
    )
    const { picker } = setupPicker(inspect)
    try {
      await vi.advanceTimersByTimeAsync(HOVER_INTERVAL_MS)
      expect(inspect).toHaveBeenCalledTimes(1)
      state.cursor = { x: 220, y: 100 }
      await vi.advanceTimersByTimeAsync(HOVER_INTERVAL_MS)
      release(hit(100))
      await flush()
      expect(state.windows[0].webContents.send).not.toHaveBeenCalledWith(
        'hermes:point-and-chat:hover',
        expect.objectContaining({ point: { x: 100, y: 100 } })
      )
      expect(inspect).toHaveBeenCalledTimes(2)
      release(hit(220))
      await flush()
      expect(state.windows[0].webContents.send).toHaveBeenCalledWith(
        'hermes:point-and-chat:hover',
        expect.objectContaining({ point: { x: 220, y: 100 } })
      )
    } finally {
      picker.cancel()
    }
  })
})

describe('point-and-chat-pick-overlay helpers', () => {
  it('uses a sub-35ms hover interval (33ms) for Grok-speed responsiveness', () => {
    expect(HOVER_INTERVAL_MS).toBeLessThanOrEqual(35)
    expect(HOVER_INTERVAL_MS).toBe(33)
  })

  it('extracts valid macOS CGWindowIDs from Electron mediaSourceId strings', () => {
    expect(
      extractMacWindowId({
        isDestroyed: () => false,
        getMediaSourceId: () => 'window:12345:0'
      })
    ).toBe(12345)
    expect(
      extractMacWindowId({
        isDestroyed: () => true,
        getMediaSourceId: () => 'window:12345:0'
      })
    ).toBeNull()
    expect(
      extractMacWindowId({
        isDestroyed: () => false,
        getMediaSourceId: () => 'screen:0:0'
      })
    ).toBeNull()
    expect(
      extractMacWindowId({
        isDestroyed: () => false,
        getMediaSourceId: () => 'window:0:0'
      })
    ).toBeNull()
  })

  it('computes selection rects only for drags >= 4x4', () => {
    expect(selectionRect({ x: 10, y: 10 }, { x: 12, y: 12 })).toBeNull()
    expect(selectionRect({ x: 50, y: 60 }, { x: 10, y: 20 })).toEqual({ x: 10, y: 20, width: 40, height: 40 })
  })
})


it.each([
  ['win32', ''],
  ['linux', 'x11'],
  ['linux', 'wayland']
] as const)('picks a screen region and cancels from the renderer on %s %s', async (platform, session) => {
  vi.stubEnv('XDG_SESSION_TYPE', session)
  const inspect = vi.fn(async (point: Electron.Point): Promise<PointAndChatInspection> => {
    const result = hit(point.x)
    if (!result.ok) {
      throw new Error('test fixture must be a hit')
    }
    return { ...result, captureWindowId: null }
  })
  vi.useRealTimers()
  const { picker, onPick, captureRect } = setupPicker(inspect, undefined, undefined, platform)
  const [panel] = state.windows
  const sender = panel.webContents
  const event = { sender, senderFrame: sender.mainFrame }
  expect(panel.options).toMatchObject({ focusable: true, frame: false, transparent: true })
  expect(panel.options.type).toBeUndefined()
  expect(panel.options.fullscreen).toBe(session === 'wayland' ? true : undefined)
  expect(panel.show).toHaveBeenCalledOnce()
  state.gesture?.(event, 'cancel', {}, {}, false)
  expect(panel.isDestroyed()).toBe(true)
  expect(captureRect).not.toHaveBeenCalled()
  expect(onPick).not.toHaveBeenCalled()

  picker.toggle()
  const next = state.windows[1]
  const secondEvent = { sender: next.webContents, senderFrame: next.webContents.mainFrame }
  state.gesture?.(secondEvent, 'confirm', { x: 48, y: 64 }, { x: 98, y: 100 }, false)
  expect(next.isDestroyed()).toBe(true)
  await vi.waitFor(() => expect(onPick).toHaveBeenCalledOnce())
  const bounds = { x: 48, y: 64, width: 50, height: 36 }
  expect(captureRect).toHaveBeenCalledExactlyOnceWith(bounds, expect.any(AbortSignal), expect.any(Array), { x: 48, y: 64, windowId: null })
  expect(onPick).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ context: expect.objectContaining({ bounds }), jpeg: 'data:image/jpeg;base64,AA==' }), bounds)
})

it('routes the configured chord straight to Orbit and allocates picker windows only on request', () => {
  const summon = vi.fn()
  const route = bindOrbitPickerRoute(vi.fn(), summon)
  const picker = createPointAndChatPicker({
    preloadPath: '/picker.js',
    platform: 'win32',
    onPick: route.onPick,
    inspector: { inspect: vi.fn(), captureRect: vi.fn(), haptic: vi.fn(), listenForKeys: vi.fn() }
  })
  const windowsBefore = state.windows.length
  picker.toggle()
  expect(summon).toHaveBeenCalledOnce()
  expect(state.windows).toHaveLength(windowsBefore)
  route.pick()
  expect(state.windows).toHaveLength(windowsBefore + 1)
  picker.cancel()
})
