import { atom } from 'nanostores'

import { $autoSpeakReplies } from '@/store/voice-prefs'

import type { OrbitSpeedMode } from './fast-voice-pipeline'
import type { OrbitReplyMode } from './orbit-commands'

// HUD-window preferences; these never rewrite the profile's model or TTS defaults.
export const $orbitSpeedMode = atom<OrbitSpeedMode>('balanced')
export const $orbitReplyMode = atom<OrbitReplyMode | null>(null)
export const $orbitSpeechPaused = atom(false)
export const $orbitClearCards = atom(0)

export function orbitSpeaksReplies(callActive: boolean): boolean {
  const mode = $orbitReplyMode.get()
  return !$orbitSpeechPaused.get() && (mode === 'speech-and-text' || (mode === null && (callActive || $autoSpeakReplies.get())))
}
