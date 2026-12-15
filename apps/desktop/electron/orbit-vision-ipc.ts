import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { desktopCapturer, ipcMain, powerMonitor, screen, systemPreferences } from 'electron'

import { linuxOzoneBackend } from './hud-windowing'
import { ambientGridSize, createAmbientVision, lumaGrid } from './orbit-ambient-vision'
import {
  createVisionWatcher,
  DEFAULT_VISION_CONFIG,
  type OrbitVisionConfig,
  parseVisionEndpoint
} from './orbit-vision-watcher'
import { readActiveWindow } from './window-below'

interface VisionHostOptions {
  configPath: string
  platform: NodeJS.Platform
  fencePath: string
  isAllowedSender: (event: Electron.IpcMainInvokeEvent) => boolean
  isContextSender?: (event: Electron.IpcMainInvokeEvent) => boolean
}

function object(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function updateConfig(current: Readonly<OrbitVisionConfig>, raw: unknown): OrbitVisionConfig {
  const patch = object(raw)
  const { buffer, continuous, endpoint, model, intervalMs } = patch
  return {
    buffer: typeof buffer === 'boolean' ? buffer : current.buffer,
    continuous: typeof continuous === 'boolean' ? continuous : current.continuous,
    endpoint: typeof endpoint === 'string' && parseVisionEndpoint(endpoint) ? endpoint.trim() : current.endpoint,
    model: typeof model === 'string' && model.trim() && model.length <= 160 ? model.trim() : current.model,
    intervalMs:
      typeof intervalMs === 'number' && Number.isFinite(intervalMs)
        ? Math.max(3_000, Math.min(10_000, Math.round(intervalMs)))
        : current.intervalMs
  }
}

function loadConfig(configPath: string): OrbitVisionConfig {
  try {
    const stored = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    const config = updateConfig(DEFAULT_VISION_CONFIG, stored)
    // Do not silently reroute an opted-in capture if its stored destination is invalid.
    return parseVisionEndpoint(stored?.endpoint) && config.model === stored?.model
      ? config
      : { ...config, continuous: false }
  } catch {
    return { ...DEFAULT_VISION_CONFIG }
  }
}

function saveConfig(configPath: string, config: OrbitVisionConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const temp = `${configPath}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, configPath)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function authorizedHeader(url: URL): string | undefined {
  // Deliberately never send a general provider credential to an editable destination.
  const key = process.env.ORBIT_VISION_API_KEY
  const origin = process.env.ORBIT_VISION_API_KEY_ORIGIN
  return key && origin === url.origin && url.protocol === 'https:' ? `Bearer ${key}` : undefined
}

function screenPermission(platform: NodeJS.Platform): boolean {
  if (platform === 'darwin') {
    try {
      return systemPreferences.getMediaAccessStatus('screen') === 'granted'
    } catch {
      return false
    }
  }
  if (platform === 'win32') {
    return true
  }
  // Do not start a picker or permission prompt from an ambient timer on Wayland.
  return platform === 'linux' && Boolean(process.env.DISPLAY) && linuxOzoneBackend(process.env, process.argv) === 'x11'
}

function fenceAllowsVision(fencePath: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(fencePath, 'utf8')).state === 'active'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

async function captureAmbientScreen(signal: AbortSignal) {
  const front = await readActiveWindow(true)
  if (signal.aborted) {
    return null
  }
  const display = front ? screen.getDisplayMatching(front.bounds) : screen.getPrimaryDisplay()
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 960, height: 540 } })
  if (signal.aborted) {
    return null
  }
  const source =
    sources.find(item => item.display_id === String(display.id)) ??
    (sources.length === 1 && !sources[0].display_id && screen.getAllDisplays().length === 1 ? sources[0] : undefined)
  const image = source?.thumbnail
  if (!image || image.isEmpty()) {
    return null
  }
  const { width, height } = image.getSize()
  const scale = Math.min(1, 960 / width, 540 / height)
  const bounded = scale < 1 ? image.resize({ width: Math.max(1, Math.floor(width * scale)) }) : image
  return {
    luma: lumaGrid(bounded.resize(ambientGridSize).toBitmap()),
    window: front ? { app: front.app.slice(0, 200), title: front.title.slice(0, 300) } : null,
    jpeg: () => `data:image/jpeg;base64,${bounded.toJPEG(50).toString('base64')}`
  }
}

export function createOrbitVisionHost({ configPath, platform, fencePath, isAllowedSender, isContextSender }: VisionHostOptions) {
  let config = loadConfig(configPath)
  let active = false
  let locked = false
  let suspended = false
  let disposed = false
  let unbindPower: (() => void) | undefined
  const watcher = createVisionWatcher({ authorization: authorizedHeader })
  const ambient = createAmbientVision({
    allowed: () => !locked && !suspended && screenPermission(platform) && fenceAllowsVision(fencePath),
    capture: captureAmbientScreen
  })
  ambient.subscribe(watcher)
  watcher.configure(config)

  const status = () => ({ config, ...ambient.status(), notes: watcher.timeline().length })
  const syncCapture = () => {
    if (disposed || !active || !config.buffer) {
      ambient.dispose()
    } else {
      ambient.start()
    }
  }

  const checkGate = () => {
    ambient.status()
  }
  const register = (
    channel: string,
    handler: (input?: unknown) => unknown,
    allow: (event: Electron.IpcMainInvokeEvent) => boolean = isAllowedSender
  ) => {
    ipcMain.handle(`orbit-vision:${channel}`, (event, input) => {
      if (disposed || !allow(event)) {
        throw new Error('Untrusted Orbit Vision sender')
      }
      return handler(input)
    })
  }

  return {
    registerIpc() {
      register('status', status)
      register('configure', patch => {
        const input = object(patch)
        if ('endpoint' in input && !parseVisionEndpoint(input.endpoint)) {
          throw new Error('Invalid Orbit Vision endpoint')
        }
        if ('model' in input && (typeof input.model !== 'string' || !input.model.trim() || input.model.length > 160)) {
          throw new Error('Invalid Orbit Vision model')
        }
        const next = updateConfig(config, input)
        if (JSON.stringify(next) !== JSON.stringify(config)) {
          saveConfig(configPath, next)
          config = next
          watcher.configure(config)
          syncCapture()
        }
        return status()
      })
      register('get-context', input => {
        const maxFrames = object(input).maxFrames
        const context = ambient.getAmbientVisualContext({
          maxFrames: typeof maxFrames === 'number' ? maxFrames : undefined
        })
        return { ...context, timeline: watcher.timeline() }
      }, isContextSender ?? isAllowedSender)
      register('clear', () => {
        ambient.clear()
        return status()
      })
    },
    setOrbitActive(value: boolean) {
      active = value
      syncCapture()
    },
    checkGate,
    bindPower() {
      if (unbindPower) {
        return
      }
      const suspend = () => {
        suspended = true
        checkGate()
      }
      const resume = () => {
        suspended = false
      }
      const lock = () => {
        locked = true
        checkGate()
      }
      const unlock = () => {
        locked = false
      }
      powerMonitor.on('suspend', suspend)
      powerMonitor.on('resume', resume)
      powerMonitor.on('lock-screen', lock)
      powerMonitor.on('unlock-screen', unlock)
      unbindPower = () => {
        powerMonitor.removeListener('suspend', suspend)
        powerMonitor.removeListener('resume', resume)
        powerMonitor.removeListener('lock-screen', lock)
        powerMonitor.removeListener('unlock-screen', unlock)
      }
    },
    dispose() {
      disposed = true
      unbindPower?.()
      ambient.dispose()
    }
  }
}

export interface OrbitVisionStatus {
  config: OrbitVisionConfig
  state: 'idle' | 'paused' | 'watching'
  frames: number
  notes: number
}

export interface OrbitVisionBridge {
  status: () => Promise<OrbitVisionStatus>
  configure: (patch: Partial<OrbitVisionConfig>) => Promise<OrbitVisionStatus>
  getAmbientVisualContext: (options?: {
    maxFrames?: number
  }) => Promise<
    ReturnType<ReturnType<typeof createAmbientVision>['getAmbientVisualContext']> & {
      timeline: ReturnType<ReturnType<typeof createVisionWatcher>['timeline']>
    }
  >
  clear: () => Promise<OrbitVisionStatus>
}
