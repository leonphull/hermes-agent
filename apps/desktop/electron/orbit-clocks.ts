// Six-Clocks latency ledger (obs / send / think / act / app / check). Machine-owned, append-only
// JSONL in userData, owner-only, bounded. Entries carry timings and an allowlisted verb, never user text.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { IpcMain } from 'electron'

export interface OrbitClockEntry {
  id: string
  ts: number
  route: 'reflex' | 'turn'
  action: string
  outcome: 'ok' | 'blocked' | 'error'
  obsMs: number
  sendMs: number
  thinkMs: number
  actMs: number
  appMs: number | null
  checkMs: number | null
  totalMs: number
}

export type OrbitClockInput = Omit<OrbitClockEntry, 'id' | 'ts'>

export interface OrbitClocksBridge {
  record: (entry: OrbitClockInput) => Promise<OrbitClockEntry>
  recent: (limit?: number) => Promise<OrbitClockEntry[]>
  clear: () => Promise<void>
}

const MAX_BYTES = 1_048_576
const MAX_LINES = 2_000
const KEEP_LINES = 1_000
const DEFAULT_RECENT = 50
const MAX_RECENT = 200
const MAX_MS = 86_400_000
const ROUTES = new Set(['reflex', 'turn'])
const OUTCOMES = new Set(['ok', 'blocked', 'error'])
const REQUIRED_MS = ['obsMs', 'sendMs', 'thinkMs', 'actMs', 'totalMs'] as const
const OPTIONAL_MS = ['appMs', 'checkMs'] as const
const OWNER_ONLY = 0o600

/** The only labels the ledger stores. Anything else (app names, user text, secrets) is `unknown`. */
export const ALLOWED_CLOCK_ACTIONS: ReadonlySet<string> = new Set([
  'scroll.down', 'scroll.up', 'tab.next', 'tab.previous', 'zoom.in', 'zoom.out', 'zoom.reset',
  'nav.back', 'nav.forward', 'open_app',
  'turn.submit', 'turn.redirect', 'turn.stop', 'turn.error',
  'unknown'
])

export function sanitizeClockAction(raw: unknown): string {
  return typeof raw === 'string' && ALLOWED_CLOCK_ACTIONS.has(raw) ? raw : 'unknown'
}

function enforceOwnerOnly(file: string): void {
  // `mode` on append/write only applies at creation; a pre-existing or umask-skewed file is fixed here.
  if (process.platform !== 'win32') {
    fs.chmodSync(file, OWNER_ONLY)
  }
}

const validMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_MS

function parseEntry(raw: unknown): OrbitClockInput {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const timingsValid =
    REQUIRED_MS.every(key => validMs(input[key])) && OPTIONAL_MS.every(key => input[key] === null || validMs(input[key]))
  if (!ROUTES.has(input.route as string) || !OUTCOMES.has(input.outcome as string) || !timingsValid) {
    throw new Error('Invalid Orbit clock entry')
  }
  const ms = (key: (typeof REQUIRED_MS)[number] | (typeof OPTIONAL_MS)[number]) =>
    input[key] === null ? null : Math.round(input[key] as number)
  return {
    route: input.route as OrbitClockEntry['route'],
    action: sanitizeClockAction(input.action),
    outcome: input.outcome as OrbitClockEntry['outcome'],
    obsMs: ms('obsMs')!,
    sendMs: ms('sendMs')!,
    thinkMs: ms('thinkMs')!,
    actMs: ms('actMs')!,
    appMs: ms('appMs'),
    checkMs: ms('checkMs'),
    totalMs: ms('totalMs')!
  }
}

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

function writeAtomic(file: string, lines: readonly string[]): void {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, lines.length ? `${lines.join('\n')}\n` : '', { flag: 'wx', mode: OWNER_ONLY })
    fs.renameSync(temp, file)
    enforceOwnerOnly(file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function parseLine(line: string): OrbitClockEntry | null {
  try {
    const value = JSON.parse(line)
    return typeof value?.id === 'string' && typeof value.ts === 'number' ? (value as OrbitClockEntry) : null
  } catch {
    return null
  }
}

export function createOrbitClockLedger(file: string) {
  let lineCount: number | null = null

  const rotateIfNeeded = () => {
    lineCount ??= readLines(file).length
    if (lineCount <= MAX_LINES && fs.statSync(file).size <= MAX_BYTES) {
      return
    }
    const kept = readLines(file).slice(-KEEP_LINES)
    let bytes = kept.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0)
    while (kept.length && bytes > MAX_BYTES / 2) {
      bytes -= Buffer.byteLength(kept.shift()!) + 1
    }
    writeAtomic(file, kept)
    lineCount = kept.length
  }

  return {
    record(raw: unknown): OrbitClockEntry {
      const entry: OrbitClockEntry = { id: randomUUID(), ts: Date.now(), ...parseEntry(raw) }
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: OWNER_ONLY })
      enforceOwnerOnly(file)
      if (lineCount !== null) {
        lineCount += 1
      }
      rotateIfNeeded()
      return entry
    },
    recent(limit?: unknown): OrbitClockEntry[] {
      const count = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_RECENT) : DEFAULT_RECENT
      return readLines(file)
        .map(parseLine)
        .filter((entry): entry is OrbitClockEntry => entry !== null)
        .slice(-count)
    },
    clear(): void {
      fs.rmSync(file, { force: true })
      lineCount = 0
    }
  }
}

export type OrbitClockLedger = ReturnType<typeof createOrbitClockLedger>

export function registerOrbitClocksIpc(
  ipcMain: IpcMain,
  ledger: OrbitClockLedger,
  isAllowedSender: (event: Electron.IpcMainInvokeEvent) => boolean
) {
  const handle = (channel: string, handler: (input: unknown) => unknown) => {
    ipcMain.handle(`orbit-clocks:${channel}`, (event, input: unknown) => {
      if (!isAllowedSender(event)) {
        throw new Error('Untrusted Orbit clocks sender')
      }
      return handler(input)
    })
  }
  handle('record', input => ledger.record(input))
  handle('recent', input => ledger.recent(input))
  handle('clear', () => ledger.clear())
}
