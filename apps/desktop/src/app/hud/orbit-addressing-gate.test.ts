import { afterEach, describe, expect, it, vi } from 'vitest'

import { evaluateOrbitAddressing } from './orbit-addressing-gate'

const handsFree = { alwaysOn: true }
const ignored = { decision: 'ignore_ambient', cleanedText: '' }
const accepted = (cleanedText: string) => ({ decision: 'accept', cleanedText })

afterEach(() => vi.useRealTimers())

describe('Orbit addressing in hands-free voice', () => {
  it.each([
    ['Hey Hermes, prüf das.', 'prüf das.'],
    ['Hey Orbit: check this.', 'check this.'],
    ['Show the next step, Orbit.', 'Show the next step'],
    ['Hermes, switch to Sol.', 'switch to Sol.']
  ])('strips a direct address from %s', (input, text) => {
    expect(evaluateOrbitAddressing(input, handsFree)).toEqual(accepted(text))
  })

  it.each(['', 'Hey Orbit!', 'ähm, okay', 'yeah, uh', 'They said hey Hermes yesterday.',
    'Hermes is installed on my Mac.', 'That was a long meeting.', 'pause', 'switch to Sol'])('ignores %j without an address', input => {
    expect(evaluateOrbitAddressing(input, handsFree)).toEqual(ignored)
  })

  it.each([0, 11_999, 12_000])('accepts a meaningful follow-up at %d ms, but not filler', lastAgentTurnMs => {
    const context = { ...handsFree, lastAgentTurnMs }
    expect(evaluateOrbitAddressing('What about the second option?', context)).toEqual(accepted('What about the second option?'))
    expect(evaluateOrbitAddressing('ähm, okay', context)).toEqual(ignored)
  })

  it.each([-1, 12_001, Number.POSITIVE_INFINITY])('rejects an invalid or expired follow-up at %d ms', lastAgentTurnMs => {
    expect(evaluateOrbitAddressing('What about the second option?', { ...handsFree, lastAgentTurnMs })).toEqual(ignored)
  })

  it.each(['ja', 'nein', 'yes', 'now', 'jetzt', 'okay mach', 'go ahead', 'cancel'])('accepts %s as a reply only while waiting for confirmation', input => {
    expect(evaluateOrbitAddressing(input, handsFree)).toEqual(ignored)
    expect(evaluateOrbitAddressing(input, { ...handsFree, awaitingConfirmation: true })).toEqual(accepted(input))
  })

  it('does not turn a question into consent and does not forfeit explicit input', () => {
    expect(evaluateOrbitAddressing('yes?', { ...handsFree, awaitingConfirmation: true, lastAgentTurnMs: 42 })).toEqual(ignored)
    expect(evaluateOrbitAddressing('  okay  ', { alwaysOn: false })).toEqual(accepted('okay'))
  })

  it('uses the optional classifier only for ambiguous addressed speech', async () => {
    const decisionModelCheck = vi.fn(async () => true)
    const options = { decisionModelCheck }
    expect(evaluateOrbitAddressing('The window is open.', handsFree, options)).toEqual(ignored)
    expect(evaluateOrbitAddressing('Hey Hermes, check the window.', handsFree, options)).toEqual(accepted('check the window.'))
    expect(decisionModelCheck).not.toHaveBeenCalled()
    await expect(evaluateOrbitAddressing('Could you check the window?', handsFree, options)).resolves.toEqual(accepted('Could you check the window?'))
    expect(decisionModelCheck).toHaveBeenCalledExactlyOnceWith('Could you check the window?')
  })

  it('ignores a refusal, a rejected check, or a late positive result', async () => {
    vi.useFakeTimers()
    const text = 'Could you check the window?'
    const check = (decisionModelCheck: () => Promise<boolean>) => evaluateOrbitAddressing(text, handsFree, { decisionModelCheck, timeoutMs: 20 })
    await expect(check(async () => false)).resolves.toEqual(ignored)
    await expect(check(async () => { throw new Error('offline') })).resolves.toEqual(ignored)
    let answer!: (result: boolean) => void
    const pending = check(() => new Promise(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(20)
    await expect(pending).resolves.toEqual(ignored)
    answer(true)
    await expect(pending).resolves.toEqual(ignored)
  })
})
