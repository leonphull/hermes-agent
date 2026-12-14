import { execFile } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { PointedContext, ScreenBounds } from './point-and-chat'

export type PointAndChatInspection =
  | { ok: true; context: PointedContext }
  | { ok: false; code: 'permission-missing' | 'no-element' | 'unavailable' }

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
  const redacted = raw.redacted || !role || role === 'AXSecureTextField' || subrole === 'AXSecureTextField'

  return {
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

/** One local hit-test per user invocation. Never log the helper's output (it may contain private text). */
export class PointAndChatInspector {
  constructor(private readonly options: InspectorOptions = {}) {}

  private async run(args: string[], signal?: AbortSignal): Promise<Record<string, unknown> | null> {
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
          maxBuffer: 16 * 1024,
          signal,
          timeout: this.options.timeoutMs ?? 1500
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

  async inspect({ x, y }: { x: number; y: number }, signal?: AbortSignal): Promise<PointAndChatInspection> {
    const result = finite(x) && finite(y) ? await this.run(['--inspect', String(x), String(y)], signal) : null
    if (result?.ok === false && (result.code === 'permission-missing' || result.code === 'no-element')) {
      return { code: result.code, ok: false }
    }

    const context = result?.ok === true ? parseContext(result.context) : null

    return context ? { context, ok: true } : { code: 'unavailable', ok: false }
  }
}
