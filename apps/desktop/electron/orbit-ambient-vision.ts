const GRID_WIDTH = 32
const GRID_HEIGHT = 18
const GRID_SIZE = GRID_WIDTH * GRID_HEIGHT
const CAPTURE_INTERVAL_MS = 1_750
const KEYFRAME_LIMIT = 10
const KEYFRAME_TTL_MS = 20_000
const KEYFRAME_DIFF = 0.02

export interface AmbientWindow {
  app: string
  title: string
}

export interface AmbientFrame {
  timestamp: number
  dataUrl: string
  window: AmbientWindow | null
}

export interface VisionFrameChange {
  frame: AmbientFrame
  diff: number
  windowChanged: boolean
}

/** Push only: consumers must apply their own backpressure and never stall capture. */
export interface VisionFrameConsumer {
  consume(change: VisionFrameChange): void
  reset(): void
}

export interface AmbientSample {
  luma: Uint8Array
  window: AmbientWindow | null
  jpeg: () => string
}

interface AmbientVisionOptions {
  allowed: () => boolean
  capture: (signal: AbortSignal) => Promise<AmbientSample | null>
  now?: () => number
}

export function lumaGrid(bgra: Uint8Array): Uint8Array {
  const grid = new Uint8Array(GRID_SIZE)
  for (let i = 0; i < GRID_SIZE; i++) {
    const offset = i * 4
    grid[i] = Math.round(0.2126 * bgra[offset + 2] + 0.7152 * bgra[offset + 1] + 0.0722 * bgra[offset])
  }
  return grid
}

export const ambientGridSize = { width: GRID_WIDTH, height: GRID_HEIGHT }

function meanDiff(previous: Uint8Array, next: Uint8Array): number {
  let sum = 0
  for (let i = 0; i < GRID_SIZE; i++) {
    sum += Math.abs(previous[i] - next[i])
  }
  return sum / (GRID_SIZE * 255)
}

function windowChanged(previous: AmbientWindow | null, next: AmbientWindow | null): boolean {
  // An enumerator failure is not an app switch.
  return Boolean(previous && next && (previous.app !== next.app || previous.title !== next.title))
}

export function createAmbientVision({ allowed, capture, now = Date.now }: AmbientVisionOptions) {
  const keyframes: AmbientFrame[] = []
  const consumers = new Set<VisionFrameConsumer>()
  let timer: ReturnType<typeof setInterval> | undefined
  let pending: AbortController | undefined
  let baseline: Pick<AmbientSample, 'luma' | 'window'> | undefined
  let latest: { timestamp: number; read: () => AmbientFrame } | undefined
  let unavailable = false
  let permissionBlocked = false

  const prune = () => {
    const cutoff = now() - KEYFRAME_TTL_MS
    while (keyframes[0]?.timestamp <= cutoff) {
      keyframes.shift()
    }
    if (latest && latest.timestamp <= cutoff) {
      latest = undefined
      baseline = undefined
      unavailable = true
    }
  }

  const clear = () => {
    pending?.abort()
    keyframes.length = 0
    baseline = undefined
    latest = undefined
    for (const consumer of consumers) {
      consumer.reset()
    }
  }

  const ready = () => {
    if (!timer) {
      return false
    }
    if (allowed()) {
      permissionBlocked = false
      return true
    }
    if (!permissionBlocked) {
      clear()
      permissionBlocked = true
    }
    unavailable = true
    return false
  }

  const accept = (sample: AmbientSample) => {
    const diff = baseline ? meanDiff(baseline.luma, sample.luma) : 0
    const switched = windowChanged(baseline?.window ?? null, sample.window)
    const timestamp = now()
    const makeFrame = () => ({ dataUrl: sample.jpeg(), timestamp, window: sample.window })
    if (baseline && diff <= KEYFRAME_DIFF && !switched) {
      latest = { timestamp, read: makeFrame }
      return
    }
    const frame = makeFrame()
    // Do not keep the original NativeImage closure as part of the diff baseline.
    baseline = { luma: sample.luma, window: sample.window ?? baseline?.window ?? null }
    latest = { timestamp, read: () => frame }
    keyframes.push(frame)
    if (keyframes.length > KEYFRAME_LIMIT) {
      keyframes.shift()
    }
    for (const consumer of consumers) {
      consumer.consume({ frame, diff, windowChanged: switched })
    }
  }

  const tick = async () => {
    prune()
    if (!ready() || pending) {
      return
    }
    const controller = new AbortController()
    pending = controller
    try {
      const sample = await capture(controller.signal)
      if (controller.signal.aborted || !ready()) {
        return
      }
      if (!sample) {
        if (!unavailable) {
          clear()
        }
        unavailable = true
        return
      }
      unavailable = false
      accept(sample)
    } catch {
      if (!controller.signal.aborted) {
        clear()
        unavailable = true
      }
    } finally {
      pending = undefined
    }
  }

  return {
    start() {
      if (timer) {
        return
      }
      unavailable = false
      timer = setInterval(() => void tick(), CAPTURE_INTERVAL_MS)
      timer.unref?.()
      void tick()
    },
    status() {
      ready()
      prune()
      const state = !timer ? 'idle' : unavailable ? 'paused' : latest ? 'watching' : 'idle'
      return { state, frames: keyframes.length } as const
    },
    subscribe(consumer: VisionFrameConsumer) {
      consumers.add(consumer)
      return () => {
        if (consumers.delete(consumer)) {
          consumer.reset()
        }
      }
    },
    getAmbientVisualContext({ maxFrames = 3 }: { maxFrames?: number } = {}) {
      ready()
      prune()
      const limit = Number.isFinite(maxFrames) ? Math.min(3, Math.max(0, Math.trunc(maxFrames))) : 3
      const current = latest?.read() ?? null
      const recent = keyframes.filter(frame => frame !== current)
      return { latest: current, keyframes: limit ? recent.slice(-limit).reverse() : [] }
    },
    clear,
    dispose() {
      clearInterval(timer)
      timer = undefined
      clear()
    }
  }
}
