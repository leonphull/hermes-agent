import { describe, expect, it, vi } from 'vitest'

import type { VoiceClientConfig } from '@/lib/voice-client-direct'

import { createFastVoicePipeline, extractSpeakableSentences, type OrbitSpeedMode, resolveVoiceSilencePauseMs } from './fast-voice-pipeline'
import { createHudVoiceSteerController } from './voice-steer'

describe('Fonio-speed HUD voice pipeline', () => {
  it('emits sentence 1 to TTS immediately before assistant stream ends', async () => {
    const spoken: string[] = []
    const phases: string[] = []
    const steer = createHudVoiceSteerController({
      isBusy: () => false,
      sessionId: () => 'sess-1',
      submit: vi.fn()
    })

    const pipeline = createFastVoicePipeline({
      dispatchUtterance: event => steer.handleTranscript(event),
      onPhaseChange: phase => phases.push(phase),
      speakSentence: async sentence => {
        spoken.push(sentence)
      },
      stopSpeech: vi.fn()
    })

    const token = pipeline.beginAssistantStream()

    // Stream token-by-token: incomplete fragment does not trigger TTS yet.
    expect(pipeline.pushAssistantDelta('I opened your calendar ', token)).toEqual([])
    expect(spoken).toEqual([])

    // Sentence 1 finishes -> TTS starts immediately while stream is still open!
    const emitted = pipeline.pushAssistantDelta('for tomorrow morning. Your next meeting ', token)
    expect(emitted).toEqual(['I opened your calendar for tomorrow morning.'])

    // Allow microtask drain to invoke speakSentence.
    await Promise.resolve()
    expect(spoken).toEqual(['I opened your calendar for tomorrow morning.'])
    expect(pipeline.getState().phase).toBe('speaking')

    // Stream ends -> remaining tail flushes cleanly.
    pipeline.pushAssistantDelta('starts at ten.', token)
    await pipeline.endAssistantStream(undefined, token)

    expect(spoken).toEqual([
      'I opened your calendar for tomorrow morning.',
      'Your next meeting starts at ten.'
    ])
    expect(pipeline.getState().phase).toBe('idle')
    expect(phases).toContain('thinking')
    expect(phases).toContain('speaking')
    expect(phases.at(-1)).toBe('idle')
  })

  it('cancels TTS cleanly on barge-in (speech or Escape) and drops queued sentences', async () => {
    const spoken: string[] = []
    const abortedSignals: boolean[] = []
    const stopSpeech = vi.fn()

    let releaseFirstSentence!: () => void
    const speakSentence = vi.fn((sentence: string, signal: AbortSignal) => {
      spoken.push(sentence)

      return new Promise<void>(resolve => {
        signal.addEventListener(
          'abort',
          () => {
            abortedSignals.push(true)
            resolve()
          },
          { once: true }
        )
        releaseFirstSentence = resolve
      })
    })

    const pipeline = createFastVoicePipeline({
      dispatchUtterance: async () => ({
        discardedQueuedActions: false,
        modality: 'voice',
        route: 'prompt.submit',
        text: 'hi'
      }),
      speakSentence,
      stopSpeech
    })

    const token = pipeline.beginAssistantStream()
    pipeline.pushAssistantDelta(
      'First complete sentence starts speaking right now. Second complete sentence stays queued behind it. ', token
    )

    await Promise.resolve()
    expect(spoken).toEqual(['First complete sentence starts speaking right now.'])

    // User hits Escape -> instant barge-in cancellation.
    expect(pipeline.handleKeyDown({ key: 'Escape' })).toBe(true)
    expect(stopSpeech).toHaveBeenCalledTimes(1)
    expect(abortedSignals).toEqual([true])
    expect(pipeline.getState().phase).toBe('idle')
    expect(pipeline.getState().bargeInCount).toBe(1)

    // Even if the first promise resolves later, sentence 2 must never speak.
    releaseFirstSentence()
    await Promise.resolve()
    expect(spoken).toEqual(['First complete sentence starts speaking right now.'])

    // Speech barge-in transitions straight to listening.
    const nextToken = pipeline.beginAssistantStream()
    pipeline.pushAssistantDelta('Another sentence that gets interrupted immediately. ', nextToken)
    await Promise.resolve()
    pipeline.bargeIn('speech')
    expect(pipeline.getState().phase).toBe('listening')
    expect(stopSpeech).toHaveBeenCalledTimes(2)
  })

  it.each(['escape', 'speech'] as const)('ignores a dispatch that resolves after %s barge-in', async reason => {
    let release!: () => void
    const dispatched = new Promise<void>(resolve => { release = resolve })
    const pipeline = createFastVoicePipeline({
      dispatchUtterance: async event => {
        await dispatched
        return { discardedQueuedActions: false, modality: 'voice', route: 'prompt.submit', text: event.text }
      },
      stopSpeech: vi.fn()
    })

    const pending = pipeline.pushTranscript({ isFinal: true, text: 'Start working' })
    if (reason === 'escape') {
      expect(pipeline.handleKeyDown({ key: 'Escape' })).toBe(true)
    } else {
      pipeline.startListening()
    }
    release()
    await pending
    expect(pipeline.getState().phase).toBe(reason === 'escape' ? 'idle' : 'listening')

    await pipeline.pushTranscript({ isFinal: true, text: 'A new request' })
    expect(pipeline.getState().phase).toBe('thinking')
  })

  it.each(['```', '````', '~~~'])('omits punctuated %s code and streams the following prose', async fence => {
    const speakSentence = vi.fn(async () => undefined)
    const pipeline = createFastVoicePipeline({ dispatchUtterance: vi.fn(), speakSentence, stopSpeech: vi.fn() })
    const token = pipeline.beginAssistantStream()

    pipeline.pushAssistantDelta(`This introduction should play immediately.\n${fence.slice(0, 2)}`, token)
    pipeline.pushAssistantDelta(`${fence.slice(2)}text\nThis code contains full sentences. None may reach the voice.\n`, token)
    expect(speakSentence.mock.calls).toEqual([['This introduction should play immediately.', expect.any(AbortSignal)]])
    const inline = fence.length > 3 ? '```\nThis inner line is still code.\n' : ''
    pipeline.pushAssistantDelta(`${inline}${fence.slice(0, 2)}`, token)
    expect(pipeline.pushAssistantDelta(`${fence.slice(2)}\nThe prose after the fence should play before the stream ends. `, token)).toEqual([
      'The prose after the fence should play before the stream ends.'
    ])
    await pipeline.endAssistantStream(undefined, token)
    expect(pipeline.getState().spokenSentences).toEqual([
      'This introduction should play immediately.',
      'The prose after the fence should play before the stream ends.'
    ])
  })

  it('resolves local Spark Whisper STT config cleanly without Live-API billing', async () => {
    const sparkConfig: VoiceClientConfig = {
      stt: {
        api_key: '',
        base_url: 'http://100.94.246.36:8200/v1',
        language: 'de',
        mode: 'direct',
        model: 'whisper-large-v3-turbo',
        provider: 'openai',
        streaming_conversation: true,
        wire: 'openai-multipart'
      },
      tts: { available: true, mode: 'relay' }
    }

    const pipeline = createFastVoicePipeline({
      dispatchUtterance: async () => ({
        discardedQueuedActions: false,
        modality: 'voice',
        route: 'ignore-partial',
        text: ''
      }),
      fetchVoiceConfig: async () => sparkConfig,
      speakSentence: vi.fn(async () => undefined),
      stopSpeech: vi.fn()
    })

    const route = await pipeline.resolveSttRoute()
    expect(route).toEqual({
      endpoint: 'http://100.94.246.36:8200/v1',
      mode: 'direct',
      provider: 'openai',
      streaming: true
    })
  })

  it('ignores late deltas and stream-end after speech barge-in', async () => {
    const speakSentence = vi.fn(async () => undefined)
    const pipeline = createFastVoicePipeline({
      dispatchUtterance: vi.fn(), speakSentence, stopSpeech: vi.fn()
    })
    const token = pipeline.beginAssistantStream()
    pipeline.bargeIn('speech')
    pipeline.pushAssistantDelta('Late sentence must never be spoken. ', token)
    await pipeline.endAssistantStream(undefined, token)
    expect(speakSentence).not.toHaveBeenCalled()
    expect(pipeline.getState().phase).toBe('listening')
  })

  it.each([false, true])('handles TTS rejection with stream end waiting: %s', async waiting => {
    let reject!: (error: Error) => void
    const onError = vi.fn()
    const pipeline = createFastVoicePipeline({
      dispatchUtterance: vi.fn(), onError, stopSpeech: vi.fn(),
      speakSentence: () => new Promise<void>((_, fail) => { reject = fail })
    })
    const token = pipeline.beginAssistantStream()
    pipeline.pushAssistantDelta('This sentence will fail during synthesis. ', token)
    const ended = waiting ? pipeline.endAssistantStream(undefined, token) : null
    reject(new Error('TTS unavailable'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(onError).toHaveBeenCalledOnce()
    expect(pipeline.getState().phase).toBe('idle')
    await (ended ?? pipeline.endAssistantStream(undefined, token))
    expect(pipeline.getState().phase).toBe('idle')
  })

  it('holds unclosed fenced code blocks until closed or flushed', () => {
    const held = extractSpeakableSentences('Here is code.\n```ts\nconst x = 1.', false)
    expect(held.sentences).toEqual([])
    expect(held.rest).toContain('```ts')

    const flushed = extractSpeakableSentences('Here is code.\n```ts\nconst x = 1.\n```', true)
    expect(flushed.sentences).toEqual(['Here is code.'])
  })
})

describe('Orbit endpointing and transcript admission', () => {
  it.each([['deliberate', 450], ['balanced', 360], ['fast', 260], ['ultrafast', 260]] as const)(
    'holds %s for %d ms', (mode, ms) => expect(resolveVoiceSilencePauseMs(mode)).toBe(ms)
  )

  it('updates the live hold when the local speed setting changes', () => {
    let mode: OrbitSpeedMode = 'balanced'
    const pipeline = createFastVoicePipeline({ dispatchUtterance: vi.fn() }, { speedMode: () => mode })
    expect(resolveVoiceSilencePauseMs()).toBe(360)
    expect(pipeline.silencePauseMs()).toBe(360)
    mode = 'fast'
    expect(pipeline.silencePauseMs()).toBe(260)
  })

  it('never classifies, barges in, dispatches, or acts on a partial command', async () => {
    const admitFinal = vi.fn()
    const dispatchUtterance = vi.fn()
    const stopSpeech = vi.fn()
    const pipeline = createFastVoicePipeline({ admitFinal, dispatchUtterance, stopSpeech })
    const result = await pipeline.pushTranscript({ text: 'Hey Orbit, stop', isFinal: false, alwaysOn: true })
    expect(result.route).toBe('ignore-partial')
    expect(admitFinal).not.toHaveBeenCalled()
    expect(dispatchUtterance).not.toHaveBeenCalled()
    expect(stopSpeech).not.toHaveBeenCalled()
  })

  it('drops pending classification after Escape and fails closed on classifier errors', async () => {
    let accept!: (text: string) => void
    const admitFinal = vi.fn(() => new Promise<string>(resolve => { accept = resolve }))
    const dispatchUtterance = vi.fn()
    const stopSpeech = vi.fn()
    const pipeline = createFastVoicePipeline({ admitFinal, dispatchUtterance, stopSpeech })
    const event = { text: 'check it', isFinal: true, alwaysOn: true }
    const pending = pipeline.pushTranscript(event)
    pipeline.bargeIn('escape')
    accept('check it')
    expect((await pending).route).toBe('ignore-ambient')
    admitFinal.mockRejectedValueOnce(new Error('offline'))
    expect((await pipeline.pushTranscript(event)).route).toBe('ignore-ambient')
    expect(dispatchUtterance).not.toHaveBeenCalled()
    expect(stopSpeech).toHaveBeenCalledOnce()
  })
})
