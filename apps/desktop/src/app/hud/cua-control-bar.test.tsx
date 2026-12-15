// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'
import {
  $cuaControl,
  $cuaInterruptError,
  resetCuaControl,
  setCuaInterruptEmitter,
  startCuaActivity,
  stopCuaControl,
  syncCuaActivityFromMessages
} from '@/store/cua-control'
import { $activeSessionId, $busy, $messages } from '@/store/session'

import { useCuaSafetySync } from './cua-control-bar'
import { OrbitActions } from './orbit-actions'

function OrbitSafetyFixture() {
  useCuaSafetySync()
  return <OrbitActions busy canSubmit conversationActive disabled={false} hasComposerPayload={false} onListen={vi.fn()} onStopRun={vi.fn()} onStopVoice={vi.fn()} voiceStatus="idle" />
}

describe('CuaControlBar', () => {
  const cuaSafety = vi.fn()
  const interruptEmitter = vi.fn()
  let pushSafety: ((action: 'pause' | 'stop') => void) | undefined

  beforeEach(() => {
    cuaSafety.mockReset()
    interruptEmitter.mockReset()
    pushSafety = undefined
    setCuaInterruptEmitter(interruptEmitter)
    $activeSessionId.set('rt-session-1')
    $busy.set(false)
    $messages.set([])
    resetCuaControl()
    cuaSafety.mockClear()

    Object.assign(window, {
      hermesDesktop: {
        hud: {
          cuaSafety,
          onCuaSafety: (cb: (action: 'pause' | 'stop') => void) => {
            pushSafety = cb
            return () => { pushSafety = undefined }
          }
        }
      }
    })
  })

  afterEach(() => {
    cleanup()
    setCuaInterruptEmitter(null)
    $activeSessionId.set(null)
    $busy.set(false)
    $messages.set([])
    resetCuaControl()
    delete (window as { hermesDesktop?: unknown }).hermesDesktop
    vi.restoreAllMocks()
  })

  it('retains the lock on chat switch and interrupts the tracked session', async () => {
    startCuaActivity()
    $activeSessionId.set('idle-chat')
    stopCuaControl()
    syncCuaActivityFromMessages([], false)
    expect($cuaControl.get().status).toBe('stopped')
    await act(async () => { await Promise.resolve() })
    expect(interruptEmitter).toHaveBeenCalledWith('rt-session-1')
    syncCuaActivityFromMessages([], false, 'rt-session-1')
    expect($cuaControl.get().status).toBe('idle')
  })

  it('keeps the lock and surfaces a failed interrupt even when idle is observed', async () => {
    interruptEmitter.mockRejectedValueOnce(new Error('gateway unavailable'))
    startCuaActivity()
    render(<OrbitSafetyFixture />)
    await act(async () => { stopCuaControl(); await Promise.resolve() })
    syncCuaActivityFromMessages([], false)
    expect($cuaControl.get().status).toBe('stopped')
    expect($cuaInterruptError.get()).toContain('gateway unavailable')
    expect(screen.getByRole('alert').textContent).toContain('gateway unavailable')
    expect(cuaSafety).not.toHaveBeenCalledWith('reset')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })); await Promise.resolve() })
    expect(interruptEmitter).toHaveBeenCalledTimes(2)
    expect($cuaInterruptError.get()).toBeNull()
    syncCuaActivityFromMessages([], false)
    expect($cuaControl.get().status).toBe('idle')
  })

  it('stays hidden when Computer Use is idle', () => {
    const { container } = render(<OrbitSafetyFixture />)

    expect(container.querySelector('[data-cua-action]')).toBeNull()
  })

  it('shows only one Stop alongside Pause or Resume', () => {
    act(() => {
      startCuaActivity('moving')
    })

    render(<OrbitSafetyFixture />)

    const pauseBtn = screen.getByRole('button', { name: 'Pause' })
    const stopBtn = screen.getByRole('button', { name: 'Stop' })
    expect(pauseBtn).toBeTruthy()
    expect(stopBtn).toBeTruthy()

    fireEvent.click(pauseBtn)

    expect(cuaSafety).toHaveBeenCalledWith('pause')
    expect($cuaControl.get().status).toBe('paused')
    const resumeBtn = screen.getByRole('button', { name: 'Resume' })
    expect(resumeBtn).toBeTruthy()

    fireEvent.click(resumeBtn)

    expect(cuaSafety).toHaveBeenCalledWith('resume')
    expect($cuaControl.get().status).toBe('thinking')
    expect($cuaControl.get().requiresFreshCapture).toBe(true)
  })

  it('locks locally and emits session.interrupt on Double-Esc within 600ms', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    act(() => {
      startCuaActivity('moving')
    })

    render(<OrbitSafetyFixture />)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(interruptEmitter).not.toHaveBeenCalled()
    expect($cuaControl.get().status).toBe('moving')

    now += 250
    fireEvent.keyDown(window, { key: 'Escape' })

    expect($cuaControl.get().status).toBe('stopped')
    expect(cuaSafety).toHaveBeenCalledWith('stop')
    await act(async () => { await Promise.resolve() })
    expect(interruptEmitter).toHaveBeenCalledWith('rt-session-1')
  })

  it('reflects authenticated main-process physical takeover notification', () => {
    act(() => {
      startCuaActivity('moving')
    })

    render(<OrbitSafetyFixture />)

    act(() => { pushSafety?.('pause') })
    expect($cuaControl.get().status).toBe('paused')
    expect($cuaControl.get().pauseReason).toBe('mouse-takeover')
    expect(cuaSafety).toHaveBeenCalledWith('pause')
  })

  it('derives Moving / Thinking from live computer_use tool calls without overriding Pause', () => {
    const clickMsg: ChatMessage = {
      id: 'm1',
      parts: [
        {
          args: { action: 'click', x: 10, y: 20 },
          toolCallId: 'tc1',
          toolName: 'computer_use',
          type: 'tool-call'
        }
      ],
      role: 'assistant'
    }

    act(() => {
      syncCuaActivityFromMessages([clickMsg], true)
    })
    expect($cuaControl.get().status).toBe('moving')

    render(<OrbitSafetyFixture />)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect($cuaControl.get().status).toBe('paused')

    // Subsequent message updates must not auto-unpause.
    act(() => {
      syncCuaActivityFromMessages([clickMsg], true)
    })
    expect($cuaControl.get().status).toBe('paused')

    act(() => { syncCuaActivityFromMessages([clickMsg], false) })
    expect($cuaControl.get()).toMatchObject({ status: 'paused', requiresFreshCapture: true })
    expect(cuaSafety).not.toHaveBeenCalledWith('reset')

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    expect(cuaSafety).toHaveBeenCalledWith('resume')
    act(() => { syncCuaActivityFromMessages([], false) })
    expect($cuaControl.get()).toMatchObject({ status: 'idle', requiresFreshCapture: true })
  })
})
