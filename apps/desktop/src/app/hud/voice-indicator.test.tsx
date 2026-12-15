// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HudVoiceIndicator } from './voice-indicator'

afterEach(() => {
  cleanup()
})

describe('HudVoiceIndicator (Skydive minimal UI)', () => {
  it('renders nothing when idle with no display card', () => {
    const { container } = render(<HudVoiceIndicator phase="idle" />)

    expect(container.firstChild).toBeNull()
  })

  it('renders only the compact live status pill without subtitles or helper walls', () => {
    const onStop = vi.fn()
    const { container, rerender } = render(<HudVoiceIndicator onStop={onStop} phase="listening" />)

    expect(screen.getByRole('status').textContent).toBe('Listening')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(container.querySelector('[data-hud-voice-card]')).toBeNull()
    expect(container.querySelectorAll('p')).toHaveLength(0)

    rerender(<HudVoiceIndicator onStop={onStop} phase="thinking" />)
    expect(screen.getByRole('status').textContent).toBe('Thinking')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()

    rerender(<HudVoiceIndicator onStop={onStop} phase="speaking" />)
    expect(screen.getByRole('status').textContent).toBe('Speaking')

    fireEvent.click(screen.getByRole('button', { name: 'Stop speaking' }))
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('shows a compact display card only when readable confirmation is needed', () => {
    const onDismissCard = vi.fn()
    render(
      <HudVoiceIndicator
        displayCard={{
          body: 'Hi Anna, confirmed for Thursday at 10:00.',
          kind: 'draft',
          title: 'Reply to Anna'
        }}
        onDismissCard={onDismissCard}
        phase="idle"
      />
    )

    expect(screen.getByText('Draft')).toBeTruthy()
    expect(screen.getByText('Reply to Anna')).toBeTruthy()
    expect(screen.getByText('Hi Anna, confirmed for Thursday at 10:00.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismissCard).toHaveBeenCalledTimes(1)
  })
})
