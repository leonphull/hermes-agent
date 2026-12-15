import { execFile, spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { clearTimeout, setTimeout } from 'node:timers'
import { fileURLToPath } from 'node:url'

import type { PointedContext, ScreenBounds } from './point-and-chat'
import { captureScreenRegion, inspectScreenRegion } from './point-and-chat-screen-capture'

export type PointAndChatInspection = (
  | { ok: true; context: PointedContext }
  | { ok: false; code: 'permission-missing' | 'no-element' | 'unavailable' }
) & { captureWindowId?: number | null }

export interface PointAndChatCaptureTarget {
  x: number
  y: number
  /** null means the native hit test found no window at the pick point. */
  windowId: number | null
}

export type PointAndChatCapture = { ok: true; jpeg: string } | { ok: false; code: 'screen-permission' | 'unavailable' }

export interface PointAndChatWarmSession {
  ping: (signal?: AbortSignal) => Promise<boolean>
  inspect: (point: { x: number; y: number }, signal?: AbortSignal, hover?: boolean) => Promise<PointAndChatInspection>
  captureRect: (
    bounds: ScreenBounds,
    signal?: AbortSignal,
    excludeWindowIds?: readonly number[],
    target?: PointAndChatCaptureTarget
  ) => Promise<PointAndChatCapture>
  haptic: () => void
  close: () => void
}

interface InspectorOptions {
  appPath?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
}

export function sanitizeExcludeWindowIds(ids?: readonly number[]): number[] {
  if (!ids?.length) {
    return []
  }
  const seen = new Set<number>()
  for (const id of ids) {
    if (seen.size >= 64) {
      break
    }
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 0xffffffff) {
      seen.add(id)
    }
  }
  return [...seen]
}

export function resolvePointAndChatInspectorPath(
  appPath = resolve(dirname(fileURLToPath(import.meta.url)), '..')
): string {
  return resolve(appPath, 'dist/native/point-and-chat-inspector').replace(/\.asar(?=[/\\])/g, '.asar.unpacked')
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseBounds(value: unknown): ScreenBounds | null {
  const { x, y, width, height } = record(value) ?? {}

  return finite(x) && finite(y) && finite(width) && finite(height) && width > 0 && height > 0
    ? { height, width, x, y }
    : null
}

function readText(value: unknown, max = 300): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function parseContext(value: unknown): PointedContext | null {
  const raw = record(value)
  if (!raw || !finite(raw.pid) || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || typeof raw.redacted !== 'boolean') {
    return null
  }

  const role = readText(raw.role, 128)
  const subrole = readText(raw.subrole, 128)
  const redacted =
    raw.redacted || !role || role === 'AXUnknown' || role === 'AXSecureTextField' || subrole === 'AXSecureTextField'

  return {
    ...(isImageUrl(raw.appIcon, 'png', 16_384) ? { appIcon: raw.appIcon } : {}),
    ...(finite(raw.windowId) && Number.isInteger(raw.windowId) && raw.windowId > 0 && raw.windowId <= 0xffffffff
      ? { windowId: raw.windowId }
      : {}),
    appName: readText(raw.appName),
    bounds: parseBounds(raw.bounds),
    bundleId: readText(raw.bundleId),
    pid: raw.pid,
    redacted,
    role,
    subrole,
    text: redacted ? '' : readText(raw.text, 1500),
    windowTitle: readText(raw.windowTitle)
  }
}

function isImageUrl(value: unknown, type: 'png' | 'jpeg', limit: number): value is string {
  const prefix = `data:image/${type};base64,`
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    value.startsWith(prefix) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(prefix.length))
  )
}

function parseInspectionResult(result: Record<string, unknown> | null): PointAndChatInspection {
  const windowId = result?.captureWindowId
  const captureWindowId =
    windowId === null || (typeof windowId === 'number' && Number.isInteger(windowId) && windowId > 0 && windowId <= 0xffffffff)
      ? { captureWindowId: windowId }
      : {}
  if (result?.ok === false && (result.code === 'permission-missing' || result.code === 'no-element')) {
    return { code: result.code, ok: false, ...captureWindowId }
  }

  const context = result?.ok === true ? parseContext(result.context) : null
  return context ? { context, ok: true, ...captureWindowId } : { code: 'unavailable', ok: false }
}

function parseCaptureResult(result: Record<string, unknown> | null): PointAndChatCapture {
  if (result?.ok === true && isImageUrl(result.jpeg, 'jpeg', 1_400_000)) {
    return { ok: true, jpeg: result.jpeg }
  }

  return { ok: false, code: result?.code === 'screen-permission' ? 'screen-permission' : 'unavailable' }
}

/** Never log the helper's output: it may contain private screen content. */
export class PointAndChatInspector {
  constructor(private readonly options: InspectorOptions = {}) {}

  private get platform() {
    return this.options.platform ?? process.platform
  }

  private get usesScreenCapture() {
    return this.platform === 'linux' || this.platform === 'win32'
  }

  private async run(args: string[], signal?: AbortSignal, capture = false): Promise<Record<string, unknown> | null> {
    if (this.platform !== 'darwin') {
      return null
    }

    return new Promise(resolve => {
      execFile(
        resolvePointAndChatInspectorPath(this.options.appPath),
        args,
        {
          encoding: 'utf8',
          killSignal: 'SIGKILL',
          maxBuffer: capture ? 1_400_000 : 32 * 1024,
          signal,
          timeout: this.options.timeoutMs ?? (capture ? 4000 : 1500)
        },
        (error, stdout) => {
          if (error) {
            resolve(null)

            return
          }

          try {
            resolve(record(JSON.parse(stdout)))
          } catch {
            resolve(null)
          }
        }
      )
    })
  }

  /** null means the native helper could not report trust, not that access was denied. */
  async check(): Promise<boolean | null> {
    return this.trust('--check')
  }

  async requestPermission(): Promise<boolean | null> {
    return this.trust('--request-permission')
  }

  private async trust(mode: '--check' | '--request-permission'): Promise<boolean | null> {
    const result = await this.run([mode])

    return result?.ok === true && typeof result.trusted === 'boolean' ? result.trusted : null
  }

  async captureRect(
    bounds: ScreenBounds,
    signal?: AbortSignal,
    excludeWindowIds?: readonly number[],
    target?: PointAndChatCaptureTarget
  ): Promise<PointAndChatCapture> {
    if (this.usesScreenCapture && parseBounds(bounds)) {
      return captureScreenRegion(bounds, signal)
    }
    const { x, y, width, height } = bounds
    const exclude = sanitizeExcludeWindowIds(excludeWindowIds)
    const args = ['--capture-rect', ...[x, y, width, height].map(n => String(Math.round(n)))]
    if (exclude.length) {
      args.push('--exclude-windows', exclude.join(','))
    }
    if (target) {
      args.push('--target-window', String(target.x), String(target.y), String(target.windowId ?? 0))
    }
    const result = parseBounds(bounds) ? await this.run(args, signal, true) : null

    return parseCaptureResult(result)
  }

  haptic(): void {
    void this.run(['--haptic'])
  }

  /** Keep ONE warm `--serve` helper process open for low-latency hover/capture. */
  openSession(): PointAndChatWarmSession {
    if (this.usesScreenCapture) {
      const life = new AbortController()
      const sessionSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([life.signal, signal]) : life.signal
      return {
        ping: async signal => !sessionSignal(signal).aborted,
        inspect: (point, signal) => this.inspect(point, sessionSignal(signal)),
        captureRect: (bounds, signal) => this.captureRect(bounds, sessionSignal(signal)),
        haptic: () => {},
        close: () => life.abort()
      }
    }
    if (this.platform !== 'darwin') {
      return {
        ping: async () => false,
        inspect: async () => ({ code: 'unavailable', ok: false }),
        captureRect: async () => ({ code: 'unavailable', ok: false }),
        haptic: () => {},
        close: () => {}
      }
    }

    const child = spawn(resolvePointAndChatInspectorPath(this.options.appPath), ['--serve'], {
      stdio: ['pipe', 'pipe', 'ignore']
    })
    const lines = createInterface({ input: child.stdout })
    const pending = new Map<
      number,
      {
        resolve: (value: Record<string, unknown> | null) => void
        timer: ReturnType<typeof setTimeout>
        signal?: AbortSignal
        onAbort?: () => void
      }
    >()
    let nextId = 1
    let closed = false

    const finishAll = () => {
      if (closed) {
        return
      }
      closed = true
      lines.close()
      for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort)
        }
        entry.resolve(null)
      }
      pending.clear()
    }

    child.once('error', finishAll)
    child.once('exit', finishAll)
    child.stdin.on('error', finishAll)

    lines.on('line', line => {
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = record(JSON.parse(line))
      } catch {
        return
      }
      const id = parsed && typeof parsed.id === 'number' ? parsed.id : null
      if (id === null) {
        return
      }
      const entry = pending.get(id)
      if (!entry) {
        return
      }
      pending.delete(id)
      clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      entry.resolve(parsed)
    })

    const send = (
      payload: Record<string, unknown>,
      defaultTimeoutMs: number,
      signal?: AbortSignal
    ): Promise<Record<string, unknown> | null> => {
      if (closed || signal?.aborted || !child.stdin.writable) {
        return Promise.resolve(null)
      }
      const id = nextId++
      return new Promise(resolve => {
        const settle = (value: Record<string, unknown> | null) => {
          const entry = pending.get(id)
          if (!entry) {
            return
          }
          pending.delete(id)
          clearTimeout(entry.timer)
          if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener('abort', entry.onAbort)
          }
          resolve(value)
        }
        const timer = setTimeout(() => settle(null), this.options.timeoutMs ?? defaultTimeoutMs)
        const onAbort = signal ? () => settle(null) : undefined
        if (signal && onAbort) {
          signal.addEventListener('abort', onAbort, { once: true })
        }
        pending.set(id, { resolve, timer, signal, onAbort })
        try {
          child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`)
        } catch {
          settle(null)
        }
      })
    }

    const close = () => {
      if (closed) {
        return
      }
      finishAll()
      try {
        child.stdin.end()
      } catch {
        // Ignore already-closed stdin.
      }
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
      }, 500)
      forceKill.unref()
    }

    return {
      async ping(signal) {
        const result = await send({ op: 'ping' }, 1500, signal)
        return result?.ok === true && result.pong === true
      },
      async inspect({ x, y }, signal, hover = false) {
        const result =
          finite(x) && finite(y) ? await send({ op: hover ? 'hover' : 'inspect', x, y }, 1500, signal) : null
        return parseInspectionResult(result)
      },
      async captureRect(bounds, signal, excludeWindowIds, target) {
        if (!parseBounds(bounds)) {
          return { code: 'unavailable', ok: false }
        }
        const exclude = sanitizeExcludeWindowIds(excludeWindowIds)
        const payload: Record<string, unknown> = {
          op: 'captureRect',
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height)
        }
        if (exclude.length) {
          payload.excludeWindowIds = exclude
        }
        if (target) {
          payload.target = { ...target, windowId: target.windowId ?? 0 }
        }
        return parseCaptureResult(await send(payload, 4000, signal))
      },
      haptic() {
        // Bypass request/reply tracking: the native reader dispatches this onto
        // the main queue independently of outstanding AX/capture requests.
        if (!closed && child.stdin.writable) {
          try {
            child.stdin.write(`${JSON.stringify({ op: 'haptic' })}\n`)
          } catch {
            // Best-effort fire-and-forget.
          }
        }
      },
      close
    }
  }

  listenForKeys(onKey: (key: 'cancel' | 'confirm') => void, onUnavailable: () => void): () => void {
    if (this.platform !== 'darwin') {
      onUnavailable()
      return () => {}
    }
    const child = spawn(resolvePointAndChatInspectorPath(this.options.appPath), ['--pick-keys'], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const lines = createInterface({ input: child.stdout })
    let stopped = false
    const failed = () => {
      if (!stopped) {
        stopped = true
        onUnavailable()
      }
    }
    child.once('error', failed)
    child.once('exit', failed)
    lines.on('line', line => {
      if (!stopped && (line === 'cancel' || line === 'confirm')) {
        onKey(line)
      }
    })

    return () => {
      stopped = true
      lines.close()
      child.kill()
    }
  }

  async inspect(
    { x, y }: { x: number; y: number },
    signal?: AbortSignal,
    hover = false
  ): Promise<PointAndChatInspection> {
    if (this.usesScreenCapture) {
      return inspectScreenRegion({ x, y }, signal)
    }
    const result =
      finite(x) && finite(y) ? await this.run([hover ? '--hover' : '--inspect', String(x), String(y)], signal) : null

    return parseInspectionResult(result)
  }
}
