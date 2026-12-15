import { useStore } from '@nanostores/react'
import { useEffect, useRef } from 'react'

import { $orbitAutoListen } from './orbit-prefs'

async function microphoneIsGranted() {
  const desktop = window.hermesDesktop
  if (desktop?.platform === 'linux') {
    // Never use getUserMedia to probe: that can request access on an ambient boot.
    return (await navigator.permissions?.query({ name: 'microphone' }))?.state === 'granted'
  }
  return (await desktop?.pointAndChat?.getPermissions())?.microphone === 'granted'
}

/** Start at most once per mount. Stop, mic failure, and scope teardown never trigger an auto-retry. */
export function useOrbitAutoListen(available: boolean, active: boolean, openPanel: boolean | undefined, start: () => void, stop?: () => void) {
  const enabled = useStore($orbitAutoListen)
  const handled = useRef(false)
  const autoOwned = useRef(false)
  const hadCall = useRef(false)
  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- track a call falling edge, not its current state
  useEffect(() => {
    if ((!enabled && active && autoOwned.current) || (hadCall.current && !active)) {
      autoOwned.current = false
      if (active) {
        stop?.()
      }
    }
    hadCall.current = active
  }, [active, enabled, stop])
  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- one-shot latch, never reset by activity changes
  useEffect(() => {
    if (active) {
      handled.current = true
    }
    if (!enabled || !available || openPanel === undefined || handled.current) {
      return
    }
    let alive = true
    const probe = () => {
      if (!handled.current) {
        void microphoneIsGranted().then(granted => {
          if (alive && granted && !handled.current) {
            handled.current = true
            autoOwned.current = true
            start()
          }
        }).catch(() => undefined)
      }
    }
    probe()
    window.addEventListener('focus', probe)
    return () => {
      alive = false
      window.removeEventListener('focus', probe)
    }
  }, [active, available, enabled, openPanel, start])
}
