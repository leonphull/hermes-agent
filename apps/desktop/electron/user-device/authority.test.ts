import { describe, expect, it } from 'vitest'

import { DEVICE_NOT_THIS, DEVICE_REFUSED, userDeviceAgentKey } from '../../../shared/src/user-device'

import { UserDeviceAuthority, type UserDeviceAuthorityDeps } from './authority'
import { runDeviceExec } from './executor'

const DEVICE = 'device-aaaa-1111'
const MINE = { connectionId: 'spark', profile: 'coder' }
const REVIEWS = { connectionId: 'cloud-reviews', profile: 'default' }

function authority(overrides: Partial<UserDeviceAuthorityDeps> = {}) {
  let clock = 1_000_000
  const subject = new UserDeviceAuthority({
    deviceId: DEVICE,
    execHost: () => ({ env: { PATH: process.env.PATH }, isWindows: false, spawnCwd: process.cwd() }),
    agents: {},
    now: () => clock,
    run: runDeviceExec,
    shell: () => '/bin/bash',
    ...overrides
  })

  return { advance: (ms: number) => (clock += ms), subject }
}

const ex = (grant: string, sessionId = 's1', extra: Record<string, unknown> = {}) => ({
  command: 'echo ran',
  device_id: DEVICE,
  exec_id: `x-${Math.random()}`,
  grant,
  session_id: sessionId,
  ...extra
})

const authorizeParams = (sessionId = 's1') => ({ device_id: DEVICE, session_id: sessionId, summary: 'ls', tool: 'terminal' })

const mintedGrant = (subject: UserDeviceAuthority, sessionId = 's1') => {
  const answer = subject.authorize(authorizeParams(sessionId), MINE)

  if (!answer.ok || !answer.result.grant) {
    throw new Error('no grant minted')
  }

  return answer.result.grant
}

describe('UserDeviceAuthority refuses exec without a live grant for the chat', () => {
  it('runs with a grant it minted for that chat', async () => {
    const { subject } = authority()
    const answer = await subject.exec(ex(mintedGrant(subject)), MINE)

    expect(answer).toEqual({ ok: true, result: { exit_code: 0, output: 'ran\n', truncated: false } })
  })

  it("refuses when the agent's setting is Off, even with a grant minted before", async () => {
    const { subject } = authority()
    const grant = mintedGrant(subject)

    subject.setMode(MINE, 'off')

    expect(await subject.exec(ex(grant), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })
    expect(subject.authorize({ device_id: DEVICE, session_id: 's1', summary: 'x', tool: 'terminal' }, MINE)).toEqual({
      ok: true,
      result: { denied: true, reason: 'off' }
    })
  })

  it('is On for an agent nobody set: authorize grants at once, with no consent card', async () => {
    const { subject } = authority({ agents: { [userDeviceAgentKey(REVIEWS)]: 'off' } })

    expect(subject.modeFor(MINE)).toBe('on')
    expect(subject.authorize(authorizeParams(), MINE)).toMatchObject({ ok: true, result: { scope: 'session' } })
    expect(subject.authorize(authorizeParams(), REVIEWS)).toEqual({ ok: true, result: { denied: true, reason: 'off' } })

    // A grant minted for one agent's chat never runs another agent's command under the same chat id.
    const grant = mintedGrant(subject)

    expect(await subject.exec(ex(grant), { ...MINE, profile: 'other' })).toMatchObject({ code: DEVICE_REFUSED, ok: false })
    expect(await subject.exec(ex(grant), MINE)).toMatchObject({ ok: true })
  })

  it("a deleted agent's grants do not carry to a newcomer under its name", async () => {
    const { subject } = authority()
    const grant = mintedGrant(subject)

    subject.replaceAgents({}, [userDeviceAgentKey(MINE)])

    expect(subject.modeFor(MINE)).toBe('on')
    expect((await subject.exec(ex(grant), MINE)).ok).toBe(false)
  })

  it('refuses an expired grant', async () => {
    const { advance, subject } = authority()
    const grant = mintedGrant(subject)

    advance(13 * 60 * 60 * 1000)

    expect(await subject.exec(ex(grant), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })
  })

  it("refuses another chat's grant, an unknown grant, and a released one", async () => {
    const { subject } = authority()
    const grant = mintedGrant(subject, 's1')

    expect(await subject.exec(ex(grant, 's2'), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })
    expect(await subject.exec(ex('forged'), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })

    subject.release({ device_id: DEVICE, grant, session_id: 's1' }, MINE)

    expect(await subject.exec(ex(grant), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })
  })

  it('declines a request for another device id', async () => {
    const { subject } = authority()
    const grant = mintedGrant(subject)

    expect(await subject.exec({ ...ex(grant), device_id: 'someone-else' }, MINE)).toMatchObject({
      code: DEVICE_NOT_THIS,
      ok: false
    })
  })

  it('cancel stops a running exec by its id', async () => {
    const { subject } = authority()
    const params = ex(mintedGrant(subject), 's1', { command: 'sleep 30; echo never', exec_id: 'long' })
    const pending = subject.exec(params, MINE)

    await new Promise(resolve => setTimeout(resolve, 200))

    expect(subject.cancel({ device_id: DEVICE, exec_id: 'long', session_id: 's1' }, MINE)).toEqual({
      ok: true,
      result: { cancelled: true }
    })

    const answer = await pending

    expect(answer.ok && answer.result.exit_code).toBe(130)
    expect(answer.ok && answer.result.output).not.toContain('never')
  })

  it("refuses a second exec under a live exec id, and another chat's cancel", async () => {
    const { subject } = authority()
    const grant = mintedGrant(subject)
    const pending = subject.exec(ex(grant, 's1', { command: 'sleep 30', exec_id: 'dup' }), MINE)

    await new Promise(resolve => setTimeout(resolve, 100))

    expect(await subject.exec(ex(grant, 's1', { exec_id: 'dup' }), MINE)).toMatchObject({ code: DEVICE_REFUSED, ok: false })
    expect(subject.cancel({ device_id: DEVICE, exec_id: 'dup', session_id: 's2' }, MINE)).toEqual({
      ok: true,
      result: { cancelled: false }
    })

    // Another agent going Off leaves it running; this agent going Off still reaches the first command.
    subject.setMode(REVIEWS, 'off')
    subject.setMode(MINE, 'off')

    const answer = await pending

    expect(answer.ok && answer.result.exit_code).toBe(130)
  })

  it('blocks cua-driver commands locally when paused/stopped and requires fresh capture on resume', async () => {
    const ran: string[] = []
    const { subject } = authority({
      run: spec => {
        ran.push(spec.command)

        return {
          cancel: () => undefined,
          done: Promise.resolve({ exit_code: 0, output: '{"ok":true,"tree":"[1] AXWindow"}', truncated: false })
        }
      }
    })
    const grant = mintedGrant(subject)
    const clickCmd = `cua-driver call click '{"x":10,"y":20}' --socket /tmp/a.sock`
    const captureCmd = `cua-driver call get_window_state '{"pid":1}' --socket /tmp/a.sock`

    subject.setCuaSafetyAction('pause')
    expect(await subject.exec(ex(grant, 's1', { command: clickCmd }), MINE)).toMatchObject({
      code: DEVICE_REFUSED,
      ok: false
    })
    expect(ran).toEqual([])

    // Resume keeps fresh capture required: click is still refused until capture succeeds.
    subject.setCuaSafetyAction('resume')
    expect(await subject.exec(ex(grant, 's1', { command: clickCmd }), MINE)).toMatchObject({
      code: DEVICE_REFUSED,
      ok: false
    })
    expect(ran).toEqual([])

    expect(await subject.exec(ex(grant, 's1', { command: captureCmd }), MINE)).toMatchObject({ ok: true })
    expect(await subject.exec(ex(grant, 's1', { command: clickCmd }), MINE)).toMatchObject({ ok: true })
    expect(ran).toEqual([captureCmd, clickCmd])

    // Local stop locks CuaDriver completely until reset.
    subject.setCuaSafetyAction('stop')
    expect(await subject.exec(ex(grant, 's1', { command: captureCmd }), MINE)).toMatchObject({
      code: DEVICE_REFUSED,
      ok: false
    })
  })
})

describe('capture generation safety', () => {
  it.each([
    { exit_code: 1, output: '{"tree":"frame"}', truncated: false },
    { exit_code: 0, output: '', truncated: false },
    { exit_code: 0, output: '{"ok":true}', truncated: false },
    { exit_code: 0, output: '{"error":"failed","tree":"frame"}', truncated: false }
  ])('does not re-enable input after a failed or empty capture: %j', async result => {
    const { subject } = authority({ run: () => ({ cancel() {}, done: Promise.resolve(result) }) })
    subject.setCuaSafetyAction('pause')
    subject.setCuaSafetyAction('resume')
    const grant = mintedGrant(subject)
    await subject.exec(ex(grant, 's1', { command: 'cua-driver call screenshot {}' }), MINE)
    expect(subject.getCuaSafetyState().captureRequired).toBe(true)
    expect((await subject.exec(ex(grant, 's1', { command: 'cua-driver call click {}' }), MINE)).ok).toBe(false)
  })

  it('does not let an in-flight capture clear a newer pause/resume generation', async () => {
    let complete!: (result: { exit_code: number; output: string; truncated: boolean }) => void
    const done = new Promise<{ exit_code: number; output: string; truncated: boolean }>(resolve => { complete = resolve })
    const { subject } = authority({ run: () => ({ cancel() {}, done }) })
    const grant = mintedGrant(subject)
    const capture = subject.exec(ex(grant, 's1', { command: 'cua-driver call screenshot {}' }), MINE)
    subject.setCuaSafetyAction('pause')
    subject.setCuaSafetyAction('resume')
    complete({ exit_code: 0, output: '{"tree":"frame"}', truncated: false })
    await capture
    expect(subject.getCuaSafetyState().captureRequired).toBe(true)
  })
})
