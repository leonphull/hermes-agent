import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $activeProfile, $profiles } from '@/store/profile'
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
  $activeProfile.set('default')
  $profiles.set([])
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
      expect(container.querySelector('[data-orbit-wave]')?.getAttribute('aria-hidden')).toBe('true')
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

  it('keeps only the 24px profile artwork in rest', () => {
    const { container } = render(<I18nProvider configClient={null}>
      <Orbit compactOrb onToggleCompactOrb={vi.fn()} />
    </I18nProvider>)
    const pill = container.querySelector('[data-skydive-orb="rest"]')!
    expect(pill.childElementCount).toBe(1)
    expect(pill.querySelector<HTMLElement>('[data-slot="agent-orb"]')?.style.width).toBe('24px')
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('keeps the agent switcher and cursor speed in the settings popover', async () => {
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
    const setSettings = vi.fn(async settings => settings)
    vi.stubGlobal('hermesDesktop', {
      hud: { open },
      pointAndChat: { getSettings: async () => ({ cursorSpeed: 'balanced' }), setSettings }
    })
    const onToggle = vi.fn()
    const { container } = render(
      <I18nProvider configClient={null}>
        <Orbit compactOrb={false} onToggleCompactOrb={onToggle} />
      </I18nProvider>
    )

    expect(container.querySelector('[data-skydive-orb="chat"]')).not.toBeNull()
    expect(screen.getByText('Alfred')).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
    const settings = screen.getByRole('button', { name: 'Settings' })
    expect(settings.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(settings)
    expect(settings.getAttribute('aria-expanded')).toBe('true')
    expect(onToggle).not.toHaveBeenCalled()
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Switch agent' })
    const speed = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Cursor speed' })
    await waitFor(() => expect(speed.disabled).toBe(false))
    fireEvent.change(speed, { target: { value: 'fast' } })
    await waitFor(() => expect(speed.value).toBe('fast'))
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({ cursorSpeed: 'fast' })
    expect(Array.from(picker.options, option => option.text)).toEqual(['Alfred', 'Figaro'])
    fireEvent.change(picker, { target: { value: 'figaro' } })
    expect(open).toHaveBeenCalledExactlyOnceWith({ profile: 'figaro', sessionId: null })
    fireEvent.click(container.querySelector('[data-notch-handle]')!)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })
})
