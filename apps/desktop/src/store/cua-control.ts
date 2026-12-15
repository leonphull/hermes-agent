/**
 * Renderer store for Computer Use (CuaDriver) live control and local kill-switch.
 *
 * Local safety actions (`pause`, `stop`) apply immediately in-process and notify
 * Electron's `UserDeviceAuthority` over IPC without waiting on the gateway.
 * Stop also fires `session.interrupt` asynchronously so the backend cancels the
 * turn as well.
 */

import { atom } from 'nanostores'

import type { ChatMessage } from '@/lib/chat-messages'
import { activeGatewayConnectionId, activeGatewayProfileKey, requestGatewayForAgent } from '@/store/gateway'
import { $activeSessionId } from '@/store/session'

import {
  type CuaActivePhase,
  type CuaControlSnapshot,
  CuaKillSwitch,
  type CuaPauseReason,
  type CuaPoint,
  type CuaSafetyAction,
  type CuaStopReason
} from '../../electron/cua-killswitch'

const MOVING_ACTIONS = new Set(['click', 'double_click', 'drag', 'focus_app', 'key', 'scroll', 'set_value', 'type'])

const controller = new CuaKillSwitch()

export const $cuaControl = atom<CuaControlSnapshot>(controller.getSnapshot())

export const $cuaInterruptError = atom<string | null>(null)
let trackedSessionId: string | null = null
let trackedProfile = 'default'
let trackedConnection: string | null = null
let interruptPending = false
let interruptGeneration = 0
let interruptOverride: ((sessionId: string) => void | Promise<void>) | null = null

/** Test seam: replace the `session.interrupt` emitter. */
export function setCuaInterruptEmitter(emitter: ((sessionId: string) => void | Promise<void>) | null): void {
  interruptOverride = emitter
}

function publish(next: CuaControlSnapshot): CuaControlSnapshot {
  const prev = $cuaControl.get()

  if (
    prev.status !== next.status ||
    prev.pauseReason !== next.pauseReason ||
    prev.stopReason !== next.stopReason ||
    prev.requiresFreshCapture !== next.requiresFreshCapture
  ) {
    $cuaControl.set(next)
  }

  return next
}

function notifyElectronSafety(action: CuaSafetyAction): void {
  window.hermesDesktop?.hud?.cuaSafety?.(action)
}

function emitSessionInterrupt(): void {
  const sessionId = trackedSessionId
  if (!sessionId) {
    $cuaInterruptError.set('Cannot confirm stop: no tracked Computer Use session.')
    return
  }
  interruptPending = true
  const generation = ++interruptGeneration
  const profile = trackedProfile
  const connection = trackedConnection
  const emitter = interruptOverride
  $cuaInterruptError.set(null)
  void Promise.resolve().then(() => emitter
    ? emitter(sessionId)
    : requestGatewayForAgent(connection, profile, 'session.interrupt', { session_id: sessionId })
  ).then(() => {
    if (generation === interruptGeneration) {
      interruptPending = false
    }
  }).catch(error => {
    if (generation === interruptGeneration) {
      interruptPending = false
      $cuaInterruptError.set(`Computer Use remains locked: ${String(error)}`)
    }
  })
}

export function startCuaActivity(phase: CuaActivePhase = 'moving'): CuaControlSnapshot {
  if (!trackedSessionId) {
    trackedSessionId = $activeSessionId.get()
    trackedProfile = activeGatewayProfileKey()
    trackedConnection = activeGatewayConnectionId()
  }
  const next = publish(controller.startActivity(phase))
  if (controller.isActive()) {
    notifyElectronSafety('start')
  }
  return next
}

export function setCuaActivityPhase(phase: CuaActivePhase): CuaControlSnapshot {
  return publish(controller.setPhase(phase))
}

export function finishCuaActivity(): CuaControlSnapshot {
  const next = publish(controller.finishActivity())
  if (next.status === 'idle') {
    trackedSessionId = null
    notifyElectronSafety('finish')
  }
  return next
}

export function pauseCuaControl(reason: Exclude<CuaPauseReason, null> = 'user'): CuaControlSnapshot {
  const next = publish(controller.pause(reason))

  if (next.status === 'paused') {
    notifyElectronSafety('pause')
  }

  return next
}

export function resumeCuaControl(): CuaControlSnapshot {
  const next = publish(controller.resume())

  if (next.status === 'thinking') {
    notifyElectronSafety('resume')
  }

  return next
}

export function stopCuaControl(reason: Exclude<CuaStopReason, null> = 'user'): CuaControlSnapshot {
  const wasActiveOrPaused = controller.isVisible() || (controller.getSnapshot().status === 'stopped' && $cuaInterruptError.get() !== null)
  const next = publish(controller.stop(reason))

  if (wasActiveOrPaused) {
    notifyElectronSafety('stop')
    emitSessionInterrupt()
  }

  return next
}

export function handleCuaEscapeKey(nowMs = Date.now()): boolean {
  const result = controller.recordEscapeKey(nowMs)

  publish(result.snapshot)

  if (result.triggered) {
    if (result.shouldCancelPending) {
      notifyElectronSafety('stop')
    }

    if (result.shouldInterrupt) {
      emitSessionInterrupt()
    }
  }

  return result.triggered
}

export function handleCuaMouseMove(point: CuaPoint, options?: { synthetic?: boolean }): boolean {
  const result = controller.recordUserMouseMove(point, options)

  publish(result.snapshot)

  if (result.triggered && result.shouldCancelPending) {
    notifyElectronSafety('pause')
  }

  return result.triggered
}

export function resetCuaControl(): CuaControlSnapshot {
  trackedSessionId = null
  interruptGeneration += 1
  interruptPending = false
  $cuaInterruptError.set(null)
  const next = publish(controller.reset())

  notifyElectronSafety('reset')

  return next
}

/**
 * Derive live Computer Use phase (`moving` | `thinking` | `idle`) from the
 * active transcript and busy flag. Never overrides a local `paused` or
 * `stopped` lock.
 */
export function deriveCuaPhaseFromMessages(
  messages: readonly ChatMessage[],
  busy: boolean
): 'idle' | CuaActivePhase {
  if (!busy) {
    return 'idle'
  }

  let sawComputerUse = false

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]

    if (message.role === 'user') {
      break
    }

    if (message.role !== 'assistant' || !Array.isArray(message.parts)) {
      continue
    }

    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j]

      if (part.type !== 'tool-call' || part.toolName !== 'computer_use') {
        continue
      }

      sawComputerUse = true

      if (part.result === undefined && !part.isError) {
        const action = typeof part.args?.action === 'string' ? part.args.action.toLowerCase() : ''

        return MOVING_ACTIONS.has(action) ? 'moving' : 'thinking'
      }
    }
  }

  return sawComputerUse ? 'thinking' : 'idle'
}

export function syncCuaActivityFromMessages(messages: readonly ChatMessage[], busy: boolean, sessionId = $activeSessionId.get()): CuaControlSnapshot {
  if (trackedSessionId && sessionId !== trackedSessionId) {
    return $cuaControl.get()
  }
  const phase = deriveCuaPhaseFromMessages(messages, busy)

  if (phase === 'idle') {
    if (!busy && !interruptPending && !$cuaInterruptError.get() && controller.getSnapshot().status === 'stopped') {
      return resetCuaControl()
    }

    return finishCuaActivity()
  }

  return startCuaActivity(phase)
}
