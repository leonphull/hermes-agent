// 0-LLM desktop reflexes (scroll, tab, zoom, back/forward, open app). Electron owns the machine:
// every dispatch passes the kill-switch fence and the read-only gate first, and only ever spawns a
// fixed binary with an argv array. No shell, and no user text inside AppleScript.
import { execFile } from 'node:child_process'
import fs from 'node:fs'

import type { IpcMain } from 'electron'

import type { CuaControlStatus } from './cua-killswitch'
import type { OrbitClockInput } from './orbit-clocks'
import { type OrbitReflexAction, orbitReflexLabel, parseOrbitReflexAction } from './orbit-reflex-action'

export type OrbitReflexBlock = 'safety_paused' | 'safety_stopped' | 'read_only_mode' | 'hud_focused'
export type OrbitReflexError = 'unsupported_platform' | 'xdotool_unavailable' | 'launcher_unavailable' | 'dispatch_failed'

export interface OrbitReflexResult {
  ok: boolean
  action: OrbitReflexAction
  blocked?: OrbitReflexBlock
  error?: OrbitReflexError
  actMs: number
  totalMs: number
}

export type OrbitReflexRunner = (file: string, args: readonly string[]) => Promise<void>

export interface OrbitReflexDeps {
  platform: NodeJS.Platform
  /** `cua-killswitch.json`; a paused or stopped fence refuses every reflex. */
  fencePath: string
  /** Live kill-switch state from `CuaKillSwitchController`. */
  safetyStatus?: () => CuaControlStatus
  findOnPath?: (command: string) => string | null
  runFile?: OrbitReflexRunner
  record?: (entry: OrbitClockInput) => void
  now?: () => number
  /** True while one of our own Electron windows has keyboard focus. */
  isSelfFocused?: () => boolean
  /** Hands keyboard focus back to the app below. Must never throw on a destroyed window. */
  yieldFocus?: () => void | Promise<void>
  wait?: (ms: number) => Promise<void>
}

export interface OrbitReflexBridge {
  run: (action: OrbitReflexAction, options: { readOnly: boolean }) => Promise<OrbitReflexResult>
}

type KeyAction = Exclude<OrbitReflexAction, { kind: 'open_app' }>
type KeyName<A = KeyAction> = A extends KeyAction ? `${A['kind']}.${A['direction']}` : never
type Command = { file: string; args: readonly string[] } | { error: OrbitReflexError }

const DISPATCH_TIMEOUT_MS = 2_000
const FOCUS_HANDOFF_MS = 120

// Static AppleScript. Key codes are layout-independent; zoom uses characters so System Events
// finds the right key on any layout.
const MAC_SCRIPTS: Readonly<Record<KeyName, string>> = {
  'scroll.down': 'tell application "System Events" to key code 121',
  'scroll.up': 'tell application "System Events" to key code 116',
  'tab.next': 'tell application "System Events" to key code 48 using {control down}',
  'tab.previous': 'tell application "System Events" to key code 48 using {control down, shift down}',
  'zoom.in': 'tell application "System Events" to keystroke "+" using {command down}',
  'zoom.out': 'tell application "System Events" to keystroke "-" using {command down}',
  'zoom.reset': 'tell application "System Events" to keystroke "0" using {command down}',
  'nav.back': 'tell application "System Events" to key code 123 using {command down}',
  'nav.forward': 'tell application "System Events" to key code 124 using {command down}'
}

const XDOTOOL_KEYS: Readonly<Record<KeyName, string>> = {
  'scroll.down': 'Next',
  'scroll.up': 'Prior',
  'tab.next': 'ctrl+Tab',
  'tab.previous': 'ctrl+shift+Tab',
  'zoom.in': 'ctrl+plus',
  'zoom.out': 'ctrl+minus',
  'zoom.reset': 'ctrl+0',
  'nav.back': 'alt+Left',
  'nav.forward': 'alt+Right'
}

const keyName = (action: KeyAction): KeyName => `${action.kind}.${action.direction}` as KeyName

function darwinCommand(action: OrbitReflexAction): Command {
  return action.kind === 'open_app'
    ? { file: '/usr/bin/open', args: ['-a', action.app] }
    : { file: '/usr/bin/osascript', args: ['-e', MAC_SCRIPTS[keyName(action)]] }
}

function linuxCommand(action: OrbitReflexAction, findOnPath: (command: string) => string | null): Command {
  if (action.kind === 'open_app') {
    const launcher = findOnPath('gtk-launch')
    return launcher ? { file: launcher, args: [action.app.toLowerCase()] } : { error: 'launcher_unavailable' }
  }
  const xdotool = findOnPath('xdotool')
  return xdotool ? { file: xdotool, args: ['key', '--clearmodifiers', XDOTOOL_KEYS[keyName(action)]] } : { error: 'xdotool_unavailable' }
}

export function reflexCommand(platform: NodeJS.Platform, action: OrbitReflexAction, findOnPath: (command: string) => string | null): Command {
  if (platform === 'darwin') {
    return darwinCommand(action)
  }
  return platform === 'linux' ? linuxCommand(action, findOnPath) : { error: 'unsupported_platform' }
}

const defaultRunner: OrbitReflexRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: DISPATCH_TIMEOUT_MS, windowsHide: true }, error => (error ? reject(error) : resolve()))
  })

function fenceBlock(fencePath: string): OrbitReflexBlock | null {
  try {
    const state = JSON.parse(fs.readFileSync(fencePath, 'utf8'))?.state
    if (state === 'paused') {
      return 'safety_paused'
    }
    return state === 'active' ? null : 'safety_stopped'
  } catch (error) {
    // No fence means no stop was ever requested. Anything unreadable fails closed.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'safety_stopped'
  }
}

function safetyBlock(deps: OrbitReflexDeps, readOnly: unknown): OrbitReflexBlock | null {
  const live = deps.safetyStatus?.()
  if (live === 'paused' || live === 'stopped') {
    return live === 'paused' ? 'safety_paused' : 'safety_stopped'
  }
  // Only an explicit `false` from the renderer's Act mode unlocks the machine.
  return fenceBlock(deps.fencePath) ?? (readOnly === false ? null : 'read_only_mode')
}

/**
 * Key reflexes go to whatever app has keyboard focus. When that is Hermes itself, try to hand focus
 * back once; if our window keeps it, refuse rather than type into Hermes and report success.
 * `open_app` names its target explicitly, so it never needs the hand-off.
 */
async function selfFocusBlock(action: OrbitReflexAction, deps: OrbitReflexDeps): Promise<OrbitReflexBlock | null> {
  if (action.kind === 'open_app' || !deps.isSelfFocused?.()) {
    return null
  }
  try {
    await deps.yieldFocus?.()
  } catch {
    // The re-check below decides.
  }
  await (deps.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(FOCUS_HANDOFF_MS)
  return deps.isSelfFocused() ? 'hud_focused' : null
}

function clockEntry(result: OrbitReflexResult): OrbitClockInput {
  return {
    route: 'reflex',
    action: orbitReflexLabel(result.action),
    outcome: result.ok ? 'ok' : result.blocked ? 'blocked' : 'error',
    obsMs: 0,
    sendMs: 0,
    thinkMs: 0,
    actMs: result.actMs,
    appMs: null,
    checkMs: null,
    totalMs: result.totalMs
  }
}

async function dispatch(action: OrbitReflexAction, deps: OrbitReflexDeps, now: () => number): Promise<Pick<OrbitReflexResult, 'ok' | 'error' | 'actMs'>> {
  const command = reflexCommand(deps.platform, action, deps.findOnPath ?? (() => null))
  if ('error' in command) {
    return { ok: false, error: command.error, actMs: 0 }
  }
  const startedAt = now()
  try {
    await (deps.runFile ?? defaultRunner)(command.file, command.args)
    return { ok: true, actMs: now() - startedAt }
  } catch {
    return { ok: false, error: 'dispatch_failed', actMs: now() - startedAt }
  }
}

export async function runOrbitReflex(action: OrbitReflexAction, options: { readOnly: unknown }, deps: OrbitReflexDeps): Promise<OrbitReflexResult> {
  const now = deps.now ?? (() => performance.now())
  const startedAt = now()
  // The focus hand-off waits up to FOCUS_HANDOFF_MS. The kill-switch can flip in that window, so the
  // safety gate runs again right before dispatch (no check-then-act gap).
  const blocked = safetyBlock(deps, options.readOnly)
    ?? (await selfFocusBlock(action, deps))
    ?? safetyBlock(deps, options.readOnly)
  const outcome = blocked ? { ok: false, blocked, actMs: 0 } : await dispatch(action, deps, now)
  const result: OrbitReflexResult = { ...outcome, action, totalMs: now() - startedAt }
  deps.record?.(clockEntry(result))
  return result
}

export function registerOrbitReflexIpc(ipcMain: IpcMain, deps: OrbitReflexDeps & { isAllowedSender: (event: Electron.IpcMainInvokeEvent) => boolean }) {
  ipcMain.handle('orbit-reflex:run', (event, rawAction: unknown, rawOptions: unknown) => {
    if (!deps.isAllowedSender(event)) {
      throw new Error('Untrusted Orbit reflex sender')
    }
    const action = parseOrbitReflexAction(rawAction)
    if (!action) {
      throw new Error('Invalid Orbit reflex action')
    }
    const readOnly = rawOptions && typeof rawOptions === 'object' ? (rawOptions as { readOnly?: unknown }).readOnly : undefined
    return runOrbitReflex(action, { readOnly }, deps)
  })
}
