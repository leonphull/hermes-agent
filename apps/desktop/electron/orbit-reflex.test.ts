import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { IpcMain } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type OrbitReflexDeps, registerOrbitReflexIpc, runOrbitReflex } from './orbit-reflex'
import type { OrbitReflexAction } from './orbit-reflex-action'

const ALL_KEY_ACTIONS: OrbitReflexAction[] = [
  { kind: 'scroll', direction: 'up' }, { kind: 'scroll', direction: 'down' },
  { kind: 'tab', direction: 'next' }, { kind: 'tab', direction: 'previous' },
  { kind: 'zoom', direction: 'in' }, { kind: 'zoom', direction: 'out' }, { kind: 'zoom', direction: 'reset' },
  { kind: 'nav', direction: 'back' }, { kind: 'nav', direction: 'forward' }
]

let dir: string
let fencePath: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-reflex-'))
  fencePath = path.join(dir, 'cua-killswitch.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function deps(overrides: Partial<OrbitReflexDeps> = {}) {
  const runFile = vi.fn(async (_file: string, _args: readonly string[]) => {})
  const record = vi.fn()
  return {
    runFile,
    record,
    deps: { platform: 'darwin', fencePath, runFile, record, findOnPath: () => null, ...overrides } as OrbitReflexDeps
  }
}

describe('Orbit reflex dispatch', () => {
  it('launches an app on macOS with an argv array and no shell', async () => {
    const { deps: d, runFile } = deps()
    const result = await runOrbitReflex({ kind: 'open_app', app: 'Visual Studio Code' }, { readOnly: false }, d)
    expect(result).toMatchObject({ ok: true, action: { kind: 'open_app', app: 'Visual Studio Code' } })
    expect(runFile).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-a', 'Visual Studio Code'])
  })

  it('drives macOS shortcuts only through fixed AppleScript constants', async () => {
    const { deps: d, runFile } = deps()
    for (const action of ALL_KEY_ACTIONS) {
      expect((await runOrbitReflex(action, { readOnly: false }, d)).ok).toBe(true)
    }
    expect(runFile).toHaveBeenCalledTimes(ALL_KEY_ACTIONS.length)
    const scripts = new Set<string>()
    for (const [file, args] of runFile.mock.calls) {
      expect(file).toBe('/usr/bin/osascript')
      expect(args).toHaveLength(2)
      expect(args[0]).toBe('-e')
      expect(args[1]).toMatch(/^tell application "System Events" to (?:key code \d+|keystroke "[+\-0]")(?: using \{[a-z, ]+\})?$/)
      scripts.add(args[1])
    }
    expect(scripts.size).toBe(ALL_KEY_ACTIONS.length)
  })

  it('uses xdotool on Linux when present and returns a structured error when it is not', async () => {
    const missing = deps({ platform: 'linux' })
    expect(await runOrbitReflex({ kind: 'scroll', direction: 'down' }, { readOnly: false }, missing.deps)).toMatchObject({
      ok: false, error: 'xdotool_unavailable', actMs: 0
    })
    expect(await runOrbitReflex({ kind: 'open_app', app: 'Firefox' }, { readOnly: false }, missing.deps)).toMatchObject({
      ok: false, error: 'launcher_unavailable'
    })
    expect(missing.runFile).not.toHaveBeenCalled()

    const present = deps({ platform: 'linux', findOnPath: command => `/usr/bin/${command}` })
    await runOrbitReflex({ kind: 'scroll', direction: 'down' }, { readOnly: false }, present.deps)
    await runOrbitReflex({ kind: 'open_app', app: 'Firefox' }, { readOnly: false }, present.deps)
    expect(present.runFile.mock.calls).toEqual([
      ['/usr/bin/xdotool', ['key', '--clearmodifiers', 'Next']],
      ['/usr/bin/gtk-launch', ['firefox']]
    ])
  })

  it('returns an unsupported receipt on Windows without spawning anything', async () => {
    const { deps: d, runFile } = deps({ platform: 'win32' })
    expect(await runOrbitReflex({ kind: 'tab', direction: 'next' }, { readOnly: false }, d)).toMatchObject({
      ok: false, error: 'unsupported_platform', actMs: 0
    })
    expect(runFile).not.toHaveBeenCalled()
  })

  it('reports a failed dispatch as a structured error', async () => {
    const { deps: d, runFile } = deps()
    runFile.mockRejectedValueOnce(new Error('osascript: not allowed'))
    expect(await runOrbitReflex({ kind: 'zoom', direction: 'in' }, { readOnly: false }, d)).toMatchObject({
      ok: false, error: 'dispatch_failed'
    })
  })
})

describe('Orbit reflex safety gate', () => {
  it.each([
    ['paused', 'safety_paused'],
    ['stopped', 'safety_stopped']
  ])('refuses while the kill-switch fence is %s', async (state, blocked) => {
    fs.writeFileSync(fencePath, JSON.stringify({ state }))
    const { deps: d, runFile } = deps()
    const result = await runOrbitReflex({ kind: 'scroll', direction: 'down' }, { readOnly: false }, d)
    expect(result).toMatchObject({ ok: false, blocked, actMs: 0 })
    expect(result.totalMs).toBeGreaterThanOrEqual(0)
    expect(runFile).not.toHaveBeenCalled()
  })

  it('fails closed on an unreadable fence and honours the live kill-switch snapshot', async () => {
    fs.writeFileSync(fencePath, '{not json')
    const corrupt = deps()
    expect(await runOrbitReflex({ kind: 'nav', direction: 'back' }, { readOnly: false }, corrupt.deps)).toMatchObject({
      ok: false, blocked: 'safety_stopped'
    })
    fs.writeFileSync(fencePath, JSON.stringify({ state: 'active' }))
    const live = deps({ safetyStatus: () => 'paused' })
    expect(await runOrbitReflex({ kind: 'nav', direction: 'back' }, { readOnly: false }, live.deps)).toMatchObject({
      ok: false, blocked: 'safety_paused'
    })
    expect(corrupt.runFile).not.toHaveBeenCalled()
    expect(live.runFile).not.toHaveBeenCalled()
  })

  it.each([true, undefined, 'false', 0])('refuses in read-only mode (readOnly=%s)', async readOnly => {
    const { deps: d, runFile } = deps()
    expect(await runOrbitReflex({ kind: 'open_app', app: 'Safari' }, { readOnly }, d)).toMatchObject({
      ok: false, blocked: 'read_only_mode', actMs: 0
    })
    expect(runFile).not.toHaveBeenCalled()
  })

  it('records a Six-Clocks entry for every outcome without leaking the app name', async () => {
    const { deps: d, record, runFile } = deps()
    await runOrbitReflex({ kind: 'open_app', app: 'Safari' }, { readOnly: false }, d)
    await runOrbitReflex({ kind: 'scroll', direction: 'up' }, { readOnly: true }, d)
    runFile.mockRejectedValueOnce(new Error('boom'))
    await runOrbitReflex({ kind: 'tab', direction: 'next' }, { readOnly: false }, d)
    expect(record.mock.calls.map(([entry]) => [entry.action, entry.outcome])).toEqual([
      ['open_app', 'ok'], ['scroll.up', 'blocked'], ['tab.next', 'error']
    ])
    for (const [entry] of record.mock.calls) {
      expect(entry).toMatchObject({ route: 'reflex', obsMs: 0, sendMs: 0, thinkMs: 0, appMs: null, checkMs: null })
      expect(entry.totalMs).toBeGreaterThanOrEqual(entry.actMs)
    }
    expect(JSON.stringify(record.mock.calls)).not.toContain('Safari')
  })
})

describe('Orbit reflex focus hand-off', () => {
  const wait = vi.fn(async (_ms: number) => {})

  it('refuses a key reflex when our own window keeps focus and never fires keys into Hermes', async () => {
    const yieldFocus = vi.fn()
    const { deps: d, runFile, record } = deps({ isSelfFocused: () => true, yieldFocus, wait })
    for (const action of ALL_KEY_ACTIONS) {
      const result = await runOrbitReflex(action, { readOnly: false }, d)
      expect(result).toMatchObject({ ok: false, blocked: 'hud_focused', actMs: 0 })
      expect(result.totalMs).toBeGreaterThanOrEqual(0)
    }
    expect(yieldFocus).toHaveBeenCalledTimes(ALL_KEY_ACTIONS.length)
    expect(runFile).not.toHaveBeenCalled()
    expect(record.mock.calls.every(([entry]) => entry.outcome === 'blocked')).toBe(true)
  })

  it('fails closed when yielding focus throws', async () => {
    const { deps: d, runFile } = deps({ isSelfFocused: () => true, yieldFocus: () => { throw new Error('destroyed') }, wait })
    expect(await runOrbitReflex({ kind: 'scroll', direction: 'down' }, { readOnly: false }, d)).toMatchObject({ ok: false, blocked: 'hud_focused' })
    expect(runFile).not.toHaveBeenCalled()
  })

  it('dispatches once the focused HUD hands focus to the app below', async () => {
    let focused = true
    const yieldFocus = vi.fn(() => { focused = false })
    const { deps: d, runFile } = deps({ isSelfFocused: () => focused, yieldFocus, wait })
    expect(await runOrbitReflex({ kind: 'nav', direction: 'back' }, { readOnly: false }, d)).toMatchObject({ ok: true })
    expect(yieldFocus).toHaveBeenCalledOnce()
    expect(runFile).toHaveBeenCalledOnce()
    expect(yieldFocus.mock.invocationCallOrder[0]).toBeLessThan(runFile.mock.invocationCallOrder[0])
  })

  it('launches an app even while the HUD has focus, because open -a names its target', async () => {
    const yieldFocus = vi.fn()
    const { deps: d, runFile } = deps({ isSelfFocused: () => true, yieldFocus, wait })
    expect(await runOrbitReflex({ kind: 'open_app', app: 'Safari' }, { readOnly: false }, d)).toMatchObject({ ok: true })
    expect(runFile).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-a', 'Safari'])
    expect(yieldFocus).not.toHaveBeenCalled()
  })

  // Codex re-review (TOCTOU): the kill-switch flips while focus is being handed back.
  it('refuses when the live kill-switch pauses during the async focus hand-off', async () => {
    let status: 'idle' | 'paused' = 'idle'
    let focused = true
    const yieldFocus = vi.fn(async () => {
      await Promise.resolve()
      status = 'paused'
      focused = false
    })
    const { deps: d, runFile, record } = deps({ isSelfFocused: () => focused, yieldFocus, wait, safetyStatus: () => status })
    const result = await runOrbitReflex({ kind: 'scroll', direction: 'down' }, { readOnly: false }, d)
    expect(result).toMatchObject({ ok: false, blocked: 'safety_paused', actMs: 0 })
    expect(result.totalMs).toBeGreaterThanOrEqual(0)
    expect(yieldFocus).toHaveBeenCalledOnce()
    expect(runFile).toHaveBeenCalledTimes(0)
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'scroll.down', outcome: 'blocked' }))
  })

  it('refuses when the kill-switch fence stops during the async focus hand-off', async () => {
    fs.writeFileSync(fencePath, JSON.stringify({ state: 'active' }))
    let focused = true
    const yieldFocus = vi.fn(async () => {
      await Promise.resolve()
      fs.writeFileSync(fencePath, JSON.stringify({ state: 'stopped' }))
      focused = false
    })
    const { deps: d, runFile } = deps({ isSelfFocused: () => focused, yieldFocus, wait, safetyStatus: () => 'idle' })
    const result = await runOrbitReflex({ kind: 'nav', direction: 'back' }, { readOnly: false }, d)
    expect(result).toMatchObject({ ok: false, blocked: 'safety_stopped', actMs: 0 })
    expect(yieldFocus).toHaveBeenCalledOnce()
    expect(runFile).toHaveBeenCalledTimes(0)
  })

  it('checks the safety gate before touching focus', async () => {
    const yieldFocus = vi.fn()
    const { deps: d } = deps({ isSelfFocused: () => true, yieldFocus, wait })
    expect(await runOrbitReflex({ kind: 'scroll', direction: 'up' }, { readOnly: true }, d)).toMatchObject({ blocked: 'read_only_mode' })
    expect(yieldFocus).not.toHaveBeenCalled()
  })
})

describe('orbit-reflex:run IPC', () => {
  function ipc(overrides: Partial<OrbitReflexDeps> = {}) {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const ipcMain = { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) }
    const trusted = { sender: 'hud' }
    const fixture = deps(overrides)
    registerOrbitReflexIpc(ipcMain as unknown as IpcMain, { ...fixture.deps, isAllowedSender: event => event === (trusted as never) })
    const run = (event: unknown, action: unknown, options: unknown) => handlers.get('orbit-reflex:run')!(event, action, options)
    return { ...fixture, run, trusted }
  }

  it('rejects untrusted senders before any dispatch', async () => {
    const { run, runFile, record } = ipc()
    await expect(Promise.resolve().then(() => run({ sender: 'guest' }, { kind: 'scroll', direction: 'down' }, { readOnly: false })))
      .rejects.toThrow('Untrusted Orbit reflex sender')
    expect(runFile).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: 'open_app', app: '../../bin/sh' }], [{ kind: 'open_app', app: 'Safari; rm -rf ~' }],
    [{ kind: 'open_app', app: '/Applications/Safari.app' }], [{ kind: 'open_app', app: '"Safari"' }],
    [{ kind: 'open_app', app: 'a b c d' }], [{ kind: 'shell', command: 'ls' }], [{ kind: 'scroll', direction: 'left' }],
    [null], ['scroll down']
  ])('re-validates the action in main: %j', async action => {
    const { run, runFile, trusted } = ipc()
    await expect(Promise.resolve().then(() => run(trusted, action, { readOnly: false }))).rejects.toThrow('Invalid Orbit reflex action')
    expect(runFile).not.toHaveBeenCalled()
  })

  it('dispatches a validated action for the trusted HUD frame', async () => {
    const { run, runFile, trusted } = ipc()
    const result = await run(trusted, { kind: 'zoom', direction: 'reset', extra: 'ignored' }, { readOnly: false })
    expect(result).toMatchObject({ ok: true })
    expect((result as { action: unknown }).action).toEqual({ kind: 'zoom', direction: 'reset' })
    expect(runFile).toHaveBeenCalledOnce()
  })

  it.each([undefined, null, {}, { readOnly: 'false' }])('fails closed when the options omit readOnly: %j', async options => {
    const { run, runFile, trusted } = ipc()
    expect(await run(trusted, { kind: 'scroll', direction: 'down' }, options)).toMatchObject({ ok: false, blocked: 'read_only_mode' })
    expect(runFile).not.toHaveBeenCalled()
  })
})
