// @vitest-environment jsdom
import { AssistantRuntimeProvider, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $hudMode } from '@/store/hud'
import { $shellChoice } from '@/store/shell-variant'

import type { ChatBarState } from './types'

import { ChatBar } from './index'

const state: ChatBarState = {
  model: { canSwitch: false, model: '', provider: '' },
  tools: { enabled: false, label: '' },
  voice: { enabled: true, active: false }
}

function Harness({ onCancel }: { onCancel: () => void }) {
  const runtime = useExternalStoreRuntime({
    convertMessage: (message: ThreadMessageLike) => message,
    isRunning: false,
    messages: [] as ThreadMessageLike[],
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <ChatBar busy disabled={false} gateway={null} onCancel={onCancel} onSubmit={vi.fn(async () => true)} state={state} />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

beforeEach(() => {
  $shellChoice.set(true)
  $hudMode.set(true)
})
afterEach(() => {
  cleanup()
  $hudMode.set(false)
  $shellChoice.set(null)
})

describe('HUD focused draft Escape guard', () => {
  it('keeps unsent live DOM text without interrupting, even before a draft flush', () => {
    const onCancel = vi.fn()
    render(<Harness onCancel={onCancel} />)
    const editor = screen.getByRole('textbox')
    void act(() => editor.focus())
    editor.textContent = 'not sent yet'
    // Deliberately do not dispatch input: the mirror has not observed these words yet.
    fireEvent.keyDown(editor, { key: 'Escape' })
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(editor.textContent).toBe('not sent yet')
    expect(editor.ownerDocument.activeElement).toBe(editor)
  })

  it('still stops a busy turn from an empty HUD editor', () => {
    const onCancel = vi.fn()
    render(<Harness onCancel={onCancel} />)
    const editor = screen.getByRole('textbox')
    editor.textContent = ''
    void act(() => editor.focus())
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('still stops from chat chrome when the HUD has an unfocused draft', () => {
    const onCancel = vi.fn()
    render(<Harness onCancel={onCancel} />)
    const editor = screen.getByRole('textbox')
    editor.textContent = 'keep this'
    void act(() => { (editor.ownerDocument.activeElement as HTMLElement | null)?.blur() })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox').textContent).toBe('keep this')
  })

  it('does not change main-chat Escape with a nonempty editor', () => {
    $hudMode.set(false)
    const onCancel = vi.fn()
    render(<Harness onCancel={onCancel} />)
    const editor = screen.getByRole('textbox')
    editor.textContent = 'main draft'
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
