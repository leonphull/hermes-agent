import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeWindow {
  bounds: { x: number; y: number; width: number; height: number }
  destroyed: boolean
  visible: boolean
  ignoreMouse: boolean
  focusable: boolean
  alwaysOnTop: unknown[]
  mediaSourceId: string
  sent: Array<{ channel: string; payload: unknown }>
  didFinishLoad?: () => void
  webContents: {
    mainFrame: object
    send: (channel: string, payload: unknown) => void
    setWindowOpenHandler: (fn: () => { action: string }) => void
    on: (event: string, fn: (...args: unknown[]) => void) => void
    once: (event: string, fn: () => void) => void
  }
  setIgnoreMouseEvents: (ignore: boolean) => void
  setFocusable: (focusable: boolean) => void
  setAlwaysOnTop: (...args: unknown[]) => void
  setVisibleOnAllWorkspaces: (...args: unknown[]) => void
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void
  showInactive: () => void
  hide: () => void
  once: (event: string, fn: () => void) => void
  loadURL: (url: string) => Promise<void>
  isDestroyed: () => boolean
  destroy: () => void
  getMediaSourceId: () => string
}

const state = vi.hoisted(() => ({
  displays: [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
    { id: 2, bounds: { x: -1280, y: 0, width: 1280, height: 800 } }
  ],
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  nextWindowId: 500
}))

vi.mock('electron', () => {
  class BrowserWindow {
    bounds: FakeWindow['bounds']
    destroyed = false
    visible = false
    ignoreMouse = false
    focusable = true
    alwaysOnTop: unknown[] = []
    mediaSourceId: string
    sent: FakeWindow['sent'] = []
    didFinishLoad?: () => void
    webContents: FakeWindow['webContents']

    constructor(opts: { x: number; y: number; width: number; height: number; focusable?: boolean }) {
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height }
      this.focusable = opts.focusable ?? true
      this.mediaSourceId = `window:${state.nextWindowId++}:0`
      const mainFrame = {}
      this.webContents = {
        mainFrame,
        send: (channel, payload) => {
          this.sent.push({ channel, payload })
        },
        setWindowOpenHandler: () => {},
        on: () => {},
        once: (event, fn) => {
          if (event === 'did-finish-load') {
            this.didFinishLoad = fn
          }
        }
      }
      state.windows.push(this)
    }

    static fromWebContents(sender: unknown) {
      return state.windows.find(w => w.webContents === sender) ?? null
    }

    setIgnoreMouseEvents(ignore: boolean) {
      this.ignoreMouse = ignore
    }
    setFocusable(focusable: boolean) {
      this.focusable = focusable
    }
    setAlwaysOnTop(...args: unknown[]) {
      this.alwaysOnTop = args
    }
    setVisibleOnAllWorkspaces() {}
    setBounds(bounds: FakeWindow['bounds']) {
      this.bounds = bounds
    }
    showInactive() {
      this.visible = true
    }
    hide() {
      this.visible = false
    }
    once() {}
    loadURL() {
      this.didFinishLoad?.()
      return Promise.resolve()
    }
    isDestroyed() {
      return this.destroyed
    }
    destroy() {
      this.destroyed = true
      this.visible = false
    }
    getMediaSourceId() {
      return this.mediaSourceId
    }
  }

  return {
    BrowserWindow,
    app: { getPath: () => '/unused', getAppPath: () => '/unused' },
    globalShortcut: { register: () => true, unregister: () => {} },
    shell: {},
    ipcMain: {
      on: () => {},
      handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        state.handlers.set(channel, fn)
      }
    },
    screen: {
      getAllDisplays: () => state.displays,
      getPrimaryDisplay: () => state.displays[0]
    }
  }
})

import {
  ANNOTATION_CLEAR_CHANNEL,
  ANNOTATION_SHOW_CHANNEL,
  createAnnotationOverlay,
  DEFAULT_ANNOTATION_TTL_MS,
  MAX_ANNOTATION_TTL_MS,
  MIN_ANNOTATION_TTL_MS,
  projectAnnotationsForDisplay,
  sanitizeAnnotationPayload
} from './point-and-chat-annotation-overlay'
import { createPointAndChatHost } from './point-and-chat-host'

describe('Annotation overlay sanitization & projection', () => {
  it('validates circles, rings, arrows, rects, captions, and validates ttlMs', () => {
    const valid = sanitizeAnnotationPayload({
      items: [
        { type: 'ring', x: 200, y: 150, radius: 24, color: '#f2b705', label: 'Click\nhere' },
        { type: 'arrow', fromX: 100, fromY: 100, toX: 200, toY: 150, color: '#53c3d8' },
        { type: 'rect', x: 50, y: 60, width: 120, height: 40 }
      ],
      caption: '  Moving\tto button  ',
      ttlMs: MAX_ANNOTATION_TTL_MS
    })
    expect(valid).toEqual({
      items: [
        { type: 'ring', x: 200, y: 150, radius: 24, color: '#f2b705', label: 'Click here' },
        { type: 'arrow', fromX: 100, fromY: 100, toX: 200, toY: 150, color: '#53c3d8', label: '' },
        { type: 'rect', x: 50, y: 60, width: 120, height: 40, color: '#53c3d8', label: '' }
      ],
      caption: 'Moving to button',
      captionPoint: null,
      ttlMs: MAX_ANNOTATION_TTL_MS
    })

    expect(sanitizeAnnotationPayload({ caption: 'Click here' })?.ttlMs).toBe(DEFAULT_ANNOTATION_TTL_MS)
    expect(sanitizeAnnotationPayload({ caption: 'Fast', ttlMs: MIN_ANNOTATION_TTL_MS })?.ttlMs).toBe(
      MIN_ANNOTATION_TTL_MS
    )
  })

  it('rejects empty, malformed, or degenerate payloads', () => {
    expect(sanitizeAnnotationPayload(null)).toBeNull()
    expect(sanitizeAnnotationPayload({})).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'ring', x: Number.NaN, y: 10 }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'arrow', fromX: 10, fromY: 10, toX: 11, toY: 11 }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'rect', x: 0, y: 0, width: -10, height: 20 }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'script', x: 0, y: 0 }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ caption: 'Hi', captionPoint: { x: Infinity, y: 0 } })).toBeNull()
    expect(sanitizeAnnotationPayload({ caption: 'Hi', captionPoint: { x: 20, y: 30, href: 'ignored' } })).toBeNull()
    expect(sanitizeAnnotationPayload({ caption: 'Hi', captionPoint: { x: 20, y: 30 } })?.captionPoint).toEqual({ x: 20, y: 30 })
  })

  it.each([
    { items: Array.from({ length: 25 }, () => ({ type: 'ring', x: 1, y: 1 })) },
    { caption: 42, items: [{ type: 'ring', x: 1, y: 1 }] },
    { caption: 'Hi', ttlMs: 10 },
    { caption: 'Hi', ttlMs: 30001 },
    { caption: 'Hi', ttlMs: '4000' },
    { caption: 'Hi', ttlMs: 4000.5 },
    { items: [{ type: '__proto__', x: 1, y: 1 }] },
    { caption: 'Hi', duration: -1 },
    ...[{ color: 'red' }, { color: null }, { label: 42 }, { radius: '18' }, { strokeWidth: -1 }].map(extra => ({
      items: [{ type: 'ring', x: 1, y: 1, ...extra }]
    }))
  ])('rejects oversized or malformed optional fields: %j', payload => {
    expect(sanitizeAnnotationPayload(payload)).toBeNull()
  })

  it('projects global coordinates to each display and handles negative-origin displays', () => {
    const payload = sanitizeAnnotationPayload({
      items: [{ type: 'circle', x: -600, y: 200, radius: 20, label: 'Left display' }],
      caption: 'Click here'
    })!
    const primary = projectAnnotationsForDisplay(payload, { x: 0, y: 0, width: 1440, height: 900 }, true)
    const secondary = projectAnnotationsForDisplay(payload, { x: -1280, y: 0, width: 1280, height: 800 }, false)

    expect(primary).toEqual({ items: [], caption: 'Click here', captionPoint: null })
    expect(secondary).toEqual({
      items: [{ type: 'circle', x: 680, y: 200, radius: 20, color: '#53c3d8', label: 'Left display' }],
      caption: 'Click here',
      captionPoint: { x: 680, y: 220 }
    })
  })
})

describe('createAnnotationOverlay IPC and lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    state.windows = []
    state.handlers.clear()
    state.nextWindowId = 500
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fails closed without an explicit allowlist, including existing app windows', () => {
    const overlay = createAnnotationOverlay({ preloadPath: '/annotation.js' })
    overlay.show({ caption: 'Existing panel' })
    overlay.registerIpc()
    const unrelated = new BrowserWindow({ x: 0, y: 0, width: 10, height: 10 })
    const sender = unrelated.webContents
    const event = { sender, senderFrame: sender.mainFrame }
    for (const channel of [ANNOTATION_SHOW_CHANNEL, ANNOTATION_CLEAR_CHANNEL]) {
      expect(state.handlers.get(channel)!(event, { caption: 'Denied' })).toEqual({ ok: false, error: 'unauthorized' })
    }
    overlay.dispose()
  })

  it('production host authorizes only the live main/HUD top frames', () => {
    const main = new BrowserWindow({ x: 0, y: 0, width: 10, height: 10 })
    const hud = new BrowserWindow({ x: 0, y: 0, width: 10, height: 10 })
    const other = new BrowserWindow({ x: 0, y: 0, width: 10, height: 10 })
    const host = createPointAndChatHost({
      appRoot: '/unused',
      isMac: true,
      dismissQuickEntry: () => {},
      getMainWindow: () => main,
      getHudWindow: () => hud,
      getQuickEntryWindow: () => other,
      getQuickEntryPresentation: () => null,
      openPointedHud: () => {},
      log: () => {}
    })
    host.registerIpc()
    const show = state.handlers.get(ANNOTATION_SHOW_CHANNEL)!
    const clear = state.handlers.get(ANNOTATION_CLEAR_CHANNEL)!
    for (const win of [main, hud]) {
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
      expect(show(event, { caption: 'Allowed' })).toEqual({ ok: true })
      expect(clear(event)).toEqual({ ok: true })
    }
    for (const event of [
      { sender: other.webContents, senderFrame: other.webContents.mainFrame },
      { sender: main.webContents, senderFrame: {} }
    ]) {
      expect(show(event, { caption: 'Denied' })).toEqual({ ok: false, error: 'unauthorized' })
      expect(clear(event)).toEqual({ ok: false, error: 'unauthorized' })
    }
    main.destroy()
    expect(show({ sender: main.webContents, senderFrame: main.webContents.mainFrame }, { caption: 'Closed' })).toEqual({
      ok: false,
      error: 'unauthorized'
    })
    host.dispose()
  })

  it('creates click-through non-activating panels, validates senders/schemas, and auto-clears on ttl', () => {
    const mainFrame = {}
    const trustedSender = { mainFrame }
    const overlay = createAnnotationOverlay({
      preloadPath: '/tmp/annotation-preload.js',
      isAllowedSender: event => event.sender === (trustedSender as unknown)
    })
    overlay.registerIpc()

    const showHandler = state.handlers.get(ANNOTATION_SHOW_CHANNEL)!
    const clearHandler = state.handlers.get(ANNOTATION_CLEAR_CHANNEL)!

    // Unauthorized sender or subframe is rejected.
    expect(showHandler({ sender: { mainFrame: {} }, senderFrame: {} }, { caption: 'Sneaky' })).toEqual({
      ok: false,
      error: 'unauthorized'
    })
    expect(showHandler({ sender: trustedSender, senderFrame: {} }, { caption: 'Subframe' })).toEqual({
      ok: false,
      error: 'unauthorized'
    })

    // Invalid schema is rejected.
    expect(showHandler({ sender: trustedSender, senderFrame: mainFrame }, { items: [] })).toEqual({
      ok: false,
      error: 'invalid'
    })

    // Valid show creates one click-through, non-activating panel per display.
    expect(
      showHandler(
        { sender: trustedSender, senderFrame: mainFrame },
        {
          items: [{ type: 'ring', x: 300, y: 200, radius: 18 }],
          caption: 'Moving to…',
          ttlMs: 1200
        }
      )
    ).toEqual({ ok: true })

    expect(state.windows).toHaveLength(2)
    for (const win of state.windows) {
      expect(win.ignoreMouse).toBe(true)
      expect(win.focusable).toBe(false)
      expect(win.alwaysOnTop).toEqual([true, 'screen-saver'])
    }
    expect(overlay.getWindowIds()).toEqual([500, 501])
    expect(state.windows[0].visible).toBe(true)
    expect(state.windows[1].visible).toBe(false)

    // Auto-clears after ttlMs.
    vi.advanceTimersByTime(1200)
    expect(state.windows.every(w => w.destroyed)).toBe(true)
    expect(overlay.getWindowIds()).toEqual([])

    // Explicit clear destroys panels immediately.
    showHandler({ sender: trustedSender, senderFrame: mainFrame }, { caption: 'Click here', ttlMs: 5000 })
    expect(overlay.getWindowIds()).toHaveLength(2)
    expect(clearHandler({ sender: trustedSender, senderFrame: mainFrame })).toEqual({ ok: true })
    expect(overlay.getWindowIds()).toEqual([])
  })
})

describe('cursor annotation item', () => {
  it('sanitizes animated cursor glide and clicking ripple with display projection', () => {
    const clean = sanitizeAnnotationPayload({
      items: [{ type: 'cursor', x: 1620, y: 340, fromX: 1500, fromY: 280, clicking: true, label: 'Click' }],
      caption: 'Moving'
    })
    expect(clean).not.toBeNull()
    expect(clean?.items[0]).toEqual({
      type: 'cursor',
      x: 1620,
      y: 340,
      fromX: 1500,
      fromY: 280,
      clicking: true,
      color: '#53c3d8',
      label: 'Click'
    })
    const projected = projectAnnotationsForDisplay(clean!, { x: 1440, y: 0, width: 1280, height: 800 }, false)
    expect(projected?.items[0]).toEqual({
      type: 'cursor',
      x: 180,
      y: 340,
      fromX: 60,
      fromY: 280,
      clicking: true,
      color: '#53c3d8',
      label: 'Click'
    })
    expect(projected?.captionPoint).toEqual({ x: 198, y: 364 })
  })

  it('rejects partial fromX/fromY, non-boolean clicking, and unknown cursor fields', () => {
    expect(sanitizeAnnotationPayload({ items: [{ type: 'cursor', x: 10, y: 20, fromX: 5 }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'cursor', x: 10, y: 20, clicking: 'yes' }] })).toBeNull()
    expect(sanitizeAnnotationPayload({ items: [{ type: 'cursor', x: 10, y: 20, extra: 1 }] })).toBeNull()
  })
})
