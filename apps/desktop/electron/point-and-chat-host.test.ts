import { type BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

const spies = vi.hoisted(() => ({
  handle: vi.fn(), watch: vi.fn(), read: vi.fn(), register: vi.fn((_accelerator: string, _press: () => void) => true),
  exit: vi.fn(), getSources: vi.fn(), icon: vi.fn(), relaunch: vi.fn(), trust: vi.fn(),
  togglePicker: vi.fn(), close: vi.fn(), cursor: vi.fn(), check: vi.fn(async () => true), media: vi.fn(), settings: vi.fn()
}))
vi.mock('node:fs', () => ({
  watch: spies.watch, existsSync: () => false, readFileSync: spies.read
}))
vi.mock('electron', () => ({
  app: { getPath: () => 'user', getAppPath: () => 'app', getFileIcon: spies.icon, relaunch: spies.relaunch, exit: spies.exit },
  desktopCapturer: { getSources: spies.getSources },
  globalShortcut: { isRegistered: () => false, register: spies.register, unregister: vi.fn() },
  ipcMain: { handle: spies.handle, on: vi.fn() },
  shell: { openExternal: spies.settings },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  systemPreferences: { getMediaAccessStatus: spies.media, isTrustedAccessibilityClient: spies.trust }
}))
vi.mock('./point-and-chat-inspector', () => ({
  PointAndChatInspector: class { check = spies.check; requestPermission = vi.fn() }
}))
vi.mock('./point-and-chat-annotation-overlay', () => ({
  createAnnotationOverlay: () => ({ registerIpc: vi.fn(), dispose: vi.fn(), setCursor: spies.cursor })
}))
vi.mock('./point-and-chat-pick-overlay', () => ({
  createPointAndChatPicker: () => ({ cancel: vi.fn(), toggle: spies.togglePicker })
}))

import { createPointAndChatHost } from './point-and-chat-host'

function setup(platform?: NodeJS.Platform) {
  spies.read.mockReturnValue('{}')
  spies.watch.mockReturnValue({ on: vi.fn(), close: spies.close })
  const win = { isDestroyed: () => false, webContents: { mainFrame: {}, startDrag: vi.fn() } }
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const host = createPointAndChatHost({
    isMac: platform === undefined || platform === 'darwin', platform,
    appRoot: 'app', getMainWindow: () => win as unknown as BrowserWindow,
    dismissQuickEntry: vi.fn(), getQuickEntryWindow: () => null, getQuickEntryPresentation: () => null,
    getHudWindow: () => win as unknown as BrowserWindow, openPointedHud: vi.fn(), log: vi.fn()
  }, 'home')
  host.registerIpc()
  host.restoreSettings()
  const handler = (channel: string) => spies.handle.mock.calls.find(([key]) => key === `hermes:point-and-chat:${channel}`)![1]
  return { host, handler, event }
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

it.each([
  ['darwin', '', '', 'granted', 'granted', 'denied', 'Option+Space'],
  ['win32', '', '', 'granted', 'granted', 'denied', 'Alt+Space'],
  ['linux', 'x11', ':0', 'unknown', 'granted', 'unknown', 'Alt+Space'],
  ['linux', 'wayland', ':0', 'unknown', 'unknown', 'unknown', 'Alt+Space'],
  ['linux', '', '', 'unknown', 'unknown', 'unknown', 'Alt+Space']
] as const)('reads %s %s permissions without requesting them and wires browser receipts', async (
  platform, session, display, accessibility, screen, microphone, shortcut
) => {
  vi.stubEnv('XDG_SESSION_TYPE', session)
  vi.stubEnv('DISPLAY', display)
  vi.stubEnv('ELECTRON_OZONE_PLATFORM_HINT', '')
  spies.media.mockImplementation((kind: string) => kind === 'screen' ? 'granted' : 'denied')
  const { host, handler, event } = setup(platform === 'darwin' ? undefined : platform)
  try {
    expect(spies.register).toHaveBeenCalledExactlyOnceWith(shortcut, expect.any(Function))
    const permissions = handler('permissions:get')
    expect(await permissions(event)).toEqual({ accessibility, screen, microphone })
    expect(await permissions({ ...event, senderFrame: {} })).toEqual({ accessibility: 'unknown', screen: 'unknown', microphone: 'unknown' })
    expect(spies.check).toHaveBeenCalledTimes(platform === 'darwin' ? 1 : 0)
    expect(spies.media.mock.calls.slice(platform === 'darwin' ? 1 : 0)).toEqual(platform === 'darwin' ? [['microphone'], ['screen']] : platform === 'win32' ? [['microphone']] : [])
    expect(spies.settings).not.toHaveBeenCalled()
    const [home, options, deliver] = spies.watch.mock.calls[0]
    expect([home, options]).toEqual(['home', { persistent: false }])
    spies.read.mockImplementation((path: string) => path.endsWith('browser-pointer.json')
      ? JSON.stringify({ seq: 'one', expiresAt: Date.now() + 200, x: 52, y: 37, clicking: true }) : '{}')
    deliver('rename', 'browser-pointer.json')
    deliver('change', 'browser-pointer.json')
    expect(spies.cursor).toHaveBeenCalledExactlyOnceWith({ type: 'cursor', x: 52, y: 37, fromX: 52, fromY: 37, clicking: true }, undefined)
  } finally {
    host.dispose()
  }
  expect(spies.close).toHaveBeenCalledOnce()
})

it('shows a live browser marker after the takeover grace and uses only its visual expiry', () => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  const { host } = setup()
  try {
    const [, , deliver] = spies.watch.mock.calls[0]
    spies.read.mockImplementation((path: string) => path.endsWith('browser-pointer.json')
      ? JSON.stringify({ seq: 'visual', expiresAt: 9750, visual_expires_at: 12_000, x: 52, y: 37 }) : '{}')
    deliver('rename', 'browser-pointer.json')
    deliver('change', 'browser-pointer.json')
    expect(spies.cursor).toHaveBeenCalledExactlyOnceWith({ type: 'cursor', x: 52, y: 37, fromX: 52, fromY: 37, clicking: false }, 2000)
  } finally {
    host.dispose()
  }
})

it('degrades a Windows microphone read failure to unknown', async () => {
  spies.media.mockImplementationOnce(() => { throw new Error('not supported') })
  const { host, handler, event } = setup('win32')
  try {
    expect(await handler('permissions:get')(event)).toEqual({ accessibility: 'granted', screen: 'granted', microphone: 'unknown' })
  } finally {
    host.dispose()
  }
})


it('routes every repeat shortcut to the picker even with an existing HUD', () => {
  const { host } = setup()
  try {
    const press = spies.register.mock.calls[0][1]
    press()
    press()
    press()
    expect(spies.togglePicker).toHaveBeenCalledTimes(3)
  } finally {
    host.dispose()
  }
})


it('verifies live thumbnail, helper/host trust and mic independently, only from trusted frames', async () => {
  const { host, handler, event } = setup()
  spies.check.mockResolvedValueOnce(false)
  spies.trust.mockReturnValue(true)
  spies.media.mockReturnValue('granted')
  spies.getSources.mockResolvedValueOnce([{ thumbnail: { isEmpty: () => true } }])
  spies.getSources.mockResolvedValueOnce([{ thumbnail: { isEmpty: () => false } }])
  try {
    const verify = handler('permissions:verify')
    await verify({ ...event, senderFrame: {} })
    expect(spies.getSources).not.toHaveBeenCalled()
    expect(await verify(event)).toEqual({ accessibility: { ok: true }, microphone: { ok: true }, screen: { ok: false, needsRestart: true } })
    expect(await verify(event)).toMatchObject({ screen: { ok: true, needsRestart: false } })
    expect(spies.getSources).toHaveBeenLastCalledWith({ types: ['screen'], thumbnailSize: { width: 64, height: 64 } })
    expect(spies.trust).toHaveBeenCalledWith(false)
  } finally {
    host.dispose()
  }
})

it('uses the resolved app icon for a native file drag and only relaunches for a trusted sender', async () => {
  const { host, handler, event } = setup()
  const icon = { toDataURL: () => 'data:image/png;base64,icon' }
  spies.icon.mockResolvedValue(icon)
  const foreign = { ...event, senderFrame: {} }
  try {
    expect(await handler('start-app-drag')(foreign)).toBe(false)
    await handler('relaunch')(foreign)
    expect(spies.relaunch).not.toHaveBeenCalled()
    const identity = await handler('app-identity')(event)
    expect(identity.iconDataUrl).toBe(icon.toDataURL())
    expect(await handler('start-app-drag')(event)).toBe(true)
    expect(event.sender.startDrag).toHaveBeenCalledExactlyOnceWith({ file: identity.appPath, icon })
    await handler('relaunch')(event)
    expect(spies.relaunch).toHaveBeenCalledOnce()
    expect(spies.exit).toHaveBeenCalledExactlyOnceWith(0)
  } finally {
    host.dispose()
  }
})
