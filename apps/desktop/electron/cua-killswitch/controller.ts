import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { type CuaControlStatus, CuaKillSwitch, type CuaPoint, type CuaSafetyAction } from '../cua-killswitch'
import { type OrbitCursorReceipt, orbitPointerAppearance } from '../orbit-pointer-receipt'

export type AgentPointer = CuaPoint & { visualExpiresAt?: number }

export interface CuaKillSwitchControllerDeps {
  hermesHome: string
  shortcuts: {
    register: (key: string, callback: () => void) => boolean
    unregister: (key: string) => void
  }
  cursor: () => CuaPoint
  apply: (action: CuaSafetyAction) => void
  notify: (action: 'pause' | 'stop') => void
  onAgentPointer?: (point: AgentPointer | null) => void
  now?: () => number
}

/** Machine-owned safety monitoring; never depends on which app has focus. */
export class CuaKillSwitchController {
  private readonly machine = new CuaKillSwitch()
  private timer: ReturnType<typeof setInterval> | null = null
  private shortcut: string | null = null
  private expectedMotion: { point: CuaPoint | null; expiresAt: number } | null = null
  private localReceipt = 0
  private lastPointerSeq: string | null = null
  private pendingOpaquePointer: OrbitCursorReceipt | null = null
  private lastCursor: CuaPoint | null = null
  private readonly now: () => number

  constructor(private readonly deps: CuaKillSwitchControllerDeps) {
    this.now = deps.now ?? Date.now
    const file = path.join(deps.hermesHome, 'cua-killswitch.json')
    if (fs.existsSync(file)) {
      this.machine.startActivity()
      this.machine.stop()
    }
  }

  status(): CuaControlStatus {
    return this.machine.getSnapshot().status
  }

  handleGlobalEscape(): void {
    if (this.machine.recordEscapeKey(this.now()).triggered) {
      this.applySafety('stop')
      this.deps.notify('stop')
    }
  }

  expectedPointer(point: CuaPoint | null, options?: { clicking?: boolean; action?: string }): void {
    if (this.machine.isActive()) {
      const now = this.now()
      const visualExpiresAt = now + 2500
      const meta = {
        clicking: options?.clicking === true || point?.clicking === true,
        ...(options?.action ? { action: options.action } : {}),
        visualExpiresAt
      }
      this.expectedMotion = { point, expiresAt: now + 250 }
      if (point) {
        this.pendingOpaquePointer = null
        this.deps.onAgentPointer?.({ ...point, ...meta })
      } else {
        this.pendingOpaquePointer = meta
      }
    }
  }

  applySafety(action: CuaSafetyAction): void {
    if (action === 'start') {
      this.machine.startActivity()
      const status = this.machine.getSnapshot().status
      if (status === 'paused' || status === 'stopped') {
        this.deps.notify(status === 'paused' ? 'pause' : 'stop')
      }
    } else if (action === 'finish') {
      this.machine.finishActivity()
      // A completed action gets its visual hold; pause, stop and reset clear immediately.
    } else {
      if ((action === 'pause' || action === 'stop') && this.machine.getSnapshot().status === 'idle') {
        this.machine.startActivity()
      }
      if (action === 'resume' && this.machine.getSnapshot().status !== 'paused') {
        return
      }
      this.machine[action]()
      this.deps.apply(action)
      this.writeFence(action)
      if (action === 'pause' || action === 'stop' || action === 'reset') {
        this.deps.onAgentPointer?.(null)
      }
    }
    this.syncMonitoring()
  }

  private writeFence(action: CuaSafetyAction): void {
    const file = path.join(this.deps.hermesHome, 'cua-killswitch.json')
    if (action === 'reset') {
      fs.rmSync(file, { force: true })
      return
    }
    const snapshot = this.machine.getSnapshot()
    const state = snapshot.status === 'paused' || snapshot.status === 'stopped' ? snapshot.status : 'active'
    const temp = `${file}.${crypto.randomUUID()}.tmp`
    fs.mkdirSync(this.deps.hermesHome, { recursive: true })
    fs.writeFileSync(temp, JSON.stringify({ state, generation: crypto.randomUUID(), captureRequired: true }), { mode: 0o600 })
    fs.renameSync(temp, file)
  }

  private syncMonitoring(): void {
    if (!this.machine.isVisible()) {
      this.stopMonitoring()
      return
    }
    if (!this.shortcut) {
      if (this.deps.shortcuts.register('Escape', () => this.handleGlobalEscape())) {
        this.shortcut = 'Escape'
      } else if (this.deps.shortcuts.register('CommandOrControl+Shift+Escape', () => {
        this.applySafety('stop')
        this.deps.notify('stop')
      })) {
        this.shortcut = 'CommandOrControl+Shift+Escape'
      }
    }
    if (!this.machine.isActive()) {
      this.stopCursorMonitoring()
    } else if (!this.timer) {
      this.lastCursor = this.deps.cursor()
      this.localReceipt = this.localPointerGrace(this.now())
      this.machine.recordUserMouseMove(this.lastCursor, { synthetic: true })
      this.timer = setInterval(() => this.pollCursor(), 50)
    }
  }

  private localPointerGrace(now: number): number {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(this.deps.hermesHome, 'cua-pointer.json'), 'utf8'))
      const expiresAt = value?.expires_at ?? value?.expiresAt
      // A receipt cannot disable takeover detection indefinitely.
      const valid = typeof expiresAt === 'number' && expiresAt > now && expiresAt <= now + 250 ? expiresAt : 0
      if (valid > 0) {
        const seq = typeof value?.seq === 'string' && value.seq ? value.seq : String(expiresAt)
        if (seq !== this.lastPointerSeq) {
          this.lastPointerSeq = seq
          const appearance = orbitPointerAppearance(value, now)
          if (
            typeof value?.x === 'number' &&
            Number.isFinite(value.x) &&
            typeof value?.y === 'number' &&
            Number.isFinite(value.y)
          ) {
            this.pendingOpaquePointer = null
            this.deps.onAgentPointer?.({
              clicking: value.clicking === true,
              ...appearance,
              x: value.x,
              y: value.y
            })
          } else {
            if (appearance.action && this.lastCursor) {
              this.pendingOpaquePointer = null
              this.deps.onAgentPointer?.({ x: this.lastCursor.x, y: this.lastCursor.y, ...appearance })
            } else {
              this.pendingOpaquePointer = appearance
            }
          }
        }
      }
      return valid
    } catch {
      // No local Python driver receipt: continue monitoring physical motion.
      return 0
    }
  }

  private pollCursor(): void {
    const point = this.deps.cursor()
    const now = this.now()
    const expected = this.expectedMotion
    const receipt = this.localPointerGrace(now)
    const moved = point.x !== this.lastCursor?.x || point.y !== this.lastCursor?.y
    this.lastCursor = point
    // A known move only exempts its landing. An opaque driver receipt exempts
    // one changed sample, not the user's movement for the rest of the window.
    const synthetic = expected && expected.expiresAt > now
      ? expected.point ? point.x === expected.point.x && point.y === expected.point.y : moved
      : moved && receipt > this.localReceipt
    if (synthetic) {
      this.expectedMotion = null
      this.localReceipt = Math.max(this.localReceipt, receipt)
      if (this.pendingOpaquePointer) {
        const pending = this.pendingOpaquePointer
        this.pendingOpaquePointer = null
        this.deps.onAgentPointer?.({ ...pending, x: point.x, y: point.y })
      }
    }
    const result = this.machine.recordUserMouseMove(point, { synthetic: Boolean(synthetic) })
    if (result.triggered) {
      this.applySafety('pause')
      this.deps.notify('pause')
    }
  }

  private stopCursorMonitoring(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.expectedMotion = null
    this.pendingOpaquePointer = null
    this.lastCursor = null
  }

  private stopMonitoring(): void {
    this.stopCursorMonitoring()
    if (this.shortcut) {
      this.deps.shortcuts.unregister(this.shortcut)
      this.shortcut = null
    }
  }

  dispose(): void {
    // Never clear a safety fence just because the app exits.
    this.stopMonitoring()
  }
}
