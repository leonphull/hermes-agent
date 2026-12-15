import { useCallback, useEffect, useRef } from 'react'

import type { OrbitClockInput } from '../../../electron/orbit-clocks'

interface PendingTurn {
  startedAt: number
  obsMs: number
  sentAt: number | null
  sawBusy: boolean
  idleAt: number | null
  stopped: boolean
}

const now = () => performance.now()

function record(entry: OrbitClockInput): void {
  // Latency telemetry is best effort; it never blocks or fails the turn.
  void Promise.resolve(window.hermesDesktop?.orbitClocks?.record(entry)).catch(() => undefined)
}

function turnAction(turn: PendingTurn, outcome: OrbitClockInput['outcome']): string {
  if (outcome === 'error') {
    return 'turn.error'
  }
  return turn.stopped ? 'turn.stop' : 'turn.submit'
}

function recordTurn(turn: PendingTurn, outcome: OrbitClockInput['outcome'], doneAt: number): void {
  const sentAt = turn.sentAt ?? doneAt
  record({
    route: 'turn', action: turnAction(turn, outcome), outcome,
    obsMs: turn.obsMs, sendMs: Math.max(0, sentAt - turn.startedAt - turn.obsMs), thinkMs: Math.max(0, doneAt - sentAt),
    actMs: 0, appMs: null, checkMs: null, totalMs: Math.max(0, doneAt - turn.startedAt)
  })
}

/**
 * Six-Clocks timing for Orbit turns: obs (ambient context), send (prompt.submit), then think until
 * the HUD session goes idle again. One pending turn at most: a newer turn or an unmount flushes the
 * open one as `blocked`, so the ledger never silently loses a turn.
 */
export function useOrbitTurnClock(busy: boolean) {
  const pending = useRef<PendingTurn | null>(null)

  // Clearing the ref before recording makes every settle idempotent (StrictMode double cleanup).
  const settle = useCallback((turn: PendingTurn, outcome: OrbitClockInput['outcome'], doneAt = now()) => {
    if (pending.current === turn) {
      pending.current = null
      recordTurn(turn, outcome, doneAt)
    }
  }, [])
  const flush = useCallback(() => {
    if (pending.current) {
      settle(pending.current, 'blocked')
    }
  }, [settle])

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
      settle(turn, turn.stopped ? 'blocked' : 'ok')
    }
  }, [settle])

  useEffect(() => observeBusy(busy), [busy, observeBusy])
  useEffect(() => flush, [flush])

  const begin = useCallback((busyAtStart: boolean) => {
    flush()
    const turn: PendingTurn = { startedAt: now(), obsMs: 0, sentAt: null, sawBusy: busyAtStart, idleAt: null, stopped: false }
    pending.current = turn
    return {
      observed: () => { turn.obsMs = now() - turn.startedAt },
      /** `accepted` false means the submit refused or threw: the turn failed. */
      sent: (accepted: boolean) => {
        turn.sentAt = now()
        if (!accepted) {
          settle(turn, 'error', turn.sentAt)
        } else if (turn.idleAt !== null) {
          settle(turn, turn.stopped ? 'blocked' : 'ok', turn.sentAt)
        }
      }
    }
  }, [flush, settle])

  /** Call only after the stop action confirmed; a refused stop leaves the turn running. */
  const markStopped = useCallback(() => {
    if (pending.current) {
      pending.current.stopped = true
    }
  }, [])

  /**
   * Times one mid-turn redirect (`session.redirect`) as its own ledger entry. A refused redirect is
   * not recorded here: the steer controller falls back to prompt.submit, which `begin` times.
   */
  const timeRedirect = useCallback(async (run: () => Promise<boolean> | boolean): Promise<boolean> => {
    const startedAt = now()
    const accepted = Boolean(await run())
    if (accepted) {
      const ms = Math.max(0, now() - startedAt)
      record({
        route: 'turn', action: 'turn.redirect', outcome: 'ok',
        obsMs: 0, sendMs: ms, thinkMs: 0, actMs: 0, appMs: null, checkMs: null, totalMs: ms
      })
    }
    return accepted
  }, [])

  return { begin, markStopped, timeRedirect }
}
