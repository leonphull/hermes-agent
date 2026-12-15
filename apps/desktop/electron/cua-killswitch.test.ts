import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { type BrowserWindow, ipcMain } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CuaKillSwitchController } from './cua-killswitch/controller'
import { registerHudIpc } from './hud-ipc'

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() }, screen: {} }))

import {
  CuaKillSwitch,
  DOUBLE_ESC_WINDOW_MS,
  extractCuaPointerTarget,
  isCuaCaptureCommand,
  isCuaDriverCommand,
  isCuaInputCommand,
  MOUSE_TAKEOVER_THRESHOLD_PX
} from './cua-killswitch'

describe('CuaKillSwitch state machine', () => {
  it('triggers local stop + interrupt on Double-Esc within 600ms', () => {
    const ks = new CuaKillSwitch()
    ks.startActivity('moving')

    const first = ks.recordEscapeKey(1_000)
    expect(first.triggered).toBe(false)
    expect(first.shouldInterrupt).toBe(false)
    expect(first.snapshot.status).toBe('moving')

    const second = ks.recordEscapeKey(1_000 + DOUBLE_ESC_WINDOW_MS)
    expect(second.triggered).toBe(true)
    expect(second.shouldInterrupt).toBe(true)
    expect(second.shouldCancelPending).toBe(true)
    expect(second.snapshot).toEqual({
      pauseReason: null,
      requiresFreshCapture: true,
      status: 'stopped',
      stopReason: 'double-esc'
    })
    expect(ks.isInputBlocked()).toBe(true)

    // Subsequent activity announcements never auto-unlock a stopped kill-switch.
    expect(ks.startActivity('moving').status).toBe('stopped')
  })

  it('does not trigger Double-Esc when presses are more than 600ms apart', () => {
    const ks = new CuaKillSwitch()
    ks.startActivity('thinking')

    expect(ks.recordEscapeKey(1_000).triggered).toBe(false)
    expect(ks.recordEscapeKey(1_000 + DOUBLE_ESC_WINDOW_MS + 1).triggered).toBe(false)
    expect(ks.getSnapshot().status).toBe('thinking')

    // A third press within 600ms of the second press triggers stop.
    expect(ks.recordEscapeKey(1_000 + DOUBLE_ESC_WINDOW_MS + 300).triggered).toBe(true)
    expect(ks.getSnapshot().status).toBe('stopped')
  })

  it('ignores Double-Esc when idle', () => {
    const ks = new CuaKillSwitch()

    expect(ks.recordEscapeKey(100).triggered).toBe(false)
    expect(ks.recordEscapeKey(200).triggered).toBe(false)
    expect(ks.getSnapshot().status).toBe('idle')
  })

  it('pauses locally on physical user mouse movement > 12px while active', () => {
    const ks = new CuaKillSwitch()
    ks.startActivity('moving')

    // First sample sets anchor.
    expect(ks.recordUserMouseMove({ x: 100, y: 100 }).triggered).toBe(false)
    // Movement <= 12px does not pause.
    const small = ks.recordUserMouseMove({ x: 100 + MOUSE_TAKEOVER_THRESHOLD_PX, y: 100 })
    expect(small.triggered).toBe(false)
    expect(small.distancePx).toBe(MOUSE_TAKEOVER_THRESHOLD_PX)
    expect(ks.getSnapshot().status).toBe('moving')

    // Movement > 12px pauses immediately.
    const takeover = ks.recordUserMouseMove({ x: 100 + MOUSE_TAKEOVER_THRESHOLD_PX + 1, y: 100 })
    expect(takeover.triggered).toBe(true)
    expect(takeover.shouldCancelPending).toBe(true)
    expect(takeover.snapshot).toEqual({
      pauseReason: 'mouse-takeover',
      requiresFreshCapture: true,
      status: 'paused',
      stopReason: null
    })

    // Cannot auto-resume from activity updates; requires explicit resume().
    expect(ks.startActivity('moving').status).toBe('paused')
  })

  it('ignores synthetic cursor moves and updates anchor instead of pausing', () => {
    const ks = new CuaKillSwitch()
    ks.startActivity('moving')

    ks.recordUserMouseMove({ x: 10, y: 10 }, { synthetic: true })
    const syntheticJump = ks.recordUserMouseMove({ x: 500, y: 500 }, { synthetic: true })
    expect(syntheticJump.triggered).toBe(false)
    expect(ks.getSnapshot().status).toBe('moving')
  })

  it('keeps requiresFreshCapture armed across Pause -> Resume until fresh capture completes', () => {
    const ks = new CuaKillSwitch()
    ks.startActivity('moving')
    ks.pause('user')
    expect(ks.getSnapshot().status).toBe('paused')
    expect(ks.getSnapshot().requiresFreshCapture).toBe(true)

    const resumed = ks.resume()
    expect(resumed.status).toBe('thinking')
    expect(resumed.requiresFreshCapture).toBe(true)

    const captured = ks.markFreshCaptureComplete()
    expect(captured.requiresFreshCapture).toBe(false)
  })
})

describe('CuaDriver command classifiers', () => {
  it('distinguishes cua-driver capture vs input commands', () => {
    const captureCmd = `touch /tmp/a.alive; cua-driver call get_window_state '{"pid":1}' --socket /tmp/a.sock`
    const clickCmd = `touch /tmp/a.alive; cua-driver call click '{"x":10,"y":20}' --socket /tmp/a.sock`
    const plainCmd = 'ls -la /tmp'

    expect(isCuaDriverCommand(captureCmd)).toBe(true)
    expect(isCuaCaptureCommand(captureCmd)).toBe(true)
    expect(isCuaInputCommand(captureCmd)).toBe(false)

    expect(isCuaDriverCommand(clickCmd)).toBe(true)
    expect(isCuaCaptureCommand(clickCmd)).toBe(false)
    expect(isCuaInputCommand(clickCmd)).toBe(true)

    expect(isCuaDriverCommand(plainCmd)).toBe(false)
  })
})

describe('main-process safety controller', () => {
  const homes: string[] = []
  const controllers: CuaKillSwitchController[] = []
  afterEach(() => {
    controllers.splice(0).forEach(controller => controller.dispose())
    homes.splice(0).forEach(home => fs.rmSync(home, { recursive: true, force: true }))
    vi.useRealTimers()
  })
  function setup(escapeAvailable = true) {
    vi.useFakeTimers()
    const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? process.cwd(), 'cua-safety-test-'))
    homes.push(home)
    let cursor = { x: 100, y: 100 }
    const callbacks = new Map<string, () => void>()
    const shortcuts = {
      register: vi.fn((key: string, callback: () => void) => {
        if (key === 'Escape' && !escapeAvailable) {
          return false
        }
        callbacks.set(key, callback)
        return true
      }),
      unregister: vi.fn((key: string) => { callbacks.delete(key) })
    }
    const apply = vi.fn()
    const notify = vi.fn()
    const subject = new CuaKillSwitchController({
      hermesHome: home, shortcuts, cursor: () => cursor, apply, notify
    })
    controllers.push(subject)
    const fence = () => JSON.parse(fs.readFileSync(path.join(home, 'cua-killswitch.json'), 'utf8'))
    return { subject, home, shortcuts, callbacks, apply, notify, fence, move: (point: typeof cursor) => { cursor = point } }
  }

  it('registers global Escape while running, fences synchronously on double tap, unregisters on stop', () => {
    const s = setup()
    expect(s.shortcuts.register).not.toHaveBeenCalled()
    s.subject.applySafety('start')
    s.callbacks.get('Escape')!()
    vi.advanceTimersByTime(600)
    s.callbacks.get('Escape')!()
    expect(s.apply).toHaveBeenCalledWith('stop')
    expect(s.notify).toHaveBeenCalledWith('stop')
    expect(s.fence()).toMatchObject({ state: 'stopped', captureRequired: true })
    expect(s.shortcuts.unregister).toHaveBeenCalledWith('Escape')
    expect(vi.getTimerCount()).toBe(0)
    s.subject.dispose()
    expect(s.fence().state).toBe('stopped')
  })

  it('honors short local Python driver receipts without treating driver movement as takeover', () => {
    const s = setup()
    s.subject.applySafety('start')
    fs.writeFileSync(path.join(s.home, 'cua-pointer.json'), JSON.stringify({ expiresAt: Date.now() + 250 }))
    s.move({ x: 900, y: 900 })
    vi.advanceTimersByTime(300)
    expect(s.notify).not.toHaveBeenCalled()
    s.move({ x: 913, y: 900 })
    vi.advanceTimersByTime(50)
    expect(s.notify).toHaveBeenCalledWith('pause')
  })

  it('does not use a still-visible receipt to exempt physical movement after 250 ms', () => {
    const s = setup()
    s.subject.applySafety('start')
    fs.writeFileSync(path.join(s.home, 'cua-pointer.json'), JSON.stringify({
      expiresAt: Date.now() + 250, visual_expires_at: Date.now() + 2500
    }))
    vi.advanceTimersByTime(251)
    s.move({ x: 900, y: 900 })
    vi.advanceTimersByTime(50)
    expect(s.notify).toHaveBeenCalledWith('pause')
  })

  it('keeps global Escape registered while paused and fences on double tap', () => {
    const s = setup()
    s.subject.applySafety('start')
    s.subject.applySafety('pause')
    s.subject.applySafety('finish')
    expect(s.callbacks.has('Escape')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    s.callbacks.get('Escape')!()
    vi.advanceTimersByTime(250)
    s.callbacks.get('Escape')!()
    expect(s.fence().state).toBe('stopped')
    expect(s.notify).toHaveBeenCalledWith('stop')
    expect(s.callbacks.has('Escape')).toBe(false)
  })

  it('pauses for a 40px move immediately after the known synthetic landing', () => {
    const s = setup()
    s.subject.applySafety('start')
    s.subject.expectedPointer({ x: 500, y: 500 })
    s.move({ x: 500, y: 500 })
    vi.advanceTimersByTime(50)
    expect(s.notify).not.toHaveBeenCalled()

    s.move({ x: 540, y: 500 })
    vi.advanceTimersByTime(50)
    expect(s.fence().state).toBe('paused')
  })

  it('does not rebase on a second cursor move under the same local receipt', () => {
    const s = setup()
    s.subject.applySafety('start')
    fs.writeFileSync(path.join(s.home, 'cua-pointer.json'), JSON.stringify({ expiresAt: Date.now() + 250 }))
    s.move({ x: 900, y: 900 })
    vi.advanceTimersByTime(50)
    expect(s.notify).not.toHaveBeenCalled()

    s.move({ x: 940, y: 900 })
    vi.advanceTimersByTime(50)
    expect(s.fence().state).toBe('paused')
  })

  it('uses the chord fallback if Escape cannot be registered, and cleans up on idle/dispose', () => {
    const s = setup(false)
    s.subject.applySafety('start')
    expect(s.callbacks.has('CommandOrControl+Shift+Escape')).toBe(true)
    s.callbacks.get('CommandOrControl+Shift+Escape')!()
    expect(s.fence().state).toBe('stopped')
    s.subject.applySafety('reset')
    expect(fs.existsSync(path.join(s.home, 'cua-killswitch.json'))).toBe(false)
    s.subject.applySafety('start')
    s.subject.applySafety('finish')
    expect(s.callbacks.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    s.subject.applySafety('start')
    s.subject.dispose()
    expect(s.callbacks.size).toBe(0)
  })

  it('ignores expected driver moves/grace, pauses for physical motion anywhere, resumes with a new capture generation', () => {
    const s = setup()
    s.subject.applySafety('start')
    s.subject.expectedPointer({ x: 500, y: 500 })
    s.move({ x: 500, y: 500 })
    vi.advanceTimersByTime(300)
    expect(s.apply).not.toHaveBeenCalledWith('pause')
    s.move({ x: 512, y: 500 })
    vi.advanceTimersByTime(50)
    expect(s.apply).not.toHaveBeenCalledWith('pause')
    s.move({ x: 513, y: 500 })
    vi.advanceTimersByTime(50)
    expect(s.notify).toHaveBeenCalledWith('pause')
    const paused = s.fence()
    expect(paused.state).toBe('paused')
    expect(vi.getTimerCount()).toBe(0)
    s.subject.applySafety('resume')
    expect(s.fence()).toMatchObject({ state: 'active', captureRequired: true })
    expect(s.fence().generation).not.toBe(paused.generation)
    expect(vi.getTimerCount()).toBe(1)
  })
})

describe('HUD safety IPC sender authentication', () => {
  it('rejects foreign windows, subframes, destroyed or replaced HUDs for every safety action', () => {
    const onCuaSafetyAction = vi.fn()
    const mainFrame = {}
    const webContents = { mainFrame }
    let destroyed = false
    const win = { isDestroyed: () => destroyed, webContents } as unknown as BrowserWindow
    let active: BrowserWindow | null = win
    registerHudIpc({
      isMac: false, getTranslucencyState: vi.fn(), getHudWindow: () => active,
      openHudWindow: vi.fn(), closeHudWindow: vi.fn(), resetHudLayout: () => true,
      setHudSessionId: vi.fn(), onCuaSafetyAction
    })
    const handler = vi.mocked(ipcMain.on).mock.calls.find(([channel]) => channel === 'hermes:hud:cua-safety')![1]
    for (const action of ['pause', 'resume', 'stop', 'reset', 'start', 'finish']) {
      handler({ sender: {}, senderFrame: mainFrame } as Electron.IpcMainEvent, action)
      handler({ sender: webContents, senderFrame: {} } as Electron.IpcMainEvent, action)
      destroyed = true
      handler({ sender: webContents, senderFrame: mainFrame } as Electron.IpcMainEvent, action)
      destroyed = false
      active = null
      handler({ sender: webContents, senderFrame: mainFrame } as Electron.IpcMainEvent, action)
      active = win
    }
    expect(onCuaSafetyAction).not.toHaveBeenCalled()
    handler({ sender: webContents, senderFrame: mainFrame } as Electron.IpcMainEvent, 'pause')
    expect(onCuaSafetyAction).toHaveBeenCalledWith('pause')
  })
})

describe('extractCuaPointerTarget', () => {
  it('extracts coordinates and clicking state from cua-driver click/drag/scroll commands', () => {
    expect(extractCuaPointerTarget(`cua-driver call click '{"x": 420, "y": 310}'`)).toEqual({
      clicking: true,
      x: 420,
      y: 310
    })
    expect(extractCuaPointerTarget(`cua-driver call double_click '{"x": 120.5, "y": 80}'`)).toEqual({
      clicking: true,
      x: 120.5,
      y: 80
    })
    expect(extractCuaPointerTarget(`cua-driver call drag '{"x": 10, "y": 20, "end_x": 300, "end_y": 250}'`)).toEqual({
      clicking: false,
      x: 300,
      y: 250
    })
    expect(extractCuaPointerTarget(`cua-driver call scroll '{"x": 500, "y": 400, "delta_y": -120}'`)).toEqual({
      clicking: false,
      x: 500,
      y: 400
    })
    expect(extractCuaPointerTarget(`cua-driver call drag '{"x": 10, "y": 20, "to_x": 410, "to_y": 260}'`)).toEqual({
      clicking: false,
      x: 410,
      y: 260
    })
    expect(extractCuaPointerTarget(`cua-driver call click '{"x": 40, "y": 50, "window_id": 99}'`)).toBeNull()
    expect(extractCuaPointerTarget(`cua-driver call screenshot '{}'`)).toBeNull()
  })
})

describe('CuaKillSwitchController live agent cursor wiring', () => {
  it('emits onAgentPointer from cua-pointer.json and clears on pause/stop', () => {
    vi.useFakeTimers()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-cursor-test-'))
    const events: Array<{ x: number; y: number; clicking?: boolean } | null> = []
    let now = 10_000
    const ctrl = new CuaKillSwitchController({
      apply: () => {},
      cursor: () => ({ x: 50, y: 50 }),
      hermesHome: dir,
      notify: () => {},
      now: () => now,
      onAgentPointer: point => events.push(point),
      shortcuts: { register: () => true, unregister: () => {} }
    })
    try {
      ctrl.applySafety('start')
      fs.writeFileSync(
        path.join(dir, 'cua-pointer.json'),
        JSON.stringify({ clicking: true, expiresAt: now + 250, visual_expires_at: now + 2500, seq: 'seq-1', x: 420, y: 310 })
      )
      now += 50
      vi.advanceTimersByTime(50)
      expect(events).toContainEqual({ clicking: true, x: 420, y: 310, visualExpiresAt: 12_500 })
      ctrl.applySafety('pause')
      expect(events.at(-1)).toBeNull()
    } finally {
      ctrl.dispose()
      vi.useRealTimers()
      fs.rmSync(dir, { force: true, recursive: true })
    }
  })
})

describe('CuaKillSwitchController window-scoped global cursor fallback', () => {
  it('emits Electron global screen coordinates when cua-pointer.json omits window-relative coords', () => {
    vi.useFakeTimers()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-cursor-fallback-'))
    const events: Array<{ x: number; y: number; clicking?: boolean } | null> = []
    let now = 20_000
    let cursorPos = { x: 100, y: 100 }
    const ctrl = new CuaKillSwitchController({
      apply: () => {},
      cursor: () => cursorPos,
      hermesHome: dir,
      notify: () => {},
      now: () => now,
      onAgentPointer: point => events.push(point),
      shortcuts: { register: () => true, unregister: () => {} }
    })
    try {
      ctrl.applySafety('start')
      fs.writeFileSync(
        path.join(dir, 'cua-pointer.json'),
        JSON.stringify({ clicking: true, expiresAt: now + 200, seq: 'win-scoped-1' })
      )
      cursorPos = { x: 880, y: 420 }
      now += 50
      vi.advanceTimersByTime(50)
      expect(events).toContainEqual({ clicking: true, x: 880, y: 420, visualExpiresAt: 22_400 })
    } finally {
      ctrl.dispose()
      vi.useRealTimers()
      fs.rmSync(dir, { force: true, recursive: true })
    }
  })
})

describe('CuaKillSwitchController single-emission and window-scoped CLI click intent', () => {
  it('emits local global click exactly once without a trailing clicking:false and preserves clicking on window-scoped CLI clicks', () => {
    vi.useFakeTimers()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-cursor-once-'))
    const events: Array<{ x: number; y: number; clicking?: boolean } | null> = []
    let now = 30_000
    let cursorPos = { x: 100, y: 100 }
    const ctrl = new CuaKillSwitchController({
      apply: () => {},
      cursor: () => cursorPos,
      hermesHome: dir,
      notify: () => {},
      now: () => now,
      onAgentPointer: point => events.push(point),
      shortcuts: { register: () => true, unregister: () => {} }
    })
    try {
      ctrl.applySafety('start')
      fs.writeFileSync(
        path.join(dir, 'cua-pointer.json'),
        JSON.stringify({ clicking: true, expiresAt: now + 200, seq: 'global-1', x: 500, y: 300 })
      )
      cursorPos = { x: 500, y: 300 }
      now += 50
      vi.advanceTimersByTime(50)
      expect(events).toEqual([{ clicking: true, x: 500, y: 300, visualExpiresAt: 32_400 }])

      // Window-scoped CLI click (point=null, clicking=true) emits clicking:true at global cursor landing
      events.length = 0
      ctrl.expectedPointer(null, { clicking: true })
      cursorPos = { x: 740, y: 410 }
      now += 50
      vi.advanceTimersByTime(50)
      expect(events).toEqual([{ clicking: true, visualExpiresAt: 32_550, x: 740, y: 410 }])
    } finally {
      ctrl.dispose()
      vi.useRealTimers()
      fs.rmSync(dir, { force: true, recursive: true })
    }
  })
})
