import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $activeProfile, $profiles } from '@/store/profile'
import type * as ProfileStore from '@/store/profile'
import { $busy } from '@/store/session'

import { resolveOrbVisualState, SkydiveVoiceOrb } from './skydive-voice-orb'

const switchProfileMock = vi.fn().mockResolvedValue(undefined)

vi.mock('@/store/profile', async importOriginal => {
  const actual = await importOriginal<typeof ProfileStore>()
  return {
    ...actual,
    switchProfile: (...args: Parameters<typeof actual.switchProfile>) => switchProfileMock(...args)
  }
})

afterEach(() => {
  cleanup()
  $busy.set(false)
  $activeProfile.set('default')
  $profiles.set([])
  switchProfileMock.mockClear()
})

describe('SkydiveVoiceOrb', () => {
  it('resolves visual orb states accurately', () => {
    expect(resolveOrbVisualState(false, false)).toBe('idle')
    expect(resolveOrbVisualState(true, false)).toBe('active')
    expect(resolveOrbVisualState(true, true)).toBe('awaiting')
  })

  it('toggles Voice orb and Chat mode and cycles across Hermes profiles', () => {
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
    const onToggle = vi.fn()
    const { container } = render(
      <I18nProvider>
        <SkydiveVoiceOrb compactOrb onToggleCompactOrb={onToggle} />
      </I18nProvider>
    )

    expect(container.querySelector('[data-skydive-orb="active"]')).not.toBeNull()
    expect(container.querySelector('[data-skydive-profile]')?.textContent).toBe('Alfred')
    expect(container.querySelector('[data-skydive-state]')?.textContent).toBe('Working')

    fireEvent.click(container.querySelector('[data-skydive-profile]')!)
    expect(switchProfileMock).toHaveBeenCalledWith('figaro')

    fireEvent.click(container.querySelector('[data-skydive-mode-toggle]')!)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })
})
