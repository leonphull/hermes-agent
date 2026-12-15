import { desktopCapturer, type DesktopCapturerSource, type Display, type NativeImage, type Point, screen } from 'electron'

import { intersectScreenBounds, type ScreenBounds } from './point-and-chat'
import type { PointAndChatCapture, PointAndChatInspection } from './point-and-chat-inspector'

const MAX_JPEG_URL_BYTES = 1_400_000
const UNAVAILABLE = { ok: false, code: 'unavailable' } as const
const POINT_RADIUS = 80

export function inspectScreenRegion(point: Point, signal?: AbortSignal): PointAndChatInspection {
  if (signal?.aborted || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return UNAVAILABLE
  }
  const display = screen.getDisplayNearestPoint(point)
  const bounds = intersectScreenBounds(display.bounds, {
    x: point.x - POINT_RADIUS, y: point.y - POINT_RADIUS, width: POINT_RADIUS * 2, height: POINT_RADIUS * 2
  })
  if (!bounds) {
    return UNAVAILABLE
  }
  return {
    ok: true,
    captureWindowId: null,
    // This is a pixel selection, not a claim about a foreign app or element.
    context: { appName: '', bounds, bundleId: '', pid: 0, redacted: false, role: '', subrole: '', text: '', windowTitle: '' }
  }
}

function screenThumbnail(sources: DesktopCapturerSource[], display: Display): NativeImage | undefined {
  const identified = sources.find(source => source.display_id === String(display.id))
  if (identified) {
    return identified.thumbnail
  }
  // PipeWire may omit display_id. Never guess which monitor was shared.
  const displays = screen.getAllDisplays()
  const [sole] = sources
  return sources.length === 1 && !sole.display_id && displays.length === 1 && displays[0].id === display.id
    ? sole.thumbnail
    : undefined
}

function cropThumbnail(image: NativeImage, bounds: ScreenBounds, display: ScreenBounds): NativeImage | null {
  const { width, height } = image.getSize()
  const sx = width / display.width
  const sy = height / display.height
  // Electron can scale thumbnails down. Reject a different aspect ratio
  // rather than treating a window or a rotated display as the selected screen.
  if (Math.abs(height - display.height * sx) > 1 || sx <= 0 || sy <= 0) {
    return null
  }
  const x = Math.floor((bounds.x - display.x) * sx)
  const y = Math.floor((bounds.y - display.y) * sy)
  const right = Math.min(width, Math.ceil((bounds.x + bounds.width - display.x) * sx))
  const bottom = Math.min(height, Math.ceil((bounds.y + bounds.height - display.y) * sy))
  return image.crop({ x, y, width: right - x, height: bottom - y })
}

function encodeCrop(image: NativeImage): string | null {
  let crop = image
  for (const quality of [86, 70, 56, 56, 56]) {
    if (crop.isEmpty()) {
      return null
    }
    const jpeg = crop.toJPEG(quality)
    if (jpeg.length === 0) {
      return null
    }
    const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
    if (dataUrl.length <= MAX_JPEG_URL_BYTES) {
      return dataUrl
    }
    if (quality === 56) {
      crop = crop.resize({ width: Math.max(1, Math.floor(crop.getSize().width / 2)) })
    }
  }
  return null
}

export async function captureScreenRegion(bounds: ScreenBounds, signal?: AbortSignal): Promise<PointAndChatCapture> {
  if (signal?.aborted) {
    return UNAVAILABLE
  }
  try {
    const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 })
    const clipped = intersectScreenBounds(bounds, display.bounds)
    if (!clipped) {
      return UNAVAILABLE
    }
    const { width, height } = display.bounds
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(width * display.scaleFactor), height: Math.round(height * display.scaleFactor) }
    })
    if (signal?.aborted) {
      return UNAVAILABLE
    }
    const image = screenThumbnail(sources, display)
    const crop = image && cropThumbnail(image, clipped, display.bounds)
    const jpeg = crop && encodeCrop(crop)
    return jpeg ? { ok: true, jpeg } : UNAVAILABLE
  } catch {
    // A portal denial, protected surface, or disconnected display may prevent capture.
    return UNAVAILABLE
  }
}
