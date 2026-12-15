// Electron main's authority over "Execution on this computer": each agent's
// mode, the grants it minted ({grant → agent, session, scope, expiry}) and the
// commands it is running. Every `device.*` request the renderer relays is judged
// here, for the agent the request came from: only this module mints a grant and
// `exec` refuses any grant it did not mint for that agent's chat. Whether a
// command may run at all is the backend's command approvals, as for any other.
import crypto from 'node:crypto'

import {
  agentUserDeviceMode,
  DEVICE_CANNOT_RUN,
  DEVICE_NOT_THIS,
  DEVICE_REFUSED,
  type DeviceAuthorizeRequestParams,
  type DeviceAuthorizeResult,
  type DeviceCancelRequestParams,
  type DeviceCancelResult,
  type DeviceExecRequestParams,
  type DeviceExecResult,
  type DeviceGrantScope,
  type DeviceReleaseRequestParams,
  type DeviceReleaseResult,
  isUserDeviceMachineKey,
  type UserDeviceAgent,
  userDeviceAgentKey,
  type UserDeviceAnswer,
  type UserDeviceAuthorizeAnswer,
  type UserDeviceMode,
  withAgentUserDeviceMode,
  withoutUserDeviceMachine
} from '../../../shared/src/user-device'
import {
  type CuaPoint,
  type CuaSafetyAction,
  isCuaCaptureCommand,
  isCuaDriverCommand,
  isCuaInputCommand,
  isCuaPointerCommand
} from '../cua-killswitch'
import { validCaptureOutput } from '../cua-killswitch/capture'

import { type CuaCaptureTargets, extractCaptureTargets, resolveCuaCursorTarget } from './cua-cursor-targets'
import type { DeviceExecSpec, RunningDeviceExec } from './executor'

/** How long a grant lives: one chat's working day. */
export const GRANT_TTL_S = 12 * 60 * 60

const DEFAULT_TIMEOUT_S = 180
const MAX_TIMEOUT_S = 24 * 60 * 60

export const GIT_BASH_NEEDED =
  'Git for Windows is needed to run commands on this computer. Install it from https://git-scm.com/download/win, then restart Hermes.'

export const BASH_NEEDED = 'Bash is needed to run commands on this computer. Install it, then restart Hermes.'

/** A command in flight, with the chat whose grant started it: only that chat may cancel it. */
interface Running {
  agent: string
  exec: RunningDeviceExec
  isCua: boolean
  sessionId: string
}

interface Grant {
  agent: string
  sessionId: string
  scope: DeviceGrantScope
  expiresAt: number
}

export interface UserDeviceAuthorityDeps {
  deviceId: string
  /** Agents whose mode is not the default, by userDeviceAgentKey. */
  agents: Record<string, UserDeviceMode>
  /** The shell `exec` spawns; null when none is installed. */
  shell: () => null | string
  /** Everything of the spawn spec that is the host's, not the request's. */
  execHost: () => Pick<DeviceExecSpec, 'env' | 'isWindows' | 'spawnCwd'>
  run: (spec: DeviceExecSpec) => RunningDeviceExec
  now?: () => number
  onCuaActivity?: () => void
  onCuaPointer?: (point: CuaPoint | null, options?: { clicking?: boolean; action?: string }) => void
}

const refuse = (message: string) => ({ code: DEVICE_REFUSED, message, ok: false }) as const
const notThis = () => ({ code: DEVICE_NOT_THIS, message: 'This window is a different device.', ok: false }) as const
const TURNED_OFF = 'Execution on this computer is turned off for this agent.'

/** The key of requests from *agent*'s machine that did not name their agent. */
const unknownOwnerKey = (agent: UserDeviceAgent) =>
  userDeviceAgentKey({ connectionId: agent.connectionId, profile: null })

export class UserDeviceAuthority {
  private grants = new Map<string, Grant>()
  private running = new Map<string, Running>()
  private agentModes: Record<string, UserDeviceMode>
  private readonly now: () => number
  private cuaState: 'active' | 'paused' | 'stopped' = 'active'
  private cuaCaptureRequired = false
  private cuaTargets: CuaCaptureTargets | null = null
  private cuaGeneration = 0

  constructor(private readonly deps: UserDeviceAuthorityDeps) {
    this.agentModes = { ...deps.agents }
    this.now = deps.now ?? Date.now
  }

  /**
   * Local pre-CuaDriver safety control: pauses or locks CuaDriver in Electron
   * immediately without waiting on the gateway, cancelling any in-flight
   * `cua-driver` process and requiring a fresh capture after Resume.
   */
  setCuaSafetyAction(action: CuaSafetyAction): { captureRequired: boolean; state: 'active' | 'paused' | 'stopped' } {
    this.cuaGeneration += 1

    if (action === 'stop') {
      this.cuaState = 'stopped'
      this.cuaCaptureRequired = true
      this.cancelRunningCua()
    } else if (action === 'pause') {
      this.cuaState = 'paused'
      this.cuaCaptureRequired = true
      this.cancelRunningCua()
    } else if (action === 'resume') {
      if (this.cuaState === 'paused') {
        this.cuaState = 'active'
        this.cuaCaptureRequired = true
      }
    } else if (action === 'reset') {
      this.cuaState = 'active'
      this.cuaCaptureRequired = false
    }

    return this.getCuaSafetyState()
  }

  getCuaSafetyState(): { captureRequired: boolean; state: 'active' | 'paused' | 'stopped' } {
    return { captureRequired: this.cuaCaptureRequired, state: this.cuaState }
  }

  private cancelRunningCua() {
    for (const entry of this.running.values()) {
      if (entry.isCua) {
        entry.exec.cancel()
      }
    }
  }

  get agents(): Record<string, UserDeviceMode> {
    return { ...this.agentModes }
  }

  modeFor(agent: UserDeviceAgent): UserDeviceMode {
    return agentUserDeviceMode({ agents: this.agentModes }, agent)
  }

  /**
   * A mode change revokes that agent's grants (and those of requests from that machine whose owner is
   * unknown, judged by its strictest setting); Off also stops what they are running.
   */
  setMode(agent: UserDeviceAgent, mode: UserDeviceMode) {
    if (mode === this.modeFor(agent)) {
      return
    }

    const revoked = new Set([userDeviceAgentKey(agent), unknownOwnerKey(agent)])

    this.agentModes = withAgentUserDeviceMode(this.agentModes, agent, mode)
    this.revoke(key => revoked.has(key), mode === 'off')
  }

  /**
   * *agents* is the new saved table: agents that left it (deleted, renamed, their connection removed or
   * pointed at another machine) lose their grants and running commands, so a newcomer under the same name
   * starts on the default.
   */
  replaceAgents(agents: Record<string, UserDeviceMode>, gone: Iterable<string>) {
    const revoked = new Set(gone)

    this.agentModes = { ...agents }
    this.revoke(key => revoked.has(key), true)
  }

  /**
   * The connection *connectionId* was removed or pointed at another machine: every agent there loses its
   * setting, grants and running commands, whether or not it had a saved setting (an Ask agent has none).
   * Returns the new saved table.
   */
  forgetMachine(connectionId: string): Record<string, UserDeviceMode> {
    this.agentModes = withoutUserDeviceMachine(this.agentModes, connectionId)
    this.revoke(key => isUserDeviceMachineKey(key, connectionId), true)

    return this.agents
  }

  private revoke(revoked: (key: string) => boolean, stop: boolean) {
    for (const [grant, entry] of this.grants) {
      if (revoked(entry.agent)) {
        this.grants.delete(grant)
      }
    }

    if (stop) {
      for (const entry of this.running.values()) {
        if (revoked(entry.agent)) {
          entry.exec.cancel()
        }
      }
    }
  }

  cancelAll() {
    for (const { exec } of this.running.values()) {
      exec.cancel()
    }
  }

  private foreign(deviceId: string) {
    return deviceId !== this.deps.deviceId
  }

  /** Off: denied. On: a session grant now; the backend's command approvals still gate each command. */
  authorize(params: DeviceAuthorizeRequestParams, agent: UserDeviceAgent): UserDeviceAuthorizeAnswer {
    if (this.foreign(params.device_id)) {
      return notThis()
    }

    if (this.modeFor(agent) === 'off') {
      return { ok: true, result: { denied: true, reason: 'off' } }
    }

    return { ok: true, result: this.mint(agent, params.session_id) }
  }

  private mint(agent: UserDeviceAgent, sessionId: string): DeviceAuthorizeResult {
    const grant = crypto.randomBytes(24).toString('base64url')
    const scope: DeviceGrantScope = 'session'
    const ttl = GRANT_TTL_S

    this.grants.set(grant, {
      agent: userDeviceAgentKey(agent),
      expiresAt: this.now() + ttl * 1000,
      scope,
      sessionId
    })

    return { expires_in_s: ttl, grant, scope }
  }

  /** Null when the grant lets `agent`'s `sessionId` run; else why not. */
  private grantProblem(grant: string, agent: UserDeviceAgent, sessionId: string): null | string {
    const entry = this.grants.get(grant)

    if (!entry) {
      return 'Unknown grant: the user has not allowed this action.'
    }

    if (entry.expiresAt <= this.now()) {
      this.grants.delete(grant)

      return 'The grant has expired.'
    }

    return entry.sessionId === sessionId && entry.agent === userDeviceAgentKey(agent)
      ? null
      : 'The grant belongs to another chat.'
  }

  private cuaProblem(command: string): string | null {
    if (this.cuaState === 'stopped') {
      return 'Computer Use was stopped locally by kill-switch.'
    }
    if (this.cuaState === 'paused') {
      return 'Computer Use is paused locally until explicit Resume.'
    }
    return this.cuaCaptureRequired && isCuaInputCommand(command)
      ? 'Fresh capture is required after resume before sending coordinate input.' : null
  }

  private completeCapture(command: string, generation: number, result: DeviceExecResult): void {
    if (isCuaCaptureCommand(command) && result.exit_code === 0 && validCaptureOutput(result.output) &&
      generation === this.cuaGeneration && this.cuaState === 'active') {
      this.cuaCaptureRequired = false
      this.cuaTargets = extractCaptureTargets(result.output) ?? this.cuaTargets
    }
  }

  async exec(params: DeviceExecRequestParams, agent: UserDeviceAgent): Promise<UserDeviceAnswer<DeviceExecResult>> {
    if (this.foreign(params.device_id)) {
      return notThis()
    }

    if (this.modeFor(agent) === 'off') {
      return refuse(TURNED_OFF)
    }

    const problem = this.grantProblem(params.grant, agent, params.session_id)

    if (problem) {
      return refuse(problem)
    }

    // The backend names each exec; a reused live id would orphan the first one from cancel and Off.
    if (this.running.has(params.exec_id)) {
      return refuse('A command with this exec id is already running.')
    }

    const isCua = isCuaDriverCommand(params.command)

    const cuaProblem = isCua ? this.cuaProblem(params.command) : null
    if (cuaProblem) {
      return refuse(cuaProblem)
    }

    const shell = this.deps.shell()

    const host = this.deps.execHost()

    if (!shell) {
      return { code: DEVICE_CANNOT_RUN, message: host.isWindows ? GIT_BASH_NEEDED : BASH_NEEDED, ok: false }
    }

    const timeoutS = Math.min(Math.max(Number(params.timeout_s) || DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S)

    const captureGeneration = this.cuaGeneration
    const pointerAction = isCua && isCuaPointerCommand(params.command)
    if (isCua) {
      this.deps.onCuaActivity?.()
    }
    if (isCua) {
      const resolved = resolveCuaCursorTarget(params.command, this.cuaTargets)
      if (resolved && (pointerAction || resolved.point || resolved.action === 'typing')) {
        this.deps.onCuaPointer?.(resolved.point, { clicking: resolved.clicking, action: resolved.action })
      }
    }

    const running = this.deps.run({
      ...host,
      command: params.command,
      cwd: params.cwd,
      login: params.login === true,
      shell,
      stdin: params.stdin,
      timeoutMs: timeoutS * 1000
    })

    this.running.set(params.exec_id, {
      agent: userDeviceAgentKey(agent),
      exec: running,
      isCua,
      sessionId: params.session_id
    })

    try {
      const result = await running.done

      if (isCua) {
        this.completeCapture(params.command, captureGeneration, result)
      }

      return { ok: true, result }
    } finally {
      this.running.delete(params.exec_id)
    }
  }

  cancel(params: DeviceCancelRequestParams, agent: UserDeviceAgent): UserDeviceAnswer<DeviceCancelResult> {
    if (this.foreign(params.device_id)) {
      return notThis()
    }

    const entry = this.running.get(params.exec_id)
    const owned = entry?.sessionId === params.session_id && entry.agent === userDeviceAgentKey(agent)

    if (owned) {
      entry.exec.cancel()
    }

    return { ok: true, result: { cancelled: owned } }
  }

  release(params: DeviceReleaseRequestParams, agent: UserDeviceAgent): UserDeviceAnswer<DeviceReleaseResult> {
    if (this.foreign(params.device_id)) {
      return notThis()
    }

    const entry = this.grants.get(params.grant)
    const released = Boolean(
      entry && entry.sessionId === params.session_id && entry.agent === userDeviceAgentKey(agent)
    )

    if (released) {
      this.grants.delete(params.grant)
    }

    return { ok: true, result: { released } }
  }
}