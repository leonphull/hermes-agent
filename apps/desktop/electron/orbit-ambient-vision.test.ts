import { afterEach, expect, it, vi } from 'vitest'

import { type AmbientSample, createAmbientVision, lumaGrid } from './orbit-ambient-vision'

function sample(luma: number, title = 'One', suffix = String(luma)): AmbientSample {
  return {
    jpeg: () => `data:image/jpeg;base64,${suffix}`,
    luma: new Uint8Array(32 * 18).fill(luma),
    window: { app: 'Editor', title }
  }
}

function setup() {
  vi.useFakeTimers()
  let allowed = true
  const capture = vi.fn(async () => sample(0))
  const consume = vi.fn()
  const reset = vi.fn()
  const vision = createAmbientVision({ capture, allowed: () => allowed })
  vision.subscribe({ consume, reset })
  return {
    vision,
    capture,
    consume,
    reset,
    block: () => {
      allowed = false
    }
  }
}

afterEach(() => vi.useRealTimers())

it('keeps only changed keyframes, but serves the most recent screen', async () => {
  const { vision, capture, consume } = setup()
  capture
    .mockResolvedValueOnce(sample(80))
    .mockResolvedValueOnce(sample(85))
    .mockResolvedValueOnce(sample(86))
    .mockResolvedValueOnce(sample(86, 'Two'))
    .mockResolvedValueOnce(sample(86, 'Two', 'latest'))
  vision.start()
  await vi.advanceTimersByTimeAsync(7_000)
  const { latest, keyframes } = vision.getAmbientVisualContext({ maxFrames: 3 })
  expect(latest?.dataUrl).toBe('data:image/jpeg;base64,latest')
  expect(keyframes.map(frame => frame.window?.title)).toEqual(['Two', 'One', 'One'])
  expect(keyframes.map(frame => frame.dataUrl.split(',')[1])).toEqual(['86', '86', '80'])
  expect(consume.mock.calls.map(([change]) => change.windowChanged)).toEqual([false, false, true])
  expect(vision.status()).toEqual({ state: 'watching', frames: 3 })
  vision.dispose()
})

it('bounds history by age and count', async () => {
  const { vision, capture } = setup()
  let value = 0
  capture.mockImplementation(async () => sample((value ^= 255)))
  vision.start()
  await vi.advanceTimersByTimeAsync(17_500)
  expect(vision.status().frames).toBe(10)
  expect(vision.getAmbientVisualContext({ maxFrames: 900 }).keyframes).toHaveLength(3)
  capture.mockImplementation(async () => sample(value))
  await vi.advanceTimersByTimeAsync(21_000)
  expect(vision.status().frames).toBe(0)
  expect(vision.getAmbientVisualContext().latest).not.toBeNull()
  vision.dispose()
})

it('clears immediately on permission loss and drops an outstanding capture on stop', async () => {
  const { vision, capture, consume, reset, block } = setup()
  const pending = Promise.withResolvers<AmbientSample>()
  capture.mockResolvedValueOnce(sample(80)).mockReturnValueOnce(pending.promise)
  vision.start()
  await vi.advanceTimersByTimeAsync(1_750)
  expect(vision.status().frames).toBe(1)
  block()
  expect(vision.status()).toEqual({ state: 'paused', frames: 0 })
  expect(vision.getAmbientVisualContext().latest).toBeNull()
  expect(reset).toHaveBeenCalledOnce()
  vision.dispose()
  pending.resolve(sample(100))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(capture).toHaveBeenCalledTimes(2)
  expect(consume).toHaveBeenCalledOnce()
  expect(vision.status()).toEqual({ state: 'idle', frames: 0 })
})

it('does not expose a stale latest capture if the next native sample hangs', async () => {
  const { vision, capture } = setup()
  const stuck = Promise.withResolvers<AmbientSample>()
  capture.mockResolvedValueOnce(sample(80)).mockReturnValueOnce(stuck.promise)
  vision.start()
  await vi.advanceTimersByTimeAsync(21_000)
  expect(vision.getAmbientVisualContext()).toEqual({ latest: null, keyframes: [] })
  expect(vision.status().state).toBe('paused')
  vision.dispose()
  stuck.resolve(sample(100))
  await vi.advanceTimersByTimeAsync(0)
})

it('derives luma from the native BGRA grid, ignoring alpha', () => {
  expect(lumaGrid(Uint8Array.from([0, 0, 255, 255, 0, 255, 0, 0, 255, 0, 0, 255])).slice(0, 3)).toEqual(
    Uint8Array.of(54, 182, 18)
  )
})
