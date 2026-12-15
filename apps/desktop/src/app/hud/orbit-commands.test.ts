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

  it.each([
    ['scroll runter', { kind: 'scroll', direction: 'down' }], ['Seite runter.', { kind: 'scroll', direction: 'down' }],
    ['runter scrollen', { kind: 'scroll', direction: 'down' }], ['scroll down', { kind: 'scroll', direction: 'down' }],
    ['page down', { kind: 'scroll', direction: 'down' }], ['scroll hoch', { kind: 'scroll', direction: 'up' }],
    ['seite hoch', { kind: 'scroll', direction: 'up' }], ['hoch scrollen', { kind: 'scroll', direction: 'up' }],
    ['scroll up', { kind: 'scroll', direction: 'up' }], ['page up', { kind: 'scroll', direction: 'up' }],
    ['nächster Tab', { kind: 'tab', direction: 'next' }], ['next tab', { kind: 'tab', direction: 'next' }],
    ['vorheriger tab', { kind: 'tab', direction: 'previous' }], ['previous tab', { kind: 'tab', direction: 'previous' }],
    ['prev tab', { kind: 'tab', direction: 'previous' }], ['zoom rein', { kind: 'zoom', direction: 'in' }],
    ['zoom in', { kind: 'zoom', direction: 'in' }], ['zoom raus', { kind: 'zoom', direction: 'out' }],
    ['zoom out', { kind: 'zoom', direction: 'out' }], ['zoom zurück', { kind: 'zoom', direction: 'reset' }],
    ['zoom zurueck', { kind: 'zoom', direction: 'reset' }], ['reset zoom', { kind: 'zoom', direction: 'reset' }],
    ['geh zurück', { kind: 'nav', direction: 'back' }], ['gehe zurück', { kind: 'nav', direction: 'back' }],
    ['geh zurueck', { kind: 'nav', direction: 'back' }], ['gehe zurueck', { kind: 'nav', direction: 'back' }],
    ['go back', { kind: 'nav', direction: 'back' }], ['vorwärts', { kind: 'nav', direction: 'forward' }],
    ['vorwaerts', { kind: 'nav', direction: 'forward' }], ['go forward', { kind: 'nav', direction: 'forward' }],
    ['Hey Orbit, scroll runter!', { kind: 'scroll', direction: 'down' }],
    ['zurück', { kind: 'nav', direction: 'back' }], ['zurueck', { kind: 'nav', direction: 'back' }],
    ['Zurück.', { kind: 'nav', direction: 'back' }], ['Hey Hermes, zurück', { kind: 'nav', direction: 'back' }]
  ])('maps %s to a 0-LLM desktop reflex', (input, action) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'reflex', action })
  })

  it.each([
    ['öffne Safari', 'Safari'], ['oeffne Notes', 'Notes'], ['open Visual Studio Code', 'Visual Studio Code'],
    ['Hey Orbit, open Google Chrome.', 'Google Chrome'], ['öffne Notion+', 'Notion+'], ['open Safari', 'Safari'],
    ['open safari', 'safari'], ['öffne Google Chrome', 'Google Chrome'], ['öffne 1Password', '1Password'],
    ['open Activity Monitor', 'Activity Monitor'], ['open visual studio code', 'visual studio code'],
    ['open VS Code', 'VS Code'], ['open iTerm 2', 'iTerm 2'], ['open google chrome', 'google chrome']
  ])('maps %s to an allowlisted app launch', (input, app) => {
    expect(parseOrbitCommand(input)).toEqual({ type: 'reflex', action: { kind: 'open_app', app } })
  })

  it.each([
    'open Safari search X', 'open Chrome find pricing', 'öffne Safari such nach Wetter', 'open Notes write hello',
    'open Safari go', 'open Mail send', 'öffne Chrome suche', 'open Notes for me', 'open Finder in Downloads',
    'open Slack to Max', 'öffne Mail mit Anhang', 'open Safari pricing', 'open Chrome tab', 'zurück?', 'zurueck?'
  ])('rejects the compound or questioning command %s', input => {
    expect(parseOrbitCommand(input)).toBeNull()
  })

  // Codex re-review: a multi-word name is an app only when it is a known app, whatever its casing.
  it.each([
    'open chrome tab', 'open Chrome tab', 'open CHROME TAB', 'open safari pricing', 'open 1Password settings',
    'open Safari search X', 'öffne Chrome such nach Y', 'open tab', 'open settings', 'open it', 'öffne das',
    'open 1Password 8', 'öffne Notion+ 2'
  ])('lets the agent handle %s instead of launching an app', input => {
    expect(parseOrbitCommand(input)).toBeNull()
  })

  it.each([
    'open Safari and search for X', 'öffne Safari und suche nach X', 'open Safari and Mail', 'open Safari then Mail',
    'open ../etc/passwd', 'open /Applications/Calculator.app', 'open C:\\Windows\\cmd', 'open "Safari"', "open 'Safari'",
    'open Safari; rm -rf ~', 'open $(whoami)', 'open `id`', 'open Safari | tee', 'open Safari && ls', 'open a b c d',
    'open the settings', 'öffne die Datei', 'open .hidden', 'open Safari..app', 'open https://example.com',
    'open ' + 'a'.repeat(50), 'open Safari?', 'scroll down?', 'kannst du runter scrollen?',
    'close tab', 'tab schließen', 'delete', 'delete the file', 'send', 'send it', 'quit', 'shutdown', 'open delete',
    'scroll down and delete everything', 'zoom in on the chart'
  ])('never treats %s as a desktop reflex', input => {
    expect(parseOrbitCommand(input)?.type).not.toBe('reflex')
  })

  it.each(['erklär das kurz', 'fasse zusammen', 'please explain this briefly', 'Hey Orbit, switch to Sol.', 'clear overlay'])('skips capture for %s', input => {
    expect(shouldSkipScreenshot(input)).toBe(true)
  })

  it.each(['erklär das auf dem Bildschirm', 'summarize the screenshot', 'beschreib die markierte Zeile', 'explain the selected text', 'click it'])('keeps visual context for %s', input => {
    expect(shouldSkipScreenshot(input)).toBe(false)
  })
})
