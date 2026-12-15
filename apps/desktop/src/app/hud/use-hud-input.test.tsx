// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { type ReactNode, StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { clearQueue, request, confirm } = vi.hoisted(() => ({ clearQueue: vi.fn(), request: vi.fn(), confirm: vi.fn() }))
vi.mock('@/store/composer-queue', () => ({ clearQueuedPrompts: clearQueue }))

vi.mock('@/store/gateway', async original => ({ ...await original<object>(), requestGatewayForAgent: request }))
vi.mock('@/store/session-states', async original => ({
  ...await original<object>(), knownOwnerForSession: () => ({ connectionId: 'owner-remote', profile: 'research' })
}))
vi.mock('@/lib/guarded-model-switch', () => ({ surfaceModelSwitchConfirm: confirm }))

import { $sessionStates } from '@/store/session-states'

import { ORBIT_REPLY_NOTE } from '../../../electron/point-and-chat'

import { executeOrbitCommand } from './orbit-command-actions'
import { $orbitReplyMode, $orbitSpeechPaused, $orbitSpeedMode } from './orbit-prefs'
import { createHudStopHandler, hudSessionStillBusy, resolveHudStopAction, useHudInput } from './use-hud-input'

const desktopWindow = window as unknown as { hermesDesktop?: Window['hermesDesktop'] }
const initialDesktop = desktopWindow.hermesDesktop

afterEach(() => { cleanup(); vi.resetAllMocks(); $orbitReplyMode.set(null); $orbitSpeechPaused.set(false); $orbitSpeedMode.set('balanced'); desktopWindow.hermesDesktop = initialDesktop })

function stubDesktop() {
  // Mirrors main's gate: only an explicit `readOnly: false` dispatches.
  const run = vi.fn(async (action: unknown, options?: { readOnly?: unknown }) => options?.readOnly === false
    ? { ok: true, action, actMs: 20, totalMs: 22 }
    : { ok: false, action, blocked: 'read_only_mode', actMs: 0, totalMs: 1 })
  const record = vi.fn(async (entry: unknown) => entry)
  desktopWindow.hermesDesktop = { orbitReflex: { run }, orbitClocks: { record, recent: vi.fn(), clear: vi.fn() } } as unknown as Window['hermesDesktop']
  return { run, record }
}

const recorded = (record: ReturnType<typeof stubDesktop>['record']) =>
  record.mock.calls.map(([entry]) => entry as Record<string, unknown>)

describe('live HUD input routing seam', () => {
  it('uses the owner-scoped correction action for both typed and final voice input', async () => {
    const onSubmit = vi.fn(async () => true)
    let accept!: (accepted: boolean) => void
    const onSteer = vi.fn(() => new Promise<boolean>(resolve => { accept = resolve }))
    const onBargeIn = vi.fn()
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'owner-runtime', queueKey: 'owner-stored', onSubmit, onSteer, onBargeIn
    }), { initialProps: { busy: true } })
    await act(async () => {
      await result.current.dispatch({ text: 'Do not act', isFinal: false })
    })
    expect(onSteer).not.toHaveBeenCalled()
    expect(onBargeIn).not.toHaveBeenCalled()
    let pending!: ReturnType<typeof result.current.submit>
    act(() => { pending = result.current.submit('Typed correction') })
    expect(onSteer).toHaveBeenLastCalledWith('Typed correction', 'interrupt')
    expect(clearQueue).not.toHaveBeenCalled()
    await act(async () => { accept(true); await pending })
    expect(clearQueue).toHaveBeenCalledWith('owner-stored')
    clearQueue.mockClear()
    onBargeIn.mockClear()
    onSteer.mockResolvedValueOnce(false)
    await act(async () => { await result.current.dispatch({ text: 'Final correction', isFinal: true }) })
    // A redirect is shown as the user's own message, so it never carries the hidden Orbit note.
    expect(onSteer).toHaveBeenLastCalledWith('Final correction', 'interrupt')
    expect(onBargeIn).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
    rerender({ busy: false })
    await act(async () => { await result.current.submit('New prompt', { agentNote: '\n\nPointed context', voiceTurn: true }) })
    expect(onSubmit).toHaveBeenLastCalledWith('New prompt', { agentNote: '\n\nPointed context' + ORBIT_REPLY_NOTE, voiceTurn: true })
  })

  it('submits an attachment-only draft intact and propagates a refusal', async () => {
    const onSubmit = vi.fn(async () => false)
    const onSteer = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer }))
    const options = { attachments: [{ id: 'notes', kind: 'file' as const, label: 'notes.txt' }] }

    expect(await result.current.submit('', options)).toBe(false)
    expect(onSubmit).toHaveBeenCalledWith('', { ...options, agentNote: ORBIT_REPLY_NOTE })
    onSubmit.mockResolvedValueOnce(true)
    expect(await result.current.submit('', options)).toBe(true)
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('runs a slash command normally during a turn without clearing its queue', async () => {
    const onSubmit = vi.fn(async () => true)
    const onSteer = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'runtime', onSubmit, onSteer }))

    expect(await result.current.submit('/status')).toBe(true)
    expect(onSubmit).toHaveBeenCalledWith('/status', undefined)
    const { decision } = await result.current.dispatch({ text: '/status', isFinal: true }, { voiceTurn: true })
    expect(decision.route).toBe('prompt.submit')
    expect(onSubmit).toHaveBeenLastCalledWith('/status', { voiceTurn: true })
    expect(onSteer).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
  })

  it('does not redirect a queued admission or change non-HUD policy', async () => {
    const onSubmit = vi.fn(async () => true)
    const onSteer = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ enabled }) => useHudInput({
      enabled, busy: true, sessionId: 'runtime', onSubmit, onSteer
    }), { initialProps: { enabled: true } })
    await result.current.submit('Queued entry', { fromQueue: true })
    expect(onSteer).not.toHaveBeenCalled()
    rerender({ enabled: false })
    await result.current.steer?.('Keep policy', 'steer')
    expect(onSteer).toHaveBeenLastCalledWith('Keep policy', 'steer')
  })
})

describe('local HUD commands', () => {
  it('uses the owner-scoped configuration RPC and never sends the command as a prompt', async () => {
    const onSubmit = vi.fn()
    const onSteer = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'owner-runtime', onSubmit, onSteer }))
    request.mockResolvedValueOnce({ value: 'claude-opus-5.5' }).mockResolvedValueOnce({ value: 'xhigh' })
    expect(await result.current.submit('switch to openrouter/anthropic/claude-opus-5.5')).toBe(true)
    expect((await result.current.dispatch({ text: 'reasoning extra high', isFinal: true })).decision.route).toBe('local-command')
    expect(request.mock.calls).toEqual([
      ['owner-remote', 'research', 'config.set', { session_id: 'owner-runtime', key: 'model', value: 'anthropic/claude-opus-5.5 --provider openrouter --session', confirm_expensive_model: false }],
      ['owner-remote', 'research', 'config.set', { session_id: 'owner-runtime', key: 'reasoning', scope: 'session', value: 'xhigh' }]
    ])
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
    expect(clearQueue).not.toHaveBeenCalled()
  })

  it('keeps the existing model cost confirmation instead of approving it by voice', async () => {
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'owner-runtime', onSubmit: vi.fn(), onSteer: vi.fn() }))
    confirm.mockResolvedValueOnce(false)
    request.mockResolvedValueOnce({ value: 'opus', confirm_required: true, confirm_message: 'Cost warning' })
    await result.current.dispatch({ text: 'wechsel auf Opus', isFinal: true })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmMessage: 'Cost warning', requestConfirmed: expect.any(Function) }))
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][3].confirm_expensive_model).toBe(false)
  })

  it('executes stop via the existing Halt action and invokes Retry and Review as slash actions', async () => {
    const onSubmit = vi.fn(async () => true)
    const onStop = vi.fn(async () => true)
    const onBargeIn = vi.fn()
    const onSteer = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: true, sessionId: 'owner-runtime', onSubmit, onSteer, onBargeIn, onStop }))
    await result.current.submit('stopp')
    expect(onBargeIn).toHaveBeenCalledOnce()
    expect(onStop).toHaveBeenCalledOnce()
    for (const text of ['retry', 'independent review']) {
      expect((await result.current.dispatch({ text, isFinal: true })).decision.route).toBe('local-command')
    }
    expect(onSubmit.mock.calls).toEqual([
      ['/retry', { sessionId: 'owner-runtime', attachments: [] }],
      ['/review', { sessionId: 'owner-runtime', attachments: [] }]
    ])
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('updates HUD-only preferences on final input without consuming draft attachments', async () => {
    const onSubmit = vi.fn()
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'owner-runtime', onSubmit, onSteer: vi.fn() }))
    expect((await result.current.dispatch({ text: 'ultrafast mode', isFinal: false })).decision.route).toBe('ignore-partial')
    expect($orbitSpeedMode.get()).toBe('balanced')
    await result.current.dispatch({ text: 'ultrafast mode', isFinal: true })
    expect($orbitSpeedMode.get()).toBe('ultrafast')
    await result.current.submit('pause')
    expect($orbitSpeechPaused.get()).toBe(true)
    await result.current.submit('weiter')
    expect($orbitSpeechPaused.get()).toBe(false)
    expect(await result.current.submit('nur text', { attachments: [{ id: 'notes', kind: 'file', label: 'notes.txt' }] })).toBe(false)
    expect($orbitReplyMode.get()).toBe('text-only')
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('0-LLM desktop reflexes', () => {
  it('runs a reflex in Electron with the current read-only mode and never sends a prompt', async () => {
    const { run } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const onSteer = vi.fn()
    const { result, rerender } = renderHook(({ readOnly }) => useHudInput({
      enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer, readOnly
    }), { initialProps: { readOnly: false } })
    expect(await result.current.submit('scroll runter')).toBe(true)
    expect(run).toHaveBeenLastCalledWith({ kind: 'scroll', direction: 'down' }, { readOnly: false })
    rerender({ readOnly: true })
    run.mockResolvedValueOnce({ ok: false, action: { kind: 'open_app', app: 'Safari' }, blocked: 'read_only_mode', actMs: 0, totalMs: 1 } as never)
    const { decision } = await result.current.dispatch({ text: 'öffne Safari', isFinal: true })
    expect(decision.route).toBe('local-command')
    expect(run).toHaveBeenLastCalledWith({ kind: 'open_app', app: 'Safari' }, { readOnly: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onSteer).not.toHaveBeenCalled()
  })

  it('lets a multi-clause request fall through to the agent', async () => {
    const { run } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer: vi.fn() }))
    await result.current.submit('open Safari and search for flights')
    await result.current.submit('open Safari search flights')
    expect(run).not.toHaveBeenCalled()
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('fails closed when the HUD input omits readOnly', async () => {
    const { run } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const { result } = renderHook(() => useHudInput({ enabled: true, busy: false, sessionId: 'runtime', onSubmit, onSteer: vi.fn() }))
    const { decision } = await result.current.dispatch('scroll runter')
    expect(run).toHaveBeenCalledExactlyOnceWith({ kind: 'scroll', direction: 'down' }, { readOnly: true })
    expect(await run.mock.results[0].value).toMatchObject({ ok: false, blocked: 'read_only_mode' })
    expect(decision.status).toMatch(/Ask mode|Fragemodus/)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('fails closed when executeOrbitCommand omits readOnly', async () => {
    const { run } = stubDesktop()
    const command = { type: 'reflex', action: { kind: 'nav', direction: 'back' } } as const
    const receipt = await executeOrbitCommand(command, { busy: false, sessionId: 'runtime', onSubmit: vi.fn() })
    expect(run).toHaveBeenLastCalledWith({ kind: 'nav', direction: 'back' }, { readOnly: true })
    expect(receipt).toMatchObject({ kind: 'info', message: expect.stringMatching(/Ask mode|Fragemodus/) })
    await executeOrbitCommand(command, { busy: false, sessionId: 'runtime', onSubmit: vi.fn(), readOnly: false })
    expect(run).toHaveBeenLastCalledWith({ kind: 'nav', direction: 'back' }, { readOnly: false })
  })

  it('tells the user when Hermes kept the keyboard focus', async () => {
    const { run } = stubDesktop()
    run.mockResolvedValueOnce({ ok: false, action: { kind: 'scroll', direction: 'down' }, blocked: 'hud_focused', actMs: 0, totalMs: 130 } as never)
    const receipt = await executeOrbitCommand({ type: 'reflex', action: { kind: 'scroll', direction: 'down' } }, {
      busy: false, sessionId: 'runtime', onSubmit: vi.fn(), readOnly: false
    })
    expect(receipt).toMatchObject({ kind: 'warning', message: expect.stringMatching(/keyboard focus|Tastaturfokus/) })
  })
})

describe('Six-Clocks turn timing', () => {
  it('records one turn entry when the HUD turn completes', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn()
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('Explain the build failure') })
    expect(record).not.toHaveBeenCalled()
    rerender({ busy: true })
    expect(record).not.toHaveBeenCalled()
    rerender({ busy: false })
    expect(record).toHaveBeenCalledOnce()
    const [entry] = record.mock.calls[0] as [Record<string, unknown>]
    expect(entry).toMatchObject({ route: 'turn', action: 'turn.submit', outcome: 'ok', actMs: 0, appMs: null, checkMs: null })
    for (const key of ['obsMs', 'sendMs', 'thinkMs', 'totalMs']) {
      expect(entry[key]).toEqual(expect.any(Number))
      expect(entry[key]).toBeGreaterThanOrEqual(0)
    }
    expect(entry.totalMs as number).toBeGreaterThanOrEqual((entry.obsMs as number) + (entry.sendMs as number))
    expect(JSON.stringify(entry)).not.toContain('build failure')
    rerender({ busy: true })
    rerender({ busy: false })
    expect(record).toHaveBeenCalledOnce()
  })

  it('records a refused send as turn.error and flushes a pending turn on unmount', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => false)
    const { result, rerender, unmount } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn()
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.dispatch({ text: 'Hello there', isFinal: true }, { voiceTurn: true }) })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'turn', action: 'turn.error', outcome: 'error', thinkMs: 0 }))
    onSubmit.mockResolvedValueOnce(true)
    await act(async () => { await result.current.submit('Second question') })
    rerender({ busy: true })
    unmount()
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.error', 'error'], ['turn.submit', 'blocked']])
  })

  it('records a rejected submit as turn.error, never ok', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => { throw new Error('gateway down') })
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn()
    }), { initialProps: { busy: false } })
    await act(async () => { await expect(result.current.submit('Explain this')).rejects.toThrow('gateway down') })
    rerender({ busy: true })
    rerender({ busy: false })
    expect(recorded(record)).toEqual([expect.objectContaining({ route: 'turn', action: 'turn.error', outcome: 'error' })])
  })

  it('flushes the previous open turn as blocked when a new turn starts', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn()
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('First question') })
    await act(async () => { await result.current.submit('Second question') })
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.submit', 'blocked']])
    rerender({ busy: true })
    rerender({ busy: false })
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.submit', 'blocked'], ['turn.submit', 'ok']])
  })

  it('flushes an open turn exactly once on unmount under StrictMode', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>
    const { result, rerender, unmount } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn()
    }), { initialProps: { busy: false }, wrapper })
    expect(record).not.toHaveBeenCalled()
    await act(async () => { await result.current.submit('Long question') })
    rerender({ busy: true })
    expect(record).not.toHaveBeenCalled()
    unmount()
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'turn', action: 'turn.submit', outcome: 'blocked' }))
  })

  it('records a successful redirect with real send timing; a refused one falls back to a timed submit', async () => {
    const { record } = stubDesktop()
    const onSteer = vi.fn(async () => true)
    const onSubmit = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({ enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer }), {
      initialProps: { busy: true }
    })
    await act(async () => { await result.current.submit('Use the staging branch instead') })
    expect(onSteer).toHaveBeenLastCalledWith('Use the staging branch instead', 'interrupt')
    const [entry] = recorded(record)
    expect(entry).toMatchObject({ route: 'turn', action: 'turn.redirect', outcome: 'ok', obsMs: 0, thinkMs: 0, actMs: 0, appMs: null, checkMs: null })
    expect(entry.sendMs).toEqual(expect.any(Number))
    expect(entry.sendMs as number).toBeGreaterThanOrEqual(0)
    expect(entry.totalMs).toBe(entry.sendMs)
    expect(JSON.stringify(entry)).not.toContain('staging')
    expect(onSubmit).not.toHaveBeenCalled()
    onSteer.mockResolvedValueOnce(false)
    await act(async () => { await result.current.submit('Actually do it differently') })
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(recorded(record).map(item => [item.action, item.outcome])).toEqual([['turn.redirect', 'ok']])
    rerender({ busy: false })
    expect(recorded(record).map(item => [item.action, item.outcome])).toEqual([['turn.redirect', 'ok'], ['turn.submit', 'ok']])
  })

  it('marks a turn halted by the Orbit stop command as turn.stop / blocked', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const onStop = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn(), onStop
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('Write a long essay') })
    rerender({ busy: true })
    await act(async () => { await result.current.submit('stopp') })
    rerender({ busy: false })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'turn', action: 'turn.stop', outcome: 'blocked' }))
  })

  const refusedStops: Array<[string, () => Promise<boolean>]> = [
    ['returns false', () => Promise.resolve(false)],
    ['rejects', () => Promise.reject(new Error('halt failed'))]
  ]
  it.each(refusedStops)('does not close the turn as blocked when the stop action %s', async (_label, stop) => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    const onStop = vi.fn(stop)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn(), onStop
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('Write a long essay') })
    rerender({ busy: true })
    await act(async () => { await result.current.submit('stopp') })
    expect(onStop).toHaveBeenCalledOnce()
    expect(record).not.toHaveBeenCalled()
    rerender({ busy: false })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'turn', action: 'turn.submit', outcome: 'ok' }))
  })

  // Codex re-review: a stop is bound to the turn that was open when it began.
  it('ignores a stop confirmation that arrives after its turn ended and a new turn began', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    let confirmStop!: (stopped: boolean) => void
    const onStop = vi.fn(() => new Promise<boolean>(resolve => { confirmStop = resolve }))
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn(), onStop
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('Turn A') })
    rerender({ busy: true })
    let stopping!: ReturnType<typeof result.current.submit>
    act(() => { stopping = result.current.submit('stopp') })
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce())
    rerender({ busy: false })
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.submit', 'ok']])
    await act(async () => { await result.current.submit('Turn B') })
    rerender({ busy: true })
    await act(async () => { confirmStop(true); await stopping })
    rerender({ busy: false })
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.submit', 'ok'], ['turn.submit', 'ok']])
  })

  it('does not mark the turn stopped when the Halt action leaves the session busy', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn(async () => true)
    // stopSession catches the gateway error itself and reverts the turn to busy; haltRun resolves.
    const haltRun = vi.fn(async () => undefined)
    const onStop = createHudStopHandler({ awaitingInput: false, sessionLoading: false, haltRun, isBusyAfterStop: () => true })
    const { result, rerender } = renderHook(({ busy }) => useHudInput({
      enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer: vi.fn(), onStop
    }), { initialProps: { busy: false } })
    await act(async () => { await result.current.submit('Write a long essay') })
    rerender({ busy: true })
    await act(async () => { await result.current.submit('stopp') })
    expect(haltRun).toHaveBeenCalledOnce()
    rerender({ busy: false })
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ route: 'turn', action: 'turn.submit', outcome: 'ok' }))
  })

  // Codex re-review: a redirect that throws is a failed turn, recorded once and never swallowed.
  it('records a throwing redirect exactly once as turn.error and rethrows the original error', async () => {
    const { record } = stubDesktop()
    const failure = new Error('redirect exploded')
    const onSteer = vi.fn(async () => { throw failure })
    const onSubmit = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({ enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer }), {
      initialProps: { busy: true }
    })
    await act(async () => { await expect(result.current.submit('Use the staging branch instead')).rejects.toBe(failure) })
    expect(onSteer).toHaveBeenCalledOnce()
    expect(onSubmit).not.toHaveBeenCalled()
    rerender({ busy: false })
    expect(record).toHaveBeenCalledOnce()
    const [entry] = recorded(record)
    expect(entry).toMatchObject({ route: 'turn', action: 'turn.error', outcome: 'error', obsMs: 0, thinkMs: 0, actMs: 0, appMs: null, checkMs: null })
    expect(entry.totalMs).toEqual(expect.any(Number))
    expect(entry.totalMs as number).toBeGreaterThanOrEqual(0)
    expect(entry.sendMs).toBe(entry.totalMs)
  })

  it('records only the fallback submit when a redirect is refused', async () => {
    const { record } = stubDesktop()
    const onSteer = vi.fn(async () => false)
    const onSubmit = vi.fn(async () => true)
    const { result, rerender } = renderHook(({ busy }) => useHudInput({ enabled: true, busy, sessionId: 'runtime', onSubmit, onSteer }), {
      initialProps: { busy: true }
    })
    await act(async () => { expect(await result.current.submit('Actually do it differently')).toBe(true) })
    expect(onSteer).toHaveBeenCalledOnce()
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(record).not.toHaveBeenCalled()
    rerender({ busy: false })
    expect(recorded(record).map(entry => [entry.action, entry.outcome])).toEqual([['turn.submit', 'ok']])
  })
})

describe('HUD Halt action', () => {
  afterEach(() => { $sessionStates.set({}) })

  it('reports a stop as failed when haltRun swallows the error and the session stays busy', async () => {
    const haltRun = vi.fn(async () => undefined)
    const stop = createHudStopHandler({ awaitingInput: false, sessionLoading: false, haltRun, isBusyAfterStop: () => true })
    expect(await stop()).toBe(false)
    expect(haltRun).toHaveBeenCalledOnce()
  })

  it('confirms a stop only when the session reads idle afterwards', async () => {
    const haltRun = vi.fn(async () => undefined)
    expect(await createHudStopHandler({ awaitingInput: false, sessionLoading: false, haltRun, isBusyAfterStop: () => false })()).toBe(true)
    expect(haltRun).toHaveBeenCalledOnce()
  })

  it.each([
    ['awaiting input', true, false],
    ['loading', false, true]
  ])('never halts while the session is %s', async (_label, awaitingInput, sessionLoading) => {
    const haltRun = vi.fn()
    expect(await createHudStopHandler({ awaitingInput, sessionLoading, haltRun, isBusyAfterStop: () => false })()).toBe(false)
    expect(haltRun).not.toHaveBeenCalled()
  })

  it('reads the busy flag from the session store', () => {
    $sessionStates.set({ runtime: { busy: true } } as never)
    expect(hudSessionStillBusy('runtime')).toBe(true)
    expect(hudSessionStillBusy('other')).toBe(false)
    expect(hudSessionStillBusy(null)).toBe(false)
    $sessionStates.set({ runtime: { busy: false } } as never)
    expect(hudSessionStillBusy('runtime')).toBe(false)
  })

  it('records exactly one turn.stop/blocked entry when stopped via hudInput.stop (HUD Stop button / Escape) and never emits turn.submit/ok on idle', async () => {
    const { record } = stubDesktop()
    const onSubmit = vi.fn().mockResolvedValue(true)
    const onStop = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook(
      ({ busy }) => useHudInput({ enabled: true, busy, sessionId: 's1', readOnly: false, onSubmit, onSteer: undefined, onStop }),
      { initialProps: { busy: false } }
    )

    await act(async () => {
      await result.current.submit('erkläre das kurz')
    })
    rerender({ busy: true })

    const fallbackHalt = vi.fn()
    const stopAction = resolveHudStopAction(true, result.current.stop, fallbackHalt)
    await act(async () => {
      await stopAction()
      await Promise.resolve()
    })
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(fallbackHalt).not.toHaveBeenCalled()

    rerender({ busy: false })
    await act(async () => {
      await Promise.resolve()
    })

    const turnEntries = recorded(record).filter(entry => entry.route === 'turn')
    expect(turnEntries).toHaveLength(1)
    expect(turnEntries[0]).toMatchObject({ route: 'turn', action: 'turn.stop', outcome: 'blocked' })
    expect(resolveHudStopAction(false, result.current.stop, fallbackHalt)).toBe(fallbackHalt)
  })
})
