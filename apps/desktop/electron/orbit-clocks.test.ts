import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { IpcMain } from 'electron'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ALLOWED_CLOCK_ACTIONS, createOrbitClockLedger, type OrbitClockInput, registerOrbitClocksIpc, sanitizeClockAction } from './orbit-clocks'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-clocks-'))
  file = path.join(dir, 'nested', 'orbit-clocks.jsonl')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const entry = (overrides: Partial<OrbitClockInput> = {}): OrbitClockInput => ({
  route: 'turn', action: 'turn.submit', outcome: 'ok', obsMs: 12, sendMs: 30, thinkMs: 900, actMs: 0,
  appMs: null, checkMs: null, totalMs: 942, ...overrides
})

describe('Six-Clocks ledger', () => {
  it('appends owner-only JSONL entries and returns the stored entry', () => {
    const ledger = createOrbitClockLedger(file)
    const stored = ledger.record(entry())
    expect(stored).toMatchObject({ ...entry(), id: expect.any(String), ts: expect.any(Number) })
    ledger.record(entry({ route: 'reflex', action: 'scroll.down', thinkMs: 0, actMs: 41, totalMs: 44 }))
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(lines.map(line => JSON.parse(line).action)).toEqual(['turn.submit', 'scroll.down'])
    expect(ledger.recent().map(item => item.id)).toEqual([stored.id, expect.any(String)])
  })

  it('tightens a pre-existing world-readable ledger to owner-only on the next record', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '', { mode: 0o644 })
    fs.chmodSync(file, 0o644)
    expect(fs.statSync(file).mode & 0o777).toBe(0o644)
    createOrbitClockLedger(file).record(entry())
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('keeps every allowlisted action verbatim', () => {
    expect([...ALLOWED_CLOCK_ACTIONS].sort()).toEqual([
      'nav.back', 'nav.forward', 'open_app', 'scroll.down', 'scroll.up', 'tab.next', 'tab.previous',
      'turn.error', 'turn.redirect', 'turn.stop', 'turn.submit', 'unknown', 'zoom.in', 'zoom.out', 'zoom.reset'
    ])
    for (const action of ALLOWED_CLOCK_ACTIONS) {
      expect(sanitizeClockAction(action)).toBe(action)
    }
  })

  it.each([
    'Safari', 'Max.Mustermann', '123456789', 'sk-12345', 'hello world', 'scroll.down\n', ' scroll.down', 'SCROLL.DOWN',
    'turn.text', 'scroll.down.x', 'x'.repeat(100), 'sk-proj-abcdefghijklmnopqrstuvwxyz0123',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'Bearer abcdef', '', 'constructor', '__proto__', 42, null, undefined, { action: 'scroll.down' }
  ])('maps any non-allowlisted action %j to unknown', raw => {
    expect(sanitizeClockAction(raw)).toBe('unknown')
  })

  it('never persists a raw prompt body, app name, or secret in the action field', () => {
    const ledger = createOrbitClockLedger(file)
    ledger.record(entry({ action: 'summarize my medical record' }))
    ledger.record(entry({ action: 'token=sk-live-abcdefghijklmnopqrstuvwx' }))
    ledger.record(entry({ action: 'Safari' }))
    const raw = fs.readFileSync(file, 'utf8')
    expect(raw).not.toMatch(/medical|sk-live|Safari/)
    expect(raw.trim().split('\n').map(line => JSON.parse(line).action)).toEqual(['unknown', 'unknown', 'unknown'])
  })

  it.each([
    { route: 'shell' }, { outcome: 'maybe' }, { obsMs: -1 }, { sendMs: Number.NaN }, { thinkMs: '5' },
    { totalMs: Number.POSITIVE_INFINITY }, { appMs: -3 }, { checkMs: 'x' }
  ])('rejects an invalid entry %j', bad => {
    const ledger = createOrbitClockLedger(file)
    expect(() => ledger.record({ ...entry(), ...bad })).toThrow('Invalid Orbit clock entry')
    expect(fs.existsSync(file)).toBe(false)
  })

  it('bounds the ledger by line count and caps recent()', () => {
    const ledger = createOrbitClockLedger(file)
    for (let index = 0; index < 2005; index++) {
      ledger.record(entry({ totalMs: index }))
    }
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(lines.length).toBeLessThanOrEqual(2000)
    expect(JSON.parse(lines.at(-1)!).totalMs).toBe(2004)
    expect(ledger.recent()).toHaveLength(50)
    expect(ledger.recent(500)).toHaveLength(200)
    expect(ledger.recent(3).map(item => item.totalMs)).toEqual([2002, 2003, 2004])
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('bounds the ledger by size', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ filler: 'x'.repeat(1_100_000) })}\n`, { mode: 0o600 })
    const ledger = createOrbitClockLedger(file)
    ledger.record(entry())
    expect(fs.statSync(file).size).toBeLessThan(1_048_576)
    expect(ledger.recent()).toHaveLength(1)
  })

  it('clears the ledger', () => {
    const ledger = createOrbitClockLedger(file)
    ledger.record(entry())
    ledger.clear()
    expect(ledger.recent()).toEqual([])
    ledger.record(entry())
    expect(ledger.recent()).toHaveLength(1)
  })
})

describe('orbit-clocks IPC', () => {
  it('validates the sender on every channel', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const ipcMain = { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn) }
    const trusted = { sender: 'hud' }
    const ledger = createOrbitClockLedger(file)
    registerOrbitClocksIpc(ipcMain as unknown as IpcMain, ledger, event => event === (trusted as never))
    for (const channel of ['orbit-clocks:record', 'orbit-clocks:recent', 'orbit-clocks:clear']) {
      expect(() => handlers.get(channel)!({ sender: 'guest' }, entry())).toThrow('Untrusted Orbit clocks sender')
    }
    expect(fs.existsSync(file)).toBe(false)
    expect(handlers.get('orbit-clocks:record')!(trusted, entry())).toMatchObject({ action: 'turn.submit' })
    expect(handlers.get('orbit-clocks:recent')!(trusted, 10)).toHaveLength(1)
    handlers.get('orbit-clocks:clear')!(trusted)
    expect(handlers.get('orbit-clocks:recent')!(trusted)).toEqual([])
  })
})
