// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $selectedStoredSessionId } from '@/store/session'

import type { PointedPick } from '../../../electron/point-and-chat'

import { HudShell } from './hud-shell'
import { HudComposerChrome, usePointedComposer } from './pointed-context'

vi.mock('../contrib/wiring', () => ({
  WiredPane: function StubComposer() {
    const pointed = usePointedComposer({
      hudMode: true,
      loading: false,
      onAttachImageBlob: undefined,
      onRemoveAttachment: undefined,
      target: 'main'
    })
    return <HudComposerChrome hudMode pointed={pointed} />
  }
}))

const pick: PointedPick = {
  context: {
    appName: 'TextEdit',
    bundleId: 'com.apple.TextEdit',
    windowTitle: 'Draft',
    pid: 42,
    windowId: 92,
    bounds: { x: 10, y: 20, width: 100, height: 40 },
    role: 'AXTextArea',
    subrole: '',
    text: 'Example',
    redacted: false
  },
  jpeg: 'data:image/jpeg;base64,/9j/2Q=='
}

function bridge(next: PointedPick | null = pick) {
  let notify: (() => void) | undefined
  let id = 1
  const read = vi.fn(async () => next && { id, pick: next })
  const ack = vi.fn(async (received: number) => {
    if (id === received) {
      next = null
    }
  })
  const openInChat = vi.fn(async () => ({ ok: true }))
  Object.assign(window, {
    hermesDesktop: {
      hud: {
        readPointedPick: read,
        ackPointedPick: ack,
        onPointedPick: (callback: () => void) => {
          notify = callback
          return () => {
            notify = undefined
          }
        },
        openInChat
      }
    }
  })
  return {
    openInChat,
    replace: (replacement: PointedPick) => {
      next = replacement
      id++
      notify?.()
    }
  }
}

afterEach(() => {
  cleanup()
  $selectedStoredSessionId.set(null)
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
  vi.unstubAllGlobals()
})

describe('Pointed HUD', () => {
  it('stages the JPEG through the real composer API contract and clears only its attachment', async () => {
    const onRemoveAttachment = vi.fn()
    const onAttachImageBlob = vi.fn((blob: Blob, current?: () => boolean, attached?: (id: string) => void) => {
      expect(blob.type).toBe('image/jpeg')
      expect(current?.()).toBe(true)
      attached?.('point-image')
      return true
    })
    bridge()
    const { result } = renderHook(() =>
      usePointedComposer({ hudMode: true, loading: false, onAttachImageBlob, onRemoveAttachment, target: 'main' })
    )
    await waitFor(() => expect(onAttachImageBlob).toHaveBeenCalledTimes(1))
    expect(result.current.note?.('Question')).not.toContain('window_id')
    act(() => result.current.setMode('act'))
    expect(result.current.note?.('Edit')).toContain('"window_id":92')
    expect(result.current.note?.('/new')).toBeUndefined()
    act(() => result.current.clear())
    expect(result.current.pick).toBeNull()
    expect(onRemoveAttachment).toHaveBeenCalledExactlyOnceWith('point-image')
  })

  it('never applies an in-flight image after clearing or replacing the pick', async () => {
    const api = bridge()
    let current: (() => boolean) | undefined
    let finish: (ok: boolean) => void = () => {}
    const attach = vi.fn((_blob: Blob, isCurrent?: () => boolean) => {
      current = isCurrent
      return new Promise<boolean>(resolve => {
        finish = resolve
      })
    })
    const { result } = renderHook(() =>
      usePointedComposer({
        hudMode: true,
        loading: false,
        onAttachImageBlob: attach,
        onRemoveAttachment: undefined,
        target: 'main'
      })
    )
    await waitFor(() => expect(result.current.pending).toBe(true))
    expect(result.current.canSubmit(true)).toBe(false)
    expect(current?.()).toBe(true)
    await act(async () => api.replace({ context: null, jpeg: null, issue: 'accessibility' }))
    expect(current?.()).toBe(false)
    await act(async () => finish(true))
    expect(result.current.pending).toBe(false)
    expect(result.current.canSubmit(true)).toBe(true)
    expect(result.current.canSubmit(false)).toBe(false)
    expect(result.current.pick?.issue).toBe('accessibility')
  })

  it('finishes staggered Multi-Pick staging without invalidating the other save', async () => {
    bridge({ ...pick, extraPicks: [pick] })
    const saves: Array<{ finish: (ok: boolean) => void; current?: () => boolean }> = []
    const attach = vi.fn(
      (_blob: Blob, current?: () => boolean) => new Promise<boolean>(finish => saves.push({ finish, current }))
    )
    const { result } = renderHook(() =>
      usePointedComposer({
        hudMode: true,
        loading: false,
        onAttachImageBlob: attach,
        onRemoveAttachment: undefined,
        target: 'main'
      })
    )
    await waitFor(() => expect(saves).toHaveLength(2))
    await act(async () => saves[0].finish(true))
    expect(result.current.pending).toBe(true)
    expect(saves[1].current?.()).toBe(true)
    await act(async () => saves[1].finish(true))
    expect(result.current.pending).toBe(false)
    expect(result.current.canSubmit(true)).toBe(true)
    expect(attach).toHaveBeenCalledTimes(2)
  })

  it('invalidates only a removed pick and invalidates remaining saves on unmount', async () => {
    bridge({ ...pick, extraPicks: [pick] })
    const saves: Array<{ finish: (ok: boolean) => void; current?: () => boolean }> = []
    const attach = vi.fn(
      (_blob: Blob, current?: () => boolean) => new Promise<boolean>(finish => saves.push({ finish, current }))
    )
    const { result, unmount } = renderHook(() =>
      usePointedComposer({
        hudMode: true,
        loading: false,
        onAttachImageBlob: attach,
        onRemoveAttachment: undefined,
        target: 'main'
      })
    )
    await waitFor(() => expect(saves).toHaveLength(2))
    act(() => result.current.removePick(0))
    expect(saves[0].current?.()).toBe(false)
    expect(saves[1].current?.()).toBe(true)
    unmount()
    expect(saves[1].current?.()).toBe(false)
    await act(async () => saves.forEach(save => save.finish(true)))
  })

  it('holds the transcript across blur when pinned and hands off the exact active session', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    const api = bridge({ ...pick, jpeg: null })
    let expand = () => {}
    const setTucked = vi.fn(async () => true)
    Object.assign(window.hermesDesktop!.hud!, {
      onExpand: (callback: () => void) => { expand = callback },
      setTucked
    })
    $selectedStoredSessionId.set('stored-session-42')
    const { container } = render(
      <MemoryRouter>
        <HudShell />
      </MemoryRouter>
    )
    await screen.findByText('TextEdit · Draft · Example')
    fireEvent.click(container.querySelector('[data-skydive-orb]')!)
    expect(container.querySelector('[data-notch-tucked]')).not.toBeNull()
    await act(async () => api.replace({ ...pick, jpeg: null }))
    expect(container.querySelector('[data-notch-tucked]')).not.toBeNull()
    act(() => expand())
    expect(container.querySelector('[data-notch-tucked]')).toBeNull()
    expect(setTucked).toHaveBeenCalledExactlyOnceWith(true)
    const pin = screen.getByRole('button', { name: 'Pin HUD' })
    fireEvent.click(pin)
    fireEvent.blur(window)
    expect(pin.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('[data-hud-shell]')?.hasAttribute('data-hud-held')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Open in Chat' }))
    expect(api.openInChat).toHaveBeenCalledExactlyOnceWith('stored-session-42')
    fireEvent.click(pin)
    expect(container.querySelector('[data-hud-shell]')?.hasAttribute('data-hud-held')).toBe(false)
  })

  it('supports Multi-Pick with individually removable items and per-pick attachment cleanup', async () => {
    const secondPick: PointedPick = {
      context: {
        ...pick.context!,
        appName: 'Safari',
        bundleId: 'com.apple.Safari',
        windowTitle: 'Docs',
        windowId: 105,
        text: 'Second item'
      },
      jpeg: 'data:image/jpeg;base64,/9j/2Q=='
    }
    let nextId = 1
    const onRemoveAttachment = vi.fn()
    const onAttachImageBlob = vi.fn((_blob: Blob, _current?: () => boolean, attached?: (id: string) => void) => {
      attached?.(`att-${nextId++}`)
      return true
    })
    bridge({ ...pick, extraPicks: [secondPick] })
    const { result } = renderHook(() =>
      usePointedComposer({ hudMode: true, loading: false, onAttachImageBlob, onRemoveAttachment, target: 'main' })
    )
    await waitFor(() => expect(onAttachImageBlob).toHaveBeenCalledTimes(2))
    expect(result.current.picks).toHaveLength(2)
    expect(result.current.note?.('Compare')).toContain('2 picked targets')

    act(() => result.current.removePick(0))
    expect(result.current.picks).toHaveLength(1)
    expect(result.current.picks[0].context?.appName).toBe('Safari')
    expect(onRemoveAttachment).toHaveBeenCalledExactlyOnceWith('att-1')
    expect(result.current.note?.('Explain')).toContain('Safari')
    expect(result.current.note?.('Explain')).not.toContain('TextEdit')

    act(() => result.current.clear())
    expect(result.current.picks).toHaveLength(0)
    expect(onRemoveAttachment).toHaveBeenCalledWith('att-2')
  })
})
