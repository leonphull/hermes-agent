import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { PointAndChatInspector, resolvePointAndChatInspectorPath } from './point-and-chat-inspector'

let root: string | undefined

afterEach(async () => {
  if (root) {
    await rm(root, { force: true, recursive: true })
    root = undefined
  }
})

const context = {
  appName: 'TextEdit',
  bounds: { x: -11.5, y: 500, width: 20, height: 19 },
  bundleId: 'com.apple.TextEdit',
  pid: 42,
  windowTitle: 'Draft',
  redacted: false,
  role: 'AXTextField',
  subrole: '',
  text: 'Selected sentence'
}

async function helper(script: string) {
  root = await mkdtemp(join(tmpdir(), 'point-and-chat-'))
  const appPath = join(root, 'Hermes Example.app', 'Contents', 'Resources', 'app.asar')
  const path = resolvePointAndChatInspectorPath(appPath)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `#!/bin/sh\n${script}\n`)
  await chmod(path, 0o755)

  return appPath
}

const cursor = { x: -11, y: 500 }
const unavailable = { ok: false, code: 'unavailable' }

describe('PointAndChatInspector', () => {
  it('resolves the executable beside unpacked Electron code, including paths with spaces', () => {
    const app = join(tmpdir(), 'Hermes Example.app', 'Contents', 'Resources')
    expect(resolvePointAndChatInspectorPath(join(app, 'app.asar'))).toBe(
      join(app, 'app.asar.unpacked', 'dist', 'native', 'point-and-chat-inspector')
    )
    expect(resolvePointAndChatInspectorPath(app)).toBe(join(app, 'dist', 'native', 'point-and-chat-inspector'))
  })

  it('does not spawn on non-macOS or when coordinates are invalid', async () => {
    const inspector = new PointAndChatInspector({ platform: 'linux' })
    expect(await inspector.inspect(cursor)).toEqual(unavailable)
    expect(await inspector.check()).toBeNull()
    expect(await new PointAndChatInspector({ platform: 'darwin' }).inspect({ x: Infinity, y: 1 })).toEqual(unavailable)
  })

  it.skipIf(process.platform === 'win32')('calls each mode directly and passes signed screen coordinates', async () => {
    const appPath = await helper(`case "$*" in
      --check) printf '%s\n' '{"ok":true,"trusted":false}' ;;
      --request-permission) printf '%s\n' '{"ok":true,"trusted":true}' ;;
      '--inspect -11 500') printf '%s\n' '${JSON.stringify({ ok: true, context })}' ;;
      *) exit 2 ;;
    esac`)
    const inspector = new PointAndChatInspector({ appPath, platform: 'darwin' })
    expect(await inspector.check()).toBe(false)
    expect(await inspector.requestPermission()).toBe(true)
    expect(await inspector.inspect(cursor)).toEqual({ ok: true, context })
  })

  it.skipIf(process.platform === 'win32')('accepts native icon and window IDs and only a bounded JPEG', async () => {
    const raw = { ...context, windowId: 99, appIcon: 'data:image/png;base64,AA==' }
    const jpeg = 'data:image/jpeg;base64,/9j/2Q=='
    const appPath = await helper(`case "$1" in
      --inspect) printf '%s' '${JSON.stringify({ ok: true, context: raw })}' ;;
      --capture-rect) printf '%s' '${JSON.stringify({ ok: true, jpeg })}' ;;
    esac`)
    const inspector = new PointAndChatInspector({ appPath, platform: 'darwin' })
    expect(await inspector.inspect(cursor)).toEqual({ ok: true, context: raw })
    expect(await inspector.captureRect(context.bounds)).toEqual({ ok: true, jpeg })
    expect(await inspector.captureRect({ ...context.bounds, height: 0 })).toEqual(unavailable)
  })

  it.skipIf(process.platform === 'win32')('returns the permission verdict for a signed crop', async () => {
    const appPath = await helper(
      `test "$*" = '--capture-rect -11 500 20 19' && printf '%s' '{"ok":false,"code":"screen-permission"}'`
    )
    const inspector = new PointAndChatInspector({ appPath, platform: 'darwin' })
    expect(await inspector.captureRect(context.bounds)).toEqual({ ok: false, code: 'screen-permission' })
  })

  it.skipIf(process.platform === 'win32').each(['permission-missing', 'no-element'] as const)(
    'reports %s without inventing capture data',
    async code => {
      const appPath = await helper(`printf '%s' '${JSON.stringify({ ok: false, code })}'`)
      expect(await new PointAndChatInspector({ appPath, platform: 'darwin' }).inspect(cursor)).toEqual({
        ok: false,
        code
      })
    }
  )

  it.skipIf(process.platform === 'win32')(
    'strips secure text and keeps an absent or invalid frame out of geometry',
    async () => {
      const raw = { ...context, subrole: 'AXSecureTextField', bounds: { ...context.bounds, height: -5 } }
      const appPath = await helper(`printf '%s' '${JSON.stringify({ ok: true, context: raw })}'`)
      expect(await new PointAndChatInspector({ appPath, platform: 'darwin' }).inspect(cursor)).toEqual({
        ok: true,
        context: { ...raw, redacted: true, text: '', bounds: null }
      })
    }
  )

  it
    .skipIf(process.platform === 'win32')
    .each([
      "printf '%s' 'not JSON'",
      `printf '%s' '{"ok":true,"context":{}}'`,
      'exec /usr/bin/yes overflow',
      'exec /bin/sleep 10'
    ])('degrades on malformed output, overflow, or timeout: %s', async script => {
    const appPath = await helper(script)
    expect(await new PointAndChatInspector({ appPath, platform: 'darwin', timeoutMs: 200 }).inspect(cursor)).toEqual(
      unavailable
    )
  })

  it('degrades if the helper is missing', async () => {
    root = await mkdtemp(join(tmpdir(), 'point-and-chat-'))
    expect(await new PointAndChatInspector({ appPath: root, platform: 'darwin' }).inspect(cursor)).toEqual(unavailable)
  })
})
