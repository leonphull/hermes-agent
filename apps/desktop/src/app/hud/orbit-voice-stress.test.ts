// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $profiles } from '@/store/profile'

import { prepareVoiceFinal, voiceApprovalReply } from '../chat/composer/hooks/voice-conversation-listener'
import { MAIN_COMPOSER_SCOPE } from '../chat/composer/scope'

import { evaluateOrbitAddressing } from './orbit-addressing-gate'
import { orbitWakeAddress, orbitWakePrefix, parseOrbitCommand, shouldSkipScreenshot } from './orbit-commands'
import { $orbitMicSensitivity, $orbitReplyMode, $orbitSpeechPaused, $orbitSpeedMode } from './orbit-prefs'
import { useHudAgentNames } from './use-hud-agent-names'
import { useHudInput } from './use-hud-input'
import { useHudVoicePipeline } from './use-hud-voice-pipeline'

const { request, confirm, stopSpeech } = vi.hoisted(() => ({ request: vi.fn(), confirm: vi.fn(), stopSpeech: vi.fn() }))
vi.mock('@/store/gateway', async original => ({ ...await original<object>(), requestGatewayForAgent: request }))
vi.mock('@/store/session-states', async original => ({
  ...await original<object>(), knownOwnerForSession: () => ({ connectionId: 'owner-remote', profile: 'research' })
}))
vi.mock('@/lib/guarded-model-switch', () => ({ surfaceModelSwitchConfirm: confirm }))
vi.mock('@/lib/voice-playback', async original => ({ ...await original<object>(), stopVoicePlayback: stopSpeech }))

const handsFree = { alwaysOn: true, lastAgentTurnMs: 2000, agentNames: ['Alfred'] }
const ignored = { decision: 'ignore_ambient', cleanedText: '' }
const accepted = (cleanedText: string) => ({ decision: 'accept', cleanedText })

describe('Orbit office voice: wake names', () => {
  it.each([
    ['Alfred', 'Hey Alfred, wechsel mal auf Neon', 'wechsel mal auf Neon'],
    ['Alfred', 'Alfred, geh auf Ultrafast', 'geh auf Ultrafast'],
    ['Alfred', 'Mach das nochmal, Alfred', 'Mach das nochmal'],
    ['Figaro', 'Hey Figaro, switch to Neon', 'switch to Neon'],
    ['Robin', 'Robin, clear the overlay!', 'clear the overlay!'],
    ['Herr Alfred', 'Hey Herr   Alfred switch to Neon', 'switch to Neon'],
    ['Herr Alfred', 'Sprich wieder, Herr Alfred.', 'Sprich wieder'],
    ['A(l)fred+', 'Hey A(l)fred+, pause', 'pause'],
    ['A[1].*', 'A[1].*, mach weiter', 'mach weiter'],
    ['Bot?', 'Hey Bot?, leise', 'leise'],
    ['  Fréd   Ops  ', 'Hey, Fre\u0301d Ops, nur text', 'nur text'],
    ['Alfred', 'Hey Hermes, hörst du mich?', 'hörst du mich?'],
    ['Alfred', 'Orbit, show the next option', 'show the next option']
  ])('matches %s in %s without a follow-up window', (name, text, cleaned) => {
    expect(orbitWakeAddress(text, [name])).toBe(cleaned)
    expect(evaluateOrbitAddressing(text, { alwaysOn: true, agentNames: [name] })).toEqual(accepted(cleaned))
  })

  it.each([
    ['Hey default, pause', ['default', '']], ['Hey X, pause', ['X']], ['Hey agent, pause', ['agent']],
    ['Hey Alfreda, pause', ['Alfred']], ['Hey Alfred-Bob, pause', ['Alfred']],
    ['Hey Alfred, pause', ['A(l)fred+']], ['Hey A11, pause', ['A[1].*']],
    ['Alfred is our agent', ['Alfred']], ['I told Alfred about the pricing', ['Alfred']]
  ] as const)('does not wake on %s', (text, names) => {
    expect(orbitWakeAddress(text, names)).toBeNull()
    expect(evaluateOrbitAddressing(text, { alwaysOn: true, agentNames: names })).toEqual(ignored)
  })

  it('uses the longest literal name, and keeps quoted/prompt words', () => {
    expect(orbitWakePrefix('Hey Alfred Ops, wie geht es?', ['Alfred', 'Alfred Ops'])).toBe('wie geht es?')
    expect(orbitWakePrefix('Mach das nochmal, Alfred', ['Alfred'])).toBeNull()
    expect(orbitWakeAddress('Bitte, Alfred, beschreibe den Status', ['Alfred'])).toBe('Bitte beschreibe den Status')
  })
})

const ROOM = [
  'Gloria, schick mir mal die Rechnung', 'Hey Rabia, wartest du kurz?', 'Marly, komm her!',
  'Hey Gloria send me the file', 'Hey, gloria, ja', 'Rabia, bitte mach die Tür zu', 'Hi Leon, can you call me?',
  'Hallo Marly, komm mal her', 'Guten Morgen Gloria, wie geht es dir?', 'Hey Gloria', 'Gloria, richte Alfred Grüße aus',
  'Hey Gloria, ja, Alfred', 'Warte mal kurz, ich bin gleich da', 'Warte kurz', 'Bin gleich da.', 'Ich bin gleich da!',
  'Komm her!', 'Einen Moment, bitte.', 'Hold on a second', 'Be right back', 'Hallo, hier ist Leon',
  'Ich ruf dich gleich zurück', 'Entschuldigung!', 'Hello, this is Robin', 'I’ll call you back', 'Come here.'
]

describe.each([2000, 12_001])('Orbit room guard at %d ms', lastAgentTurnMs => {
  it.each(ROOM)('drops %s synchronously without triggering the classifier', text => {
    const decisionModelCheck = vi.fn(async () => true)
    expect(evaluateOrbitAddressing(text, { ...handsFree, lastAgentTurnMs }, { decisionModelCheck })).toEqual(ignored)
    expect(decisionModelCheck).not.toHaveBeenCalled()
  })
})

const FOLLOW_UPS = [
  'Bitte prüf das noch mal', 'Zeig mir die Preise', 'Und was kostet die JRL?',
  'Bitte, zeig mir die Preise', 'Okay, prüf das noch mal', 'Also, zeig mir die zweite Option', 'Und, was ist mit den Versandkosten?',
  'Aber, prüf den Termin zuerst', 'Mach, wenn möglich, noch eine Tabelle', 'Zeig, wenn du kannst, nur den Endpreis',
  'Wechsel, wenn möglich, zu Neon', 'Geh, sobald du fertig bist, zum nächsten Punkt', 'Starte, wenn du bereit bist, mit Punkt zwei',
  'Stopp, die Summen stimmen nicht', 'Nein, zeig die Netto-Preise', 'Ja, zeig die Tabelle',
  'Check, if possible, the stock levels', 'Show, if you can, the second option', 'Open, please, the last file',
  'Switch, if needed, to Neon', 'Please, show the costs', 'Wait, what happened to the quote?',
  'Danke, mach bitte weiter', 'Hallo, kannst du das nochmal prüfen?', 'JRL, was kostet die ältere Serie?', 'Why is that?', 'What about the second option?'
]

describe('Orbit office voice: allowed follow-ups and confirmations', () => {
  it.each(FOLLOW_UPS)('keeps %s at the 12 s boundary', text => {
    expect(evaluateOrbitAddressing(text, { ...handsFree, lastAgentTurnMs: 12_000 })).toEqual(accepted(text))
  })

  it.each([-1, 12_001])('does not keep a bare follow-up at %d ms', lastAgentTurnMs => {
    expect(evaluateOrbitAddressing('What about the second option?', { ...handsFree, lastAgentTurnMs })).toEqual(ignored)
  })

  it.each(['Warte mal kurz', 'hold on a second', 'Entschuldigung', 'Hallo, hier ist Leon'])('allows %s when explicitly addressed', text => {
    expect(evaluateOrbitAddressing(`Hey Alfred, ${text}`, handsFree)).toEqual(accepted(text))
  })

  it.each(['ja', 'yes', 'okay', 'abbrechen', 'nein', 'go ahead'])('accepts short confirmation %s without a follow-up window', text => {
    expect(evaluateOrbitAddressing(text, { alwaysOn: true, awaitingConfirmation: true })).toEqual(accepted(text))
  })

  it.each(['ja?', 'yes？', 'go ahead؟', 'Hey Alfred, yes?', 'hey alfred? ja', 'yes, Alfred?', 'Hey Gloria, ja', 'Rabia, okay', 'Hey Alfred, can you confirm?'])('does not confirm %s', text => {
    expect(evaluateOrbitAddressing(text, { ...handsFree, awaitingConfirmation: true })).toEqual(ignored)
  })

  it('leaves explicit capture out of the ambient-room policy', () => {
    expect(evaluateOrbitAddressing('Warte mal kurz', { alwaysOn: false })).toEqual(accepted('Warte mal kurz'))
  })
})

describe('Orbit office voice: bounded local commands', () => {
  it.each([
    ['wechsel mal auf neon', 'gemini-4-neon'], ['wechsel auf gemini neon', 'gemini-4-neon'], ['stell auf astra', 'gpt-6.3-astra'],
    ['switch to neon', 'gemini-4-neon'], ['switch model to gpt-6.3-astra', 'gpt-6.3-astra'],
    ['Hey Alfred, wechsel bitte dein Modell auf Gemini Neon', 'gemini-4-neon'], ['Hey Bot?, switch to neon', 'gemini-4-neon']
  ])('switches with %s', (text, model) => {
    expect(parseOrbitCommand(text, ['Alfred', 'Bot?'])).toEqual({ type: 'switch_model', model })
  })

  it.each([
    ['mach mal reasoning extra high', 'xhigh'], ['geh auf reasoning high', 'high'], ['stell reasoning auf xhigh', 'xhigh'],
    ['reasoning extra high', 'xhigh'], ['wechsel von reasoning high auf extra high', 'xhigh'], ['set reasoning to high', 'high']
  ])('sets reasoning with %s', (text, effort) => {
    expect(parseOrbitCommand(text)).toEqual({ type: 'set_reasoning', effort })
  })

  it.each([
    ['geh mal auf ultrafast', 'ultrafast'], ['geh auf fast mode', 'fast'], ['stell auf balanced', 'balanced'],
    ['switch to ultrafast', 'ultrafast'], ['Alfred, geh bitte auf ultrafast', 'ultrafast']
  ])('sets speed with %s', (text, mode) => {
    expect(parseOrbitCommand(text, ['Alfred'])).toEqual({ type: 'set_speed_mode', mode })
  })

  it.each([
    ['nur text', 'text-only'], ['text only', 'text-only'], ['leise', 'text-only'], ['text und sprache', 'speech-and-text'],
    ['sprache und text', 'speech-and-text'], ['mit sprache', 'speech-and-text'], ['sprich wieder', 'speech-and-text'],
    ['voice and text', 'speech-and-text'], ['speak again', 'speech-and-text']
  ])('sets reply mode with %s', (text, mode) => {
    expect(parseOrbitCommand(text)).toEqual({ type: 'set_reply_mode', mode })
  })

  it.each([
    ['stop', 'stop'], ['stopp', 'stop'], ['stoppe', 'stop'], ['halt', 'stop'], ['halt an', 'stop'], ['abbrechen', 'stop'],
    ['pause', 'pause'], ['pausier', 'pause'], ['pausiere', 'pause'], ['Hey Alfred, warte kurz', 'pause'], ['Warte kurz, Alfred', 'pause'],
    ['weiter', 'resume'], ['mach weiter', 'resume'], ['resume', 'resume'], ['continue', 'resume'],
    ['mach das noch mal', 'retry'], ['mach das nochmal', 'retry'], ['mach das ganze noch mal', 'retry'],
    ['mach das ganze nochmal', 'retry'], ['nochmal', 'retry'], ['retry', 'retry'], ['try again', 'retry'],
    ['hol dir einen unabhängigen reviewer', 'independent-review'], ['hol dir \'nen unabhängigen reviewer', 'independent-review'],
    ['hol dir nen unabhängigen reviewer', 'independent-review'], ['hol dir einen reviewer', 'independent-review'],
    ['hol dir nen reviewer', 'independent-review'], ['hol einen unabhängigen reviewer', 'independent-review'],
    ['independent review', 'independent-review'], ['get an independent reviewer', 'independent-review'],
    ['blende karten aus', 'clear-overlay'], ['blende die karten aus', 'clear-overlay'], ['karten ausblenden', 'clear-overlay'],
    ['clear overlay', 'clear-overlay'], ['clear the overlay', 'clear-overlay']
  ])('runs control for %s', (text, action) => {
    expect(parseOrbitCommand(text, ['Alfred'])).toEqual({ type: 'control', action })
  })

  it.each([
    'warte kurz', 'Gloria, stopp', 'Hey Alfred, pause?', 'stop, Alfred?', 'Mach weiter?, Alfred',
    'wechsel bitte auf die andere Webseite', 'wechsel auf gemini opus', 'stell ab heute auf balanced um',
    'geh auf reasoning high und sag mir die Preise', 'Do not switch to Neon', 'text only works for the title',
    'nur text für die Karten', 'clear the overlay and describe the page', 'Try again after the update', 'Halt den Mauszeiger still'
  ])('keeps %s out of local actions', text => {
    expect(parseOrbitCommand(text, ['Alfred'])).toBeNull()
  })

  it.each([
    ['Hey Alfred, erklär das kurz', true], ['Explain that, Alfred', true], ['Alfred, switch to Neon', true],
    ['Hey Alfred, warte kurz', true], ['Hey Alfred, explain the selected text', false], ['Erklär den Screenshot, Alfred', false]
  ])('resolves screenshot policy for %s', (text, skip) => {
    expect(shouldSkipScreenshot(text, ['Alfred'])).toBe(skip)
  })
})

function mountOrbit(addressingOptions?: Parameters<typeof useHudVoicePipeline>[0]['addressingOptions']) {
  $profiles.set([{ name: 'research', display_name: 'Alfred' }] as ReturnType<typeof $profiles.get>)
  const onSubmit = vi.fn(async (_text: string) => true)
  const { result } = renderHook(() => {
    const agentNames = useHudAgentNames(true, { ...MAIN_COMPOSER_SCOPE, profile: 'research' }, undefined)
    const input = useHudInput({ enabled: true, busy: false, sessionId: 'owner-runtime', agentNames, onSubmit, onSteer: undefined })
    const voice = useHudVoicePipeline({
      enabled: true, callActive: true, sessionId: 'owner-runtime', agentNames, failureLabel: 'Speech failed', onTranscribeAudio: undefined,
      addressingOptions, dispatch: event => input.dispatch(event, { voiceTurn: true }).then(value => value.decision)
    })
    return { input, voice }
  })
  const push = (text: string, isFinal = true) => result.current.voice.pipeline.pushTranscript({ text, isFinal, alwaysOn: true })
  const prepare = (text: string, prompt?: string) => prepareVoiceFinal(text, () => true, () => false, result.current.voice.handsFree, () => prompt)
  return { result, onSubmit, push, prepare }
}

describe('Orbit office voice: renderer ingress and rapid input', () => {
  afterEach(() => {
    cleanup()
    vi.resetAllMocks()
    $profiles.set([])
    $orbitMicSensitivity.set('standard')
    $orbitReplyMode.set(null)
    $orbitSpeechPaused.set(false)
    $orbitSpeedMode.set('balanced')
  })

  it('updates both voice and text addressing from the live profile label', async () => {
    const { result, push, onSubmit } = mountOrbit()
    await act(async () => { await push('Hey Alfred, geh auf ultrafast') })
    expect($orbitSpeedMode.get()).toBe('ultrafast')
    act(() => $profiles.set([{ name: 'research', display_name: 'Herr Figaro' }] as ReturnType<typeof $profiles.get>))
    await act(async () => {
      expect((await push('Hey Alfred, leise')).route).toBe('ignore-ambient')
      await result.current.input.submit('Herr Figaro, leise')
      await push('Hey Herr Figaro, sprich wieder')
    })
    expect($orbitReplyMode.get()).toBe('speech-and-text')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps the explicit wake evidence through both final transcript paths', async () => {
    const { push, prepare, onSubmit } = mountOrbit()
    await act(async () => {
      expect((await push('Warte kurz')).route).toBe('ignore-ambient')
      expect((await push('Hey Alfred, warte kurz')).route).toBe('local-command')
      expect($orbitSpeechPaused.get()).toBe(true)
      await push('Hey Alfred, mach weiter')
      expect($orbitSpeechPaused.get()).toBe(false)
      expect(await prepare('Warte kurz, Alfred')).toBe('')
      expect($orbitSpeechPaused.get()).toBe(true)
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('lowers only the listening threshold and drops room finals even when the recorder hears them', async () => {
    const { result, push, prepare, onSubmit } = mountOrbit()
    expect(result.current.voice.handsFree?.speechThresholdMultiplier?.()).toBe(1)
    $orbitMicSensitivity.set('whisper')
    expect(result.current.voice.handsFree?.speechThresholdMultiplier?.()).toBe(0.5)
    stopSpeech.mockClear()
    await act(async () => {
      expect(await prepare('Hey Gloria, mach weiter')).toBe('')
      expect((await push('Hey Alfred, switch to Neon', false)).route).toBe('ignore-partial')
      expect((await push('ähm, okay')).route).toBe('ignore-ambient')
      expect(stopSpeech).not.toHaveBeenCalled()
      expect(await prepare('Hey Alfred, leise')).toBe('')
    })
    expect($orbitReplyMode.get()).toBe('text-only')
    expect(request).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('routes a spoken refusal to the pending prompt, not to the local stop action', async () => {
    const { result, prepare, onSubmit } = mountOrbit()
    stopSpeech.mockClear()
    const prompt = { key: 'approval:1', kind: 'approval' as const, question: '', choices: [], sessionId: 'owner-runtime' }
    expect(await prepare('Hey Gloria, abbrechen', prompt.key)).toBe('')
    expect(await prepare('Hey Alfred, abbrechen?', prompt.key)).toBe('')
    const reply = await prepare('Hey Alfred, abbrechen', prompt.key)
    expect(reply).toBe('abbrechen')
    expect(voiceApprovalReply(prompt, reply ?? '', result.current.voice.handsFree)).toBe('no')
    expect(stopSpeech).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps simultaneous text and voice submits in their own modality', async () => {
    const { result, onSubmit, push } = mountOrbit()
    await act(async () => {
      await Promise.all([result.current.input.submit('Typed price question'), push('Hey Alfred, was ist mit Versand?')])
    })
    expect(onSubmit.mock.calls).toEqual([['Typed price question', undefined], ['was ist mit Versand?', { voiceTurn: true }]])
  })

  it('serializes competing text and voice configuration writes in gesture order', async () => {
    const { result, push, onSubmit } = mountOrbit()
    let release!: (receipt: { value: string }) => void
    request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce({ value: 'gpt-6.3-astra' }).mockResolvedValueOnce({ value: 'xhigh' })
    await act(async () => {
      const first = result.current.input.submit('switch to Neon')
      const second = push('Hey Alfred, stell auf Astra')
      const third = result.current.input.submit('mach mal reasoning extra high')
      expect(request).toHaveBeenCalledOnce()
      release({ value: 'gemini-4-neon' })
      await Promise.all([first, second, third])
    })
    expect(request.mock.calls.map(([, , , data]) => [data.key, data.value])).toEqual([
      ['model', 'gemini-4-neon --session'], ['model', 'gpt-6.3-astra --session'], ['reasoning', 'xhigh']
    ])
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('never opens a stale model confirmation after a newer typed choice', async () => {
    const { result, push } = mountOrbit()
    let release!: (receipt: { value: string; confirm_required: boolean }) => void
    request.mockImplementationOnce(() => new Promise(resolve => { release = resolve })).mockResolvedValueOnce({ value: 'gemini-4-neon' })
    await act(async () => {
      const first = push('Hey Alfred, switch to Opus')
      const second = result.current.input.submit('switch to Neon')
      release({ value: 'opus', confirm_required: true })
      await Promise.all([first, second])
    })
    expect(request).toHaveBeenCalledTimes(2)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('does not let a delayed voice admission supersede text barge-in', async () => {
    let classify!: (admit: boolean) => void
    const { result, push, onSubmit } = mountOrbit({ decisionModelCheck: () => new Promise(resolve => { classify = resolve }) })
    await act(async () => {
      const pendingVoice = push('Show the last quote')
      result.current.voice.pipeline.bargeIn('typing')
      await result.current.input.submit('Open the most recent invoice')
      classify(true)
      expect((await pendingVoice).route).toBe('ignore-ambient')
    })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Open the most recent invoice', undefined)
  })
})
