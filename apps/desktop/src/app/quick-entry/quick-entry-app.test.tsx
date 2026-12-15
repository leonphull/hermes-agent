/** Regression coverage for #77429: native picker options must paint a readable surface. */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TRANSLATIONS } from '@/i18n'
import type { QuickEntryStatePush } from '@/store/quick-entry'

import type { QuickEntryPresentation } from '../../../electron/point-and-chat'

import { QuickEntryApp } from './quick-entry-app'

const initialHermesDesktop = window.hermesDesktop
const pointCopy = TRANSLATIONS.en.settings.pointAndChat
const presentation: QuickEntryPresentation = {
  pointedContext: {
    appName: 'TextEdit',
    bounds: null,
    bundleId: 'com.apple.TextEdit',
    pid: 42,
    windowTitle: 'Draft',
    redacted: false,
    role: 'AXTextArea',
    subrole: '',
    text: 'Selected sentence'
  }
}

describe('QuickEntryApp', () => {
  let pushState: ((payload: QuickEntryStatePush) => void) | undefined
  let show: ((payload?: QuickEntryPresentation) => void) | undefined
  let hide: (() => void) | undefined
  const submit = vi.fn(async () => ({ ok: false, message: 'Rejected' }))
  const openAccessibilitySettings = vi.fn(async () => {})
  const clearContext = vi.fn()

  beforeEach(() => {
    pushState = undefined
    show = undefined
    hide = undefined
    vi.clearAllMocks()
    window.hermesDesktop = {
      pointAndChat: { openAccessibilitySettings },
      quickEntry: {
        clearContext,
        dismiss: vi.fn(),
        onShown: (callback: typeof show) => {
          show = callback

          return () => {
            show = undefined
          }
        },
        onHidden: (callback: typeof hide) => {
          hide = callback

          return () => {
            hide = undefined
          }
        },
        onState: vi.fn(callback => {
          pushState = callback

          return vi.fn()
        }),
        onLateResult: vi.fn(() => vi.fn()),
        submit
      }
    } as never
  })

  afterEach(() => {
    cleanup()
    window.hermesDesktop = initialHermesDesktop
    vi.restoreAllMocks()
  })

  it('captures visibly, strips context on demand, and sends one plain prompt in StrictMode', async () => {
    render(
      <StrictMode>
        <QuickEntryApp />
      </StrictMode>
    )
    act(() => {
      pushState?.({ connected: true, locale: 'en', sessions: [] })
      show?.(presentation)
    })
    expect(screen.getByText('TextEdit · Draft · Selected sentence')).toBeTruthy()
    const input = screen.getByRole('textbox', { name: 'Quick Entry' })
    fireEvent.change(input, { target: { value: 'Explain this' } })
    fireEvent.click(screen.getByRole('button', { name: pointCopy.clearContext }))
    expect(clearContext).toHaveBeenCalledOnce()
    expect(screen.queryByText('TextEdit · Draft · Selected sentence')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(submit).toHaveBeenCalledExactlyOnceWith({ target: 'current', text: 'Explain this' })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Rejected'))
  })

  it('shows a localized permission notice and only opens Settings on explicit click', async () => {
    render(<QuickEntryApp />)
    act(() => {
      pushState?.({ connected: true, locale: 'de', sessions: [] })
      show?.({ pointAndChatPermissionMissing: true })
    })
    const copy = TRANSLATIONS.de.settings.pointAndChat
    expect(screen.getByRole('status').textContent).toBe(copy.permissionMissing)
    expect(openAccessibilitySettings).not.toHaveBeenCalled()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: copy.openAccessibilitySettings })))
    expect(openAccessibilitySettings).toHaveBeenCalledOnce()
  })

  it('removes private context as soon as the native window hides', () => {
    render(<QuickEntryApp />)
    act(() => show?.(presentation))
    expect(screen.getByText('TextEdit · Draft · Selected sentence')).toBeTruthy()
    act(() => hide?.())
    expect(screen.queryByText('TextEdit · Draft · Selected sentence')).toBeNull()
  })

  it('paints every native target option with matching theme foreground and background tokens', () => {
    render(<QuickEntryApp />)

    act(() => {
      pushState?.({
        connected: true,
        sessions: [{ id: 'session-1', title: 'A recent session' }]
      })
    })

    const options = screen.getAllByRole('option') as HTMLOptionElement[]
    expect(options).toHaveLength(3)

    for (const option of options) {
      expect(option.style.color).toBe('var(--ui-text-primary, var(--foreground))')
      expect(option.style.backgroundColor).toBe('var(--ui-bg-elevated, var(--background))')
    }
  })
})
