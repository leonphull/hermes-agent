import { useCallback, useEffect, useRef } from 'react'

import type { OrbitClockInput } from '../../../electron/orbit-clocks'

interface PendingTurn {
  /** Identifies this turn so a late stop confirmation can never touch a newer turn. */
  token: number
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

function recordRedirect(action: 'turn.redirect' | 'turn.error', outcome: 'ok' | 'error', ms: number): void {
  record({ route: 'turn', action, outcome, obsMs: 0, sendMs: ms, thinkMs: 0, actMs: 0, appMs: null, checkMs: null, totalMs: ms })
}

/**
 * Six-Clocks timing for Orbit turns: obs (ambient context), send (prompt.submit), then think until
 * the HUD session goes idle again. One pending turn at most: a newer turn or an unmount flushes the
 * open one as `blocked`, so the ledger never silently loses a turn.
 */
export function useOrbitTurnClock(busy: boolean) {
  const pending = useRef<PendingTurn | null>(null)
  const lastToken = useRef(0)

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
    lastToken.current += 1
    const turn: PendingTurn = {
      token: lastToken.current, startedAt: now(), obsMs: 0, sentAt: null, sawBusy: busyAtStart, idleAt: null, stopped: false
    }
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

  /** The open turn's token, or null. Capture it before awaiting a stop action. */
  const activeToken = useCallback((): number | null => pending.current?.token ?? null, [])

  /**
   * Call only after the stop action confirmed, with the token captured before the stop began. A
   * refused stop leaves the turn running; a stop that confirms after its turn ended is a no-op.
   */
  const markStopped = useCallback((token: number | null) => {
    if (token !== null && pending.current?.token === token) {
      pending.current.stopped = true
    }
  }, [])

  /**
   * Times one mid-turn redirect (`session.redirect`) as its own ledger entry. A refused redirect is
   * not recorded here: the steer controller falls back to prompt.submit, which `begin` times. A
   * redirect that throws is recorded once as `turn.error`, then the error propagates.
   */
  const timeRedirect = useCallback(async (run: () => Promise<boolean> | boolean): Promise<boolean> => {
    const startedAt = now()
    const elapsed = () => Math.max(0, now() - startedAt)
    let accepted: boolean
    try {
      accepted = Boolean(await run())
    } catch (error) {
      recordRedirect('turn.error', 'error', elapsed())
      throw error
    }
    if (accepted) {
      recordRedirect('turn.redirect', 'ok', elapsed())
    }
    return accepted
  }, [])

  return { activeToken, begin, markStopped, timeRedirect }
}
