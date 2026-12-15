// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type ChatMessage, toChatMessages } from '@/lib/chat-messages'
import type { VoiceClientConfig } from '@/lib/voice-client-direct'

const mocks = vi.hoisted(() => ({ speak: vi.fn(), stop: vi.fn(), direct: vi.fn(), fetch: vi.fn(), error: vi.fn() }))
const messages = atom<ChatMessage[]>([])
vi.mock('../chat/composer/scope', () => ({ useComposerScope: () => ({ $messages: messages }) }))
vi.mock('@/lib/voice-playback', () => ({ playSpeechText: mocks.speak, stopVoicePlayback: mocks.stop }))
vi.mock('@/lib/voice-client-direct', () => ({ fetchVoiceClientConfig: mocks.fetch, transcribeAudioWithConfig: mocks.direct }))
vi.mock('@/store/session-states', () => ({ knownOwnerForSession: () => ({ connectionId: 'remote-owner', profile: 'research' }) }))
vi.mock('@/store/notifications', () => ({ notifyError: mocks.error }))

import { $autoSpeakReplies } from '@/store/voice-prefs'

import { $orbitClearCards, $orbitReplyMode, $orbitSpeechPaused } from './orbit-prefs'
import { useHudCapturePhase, useHudVoicePipeline } from './use-hud-voice-pipeline'

const reply = (id: string, text: string, pending = true): ChatMessage => ({
  id, role: 'assistant', pending, parts: [{ type: 'text', text }]
})
const historyReply = (id: number, content: string): ChatMessage =>
  toChatMessages([{ id, role: 'assistant', content, timestamp: 1 }])[0]

const dispatch = vi.fn(async () => ({ route: 'prompt.submit' as const, text: 'go', modality: 'voice' as const, discardedQueuedActions: false }))
function mount(enabled = true, callActive = true) {
  return renderHook(({ sessionId }) => {
    const hud = useHudVoicePipeline({ enabled, sessionId, callActive, dispatch, failureLabel: 'Speech failed', onTranscribeAudio: vi.fn() })
    const indicatorPhase = useHudCapturePhase(enabled, hud.pipeline, hud.phase, callActive, 'thinking', 'idle')
    return { ...hud, indicatorPhase }
  }, { initialProps: { sessionId: 'owner-runtime' } })
}

beforeEach(() => {
  vi.clearAllMocks()
  messages.set([])
  $autoSpeakReplies.set(false)
  $orbitReplyMode.set(null)
  $orbitSpeechPaused.set(false)
  mocks.speak.mockResolvedValue(undefined)
})
afterEach(cleanup)

describe('HUD production voice lifecycle seam', () => {
  it('feeds live assistant deltas immediately, cancels on speech, and ignores the interrupted tail', async () => {
    mocks.speak.mockImplementation((_text: string, options: { source: string }) => {
      expect(options.source).toBe('voice-conversation')
      return new Promise<void>(() => {})
    })
    $orbitReplyMode.set('speech-and-text')
    const { result, unmount } = mount()
    act(() => messages.set([reply('a', 'First sentence is ready to speak now. More')]))
    expect(mocks.speak).toHaveBeenCalledOnce()
    expect(result.current.phase).toBe('speaking')
    act(() => result.current.pipeline.bargeIn('speech'))
    expect(mocks.stop).toHaveBeenCalled()
    expect(result.current.phase).toBe('listening')
    expect(result.current.indicatorPhase).toBe('listening')
    await act(async () => messages.set([reply('a', 'First sentence is ready to speak now. More late audio.', false)]))
    expect(mocks.speak).toHaveBeenCalledOnce()
    expect(result.current.phase).toBe('listening')
    unmount()
    messages.set([reply('b', 'Unmounted composers must never speak this sentence.')])
    expect(mocks.speak).toHaveBeenCalledOnce()
  })

  it('handles typing/Escape and disables output outside HUD or without voice output', async () => {
    $orbitReplyMode.set('speech-and-text')
    const { result } = mount()
    act(() => messages.set([reply('a', 'A sentence long enough for playback to begin. ')]))
    fireEvent.input(window.document.body)
    expect($orbitSpeechPaused.get()).toBe(false)
    const composer = window.document.createElement('div')
    composer.dataset.slot = 'composer-root'
    const field = composer.appendChild(window.document.createElement('textarea'))
    window.document.body.append(composer)
    await act(async () => { fireEvent.input(field) })
    composer.remove()
    expect($orbitSpeechPaused.get()).toBe(true)
    expect(result.current.handsFree).toBeDefined()
    expect(result.current.phase).toBe('idle')
    await act(async () => messages.set([reply('a', 'A sentence long enough for playback to begin. Late tail.', false)]))
    expect(mocks.speak).toHaveBeenCalledOnce()
    act(() => $orbitSpeechPaused.set(false))
    act(() => messages.set([reply('b', 'A different sentence begins a new assistant stream. ')]))
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }) })
    expect(result.current.phase).toBe('idle')
    cleanup()
    mocks.speak.mockClear()
    $orbitReplyMode.set(null)
    mount(true, true)
    act(() => messages.set([reply('c', 'Output is disabled so this sentence must remain silent. ')]))
    expect(mocks.speak).not.toHaveBeenCalled()
    cleanup()
    mount(false)
    act(() => messages.set([reply('d', 'The regular composer must not feed HUD speech. ')]))
    expect(mocks.speak).not.toHaveBeenCalled()
  })

  it('does not narrate history hydrated after mount or after switching sessions', async () => {
    $autoSpeakReplies.set(true)
    const { rerender } = mount(true, false)
    const history = historyReply(2, 'This completed reply came from the initial transcript.')
    await act(async () => messages.set([history]))
    const live = reply('live-a', 'This is a live assistant sentence that should be read aloud. ')
    await act(async () => messages.set([history, live]))
    await act(async () => messages.set([historyReply(1, 'This reply was backloaded from an older page.'), history, live]))
    rerender({ sessionId: 'second-runtime' })
    const nextHistory = historyReply(3, 'This is a historical reply from the second session.')
    const nextLive = reply('live-b', 'This is the live reply in the newly selected session. ')
    await act(async () => messages.set([nextHistory]))
    await act(async () => messages.set([nextHistory, nextLive]))

    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual([
      'This is a live assistant sentence that should be read aloud.',
      'This is the live reply in the newly selected session.'
    ])
  })

  it.each([false, true])('starts from the pending text cursor when Auto-Speak activates (already on: %s)', async alreadyOn => {
    const baseline = 'This pending reply already had an older sentence. '
    const fresh = 'Only this new sentence should now be spoken aloud. '
    messages.set([reply('pending', baseline)])
    $autoSpeakReplies.set(alreadyOn)
    mount(true, false)
    act(() => $autoSpeakReplies.set(true))
    await act(async () => messages.set([reply('pending', baseline + fresh)]))

    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual([fresh.trim()])
  })

  it('resumes speech after a fence that was open at the Auto-Speak baseline', async () => {
    const baseline = 'This older introduction is not for playback.\n```text\nThis code is already on screen.'
    messages.set([reply('pending', baseline)])
    $autoSpeakReplies.set(true)
    mount(true, false)
    const fresh = 'This new prose after the closing fence is for playback.'
    await act(async () => messages.set([reply('pending', `${baseline}\nMore code. Do not speak this either.\n\`\`\`\n${fresh} `)]))

    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual([fresh])
  })

  it('moves the speech cursor past a hydrated stored tail before taking fresh deltas', async () => {
    $autoSpeakReplies.set(true)
    mount(true, false)
    const baseline = 'This is the initial live text in this pending bubble. '
    const stored = 'This suffix arrived from stored history, not the live stream. '
    const fresh = 'This is a fresh delta after reconnect completed. '
    await act(async () => messages.set([reply('pending', baseline)]))
    const hydrated: ChatMessage = {
      ...reply('pending', ''),
      parts: [{ type: 'text', text: baseline + stored, storedTail: { end: baseline.length + stored.length, text: stored } }]
    }
    await act(async () => messages.set([hydrated]))
    await act(async () => messages.set([reply('pending', baseline + stored + fresh)]))

    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual([baseline.trim(), fresh.trim()])
  })

  it('passes the resolved STT provider config to the actual transcription request', async () => {
    const config: VoiceClientConfig = {
      stt: { mode: 'direct', wire: 'openai-multipart', provider: 'openai', base_url: 'http://localhost:8200/v1', api_key: '', model: 'whisper', language: 'de' },
      tts: { mode: 'relay' }
    }
    mocks.fetch.mockResolvedValue(config)
    mocks.direct.mockResolvedValue('Final words')
    const { result } = mount()
    const audio = new Blob(['audio'])
    const relay = vi.fn(async () => 'Relay words')
    const owner = { connectionId: 'capture-owner', profile: 'capture-profile' }
    expect(await result.current.pipeline.transcribe(audio, relay, owner)).toBe('Final words')
    expect(mocks.fetch).toHaveBeenLastCalledWith(owner)
    expect(mocks.direct).toHaveBeenCalledWith(audio, config)
    expect(relay).not.toHaveBeenCalled()
    mocks.fetch.mockResolvedValue({ stt: { mode: 'relay' }, tts: { mode: 'relay' } })
    expect(await result.current.pipeline.transcribe(audio, relay, owner)).toBe('Relay words')
    expect(relay).toHaveBeenCalledOnce()
    await act(async () => { await result.current.pipeline.pushTranscript({ isFinal: false, text: 'interim' }) })
    expect(dispatch).not.toHaveBeenCalled()
    await act(async () => { await result.current.pipeline.pushTranscript({ isFinal: true, text: 'final' }) })
    expect(dispatch).toHaveBeenCalledWith({ isFinal: true, text: 'final' })
  })
})

describe('HUD addressing and output', () => {
  it('submits direct and optionally addressed speech without a timing gate, but never submits room talk', async () => {
    const { result, rerender } = mount()
    const push = (text: string) => result.current.pipeline.pushTranscript({ text, isFinal: true, alwaysOn: true })
    await act(async () => { expect((await push('I’ll call you back.')).route).toBe('ignore-ambient') })
    expect(mocks.stop).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    await act(async () => { await push('Hey Orbit, tell me the options.') })
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ text: 'tell me the options.', originalText: 'Hey Orbit, tell me the options.', isFinal: true, alwaysOn: true })
    expect(result.current.admitFinal('ja', true)).toBe('ja')
    expect(result.current.admitFinal('ja')).toBe('')
    rerender({ sessionId: 'new-runtime' })
    expect(result.current.admitFinal('Which one costs less?')).toBe('Which one costs less?')
  })

  it('honors text-only, pause, and resume without replaying suppressed replies', async () => {
    const { result } = mount()
    act(() => $orbitReplyMode.set('text-only'))
    await act(async () => messages.set([reply('a', 'This text must remain silent while text-only is selected. ')]))
    expect(mocks.speak).not.toHaveBeenCalled()
    act(() => $orbitReplyMode.set('speech-and-text'))
    act(() => $orbitSpeechPaused.set(true))
    await act(async () => messages.set([reply('a', 'This text must remain silent while text-only is selected. '), reply('b', 'This text must remain silent while paused. ')]))
    expect(mocks.speak).not.toHaveBeenCalled()
    act(() => $orbitSpeechPaused.set(false))
    await act(async () => messages.set([reply('b', 'This text must remain silent while paused. The next sentence is new and spoken. ')]))
    expect(mocks.speak.mock.calls.map(([text]) => text)).toEqual(['The next sentence is new and spoken.'])
    const card = { kind: 'summary' as const, title: 'Result', body: 'A visible HUD card.' }
    await act(async () => {
      const generation = result.current.pipeline.beginAssistantStream()
      await result.current.pipeline.endAssistantStream(card, generation)
    })
    expect(result.current.card).toEqual(card)
    act(() => $orbitClearCards.set($orbitClearCards.get() + 1))
    expect(result.current.card).toBeNull()
  })
})
