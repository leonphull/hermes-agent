import { type BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'

const spies = vi.hoisted(() => ({
  handle: vi.fn(), watch: vi.fn(), read: vi.fn(), register: vi.fn(() => true),
  close: vi.fn(), cursor: vi.fn(), check: vi.fn(async () => true), media: vi.fn(), settings: vi.fn()
}))
vi.mock('node:fs', () => ({
  watch: spies.watch, existsSync: () => false, readFileSync: spies.read
}))
vi.mock('electron', () => ({
  app: { getPath: () => 'user', getAppPath: () => 'app' },
  globalShortcut: { isRegistered: () => false, register: spies.register, unregister: vi.fn() },
  ipcMain: { handle: spies.handle, on: vi.fn() },
  shell: { openExternal: spies.settings },
  systemPreferences: { getMediaAccessStatus: spies.media }
}))
vi.mock('./point-and-chat-inspector', () => ({
  PointAndChatInspector: class { check = spies.check; requestPermission = vi.fn() }
}))
vi.mock('./point-and-chat-annotation-overlay', () => ({
  createAnnotationOverlay: () => ({ registerIpc: vi.fn(), dispose: vi.fn(), setCursor: spies.cursor })
}))
vi.mock('./point-and-chat-pick-overlay', () => ({
  createPointAndChatPicker: () => ({ cancel: vi.fn(), toggle: vi.fn() })
}))

import { createPointAndChatHost } from './point-and-chat-host'

function setup(platform?: NodeJS.Platform) {
  spies.read.mockReturnValue('{}')
  spies.watch.mockReturnValue({ on: vi.fn(), close: spies.close })
  const win = { isDestroyed: () => false, webContents: { mainFrame: {} } }
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const host = createPointAndChatHost({
    isMac: platform === undefined || platform === 'darwin', platform,
    appRoot: 'app', getMainWindow: () => win as unknown as BrowserWindow,
    dismissQuickEntry: vi.fn(), getQuickEntryWindow: () => null, getQuickEntryPresentation: () => null,
    openPointedHud: vi.fn(), log: vi.fn()
  }, 'home')
  host.registerIpc()
  host.restoreSettings()
  const handler = (channel: string) => spies.handle.mock.calls.find(([key]) => key === `hermes:point-and-chat:${channel}`)![1]
  return { host, handler, event }
}

afterEach(() => {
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
    expect(spies.media.mock.calls).toEqual(platform === 'darwin' ? [['microphone'], ['screen']] : platform === 'win32' ? [['microphone']] : [])
    expect(spies.settings).not.toHaveBeenCalled()
    const [home, options, deliver] = spies.watch.mock.calls[0]
    expect([home, options]).toEqual(['home', { persistent: false }])
    spies.read.mockImplementation((path: string) => path.endsWith('browser-pointer.json')
      ? JSON.stringify({ seq: 'one', expiresAt: Date.now() + 200, x: 52, y: 37, clicking: true }) : '{}')
    deliver('rename', 'browser-pointer.json')
    deliver('change', 'browser-pointer.json')
    expect(spies.cursor).toHaveBeenCalledExactlyOnceWith({ type: 'cursor', x: 52, y: 37, fromX: 52, fromY: 37, clicking: true })
  } finally {
    host.dispose()
  }
  expect(spies.close).toHaveBeenCalledOnce()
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
