import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { resolveVoiceSilencePauseMs } from '@/app/hud/fast-voice-pipeline'
import { $orbitMicSensitivity, $orbitReplyMode, $orbitSpeedMode } from '@/app/hud/orbit-prefs'
import { TRANSLATIONS } from '@/i18n'

import { OrbitSettings } from './orbit-settings'
import { SETTING_IDS, settingElementId, settingSearchTargets } from './settings-manifest'

const initial: { cursorSpeed: string; enabled: boolean; error: null; registered: boolean; shortcut: string } = {
  cursorSpeed: 'balanced',
  enabled: true,
  error: null,
  registered: true,
  shortcut: 'Alt+Space'
} as const

function installBridge(platform: NodeJS.Platform = 'darwin', extra: Partial<NonNullable<Window['hermesDesktop']['pointAndChat']>> = {}) {
  let state = initial
  const getSettings = vi.fn(async () => state)
  const setSettings = vi.fn(async (patch: Partial<typeof initial>) => {
    state = { ...state, ...patch }
    return state
  })
  const getPermissions = vi.fn(async () => ({
    accessibility: 'denied',
    microphone: 'not-determined',
    screen: 'granted'
  }))
  const openAccessibilitySettings = vi.fn(async () => undefined)
  vi.stubGlobal('hermesDesktop', {
    platform,
    pointAndChat: { getSettings, setSettings, getPermissions, openAccessibilitySettings, ...extra }
  })
  return { getPermissions, getSettings, setSettings }
}

beforeEach(() => {
  vi.stubGlobal('hermesDesktop', undefined)
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => undefined })
})

afterEach(() => {
  cleanup()
  $orbitMicSensitivity.set('standard')
  $orbitReplyMode.set(null)
  $orbitSpeedMode.set('balanced')
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

async function select(label: string, value: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown' })
  const option = await screen.findByRole('option', { name: value })
  await act(async () => fireEvent.click(option))
}

it('separates Orbit settings from Advanced and hides their search results without the native bridge', async () => {
  const matches = () => settingSearchTargets(TRANSLATIONS.en).filter(target => target.view === 'orbit')
  vi.stubGlobal('hermesDesktop', undefined)
  expect(matches()).toEqual([])
  installBridge()
  expect(matches().map(target => target.id)).toContain(SETTING_IDS.orbit.micSensitivity)
  render(<OrbitSettings />)
  expect(await screen.findByDisplayValue('Alt+Space')).toBeTruthy()
  expect(window.document.getElementById(settingElementId(SETTING_IDS.orbit.micSensitivity))).not.toBeNull()
})

it('uses the saved shortcut and writes only the edited native setting', async () => {
  const { setSettings } = installBridge()
  render(<OrbitSettings />)
  const shortcut = await screen.findByDisplayValue(initial.shortcut)
  expect(screen.getByText('Esc × 2')).toBeTruthy()
  fireEvent.change(shortcut, { target: { value: 'CommandOrControl+Shift+Y' } })
  await act(async () => fireEvent.blur(shortcut))
  await waitFor(() => expect(setSettings).toHaveBeenLastCalledWith({ shortcut: 'CommandOrControl+Shift+Y' }))
  await waitFor(() => expect(shortcut.hasAttribute('disabled')).toBe(false))
  await select('Cursor speed', 'Fast')
  await waitFor(() => expect(setSettings).toHaveBeenLastCalledWith({ cursorSpeed: 'fast' }))
  expect($orbitSpeedMode.get()).toBe('balanced')
})

it('keeps the previous cursor speed and shows a write failure when the native write rejects', async () => {
  const { setSettings } = installBridge()
  setSettings.mockRejectedValueOnce(new Error('save denied'))
  render(<OrbitSettings />)
  await screen.findByDisplayValue(initial.shortcut)
  await select('Cursor speed', 'Fast')
  expect(await screen.findByText('Could not read or save Point and Chat settings.')).toBeTruthy()
  expect(screen.getByRole('combobox', { name: 'Cursor speed' }).textContent).toBe('Balanced')
})

it('updates voice response timing, reply mode and mic sensitivity without touching the native shortcut or cursor', async () => {
  const { setSettings } = installBridge()
  render(<OrbitSettings />)
  for (const [label, hold] of [
    ['Deliberate', 450],
    ['Balanced', 360],
    ['Fast', 260],
    ['Ultrafast', 260]
  ] as const) {
    await select('Voice / Model speed', label)
    expect(resolveVoiceSilencePauseMs($orbitSpeedMode.get())).toBe(hold)
  }
  await select('Reply mode', 'Text only')
  expect($orbitReplyMode.get()).toBe('text-only')
  await select('Reply mode', 'Voice and text')
  expect($orbitReplyMode.get()).toBe('speech-and-text')
  await select('Reply mode', 'Auto')
  expect($orbitReplyMode.get()).toBeNull()
  await select('Mic sensitivity', 'Whisper')
  expect($orbitMicSensitivity.get()).toBe('whisper')
  expect(setSettings).not.toHaveBeenCalled()
})

it('keeps the continuous watcher opt-in and shows its fields only after enabling it', async () => {
  installBridge()
  let config = { buffer: true, continuous: false, endpoint: 'http://example.test/v1', model: 'fixture', intervalMs: 4000 }
  const status = async () => ({ config, state: 'watching' as const, frames: 2, notes: 0 })
  const configure = vi.fn(async (patch: Partial<typeof config>) => { config = { ...config, ...patch }; return status() })
  window.hermesDesktop.orbitVision = { status, configure, clear: status,
    getAmbientVisualContext: async () => ({ latest: null, keyframes: [], timeline: [] }) }
  render(<OrbitSettings />)
  expect(await screen.findByText('Watching · 2 frames · 0 notes')).toBeTruthy()
  expect(screen.queryByLabelText('Endpoint URL')).toBeNull()
  expect(screen.getByRole('switch', { name: 'RAM Screen Buffer' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByRole('switch', { name: 'Continuous Vision Model' }))
  expect(await screen.findByLabelText('Endpoint URL')).toBeTruthy()
  expect(configure).toHaveBeenCalledExactlyOnceWith({ continuous: true })
  fireEvent.change(screen.getByLabelText('Model Name'), { target: { value: 'updated' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(configure).toHaveBeenLastCalledWith({ endpoint: config.endpoint, model: 'updated', intervalMs: 4000 }))
})

it('reads each macOS permission independently and refreshes on focus without claiming permission on a failed read', async () => {
  const { getPermissions } = installBridge()
  render(<OrbitSettings />)
  const status = (key: 'screen' | 'accessibility' | 'microphone', text: string) => {
    const row = window.document.getElementById(settingElementId(SETTING_IDS.orbit[key]))
    expect(within(row!).getByText(text)).toBeTruthy()
  }
  await screen.findByText('Granted')
  status('screen', 'Granted')
  status('accessibility', 'Not granted')
  status('microphone', 'Not requested')

  getPermissions.mockRejectedValueOnce(new Error('IPC unavailable'))
  await act(async () => fireEvent.focus(window))
  await waitFor(() => status('screen', 'Unknown'))
  expect(screen.queryByText('Granted')).toBeNull()
})


it.each([
  ['darwin', 'This Mac', 'Option+Space'],
  ['linux', 'This device', 'Alt+Space'],
  ['win32', 'This device', 'Alt+Space']
] as const)('uses the %s shortcut and permission controls', async (platform, heading, placeholder) => {
  installBridge(platform)
  const targets = settingSearchTargets(TRANSLATIONS.en).filter(target => target.view === 'orbit')
  expect(targets.map(target => target.id)).toContain(SETTING_IDS.orbit.openShortcut)
  render(<OrbitSettings />)
  await screen.findByText('Not granted')
  expect(screen.getByText(heading)).toBeTruthy()
  expect(screen.getByPlaceholderText(placeholder)).toBeTruthy()
  expect(screen.queryAllByRole('button', { name: TRANSLATIONS.en.settings.orbit.grantPermission })).toHaveLength(2)
})

it('triggers one-click permission grant on darwin and refreshes on window focus', async () => {
  const requestPermission = vi.fn(async () => ({
    accessibility: 'granted' as const,
    microphone: 'granted' as const,
    screen: 'granted' as const
  }))
  const getPermissions = vi
    .fn()
    .mockResolvedValueOnce({ accessibility: 'denied', microphone: 'not-determined', screen: 'denied' })
    .mockResolvedValue({ accessibility: 'granted', microphone: 'granted', screen: 'granted' })
  vi.stubGlobal('hermesDesktop', {
    platform: 'darwin',
    pointAndChat: {
      getPermissions,
      getSettings: vi.fn(async () => initial),
      openAccessibilitySettings: vi.fn(async () => undefined),
      requestPermission,
      setSettings: vi.fn(async (patch: Partial<typeof initial>) => ({ ...initial, ...patch }))
    }
  })
  render(<OrbitSettings />)
  const buttons = await screen.findAllByRole('button', { name: 'Grant' })
  expect(buttons).toHaveLength(3)
  fireEvent.click(buttons[2])
  await waitFor(() => expect(requestPermission).toHaveBeenCalledWith('microphone'))
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(getPermissions.mock.calls.length).toBeGreaterThanOrEqual(2))
})

it('shows exact app name and reveal button in guided permission dialog', async () => {
  const revealApp = vi.fn(async () => true)
  const requestPermission = vi.fn(async () => ({
    accessibility: 'denied' as const,
    microphone: 'granted' as const,
    screen: 'denied' as const
  }))
  vi.stubGlobal('hermesDesktop', {
    platform: 'darwin',
    pointAndChat: {
      getAppIdentity: vi.fn(async () => ({ appName: 'Electron', appPath: '/tmp/Electron.app', platform: 'darwin' as const })),
      getPermissions: vi.fn(async () => ({ accessibility: 'denied', microphone: 'granted', screen: 'denied' })),
      getSettings: vi.fn(async () => initial),
      openAccessibilitySettings: vi.fn(async () => undefined),
      requestPermission,
      revealApp,
      setSettings: vi.fn(async (patch: Partial<typeof initial>) => ({ ...initial, ...patch }))
    }
  })
  render(<OrbitSettings />)
  const grantButtons = await screen.findAllByRole('button', { name: 'Grant' })
  fireEvent.click(grantButtons[0])
  await waitFor(() => expect(requestPermission).toHaveBeenCalledWith('screen'))
  expect(await screen.findByText('Electron')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder' }))
  await waitFor(() => expect(revealApp).toHaveBeenCalledOnce())
})


it('shows live proof, distinguishes input absence and offers the native restart', async () => {
  const enumerateDevices = vi.fn(async () => [])
  const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { enumerateDevices } })
  const verifyPermissions = vi.fn(async () => ({
    accessibility: { ok: true }, microphone: { ok: true }, screen: { ok: false, needsRestart: true }
  }))
  const relaunch = vi.fn(async () => undefined)
  installBridge('darwin', { relaunch, verifyPermissions })
  try {
    render(<OrbitSettings />)
    expect(verifyPermissions).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Live check' }))
    expect(await screen.findByText('Screen Recording: Not verified')).toBeTruthy()
    expect(screen.getByText('Accessibility: Verified')).toBeTruthy()
    expect(screen.getByText('Microphone: Not verified')).toBeTruthy()
    expect(enumerateDevices).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Restart app' }))
    expect(relaunch).toHaveBeenCalledOnce()
  } finally {
    if (previous) {
      Object.defineProperty(navigator, 'mediaDevices', previous)
    } else {
      Reflect.deleteProperty(navigator, 'mediaDevices')
    }
  }
})
