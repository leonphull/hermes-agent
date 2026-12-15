import { afterEach, expect, it, vi } from 'vitest'

import { createOrbitVisionHost } from './orbit-vision-ipc'

const spies = vi.hoisted(() => ({
  handle: vi.fn(),
  sources: vi.fn(),
  permission: vi.fn(),
  activeWindow: vi.fn(),
  powerOn: vi.fn(),
  powerOff: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  mkdir: vi.fn()
}))
vi.mock('node:fs', () => ({
  readFileSync: spies.read,
  writeFileSync: spies.write,
  rmSync: spies.remove,
  renameSync: spies.rename,
  mkdirSync: spies.mkdir
}))
vi.mock('electron', () => ({
  ipcMain: { handle: spies.handle },
  desktopCapturer: { getSources: spies.sources },
  systemPreferences: { getMediaAccessStatus: spies.permission },
  screen: { getPrimaryDisplay: () => ({ id: 1 }), getDisplayMatching: () => ({ id: 2 }) },
  powerMonitor: { on: spies.powerOn, removeListener: spies.powerOff }
}))
vi.mock('./window-below', () => ({ readActiveWindow: spies.activeWindow }))

const trusted = { senderFrame: {} }
const image = (luma = 0) => ({
  getSize: () => ({ width: 960, height: 540 }),
  isEmpty: () => false,
  toJPEG: () => Buffer.from(`fixture ${luma}`),
  resize: () => ({ toBitmap: () => Buffer.alloc(32 * 18 * 4, luma) })
})

function setup() {
  vi.useFakeTimers()
  spies.read.mockImplementation(() => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  })
  spies.permission.mockReturnValue('granted')
  spies.activeWindow.mockResolvedValue({
    app: 'Editor',
    title: 'Fixture',
    bounds: { x: 1, y: 1, height: 30, width: 40 }
  })
  spies.sources.mockResolvedValue([{ display_id: '2', thumbnail: image() }])
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ choices: [{ message: { content: 'Editor: fixture' } }] })
  )
  vi.stubGlobal('fetch', fetcher)
  const host = createOrbitVisionHost({
    configPath: 'vision.json',
    fencePath: 'fence.json',
    platform: 'darwin',
    isAllowedSender: event => event === trusted
  })
  host.registerIpc()
  host.bindPower()
  const call = (channel: string, input?: unknown, event = trusted) =>
    spies.handle.mock.calls.find(([key]) => key === `orbit-vision:${channel}`)![1](event, input)
  return { host, call, fetcher }
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

it('seals all four channels and enables zero-network capture only with permission', async () => {
  const { host, call, fetcher } = setup()
  try {
    for (const channel of ['status', 'configure', 'get-context', 'clear']) {
      expect(() => call(channel, { continuous: true }, { senderFrame: {} })).toThrow('Untrusted Orbit Vision sender')
    }
    expect(spies.write).not.toHaveBeenCalled()
    expect(() => call('configure', { endpoint: 'file:///secret', continuous: true })).toThrow(
      'Invalid Orbit Vision endpoint'
    )
    spies.permission.mockReturnValueOnce('denied')
    host.setOrbitActive(true)
    expect(spies.sources).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_750)
    expect(call('status')).toMatchObject({ frames: 1, state: 'watching', notes: 0 })
    expect(call('get-context').latest.window).toEqual({ app: 'Editor', title: 'Fixture' })
    spies.sources.mockResolvedValue([{ display_id: '2', thumbnail: image(150) }])
    await vi.advanceTimersByTimeAsync(1_750)
    expect(fetcher).not.toHaveBeenCalled()
    expect(spies.write).not.toHaveBeenCalled()
    expect(call('clear')).toMatchObject({ frames: 0, notes: 0 })
  } finally {
    host.dispose()
  }
})

it('makes zero network calls under the default config while Orbit is active and frames change', async () => {
  const { host, call, fetcher } = setup()
  try {
    expect(call('status').config.continuous).toBe(false)
    host.setOrbitActive(true)
    for (let index = 0; index < 8; index++) {
      spies.activeWindow.mockResolvedValue({ app: `Editor ${index}`, title: `Window ${index}`, bounds: { x: 1, y: 1, height: 30, width: 40 } })
      spies.sources.mockResolvedValue([{ display_id: '2', thumbnail: image(index % 2 === 0 ? 0 : 200) }])
      await vi.advanceTimersByTimeAsync(5_000)
    }
    expect(spies.sources.mock.calls.length).toBeGreaterThan(1)
    expect(call('status').frames).toBeGreaterThan(0)
    expect(fetcher).not.toHaveBeenCalled()
    expect(call('get-context').timeline).toEqual([])
  } finally {
    host.dispose()
  }
})

it('feeds the opt-in watcher, never follows redirects, and clears both stores on lock or disable', async () => {
  const { host, call, fetcher } = setup()
  try {
    vi.stubEnv('ORBIT_VISION_API_KEY', 'example-fixture')
    vi.stubEnv('ORBIT_VISION_API_KEY_ORIGIN', 'https://first.example')
    host.setOrbitActive(true)
    await vi.advanceTimersByTimeAsync(0)
    const config = call('configure', {
      continuous: true,
      endpoint: 'https://second.example/v1',
      intervalMs: 2000
    }).config
    expect(config.intervalMs).toBe(3000)
    expect(JSON.parse(spies.write.mock.calls[0][1])).toEqual(config)
    spies.sources.mockResolvedValue([{ display_id: '2', thumbnail: image(150) }])
    await vi.advanceTimersByTimeAsync(1_750)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      'https://second.example/v1/chat/completions',
      expect.objectContaining({
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' }
      })
    )
    expect(call('get-context').timeline).toMatchObject([{ text: 'Editor: fixture' }])
    spies.powerOn.mock.calls.find(([event]) => event === 'lock-screen')![1]()
    expect(call('status')).toMatchObject({ state: 'paused', frames: 0, notes: 0 })
    expect(call('get-context')).toEqual({ latest: null, keyframes: [], timeline: [] })
    call('configure', { buffer: false })
    await vi.advanceTimersByTimeAsync(3_500)
    expect(call('status')).toMatchObject({ state: 'idle', frames: 0, notes: 0 })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(spies.sources).toHaveBeenCalledTimes(2)
  } finally {
    host.dispose()
  }
})
