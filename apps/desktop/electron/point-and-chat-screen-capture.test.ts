import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  desktopCapturer: { getSources: vi.fn() },
  screen: { getDisplayNearestPoint: vi.fn(), getAllDisplays: vi.fn() }
}))
vi.mock('electron', () => electron)

import { PointAndChatInspector } from './point-and-chat-inspector'

const display = { id: 8, scaleFactor: 1.5, bounds: { x: -1200, y: 80, width: 1200, height: 900 } }
const cropBounds = { x: -1100, y: 280, width: 120, height: 60 }
const unavailable = { ok: false, code: 'unavailable' }

function thumbnail() {
  const toJPEG = vi.fn(() => Buffer.from('test'))
  const crop = vi.fn(() => ({ isEmpty: () => false, toJPEG }))
  return { crop, getSize: () => ({ width: 1800, height: 1350 }), toJPEG }
}

beforeEach(() => {
  electron.screen.getDisplayNearestPoint.mockReturnValue(display)
  electron.screen.getAllDisplays.mockReturnValue([display])
})
afterEach(() => vi.resetAllMocks())

it.each(['linux', 'win32'] as const)('uses the %s display ID and crops physical pixels on a scaled secondary display', async platform => {
  const chosen = thumbnail()
  const other = thumbnail()
  electron.desktopCapturer.getSources.mockResolvedValue([
    { display_id: '1', thumbnail: other }, { display_id: '8', thumbnail: chosen }
  ])
  const inspector = new PointAndChatInspector({ platform })
  const session = inspector.openSession()
  const point = { x: -1199, y: 81 }
  expect(await session.inspect(point)).toMatchObject({
    ok: true, captureWindowId: null,
    context: { bounds: { x: -1200, y: 80, width: 81, height: 81 }, text: '', role: '' }
  })
  expect(await session.captureRect(cropBounds)).toEqual({ ok: true, jpeg: 'data:image/jpeg;base64,dGVzdA==' })
  expect(electron.screen.getDisplayNearestPoint).toHaveBeenLastCalledWith({ x: -1040, y: 310 })
  expect(electron.desktopCapturer.getSources).toHaveBeenCalledExactlyOnceWith({ types: ['screen'], thumbnailSize: { width: 1800, height: 1350 } })
  expect(chosen.crop).toHaveBeenCalledExactlyOnceWith({ x: 150, y: 300, width: 180, height: 90 })
  expect(other.crop).not.toHaveBeenCalled()
  session.close()
  expect(await session.captureRect(cropBounds)).toEqual(unavailable)
  expect(electron.desktopCapturer.getSources).toHaveBeenCalledTimes(1)
})

it('accepts an unidentified PipeWire screen only if both the display and source are unambiguous', async () => {
  const image = thumbnail()
  const inspector = new PointAndChatInspector({ platform: 'linux' })
  electron.desktopCapturer.getSources.mockResolvedValue([{ display_id: '', thumbnail: image }])
  electron.screen.getAllDisplays.mockReturnValueOnce([display, { ...display, id: 9 }])
  expect(await inspector.captureRect(cropBounds)).toEqual(unavailable)
  expect(image.crop).not.toHaveBeenCalled()
  expect(await inspector.captureRect(cropBounds)).toMatchObject({ ok: true })
  electron.desktopCapturer.getSources.mockResolvedValueOnce([{ display_id: '9', thumbnail: image }])
  expect(await inspector.captureRect(cropBounds)).toEqual(unavailable)
})

it('does not attach a portal result after cancellation or an oversized JPEG', async () => {
  const image = thumbnail()
  image.toJPEG.mockReturnValue(Buffer.alloc(1_100_000))
  const inspector = new PointAndChatInspector({ platform: 'linux' })
  const signal = new AbortController()
  electron.desktopCapturer.getSources.mockImplementationOnce(async () => {
    signal.abort()
    return [{ display_id: '8', thumbnail: image }]
  })
  expect(await inspector.captureRect(cropBounds, signal.signal)).toEqual(unavailable)
  expect(image.crop).not.toHaveBeenCalled()
  electron.desktopCapturer.getSources.mockResolvedValueOnce([{ display_id: '8', thumbnail: image }])
  image.toJPEG.mockReturnValueOnce(Buffer.alloc(1_100_000)).mockReturnValueOnce(Buffer.from('fits'))
  expect(await inspector.captureRect(cropBounds)).toEqual({ ok: true, jpeg: 'data:image/jpeg;base64,Zml0cw==' })
  expect(image.toJPEG.mock.calls).toEqual([[86], [70]])
})
