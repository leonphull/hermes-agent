import { useCallback, useEffect, useRef } from 'react'

import type { OrbitClockInput } from '../../../electron/orbit-clocks'

interface PendingTurn {
  action: 'turn.text' | 'turn.voice'
  startedAt: number
  obsMs: number
  sentAt: number | null
  sawBusy: boolean
  idleAt: number | null
  stopped: boolean
}

const now = () => performance.now()

function recordTurn(turn: PendingTurn, outcome: OrbitClockInput['outcome'], doneAt: number): void {
  const sentAt = turn.sentAt ?? doneAt
  const entry: OrbitClockInput = {
    route: 'turn', action: turn.action, outcome,
    obsMs: turn.obsMs, sendMs: Math.max(0, sentAt - turn.startedAt - turn.obsMs), thinkMs: Math.max(0, doneAt - sentAt),
    actMs: 0, appMs: null, checkMs: null, totalMs: Math.max(0, doneAt - turn.startedAt)
  }
  // Latency telemetry is best effort; it never blocks or fails the turn.
  void Promise.resolve(window.hermesDesktop?.orbitClocks?.record(entry)).catch(() => undefined)
}

/**
 * Six-Clocks timing for one Orbit turn: obs (ambient context), send (prompt.submit), then think
 * until the HUD session goes idle again. One pending turn at most; teardown drops it unrecorded.
 */
export function useOrbitTurnClock(busy: boolean) {
  const pending = useRef<PendingTurn | null>(null)

  const observeBusy = useCallback((nextBusy: boolean) => {
    const turn = pending.current
    if (!turn) {
      return
    }
    if (nextBusy) {
      turn.sawBusy = true
    } else if (turn.sawBusy && turn.sentAt === null) {
      // The turn went idle before prompt.submit resolved; finish it when the send settles.
      turn.idleAt = now()
    } else if (turn.sawBusy) {
      pending.current = null
      recordTurn(turn, turn.stopped ? 'blocked' : 'ok', now())
    }
  }, [])
  const drop = useCallback(() => { pending.current = null }, [])

  useEffect(() => observeBusy(busy), [busy, observeBusy])
  useEffect(() => drop, [drop])

  const begin = useCallback((voice: boolean, busyAtStart: boolean) => {
    const turn: PendingTurn = {
      action: voice ? 'turn.voice' : 'turn.text', startedAt: now(), obsMs: 0,
      sentAt: null, sawBusy: busyAtStart, idleAt: null, stopped: false
    }
    pending.current = turn
    const settle = (outcome: OrbitClockInput['outcome'], doneAt: number) => {
      pending.current = null
      recordTurn(turn, outcome, doneAt)
    }
    return {
      observed: () => { turn.obsMs = now() - turn.startedAt },
      sent: (accepted: boolean) => {
        turn.sentAt = now()
        // A newer turn or a teardown replaced this one: drop it unrecorded.
        if (pending.current !== turn) {
          return
        }
        if (!accepted) {
          settle('error', turn.sentAt)
        } else if (turn.idleAt !== null) {
          settle(turn.stopped ? 'blocked' : 'ok', turn.sentAt)
        }
      }
    }
  }, [])

  const markStopped = useCallback(() => {
    if (pending.current) {
      pending.current.stopped = true
    }
  }, [])

  return { begin, markStopped }
}
