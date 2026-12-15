// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('@/store/voice-prefs', () => ({ $autoSpeakReplies: { get: () => false } }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

function installStorage() {
  const values = new Map<string, string>()
  const setItem = vi.fn((key: string, value: string) => values.set(key, value))
  const window = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
      setItem
    }
  })
  vi.stubGlobal('window', window)
  const change = (key: string, newValue: string | null) => {
    if (newValue === null) {
      values.delete(key)
    } else {
      values.set(key, newValue)
    }
    window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue, storageArea: window.localStorage }))
  }
  return { change, setItem, values }
}

it('restores Orbit choices after reload and returns to Auto on reset', async () => {
  installStorage()
  const first = await import('./orbit-prefs')
  first.$orbitSpeedMode.set('deliberate')
  first.$orbitReplyMode.set('speech-and-text')
  first.$orbitMicSensitivity.set('whisper')

  vi.resetModules()
  const reloaded = await import('./orbit-prefs')
  expect(reloaded.$orbitSpeedMode.get()).toBe('deliberate')
  expect(reloaded.$orbitReplyMode.get()).toBe('speech-and-text')
  expect(reloaded.$orbitMicSensitivity.get()).toBe('whisper')
  reloaded.$orbitReplyMode.set(null)

  vi.resetModules()
  expect((await import('./orbit-prefs')).$orbitReplyMode.get()).toBeNull()
})

it('follows changes from another window without writing them back', async () => {
  const { change, setItem, values } = installStorage()
  const { $orbitMicSensitivity } = await import('./orbit-prefs')
  $orbitMicSensitivity.set('whisper')
  const [key] = [...values].find(([, value]) => value === 'whisper') ?? []
  expect(key).toBeDefined()
  setItem.mockClear()
  change(key!, 'standard')
  expect($orbitMicSensitivity.get()).toBe('standard')
  change(key!, 'whisper')
  expect($orbitMicSensitivity.get()).toBe('whisper')
  change(key!, 'not-a-mode')
  expect($orbitMicSensitivity.get()).toBe('standard')
  expect(setItem).not.toHaveBeenCalled()
})

it('uses defaults and keeps in-memory choices when storage is unavailable', async () => {
  const { $orbitSpeedMode, $orbitReplyMode, $orbitMicSensitivity } = await import('./orbit-prefs')
  expect($orbitSpeedMode.get()).toBe('balanced')
  expect($orbitReplyMode.get()).toBeNull()
  expect($orbitMicSensitivity.get()).toBe('standard')
  $orbitMicSensitivity.set('whisper')
  expect($orbitMicSensitivity.get()).toBe('whisper')
})

it('halves the normal listening threshold only in Whisper mode', async () => {
  const { orbitMicThresholdMultiplier } = await import('./orbit-prefs')
  expect(orbitMicThresholdMultiplier('standard')).toBe(1)
  expect(orbitMicThresholdMultiplier('whisper')).toBe(0.5)
})
