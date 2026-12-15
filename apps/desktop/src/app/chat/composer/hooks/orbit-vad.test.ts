import { expect, it, vi } from 'vitest'

import { createOrbitSpectralVad } from './orbit-vad'

function spectrum(frequencies: [number, number][]) {
  const data = new Uint8Array(512)
  for (const [frequency, value] of frequencies) {
    data[Math.round(frequency / (48_000 / 1024))] = value
  }
  return data
}

function detector() {
  const vad = createOrbitSpectralVad()
  const getByteFrequencyData = vi.fn<(target: Uint8Array) => void>()
  const analyser = { frequencyBinCount: 512, fftSize: 1024, getByteFrequencyData }
  return (data: Uint8Array, timeMs: number, suppressed = false) => {
    getByteFrequencyData.mockImplementation(target => target.set(data))
    return vad.classify({ analyser, timeMs, sampleRate: 48_000, suppressed, sensitivity: 1 })
  }
}

const speech = spectrum([
  [376, 174],
  [760, 183],
  [1550, 170],
  [2250, 164],
  [85, 140],
  [6500, 120]
])
const fan = spectrum([
  [93, 220],
  [190, 199],
  [760, 148]
])
const keyboard = spectrum([
  [420, 179],
  [2100, 184],
  [4200, 205],
  [5100, 213],
  [7300, 209],
  [8700, 205]
])

it('rejects continuous fan rumble and mechanical keyboard transients', () => {
  const detect = detector()
  for (let ms = 0; ms <= 500; ms += 20) {
    expect(detect(fan, ms)).toBe('silent')
  }
  for (let ms = 520; ms <= 1000; ms += 20) {
    expect(detect(keyboard, ms)).toBe('silent')
  }
})

it('accepts speech with noise only after 150 ms of continuous speech-band energy', () => {
  const detect = detector()
  for (let ms = 0; ms <= 500; ms += 20) {
    detect(fan, ms)
  }
  for (let ms = 520; ms < 670; ms += 20) {
    expect(detect(speech, ms)).toBe('hold')
  }
  expect(detect(speech, 670)).toBe('voice')
  expect(detect(keyboard, 690)).toBe('silent')
})

it('does not count missing samples, gaps or typing suppression toward onset', () => {
  const detect = detector()
  expect(detect(speech, 0)).toBe('hold')
  expect(detect(speech, 170)).toBe('hold')
  expect(detect(speech, 190, true)).toBe('silent')
  for (let ms = 200; ms < 350; ms += 25) {
    expect(detect(speech, ms)).toBe('hold')
  }
  expect(detect(speech, 350)).toBe('voice')
})
