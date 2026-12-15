/**
 * Local safety stop/pause state machine for Hermes Computer Use (CuaDriver).
 *
 * Pure and dependency-free so Electron main, the HUD renderer, and unit tests
 * share one authoritative transition table:
 * - Double-Esc (`<= 600ms`) immediately cancels pending actions, locks CuaDriver
 *   locally, and signals `session.interrupt` without waiting on the gateway.
 * - Physical user mouse movement (`> 12px`) while Computer Use is active
 *   immediately pauses CuaDriver locally until explicit Resume.
 * - After Pause -> Resume, a fresh capture is required before further
 *   coordinate/input commands are allowed.
 */

export const DOUBLE_ESC_WINDOW_MS = 600
export const MOUSE_TAKEOVER_THRESHOLD_PX = 12

export type CuaControlStatus = 'idle' | 'thinking' | 'moving' | 'paused' | 'stopped'
export type CuaActivePhase = 'thinking' | 'moving'
export type CuaPauseReason = 'mouse-takeover' | 'user' | null
export type CuaStopReason = 'double-esc' | 'user' | null
export type CuaSafetyAction = 'pause' | 'reset' | 'resume' | 'stop' | 'start' | 'finish'

export interface CuaPoint {
  x: number
  y: number
  clicking?: boolean
  action?: string
  visualExpiresAt?: number
}

export interface CuaControlSnapshot {
  status: CuaControlStatus
  pauseReason: CuaPauseReason
  stopReason: CuaStopReason
  requiresFreshCapture: boolean
}

export interface EscapeKeyResult {
  triggered: boolean
  shouldInterrupt: boolean
  shouldCancelPending: boolean
  snapshot: CuaControlSnapshot
}

export interface MouseMoveResult {
  triggered: boolean
  distancePx: number
  shouldCancelPending: boolean
  snapshot: CuaControlSnapshot
}

const CUA_DRIVER_CMD_RE = /(?:^|[\s;&|()])(?:"[^"]*[\\/])?cua-driver(?:\.exe)?"?(?:\s|$)/i
const CUA_CAPTURE_TOOL_RE = /\bcua-driver(?:\.exe)?"?\s+call\s+['"]?(?:get_window_state|get_desktop_state|screenshot)['"]?/i
const CUA_INPUT_TOOL_RE =
  /\bcua-driver(?:\.exe)?"?\s+call\s+['"]?(?:bring_to_front|click|double_click|drag|scroll|type_text|press_key|hotkey|set_value)\b['"]?/i

/** True when a shell command invokes the `cua-driver` binary. */
export function isCuaDriverCommand(command: string): boolean {
  return CUA_DRIVER_CMD_RE.test(command)
}

/** True when a shell command runs a `cua-driver` capture call that refreshes screen state. */
export function isCuaCaptureCommand(command: string): boolean {
  return CUA_CAPTURE_TOOL_RE.test(command)
}

/** True when a shell command runs a mutating `cua-driver` coordinate/input action. */
export function isCuaInputCommand(command: string): boolean {
  return CUA_INPUT_TOOL_RE.test(command)
}

/** Only pointer actions can justify rebasing the physical cursor watcher. */
export function isCuaPointerCommand(command: string): boolean {
  return /\bcua-driver(?:\.exe)?"?\s+call\s+['"]?(?:click|double_click|drag|scroll)\b/i.test(command)
}

export interface CuaPointerIntent {
  point: CuaPoint | null
  clicking: boolean
}

/** Extract pointer intent (screen-global coords when available, plus click flag) from `cua-driver call`. */
export function extractCuaPointerIntent(command: string): CuaPointerIntent | null {
  const match = /\bcua-driver(?:\.exe)?"?\s+call\s+['"]?(click|double_click|drag|scroll)\b['"]?([\s\S]*)/i.exec(
    command
  )
  if (!match) {
    return null
  }
  const tool = match[1].toLowerCase()
  const tail = match[2] || ''
  const clicking = tool === 'click' || tool === 'double_click'
  if (/["']?window_id["']?\s*[:=]/i.test(tail)) {
    return { clicking, point: null }
  }
  const num = (key: string): number | null => {
    const jsonMatch = new RegExp(String.raw`["']?` + key + String.raw`["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)`, 'i').exec(tail)
    if (!jsonMatch) {
      return null
    }
    const val = Number(jsonMatch[1])
    return Number.isFinite(val) && Math.abs(val) <= 100_000 ? val : null
  }
  const x = tool === 'drag' ? (num('to_x') ?? num('end_x') ?? num('x')) : num('x')
  const y = tool === 'drag' ? (num('to_y') ?? num('end_y') ?? num('y')) : num('y')
  if (x === null || y === null) {
    return { clicking, point: null }
  }
  return { clicking, point: { clicking, x, y } }
}

/** Extract screen coordinates and click flag from a `cua-driver call` pointer command. */
export function extractCuaPointerTarget(command: string): CuaPoint | null {
  return extractCuaPointerIntent(command)?.point ?? null
}

export class CuaKillSwitch {
  private status: CuaControlStatus = 'idle'
  private pauseReason: CuaPauseReason = null
  private stopReason: CuaStopReason = null
  private requiresFreshCapture = false
  private lastEscAt: number | null = null
  private mouseAnchor: CuaPoint | null = null

  getSnapshot(): CuaControlSnapshot {
    return {
      pauseReason: this.pauseReason,
      requiresFreshCapture: this.requiresFreshCapture,
      status: this.status,
      stopReason: this.stopReason
    }
  }

  isActive(): boolean {
    return this.status === 'thinking' || this.status === 'moving'
  }

  isVisible(): boolean {
    return this.status === 'thinking' || this.status === 'moving' || this.status === 'paused'
  }

  isInputBlocked(): boolean {
    return this.status === 'paused' || this.status === 'stopped'
  }

  startActivity(phase: CuaActivePhase = 'moving'): CuaControlSnapshot {
    if (this.status === 'paused' || this.status === 'stopped') {
      return this.getSnapshot()
    }

    this.status = phase
    this.pauseReason = null
    this.stopReason = null

    return this.getSnapshot()
  }

  setPhase(phase: CuaActivePhase): CuaControlSnapshot {
    if (this.status !== 'thinking' && this.status !== 'moving') {
      return this.getSnapshot()
    }

    this.status = phase

    return this.getSnapshot()
  }

  finishActivity(): CuaControlSnapshot {
    if (this.status === 'thinking' || this.status === 'moving') {
      this.status = 'idle'
      this.mouseAnchor = null
      this.lastEscAt = null
    }

    return this.getSnapshot()
  }

  recordEscapeKey(nowMs: number): EscapeKeyResult {
    if (this.status === 'idle' || this.status === 'stopped') {
      this.lastEscAt = null

      return {
        shouldCancelPending: false,
        shouldInterrupt: false,
        snapshot: this.getSnapshot(),
        triggered: false
      }
    }

    if (this.lastEscAt !== null && nowMs - this.lastEscAt >= 0 && nowMs - this.lastEscAt <= DOUBLE_ESC_WINDOW_MS) {
      this.lastEscAt = null
      this.mouseAnchor = null
      this.status = 'stopped'
      this.pauseReason = null
      this.stopReason = 'double-esc'
      this.requiresFreshCapture = true

      return {
        shouldCancelPending: true,
        shouldInterrupt: true,
        snapshot: this.getSnapshot(),
        triggered: true
      }
    }

    this.lastEscAt = nowMs

    return {
      shouldCancelPending: false,
      shouldInterrupt: false,
      snapshot: this.getSnapshot(),
      triggered: false
    }
  }

  recordUserMouseMove(point: CuaPoint, options?: { synthetic?: boolean }): MouseMoveResult {
    if (!this.isActive()) {
      return {
        distancePx: 0,
        shouldCancelPending: false,
        snapshot: this.getSnapshot(),
        triggered: false
      }
    }

    if (options?.synthetic || this.mouseAnchor === null) {
      this.mouseAnchor = { x: point.x, y: point.y }

      return {
        distancePx: 0,
        shouldCancelPending: false,
        snapshot: this.getSnapshot(),
        triggered: false
      }
    }

    const distancePx = Math.hypot(point.x - this.mouseAnchor.x, point.y - this.mouseAnchor.y)

    if (distancePx > MOUSE_TAKEOVER_THRESHOLD_PX) {
      this.status = 'paused'
      this.pauseReason = 'mouse-takeover'
      this.stopReason = null
      this.requiresFreshCapture = true
      this.mouseAnchor = { x: point.x, y: point.y }

      return {
        distancePx,
        shouldCancelPending: true,
        snapshot: this.getSnapshot(),
        triggered: true
      }
    }

    return {
      distancePx,
      shouldCancelPending: false,
      snapshot: this.getSnapshot(),
      triggered: false
    }
  }

  pause(reason: Exclude<CuaPauseReason, null> = 'user'): CuaControlSnapshot {
    if (this.status !== 'thinking' && this.status !== 'moving') {
      return this.getSnapshot()
    }

    this.status = 'paused'
    this.pauseReason = reason
    this.stopReason = null
    this.requiresFreshCapture = true

    return this.getSnapshot()
  }

  resume(): CuaControlSnapshot {
    if (this.status !== 'paused') {
      return this.getSnapshot()
    }

    this.status = 'thinking'
    this.pauseReason = null
    this.requiresFreshCapture = true
    this.mouseAnchor = null

    return this.getSnapshot()
  }

  stop(reason: Exclude<CuaStopReason, null> = 'user'): CuaControlSnapshot {
    if (this.status === 'idle') {
      return this.getSnapshot()
    }

    this.status = 'stopped'
    this.pauseReason = null
    this.stopReason = reason
    this.requiresFreshCapture = true
    this.lastEscAt = null
    this.mouseAnchor = null

    return this.getSnapshot()
  }

  markFreshCaptureComplete(): CuaControlSnapshot {
    this.requiresFreshCapture = false

    return this.getSnapshot()
  }

  reset(): CuaControlSnapshot {
    this.status = 'idle'
    this.pauseReason = null
    this.stopReason = null
    this.requiresFreshCapture = false
    this.lastEscAt = null
    this.mouseAnchor = null

    return this.getSnapshot()
  }
}
