// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { $orbitAutoListen } from './orbit-prefs'
import { useOrbitAutoListen } from './use-orbit-auto-listen'

afterEach(() => {
  cleanup()
  $orbitAutoListen.set(true)
  vi.unstubAllGlobals()
})

it('starts once from the tucked pill after permission is granted, and a manual stop stays stopped', async () => {
  const getPermissions = vi.fn(async () => ({ microphone: 'denied' }))
  vi.stubGlobal('hermesDesktop', { platform: 'darwin', pointAndChat: { getPermissions } })
  const start = vi.fn()
  const { rerender } = renderHook(({ active }) => useOrbitAutoListen(true, active, false, start), { initialProps: { active: false } })
  await act(async () => { await Promise.resolve() })
  expect(start).not.toHaveBeenCalled()
  getPermissions.mockResolvedValue({ microphone: 'granted' })
  act(() => { window.dispatchEvent(new Event('focus')) })
  await waitFor(() => expect(start).toHaveBeenCalledOnce())
  rerender({ active: true })
  rerender({ active: false })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(start).toHaveBeenCalledOnce()
})

it('does not probe or start when Auto-listen is off', () => {
  $orbitAutoListen.set(false)
  const getPermissions = vi.fn()
  const start = vi.fn()
  vi.stubGlobal('hermesDesktop', { platform: 'darwin', pointAndChat: { getPermissions } })
  renderHook(() => useOrbitAutoListen(true, false, true, start))
  expect(getPermissions).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})


it('stops an automatic call when the preference is turned off', async () => {
  const getPermissions = vi.fn(async () => ({ microphone: 'granted' }))
  vi.stubGlobal('hermesDesktop', { platform: 'darwin', pointAndChat: { getPermissions } })
  const start = vi.fn()
  const stop = vi.fn()
  const { rerender } = renderHook(({ active }) => useOrbitAutoListen(true, active, true, start, stop), { initialProps: { active: false } })
  await waitFor(() => expect(start).toHaveBeenCalledOnce())
  rerender({ active: true })
  act(() => $orbitAutoListen.set(false))
  expect(stop).toHaveBeenCalledOnce()
})
