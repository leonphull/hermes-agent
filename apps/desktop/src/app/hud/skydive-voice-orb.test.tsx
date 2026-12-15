import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $busy } from '@/store/session'
import { retainVoiceStreamPaint } from '@/store/voice-stream-paint'
import type * as Windows from '@/store/windows'

import { resolveOrbVisualState, SkydiveVoiceOrb, useOrbitVisualState } from './skydive-voice-orb'

vi.mock('@/store/windows', async importOriginal => ({
  ...(await importOriginal<typeof Windows>()),
  isHudWindow: () => true
}))

function Orbit(props: Omit<ComponentProps<typeof SkydiveVoiceOrb>, 'visualState'>) {
  const visualState = useOrbitVisualState(props.compactOrb)
  return <SkydiveVoiceOrb {...props} visualState={visualState} />
}

afterEach(() => {
  cleanup()
  $busy.set(false)
  vi.unstubAllGlobals()
})

describe('SkydiveVoiceOrb', () => {
  it('resolves visual orb states accurately', () => {
    expect(resolveOrbVisualState(true, false, false, false)).toBe('rest')
    expect(resolveOrbVisualState(true, true, false, false)).toBe('listening')
    expect(resolveOrbVisualState(true, true, true, false)).toBe('working')
    expect(resolveOrbVisualState(false, true, true, true)).toBe('awaiting')
    expect(resolveOrbVisualState(false, false, false, false)).toBe('chat')
  })

  it('keeps text silent even with inherited auto TTS until explicitly enabled', async () => {
    vi.resetModules()
    const { $autoSpeakReplies, applyAutoSpeakFromConfig, setAutoSpeakReplies } = await import('@/store/voice-prefs')
    applyAutoSpeakFromConfig({ voice: { auto_tts: true } })
    expect($autoSpeakReplies.get()).toBe(false)
    await setAutoSpeakReplies(true)
    expect($autoSpeakReplies.get()).toBe(true)
    await setAutoSpeakReplies(false)
  })

  it('shows an ongoing call on the slim handle and expands on click', () => {
    const release = retainVoiceStreamPaint()
    const expand = vi.fn()
    try {
      const { container, unmount } = render(
        <I18nProvider configClient={null}>
          <Orbit compactOrb onToggleCompactOrb={expand} />
        </I18nProvider>
      )
      expect(container.querySelector('[data-skydive-orb="listening"]')).not.toBeNull()
      expect(container.querySelectorAll('[data-orbit-dot]')).toHaveLength(1)
      expect(screen.getByRole('status').textContent).toBe('Listening')
      fireEvent.mouseEnter(container.querySelector('[data-notch-handle]')!)
      expect(expand).not.toHaveBeenCalled()
      fireEvent.click(container.querySelector('[data-notch-handle]')!)
      expect(expand).toHaveBeenCalledOnce()
      unmount()
    } finally {
      release()
    }
  })

  it.each([true, false])('uses one Ready status and no settings chrome (tucked=%s)', compactOrb => {
    const { container } = render(<I18nProvider configClient={null}>
      <Orbit compactOrb={compactOrb} onToggleCompactOrb={vi.fn()} />
    </I18nProvider>)
    expect(container.querySelectorAll('[data-orbit-dot]')).toHaveLength(1)
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status').textContent).toBe('Ready')
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull()
  })
})
