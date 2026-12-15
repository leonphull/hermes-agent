import { atom } from 'nanostores'
import { useEffect } from 'react'

type OrbitVoiceNotice = 'ignored' | 'transcribing'
export const $orbitVoiceNotice = atom<OrbitVoiceNotice | null>(null)
let timeout: ReturnType<typeof setTimeout> | undefined

function setNotice(notice: OrbitVoiceNotice | null) {
  clearTimeout(timeout)
  $orbitVoiceNotice.set(notice)
}

export function showIgnoredOrbitSpeech() {
  setNotice('ignored')
  timeout = setTimeout(() => setNotice(null), 1500)
}

export function useOrbitTranscribing(enabled: boolean, transcribing: boolean) {
  useEffect(() => {
    if (!enabled) {
      return
    }
    if (transcribing) {
      setNotice('transcribing')
    }
    return () => {
      // A filtered transcript may replace this notice before capture re-arms.
      if ($orbitVoiceNotice.get() === 'transcribing') {
        setNotice(null)
      }
    }
  }, [enabled, transcribing])
  useEffect(() => enabled ? () => setNotice(null) : undefined, [enabled])
}
