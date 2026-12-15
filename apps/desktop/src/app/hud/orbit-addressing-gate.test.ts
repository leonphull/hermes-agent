import { describe, expect, it } from 'vitest'

import { evaluateOrbitAddressing } from './orbit-addressing-gate'

const ignored = { decision: 'ignore_ambient', cleanedText: '' }
const accepted = (cleanedText: string) => ({ decision: 'accept', cleanedText })

describe.each([true, false])('Orbit direct speech (openPanel=%s)', openPanel => {
  const context = { alwaysOn: true, agentNames: ['Alfred'], openPanel }

  it.each(['Hörst du mich?', 'Mach das bitte für mich', 'Öffne Phullcutz', 'Wechsel auf Astra 6.3', 'Zeig mir die Preise'])('accepts %s without a wake word', text => {
    expect(evaluateOrbitAddressing(text, context)).toEqual(accepted(text))
  })

  it.each(['', 'ähm, okay', 'hm', 'ok', 'Hey Gloria, komm her', 'Rabia, schick mir die Datei', 'Marly, komm her',
    'Hallo, hier ist Leon', 'Ich ruf dich zurück', 'Warte mal kurz', 'Bin gleich da'])('ignores %j as filler or background speech', text => {
    expect(evaluateOrbitAddressing(text, context)).toEqual(ignored)
  })

  it('strips optional addresses and lets them override room phrases, but not third-party addresses', () => {
    expect(evaluateOrbitAddressing('Hey Alfred, warte kurz', context)).toEqual(accepted('warte kurz'))
    expect(evaluateOrbitAddressing('Orbit, bin gleich da', context)).toEqual(accepted('bin gleich da'))
    expect(evaluateOrbitAddressing('Hey Gloria, ja, Alfred', context)).toEqual(ignored)
  })

  it('keeps confirmations and questions distinct', () => {
    expect(evaluateOrbitAddressing('ja', context)).toEqual(ignored)
    expect(evaluateOrbitAddressing('ja', { ...context, awaitingConfirmation: true })).toEqual(accepted('ja'))
    expect(evaluateOrbitAddressing('ja?', { ...context, awaitingConfirmation: true })).toEqual(ignored)
  })
})

it('leaves explicit capture outside ambient-talk filtering', () => {
  expect(evaluateOrbitAddressing('  okay  ', { alwaysOn: false })).toEqual(accepted('okay'))

})

it('ignores STT bracketed background-noise tags and strips them from real speech', () => {
  expect(evaluateOrbitAddressing('[background noise]', { alwaysOn: true })).toEqual({ decision: 'ignore_ambient', cleanedText: '' })
  expect(evaluateOrbitAddressing('(keyboard clicking)', { alwaysOn: true })).toEqual({ decision: 'ignore_ambient', cleanedText: '' })
  expect(evaluateOrbitAddressing('[silence] [music]', { alwaysOn: true })).toEqual({ decision: 'ignore_ambient', cleanedText: '' })
  expect(evaluateOrbitAddressing('[background noise] Klick mal oben links', { alwaysOn: true })).toEqual({
    decision: 'accept',
    cleanedText: 'Klick mal oben links'
  })
})
