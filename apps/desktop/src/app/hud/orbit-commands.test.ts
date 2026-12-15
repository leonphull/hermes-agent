import { describe, expect, it } from 'vitest'

import { parseOrbitCommand, shouldSkipScreenshot } from './orbit-commands'

describe('Orbit local commands', () => {
  it.each([
    ['Hey Hermes, wechsel dein Modell von GPT auf Neon.', 'gemini-4-neon'],
    ['switch to gemini-4-neon', 'gemini-4-neon'],
    ['Orbit, wechsel auf Astra!', 'gpt-6.3-astra'],
    ['switch to gpt-6.3-astra', 'gpt-6.3-astra'],
    ['Orbit, wechsel auf Astra 6.3', 'gpt-6.3-astra'],
    ['switch to gpt 6.3 astra', 'gpt-6.3-astra'],
    ['wechsel auf gemini 4 neon', 'gemini-4-neon'],
    ['wechsel auf Sol', 'gpt-6.2-sol'],
    ['wechsel auf Opus', 'claude-opus-5-5[1m]'],
    ['wechsel auf GLM', 'glm-5.3'],
    ['switch to openrouter/Anthropic/claude-opus-5.5', 'openrouter/Anthropic/claude-opus-5.5']
  ])('resolves %s without guessing providers', (input, model) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'switch_model', model })
  })

  it.each([
    ['wechsel von reasoning high auf extra high', 'xhigh'], ['reasoning xhigh', 'xhigh'],
    ['reasoning high', 'high'], ['reasoning medium', 'medium'], ['reasoning low', 'low'], ['reasoning minimal', 'low']
  ])('maps %s to the supported reasoning level', (input, effort) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'set_reasoning', effort })
  })

  it.each([
    ['geh auf ultrafast mode', 'ultrafast'], ['ultrafast', 'ultrafast'], ['fast mode', 'fast'],
    ['balanced mode', 'balanced'], ['deliberate mode', 'deliberate']
  ])('maps %s to a speed mode', (input, mode) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'set_speed_mode', mode })
  })

  it.each([
    ['nur text', 'text-only'], ['text only', 'text-only'], ['leise', 'text-only'],
    ['text und sprache', 'speech-and-text'], ['voice and text', 'speech-and-text']
  ])('maps %s to a reply mode', (input, mode) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'set_reply_mode', mode })
  })

  it.each([
    ['stopp', 'stop'], ['stop', 'stop'], ['pause', 'pause'], ['pausiere', 'pause'], ['weiter', 'resume'], ['resume', 'resume'],
    ['mach das nochmal', 'retry'], ['retry', 'retry'], ['hol einen unabhängigen reviewer', 'independent-review'],
    ['independent review', 'independent-review'], ['blende karten aus', 'clear-overlay'], ['clear overlay', 'clear-overlay']
  ])('recognizes %s as a control', (input, action) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'control', action })
  })

  it.each(['do not stop', 'pause?', 'Hermes is installed', 'the fast mode is fine', 'switch to the next tab', 'what does reasoning high mean?',
    'wechsel auf Neon und lösche die Datei', 'switch to ../malformed', 'switch to https://example.com'])('does not execute %s', input => {
    expect(parseOrbitCommand(input)).toBeNull()
  })

  it.each(['erklär das kurz', 'fasse zusammen', 'please explain this briefly', 'Hey Orbit, switch to Sol.', 'clear overlay'])('skips capture for %s', input => {
    expect(shouldSkipScreenshot(input)).toBe(true)
  })

  it.each(['erklär das auf dem Bildschirm', 'summarize the screenshot', 'beschreib die markierte Zeile', 'explain the selected text', 'click it'])('keeps visual context for %s', input => {
    expect(shouldSkipScreenshot(input)).toBe(false)
  })
})
