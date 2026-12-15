import { useEffect, useRef } from 'react'

import { composerFocusBlockedBySurface } from '@/lib/keybinds/composer-focus-keys'

import { type ComposerTarget, getActiveComposer } from '../focus'

interface HudComposerShortcutOptions {
  active: boolean
  disabled: boolean
  enabled: boolean
  focusInput: () => void
  onEnd: () => void
  /** The existing call starter owns the live readiness check and microphone handoff. */
  onStart: () => void
  target: ComposerTarget
}

/** HUD-only quick switch; main chat keeps its rebindable voice/dictation shortcuts. */
export function useHudComposerShortcuts(options: HudComposerShortcutOptions): void {
  const latest = useRef(options)
  latest.current = options

  useEffect(() => {
    if (!options.enabled) {
      return
    }

    let focusFrame: number | undefined
    const onKeyDown = (event: KeyboardEvent) => {
      const { active, disabled, focusInput, onEnd, onStart, target } = latest.current

      if (
        event.defaultPrevented || event.isComposing || event.key.toLowerCase() !== 'd' ||
        !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey ||
        getActiveComposer('voice') !== target || composerFocusBlockedBySurface()
      ) {
        return
      }

      // Claim repeats without flipping repeatedly while the modifier is held.
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.repeat) {
        return
      }

      if (active) {
        onEnd()
        // The call body may replace the editor: focus only after React restores it.
        focusFrame = requestAnimationFrame(focusInput)
      } else if (!disabled) {
        if (focusFrame !== undefined) {
          cancelAnimationFrame(focusFrame)
          focusFrame = undefined
        }
        onStart()
      }
    }

    window.addEventListener('keydown', onKeyDown, { capture: true })

    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      if (focusFrame !== undefined) {
        cancelAnimationFrame(focusFrame)
      }
    }
  }, [options.enabled])
}
