import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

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
    powerMonitor: { on: () => {}, removeListener: () => {} },
    systemPreferences: { getMediaAccessStatus: (kind: string) => (kind === 'screen' ? 'granted' : 'not-determined') },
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
import { PointAndChatInspector } from './point-and-chat-inspector'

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
    }, '/unused')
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

  it('reads real permission adapter verdicts only for trusted renderer frames without requesting access', async () => {
    const main = new BrowserWindow({ x: 0, y: 0, width: 10, height: 10 })
    const host = createPointAndChatHost(
      {
        appRoot: '/unused',
        isMac: true,
        dismissQuickEntry: () => {},
        getMainWindow: () => main,
        getQuickEntryWindow: () => null,
        getQuickEntryPresentation: () => null,
        openPointedHud: () => {},
        log: () => {}
      },
      '/unused'
    )
    const check = vi.spyOn(PointAndChatInspector.prototype, 'check').mockResolvedValue(false)
    const request = vi.spyOn(PointAndChatInspector.prototype, 'requestPermission')
    try {
      host.registerIpc()
      const status = state.handlers.get('hermes:point-and-chat:permissions:get')!
      const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame }
      await expect(status({ ...event, senderFrame: {} })).resolves.toEqual({
        accessibility: 'unknown',
        microphone: 'unknown',
        screen: 'unknown'
      })
      expect(check).not.toHaveBeenCalled()
      await expect(status(event)).resolves.toEqual({
        accessibility: 'denied',
        microphone: 'not-determined',
        screen: 'granted'
      })
      check.mockResolvedValue(null)
      await expect(status(event)).resolves.toMatchObject({ accessibility: 'unknown' })
      expect(request).not.toHaveBeenCalled()
    } finally {
      request.mockRestore()
      check.mockRestore()
      host.dispose()
    }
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
      transitionMs: 260,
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
      transitionMs: 260,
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

describe('annotation cards', () => {
  const card = { type: 'card', title: '<em>Title</em>', body: 'A\n B', x: -0.5, y: 799 }
  it('rejects a card outside all connected displays before showing a window', () => {
    const overlay = createAnnotationOverlay({ preloadPath: '/annotation.js' })
    expect(overlay.show({ items: [{ ...card, y: -300 }] })).toEqual({ ok: false, error: 'invalid' })
    expect(overlay.getWindowIds()).toEqual([])
  })

  it('projects only to the anchor display, including fractional edge points', () => {
    const payload = sanitizeAnnotationPayload({ items: [card] })!
    expect(projectAnnotationsForDisplay(payload, state.displays[0].bounds, true)).toBeNull()
    expect(projectAnnotationsForDisplay(payload, state.displays[1].bounds, false)?.items).toEqual([
      expect.objectContaining({ ...card, x: 1279.5, body: 'A B' })
    ])
  })

  it('rejects malformed or executable fields and bounds both strings', () => {
    for (const patch of [{ type: 'html' }, { x: Infinity }, { y: '9' }, { color: 'url(x)' }, { html: 'x' },
      { title: ' ' }, { body: 42 }]) {
      expect(sanitizeAnnotationPayload({ items: [{ ...card, ...patch }] })).toBeNull()
    }
    const item = { ...card, title: 'a'.repeat(500), body: 'b'.repeat(500) }
    expect(sanitizeAnnotationPayload({ items: [item] })?.items[0]).toMatchObject({
      title: 'a'.repeat(80), body: 'b'.repeat(360)
    })
  })
})


describe('annotation checklist and styled text contracts', () => {
  const card = { type: 'card', x: -40, y: 80, title: 'Steps', body: 'Progress' }

  it('accepts at most twelve strict plain-text checklist rows', () => {
    const checklist = Array.from({ length: 12 }, (_, i) => ({ text: `<b>Step ${i}</b>`, checked: i === 0 }))
    const clean = sanitizeAnnotationPayload({ items: [{ ...card, checklist }] })!
    expect(clean.items[0]).toMatchObject({ checklist })
    expect(projectAnnotationsForDisplay(clean, state.displays[1].bounds, false)?.items[0])
      .toMatchObject({ x: 1240, checklist })
    for (const invalid of [null, {}, [...checklist, checklist[0]], [{ text: 'a', checked: 1 }],
      [{ text: 'a', checked: 'false' }], [{ text: 'a' }], [{ checked: false }],
      [{ text: ' ', checked: false }], [{ text: 42, checked: false }],
      [{ text: 'x'.repeat(161), checked: false }], [{ text: 'a', checked: false, html: 'x' }]]) {
      expect(sanitizeAnnotationPayload({ items: [{ ...card, checklist: invalid }] })).toBeNull()
    }
  })

  it('projects styled text only onto its anchor display and rejects arbitrary styling', () => {
    const text = { type: 'text', x: -0.5, y: 80, text: '<img src=x>', color: '#123456', fontSize: 32, fontWeight: 'bold' }
    const clean = sanitizeAnnotationPayload({ items: [text], caption: 'Here' })!
    expect(clean.items[0]).toEqual(text)
    expect(projectAnnotationsForDisplay(clean, state.displays[0].bounds, true)).toBeNull()
    expect(projectAnnotationsForDisplay(clean, state.displays[1].bounds, false)?.items[0])
      .toMatchObject({ ...text, x: 1279.5 })
    for (const patch of [{ text: ' ' }, { text: false }, { x: Infinity }, { fontSize: '32' },
      { fontSize: 11 }, { fontSize: 73 }, { fontSize: NaN }, { fontWeight: 'bolder' },
      { style: 'position:fixed' }, { color: 'url(x)' }, { html: 'x' }]) {
      expect(sanitizeAnnotationPayload({ items: [{ ...text, ...patch }] })).toBeNull()
    }
    expect(sanitizeAnnotationPayload({ items: [{ type: 'text', x: 0, y: 0, text: 'Hello' }] })?.items[0])
      .toMatchObject({ fontSize: 20, fontWeight: 'normal', color: '#53c3d8' })
  })
})

describe('cursor transition settings', () => {
  it('clamps finite explicit durations and rejects nonnumeric durations', () => {
    for (const [transitionMs, expected] of [[-1, 40], [40, 40], [500, 500], [5000, 1200]]) {
      expect(sanitizeAnnotationPayload({ items: [{ type: 'cursor', x: 20, y: 30, transitionMs }] })?.items[0])
        .toMatchObject({ transitionMs: expected })
    }
    for (const transitionMs of ['500', null, false, NaN, Infinity]) {
      expect(sanitizeAnnotationPayload({ items: [{ type: 'cursor', x: 20, y: 30, transitionMs }] })).toBeNull()
    }
  })

  it('reads the current setting per show, gives explicit durations priority, and safely falls back', () => {
    const getCursorTransitionMs = vi.fn(() => 600)
    const overlay = createAnnotationOverlay({ preloadPath: '/annotation.js', getCursorTransitionMs })
    const cursor = { type: 'cursor', x: -40, y: 80 }
    const latestCursor = () => {
      const panel = state.windows.findLast(win => win.bounds.x === -1280 && !win.destroyed)!
      return (panel.sent.at(-1)!.payload as { items: unknown[] }).items[0]
    }
    expect(overlay.show({ items: [cursor] })).toEqual({ ok: true })
    expect(latestCursor()).toMatchObject({ transitionMs: 600, x: 1240 })
    getCursorTransitionMs.mockReturnValue(900)
    overlay.show({ items: [cursor] })
    expect(latestCursor()).toMatchObject({ transitionMs: 900 })
    overlay.show({ items: [{ ...cursor, transitionMs: 100 }] })
    expect(latestCursor()).toMatchObject({ transitionMs: 100 })
    getCursorTransitionMs.mockReturnValue(NaN)
    overlay.show({ items: [cursor] })
    expect(latestCursor()).toMatchObject({ transitionMs: 260 })
    overlay.dispose()
  })
})

describe('createAnnotationOverlay independent cursor layer', () => {
  it('preserves active cards when updating and clearing the agent cursor', () => {
    const overlay = createAnnotationOverlay({ preloadPath: '/tmp/preload.js' })
    expect(
      overlay.show({
        items: [{ type: 'card', x: 120, y: 140, title: 'Step 1', body: 'Keep visible' }]
      })
    ).toEqual({ ok: true })
    expect(overlay.setCursor({ type: 'cursor', x: 420, y: 310, clicking: true })).toEqual({ ok: true })
    expect(overlay.setCursor(null)).toEqual({ ok: true })
    overlay.clear()
  })
})

describe('projectAnnotationsForDisplay cursor caption isolation', () => {
  it('never anchors or duplicates a caption on a second display that only holds the agent cursor', () => {
    const payload = sanitizeAnnotationPayload({
      caption: 'Order ready',
      items: [
        { type: 'card', x: 100, y: 100, title: 'Step 1', body: 'Primary display' },
        { type: 'cursor', x: 1800, y: 200, clicking: true }
      ]
    })
    expect(payload).not.toBeNull()
    const d1 = projectAnnotationsForDisplay(payload!, { x: 0, y: 0, width: 1440, height: 900 }, true)
    const d2 = projectAnnotationsForDisplay(payload!, { x: 1440, y: 0, width: 1440, height: 900 }, false)
    expect(d1?.caption).toBe('Order ready')
    expect(d2?.items).toHaveLength(1)
    expect(d2?.items[0]?.type).toBe('cursor')
    expect(d2?.caption).toBe('')

    // Caption-only overlay combined with layered live cursor stays strictly on Display 1
    const captionOnlyWithLayer = sanitizeAnnotationPayload({
      caption: 'Working...',
      items: [{ type: 'cursor', x: 1800, y: 200 }]
    })!
    captionOnlyWithLayer.items = captionOnlyWithLayer.items.map(item =>
      item.type === 'cursor' ? { ...item, isLiveCursor: true as const } : item
    )
    const cd1 = projectAnnotationsForDisplay(captionOnlyWithLayer, { x: 0, y: 0, width: 1440, height: 900 }, true)
    const cd2 = projectAnnotationsForDisplay(captionOnlyWithLayer, { x: 1440, y: 0, width: 1440, height: 900 }, false)
    expect(cd1?.caption).toBe('Working...')
    expect(cd2?.caption).toBe('')

    // Explicit annotation cursor on Display 2 keeps its caption even while a live cursor is active
    const explicitCursorWithLive = sanitizeAnnotationPayload({
      caption: 'Click here',
      items: [
        { type: 'cursor', x: 1800, y: 200 },
        { type: 'cursor', x: 200, y: 200 }
      ]
    })!
    explicitCursorWithLive.items = [
      explicitCursorWithLive.items[0]!,
      { ...(explicitCursorWithLive.items[1] as Extract<typeof explicitCursorWithLive.items[number], { type: 'cursor' }>), isLiveCursor: true as const }
    ]
    const ed1 = projectAnnotationsForDisplay(explicitCursorWithLive, { x: 0, y: 0, width: 1440, height: 900 }, true)
    const ed2 = projectAnnotationsForDisplay(explicitCursorWithLive, { x: 1440, y: 0, width: 1440, height: 900 }, false)
    expect(ed2?.caption).toBe('Click here')
    expect(ed2?.captionPoint).toEqual({ x: 378, y: 224 })
    expect(ed1?.captionPoint).toBeNull()
  })
})

it('bounds card variants and rejects unknown metric keys, tones, and oversized lists', () => {
  const card = { type: 'card', title: 'Result', body: 'Ready', x: 10, y: 20 }
  const metric = { label: '  Rendered  ', value: ' 48 ', tone: 'positive' }
  expect(sanitizeAnnotationPayload({ items: [{ ...card, variant: 'dashboard', metrics: [metric] }] })?.items[0])
    .toMatchObject({ variant: 'dashboard', metrics: [{ label: 'Rendered', value: '48', tone: 'positive' }] })
  for (const patch of [
    { variant: 'unknown' }, { metrics: Array(7).fill(metric) }, { metrics: [{ ...metric, href: 'no' }] },
    { metrics: [{ ...metric, tone: 'danger' }] }, { metrics: [{ ...metric, label: ' ' }] },
    { metrics: [{ ...metric, value: 48 }] }, { metrics: [{ ...metric, value: 'x'.repeat(81) }] }
  ]) {
    expect(sanitizeAnnotationPayload({ items: [{ ...card, ...patch }] })).toBeNull()
  }
})

it('shows a standalone browser pointer from the local atomic receipt, without starting CUA', async () => {
  vi.useRealTimers()
  state.windows = []
  const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-browser-marker-'))
  const host = createPointAndChatHost({
    appRoot: '/unused', isMac: true,
    dismissQuickEntry: () => {}, getMainWindow: () => null, getQuickEntryWindow: () => null,
    getQuickEntryPresentation: () => null, openPointedHud: () => {}, log: () => {}
  }, hermesHome)
  try {
    host.restoreSettings()
    const temp = path.join(hermesHome, 'browser-pointer.temp')
    fs.writeFileSync(temp, JSON.stringify({ seq: 'browser', expiresAt: Date.now() + 250, x: -600, y: 120, clicking: true }))
    fs.renameSync(temp, path.join(hermesHome, 'browser-pointer.json'))
    const secondary = () => state.windows.find(win => win.bounds.x === -1280)
    await expect.poll(secondary).toBeDefined()
    const overlay = secondary()!
    overlay.didFinishLoad?.()
    expect(overlay.sent.at(-1)?.payload).toMatchObject({
      caption: '', items: [{ type: 'cursor', isLiveCursor: true, x: 680, y: 120, clicking: true }]
    })
    expect(fs.existsSync(path.join(hermesHome, 'cua-pointer.json'))).toBe(false)
    expect(fs.existsSync(path.join(hermesHome, 'cua-killswitch.json'))).toBe(false)
  } finally {
    host.dispose()
    fs.rmSync(hermesHome, { recursive: true, force: true })
  }
})

it('keeps the live cursor through the hold, then expires it without clearing a card', () => {
  vi.useFakeTimers()
  state.windows = []
  try {
    const overlay = createAnnotationOverlay({ preloadPath: '/preload.js' })
    const card = { type: 'card', title: 'Result', body: 'Done.', x: 100, y: 80 }
    expect(overlay.show({ items: [card] })).toEqual({ ok: true })
    overlay.setAgentCursor({ x: 100, y: 80, action: 'typing' })
    const panel = state.windows.findLast(win => win.bounds.x === 0 && !win.destroyed)!
    panel.didFinishLoad?.()
    vi.advanceTimersByTime(2200)
    expect(panel.sent.at(-1)?.payload).toMatchObject({ items: [card, { label: 'Hermes · typing', isLiveCursor: true }] })
    vi.advanceTimersByTime(180)
    expect(panel.sent.at(-1)?.payload).toMatchObject({ items: [card] })
    overlay.dispose()
  } finally {
    vi.useRealTimers()
  }
})
