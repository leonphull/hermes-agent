import { afterEach, expect, it, vi } from 'vitest'

import type { VisionFrameChange } from './orbit-ambient-vision'
import { createVisionWatcher, DEFAULT_VISION_CONFIG } from './orbit-vision-watcher'

const dataUrl = 'data:image/jpeg;base64,Zml4dHVyZQ=='
const change = (diff = 0.1, windowChanged = false): VisionFrameChange => ({
  frame: { dataUrl, timestamp: Date.now(), window: null },
  diff,
  windowChanged
})
const run = async () => vi.advanceTimersByTimeAsync(0)
const response = (content = 'Editor: fixture') => Response.json({ choices: [{ message: { content } }] })

afterEach(() => vi.useRealTimers())

it('is opt-in, sends only meaningful changes, and stores a bounded single-line fact', async () => {
  vi.useFakeTimers()
  const fetcher = vi.fn<typeof fetch>(async () =>
    response(`  note
${'x'.repeat(160)}`)
  )
  const watcher = createVisionWatcher({ fetcher })
  watcher.consume(change())
  watcher.configure({ ...DEFAULT_VISION_CONFIG, continuous: true })
  watcher.consume(change(0.03))
  watcher.consume(change(0.01, true))
  await run()
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, options] = fetcher.mock.calls[0]
  expect(url).toBe(`${DEFAULT_VISION_CONFIG.endpoint}/chat/completions`)
  expect(options?.redirect).toBe('error')
  expect(JSON.parse(String(options?.body))).toMatchObject({
    model: 'bolt',
    messages: [
      { role: 'system' },
      { role: 'user', content: [{ type: 'text' }, { type: 'image_url', image_url: { url: dataUrl } }] }
    ]
  })
  expect(watcher.timeline()[0].text).toBe(`note ${'x'.repeat(135)}`)
  watcher.consume(change())
  expect(fetcher).toHaveBeenCalledOnce()
})

it('aborts after six seconds, backs off, never overlaps, and does not replay frames', async () => {
  vi.useFakeTimers()
  const stalled = Promise.withResolvers<Response>()
  const fetcher = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(stalled.promise)
    .mockImplementation(async () => response())
  const watcher = createVisionWatcher({ fetcher })
  watcher.configure({ ...DEFAULT_VISION_CONFIG, continuous: true })
  watcher.consume(change())
  const signal = fetcher.mock.calls[0][1]?.signal
  await vi.advanceTimersByTimeAsync(5_999)
  watcher.consume(change())
  expect(signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal?.aborted).toBe(true)
  stalled.resolve(response('Discard me'))
  await run()
  watcher.consume(change())
  expect(fetcher).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(8_000)
  expect(fetcher).toHaveBeenCalledOnce()
  watcher.consume(change())
  await run()
  expect(watcher.timeline().map(note => note.text)).toEqual(['Editor: fixture'])
})

it('keeps at most 30 entries for five minutes and drops late results on reset', async () => {
  vi.useFakeTimers()
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response())
  const watcher = createVisionWatcher({ fetcher })
  watcher.configure({ ...DEFAULT_VISION_CONFIG, continuous: true, intervalMs: 3_000 })
  for (let i = 0; i < 32; i++) {
    watcher.consume(change())
    await vi.advanceTimersByTimeAsync(3_000)
  }
  expect(watcher.timeline()).toHaveLength(30)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(watcher.timeline()).toEqual([])
  const pending = Promise.withResolvers<Response>()
  fetcher.mockReturnValueOnce(pending.promise)
  watcher.consume(change())
  watcher.reset()
  expect(fetcher.mock.lastCall?.[1]?.signal?.aborted).toBe(true)
  pending.resolve(response())
  await run()
  expect(watcher.timeline()).toEqual([])
})
