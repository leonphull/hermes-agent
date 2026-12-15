import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $activeProfile, $profiles } from '@/store/profile'
import { $busy } from '@/store/session'
import { retainVoiceStreamPaint } from '@/store/voice-stream-paint'
import type * as Windows from '@/store/windows'

import { resolveOrbVisualState, SkydiveVoiceOrb } from './skydive-voice-orb'

vi.mock('@/store/windows', async importOriginal => ({
  ...(await importOriginal<typeof Windows>()),
  isHudWindow: () => true
}))

afterEach(() => {
  cleanup()
  $busy.set(false)
  $activeProfile.set('default')
  $profiles.set([])
  vi.unstubAllGlobals()
})

describe('SkydiveVoiceOrb', () => {
  it('resolves visual orb states accurately', () => {
    expect(resolveOrbVisualState(false, false)).toBe('idle')
    expect(resolveOrbVisualState(true, false)).toBe('active')
    expect(resolveOrbVisualState(true, true)).toBe('awaiting')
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
          <SkydiveVoiceOrb compactOrb onToggleCompactOrb={expand} />
        </I18nProvider>
      )
      expect(container.querySelector('[data-calling]')).not.toBeNull()
      fireEvent.click(container.querySelector('[data-notch-handle]')!)
      expect(expand).toHaveBeenCalledOnce()
      unmount()
    } finally {
      release()
    }
  })

  it('opens the chosen profile without carrying the busy session into it', () => {
    $busy.set(true)
    $activeProfile.set('default')
    $profiles.set([
      {
        name: 'default',
        display_name: 'Alfred',
        has_env: true,
        is_default: true,
        model: null,
        path: '/tmp/default',
        provider: null,
        skill_count: 0
      },
      {
        name: 'figaro',
        display_name: 'Figaro',
        has_env: true,
        is_default: false,
        model: null,
        path: '/tmp/figaro',
        provider: null,
        skill_count: 0
      }
    ])
    const open = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('hermesDesktop', { hud: { open } })
    const onToggle = vi.fn()
    const { container } = render(
      <I18nProvider configClient={null}>
        <SkydiveVoiceOrb compactOrb={false} onToggleCompactOrb={onToggle} />
      </I18nProvider>
    )

    expect(container.querySelector('[data-skydive-orb="active"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="agent-orb"]')).not.toBeNull()
    const picker = container.querySelector('select')!
    expect(Array.from(picker.options, option => option.text)).toEqual(['Alfred', 'Figaro'])
    fireEvent.change(picker, { target: { value: 'figaro' } })
    expect(open).toHaveBeenCalledExactlyOnceWith({ profile: 'figaro', sessionId: null })
    fireEvent.click(container.querySelector('[data-skydive-orb]')!)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })
})
