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
  return (data: Uint8Array, timeMs: number, suppressed = false, heard = false) => {
    getByteFrequencyData.mockImplementation(target => target.set(data))
    return vad.classify({ analyser, timeMs, sampleRate: 48_000, suppressed, heard, sensitivity: 1 })
  }
}

const maleSpeech = spectrum([
  [135, 200],
  [185, 195],
  [376, 178],
  [760, 183],
  [1550, 170],
  [2250, 164],
  [6500, 110]
])
const fan = spectrum([
  [60, 225],
  [93, 220],
  [760, 148]
])
const keyboard = spectrum([
  [420, 170],
  [2100, 175],
  [4200, 212],
  [5100, 218],
  [7300, 214],
  [8700, 210]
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

it('accepts male speech fundamentals after 90 ms onset and stays latched when heard', () => {
  const detect = detector()
  for (let ms = 0; ms <= 400; ms += 20) {
    detect(fan, ms)
  }
  for (let ms = 420; ms < 510; ms += 20) {
    expect(detect(maleSpeech, ms)).toBe('hold')
  }
  expect(detect(maleSpeech, 510)).toBe('voice')
  expect(detect(maleSpeech, 620, false, true)).toBe('voice')
  expect(detect(keyboard, 640)).toBe('silent')
})

it('does not count missing samples, gaps or typing suppression toward onset', () => {
  const detect = detector()
  expect(detect(maleSpeech, 0)).toBe('hold')
  expect(detect(maleSpeech, 170)).toBe('hold')
  expect(detect(maleSpeech, 190, true)).toBe('silent')
  for (let ms = 200; ms < 290; ms += 25) {
    expect(detect(maleSpeech, ms)).toBe('hold')
  }
  expect(detect(maleSpeech, 290)).toBe('voice')
})
