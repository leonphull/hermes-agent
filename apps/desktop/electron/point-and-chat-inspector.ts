import { execFile, spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import type { PointedContext, ScreenBounds } from './point-and-chat'

export type PointAndChatInspection =
  | { ok: true; context: PointedContext }
  | { ok: false; code: 'permission-missing' | 'no-element' | 'unavailable' }

export type PointAndChatCapture = { ok: true; jpeg: string } | { ok: false; code: 'screen-permission' | 'unavailable' }

interface InspectorOptions {
  appPath?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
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

/** Never log the helper's output: it may contain private screen content. */
export class PointAndChatInspector {
  constructor(private readonly options: InspectorOptions = {}) {}

  private async run(args: string[], signal?: AbortSignal, capture = false): Promise<Record<string, unknown> | null> {
    if ((this.options.platform ?? process.platform) !== 'darwin') {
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

  async captureRect(bounds: ScreenBounds, signal?: AbortSignal): Promise<PointAndChatCapture> {
    const { x, y, width, height } = bounds
    const result = parseBounds(bounds)
      ? await this.run(['--capture-rect', ...[x, y, width, height].map(n => String(Math.round(n)))], signal, true)
      : null
    if (result?.ok === true && isImageUrl(result.jpeg, 'jpeg', 1_400_000)) {
      return { ok: true, jpeg: result.jpeg }
    }

    return { ok: false, code: result?.code === 'screen-permission' ? 'screen-permission' : 'unavailable' }
  }

  haptic(): void {
    void this.run(['--haptic'])
  }

  listenForKeys(onKey: (key: 'cancel' | 'confirm') => void, onUnavailable: () => void): () => void {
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
    const result =
      finite(x) && finite(y) ? await this.run([hover ? '--hover' : '--inspect', String(x), String(y)], signal) : null
    if (result?.ok === false && (result.code === 'permission-missing' || result.code === 'no-element')) {
      return { code: result.code, ok: false }
    }

    const context = result?.ok === true ? parseContext(result.context) : null

    return context ? { context, ok: true } : { code: 'unavailable', ok: false }
  }
}
