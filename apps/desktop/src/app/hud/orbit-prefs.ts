import { atom } from 'nanostores'

import { persistentAtom } from '@/lib/persisted'
import { $autoSpeakReplies } from '@/store/voice-prefs'

import type { OrbitSpeedMode } from './fast-voice-pipeline'
import type { OrbitReplyMode } from './orbit-commands'

export const ORBIT_SPEED_MODES = [
  'deliberate',
  'balanced',
  'fast',
  'ultrafast'
] as const satisfies readonly OrbitSpeedMode[]
export const ORBIT_REPLY_MODES = ['text-only', 'speech-and-text'] as const satisfies readonly OrbitReplyMode[]
export const ORBIT_MIC_SENSITIVITIES = ['standard', 'whisper'] as const

export type OrbitMicSensitivity = (typeof ORBIT_MIC_SENSITIVITIES)[number]

function orbitPreference<T extends string | null>(name: string, values: readonly T[], fallback: T) {
  return persistentAtom<T>(
    `hermes.desktop.orbit.${name}`,
    fallback,
    {
      decode: raw => values.find(value => value === raw) ?? fallback,
      encode: value => value
    },
    { syncWindows: true }
  )
}

function orbitToggle(name: string) {
  return persistentAtom(`hermes.desktop.orbit.${name}`, true, {
    decode: raw => raw !== 'false', encode: value => String(value)
  }, { syncWindows: true })
}

// Electron is authoritative for Always-on; settings mirror the acknowledged value.
export const $orbitAlwaysOn = orbitToggle('alwaysOn')
export const $orbitAutoListen = orbitToggle('autoListen')

// Machine-local Orbit choices; these never rewrite the profile's model or TTS defaults.
export const $orbitSpeedMode = orbitPreference<OrbitSpeedMode>('speedMode', ORBIT_SPEED_MODES, 'balanced')
export const $orbitReplyMode = orbitPreference<OrbitReplyMode | null>('replyMode', ORBIT_REPLY_MODES, null)
export const $orbitMicSensitivity = orbitPreference<OrbitMicSensitivity>(
  'micSensitivity',
  ORBIT_MIC_SENSITIVITIES,
  'standard'
)

/** Leave playback barge-in at its existing threshold; only normal listening is more sensitive. */
export function orbitMicThresholdMultiplier(sensitivity: OrbitMicSensitivity): number {
  return sensitivity === 'whisper' ? 0.5 : 1
}

// Transient controls stay local to the currently open HUD.
export const $orbitSpeechPaused = atom(false)
export const $orbitClearCards = atom(0)

export function orbitSpeaksReplies(_callActive: boolean): boolean {
  const mode = $orbitReplyMode.get()
  // Text-first by default in Orbit (faster, Skydive-style); speak only when explicitly enabled.
  return (
    !$orbitSpeechPaused.get() &&
    (mode === 'speech-and-text' || (mode === null && $autoSpeakReplies.get()))
  )
}
