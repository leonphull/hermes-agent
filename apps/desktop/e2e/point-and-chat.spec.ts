import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { build } from 'esbuild'

import { coreAppEnv, createCoreSandbox, launchCoreApp, waitForInteractive, writeProviderHome } from './core/harness'
import { gate, startScriptedProvider } from './core/provider'
import { remoteEnv, startRemoteBackend } from './core/remote-helpers'
import { resolveElectronBinary } from './electron-binary'
import { _electron, type ElectronApplication, expect, test } from './test'

interface PickerFixture {
  picker: { toggle(): void }
  key: (value: 'cancel' | 'confirm') => void
  crops: { width: number; height: number }[]
  excludedCounts: number[]
  lastPickExtras: number
  picks: number
  focusBefore: number | null
}

const fixtureBundle = `
const { app, BrowserWindow, screen } = require('electron');
const { createPointAndChatPicker } = require('./picker.cjs');
app.setPath('userData', require('node:path').join(__dirname, 'user-data'));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 400, height: 260 });
  await win.loadURL('data:text/html,<title>Point Fixture</title><p>Disposable target</p>');
  const fixture = { crops: [], excludedCounts: [], lastPickExtras: 0, picks: 0, focusBefore: null };
  fixture.picker = createPointAndChatPicker({
    preloadPath: require('node:path').join(__dirname, 'preload.cjs'),
    inspector: {
      inspect: async point => ({ ok: true, context: {
        appName: 'Point Fixture', windowTitle: 'Draft', pid: 42, windowId: 7,
        bounds: { x: point.x - 4, y: point.y - 4, width: 40, height: 28 },
        role: 'AXStaticText', text: '', redacted: false
      } }),
      captureRect: async (bounds, _signal, excludeWindowIds) => {
        fixture.crops.push(bounds);
        fixture.excludedCounts.push(Array.isArray(excludeWindowIds) ? excludeWindowIds.length : 0);
        return { ok: true, jpeg: 'data:image/jpeg;base64,/9j/2Q==' };
      },
      listenForKeys: onKey => {
        fixture.key = onKey;
        return () => { fixture.key = null; };
      },
      haptic: () => {}
    },
    onPick: pick => {
      fixture.picks++;
      fixture.lastPickExtras = Array.isArray(pick.extraPicks) ? pick.extraPicks.length : 0;
    }
  });
  fixture.focusBefore = BrowserWindow.getFocusedWindow()?.id ?? null;
  globalThis.pickerFixture = fixture;
});`

function drivePicker(
  app: ElectronApplication,
  action: 'ready' | 'start' | 'cancel' | 'confirm' | 'count' | 'crops' | 'excluded' | 'extras' | 'focus'
) {
  return app.evaluate(({ BrowserWindow }, step) => {
    const fixture = (globalThis as typeof globalThis & { pickerFixture?: PickerFixture }).pickerFixture
    if (!fixture || step === 'ready') {
      return Boolean(fixture)
    }
    if (step === 'start') {
      return fixture.picker.toggle()
    }
    if (step === 'cancel' || step === 'confirm') {
      return fixture.key(step)
    }
    if (step === 'count') {
      return fixture.picks
    }
    if (step === 'crops') {
      return fixture.crops.map(({ width, height }) => [width, height])
    }
    if (step === 'excluded') {
      return fixture.excludedCounts
    }
    if (step === 'extras') {
      return fixture.lastPickExtras
    }
    const focused = BrowserWindow.getFocusedWindow()
    return (focused?.id ?? null) === fixture.focusBefore && !focused?.webContents.getURL().includes('id%3D%22box%22')
  }, action)
}

test('macOS Pick Mode paints hover without focusing the panel, cancels and captures click or drag', async () => {
  test.skip(process.platform !== 'darwin', 'The native picker is macOS-only')
  const directory = mkdtempSync(join(tmpdir(), 'point-and-chat-electron-'))
  writeFileSync(join(directory, 'main.cjs'), fixtureBundle)
  for (const [source, output] of [
    ['point-and-chat-pick-overlay.ts', 'picker.cjs'],
    ['point-and-chat-pick-preload.ts', 'preload.cjs']
  ]) {
    await build({
      entryPoints: [resolve('electron', source)],
      outfile: join(directory, output),
      platform: 'node',
      bundle: true,
      external: ['electron'],
      format: 'cjs'
    })
  }
  const app = await _electron.launch({
    executablePath: resolveElectronBinary([resolve('.')]),
    args: [join(directory, 'main.cjs')]
  })
  try {
    await app.firstWindow()
    await expect.poll(() => drivePicker(app, 'ready')).toBe(true)
    const startPick = async () => {
      const page = app.waitForEvent('window')
      await drivePicker(app, 'start')
      return page
    }
    const overlay = await startPick()
    await expect(overlay.locator('#label')).toHaveText('Point Fixture · Draft')
    await expect(overlay.locator('#box')).toBeVisible()
    expect(await drivePicker(app, 'focus')).toBe(true)
    await drivePicker(app, 'cancel')
    await expect.poll(() => overlay.isClosed()).toBe(true)
    expect(await drivePicker(app, 'count')).toBe(0)

    const keyboard = await startPick()
    await expect(keyboard.locator('#box')).toBeVisible()
    await drivePicker(app, 'confirm')
    await expect.poll(() => drivePicker(app, 'count')).toBe(1)

    const click = await startPick()
    await click.locator('body').click({ position: { x: 100, y: 120 } })
    await expect.poll(() => drivePicker(app, 'count')).toBe(2)

    const drag = await startPick()
    await drag.mouse.move(160, 170)
    await drag.mouse.down()
    await drag.mouse.move(100, 120, { steps: 4 })
    await expect(drag.locator('#box')).toHaveCSS('width', '60px')
    await drag.mouse.up()
    await expect.poll(() => drivePicker(app, 'count')).toBe(3)
    const crops = await drivePicker(app, 'crops') as number[][]
    // The global cursor may start on a screen edge. Keyboard confirmation
    // clips the element there; the anchored click and drag are exact.
    expect(crops[0][0]).toBeGreaterThan(0)
    expect(crops[0][1]).toBeGreaterThan(0)
    expect(crops.slice(1)).toEqual([[40, 28], [60, 50]])

    // Multi-Pick: Meta+Click accumulates without closing, then normal click confirms both.
    const multi = await startPick()
    await multi.locator('body').click({ position: { x: 120, y: 140 }, modifiers: ['Meta'] })
    await expect(multi.locator('.pinned-box')).toHaveCount(1)
    expect(await drivePicker(app, 'count')).toBe(3)
    await multi.locator('body').click({ position: { x: 220, y: 200 } })
    await expect.poll(() => drivePicker(app, 'count')).toBe(4)
    expect(await drivePicker(app, 'extras')).toBe(1)
    const excluded = (await drivePicker(app, 'excluded')) as number[]
    expect(excluded.every(count => count >= 1)).toBe(true)
    console.log(
      'Pick Mode: inactive hover, cancel, keyboard confirm, click, reversed drag, Multi-Pick and overlay exclusion verified'
    )
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('macOS Pick Mode native capture rejects a mismatched window before screen capture', () => {
  test.skip(process.platform !== 'darwin', 'The native picker is macOS-only')
  const request = {
    id: 1, op: 'captureRect', x: 0, y: 0, width: 4, height: 4,
    target: { x: -200_000, y: -200_000, windowId: 0xffffffff }
  }
  const helper = spawnSync(resolve('dist/native/point-and-chat-inspector'), ['--serve'], {
    input: `${JSON.stringify(request)}\n`, encoding: 'utf8', timeout: 5000
  })
  expect(helper.error).toBeUndefined()
  expect(helper.status).toBe(0)
  const { id, ok, code } = JSON.parse(helper.stdout)
  expect({ id, ok, code }).toEqual({ id: 1, ok: false, code: 'unavailable' })
})

test('Stage cards render an opaque, bounded dashboard using the native overlay preload', async ({}, testInfo) => {
  const directory = mkdtempSync(join(tmpdir(), 'stage-card-electron-'))
  const preload = resolve('dist/point-and-chat-annotation-preload.js')
  await build({
    entryPoints: [resolve('electron', 'point-and-chat-annotation-overlay.ts')],
    outfile: join(directory, 'overlay.cjs'),
    platform: 'node', bundle: true, external: ['electron'], format: 'cjs'
  })
  writeFileSync(join(directory, 'main.cjs'), `
const { app, screen } = require('electron');
const { createAnnotationOverlay } = require('./overlay.cjs');
app.setPath('userData', require('node:path').join(__dirname, 'user-data'));
app.whenReady().then(() => {
  const overlay = createAnnotationOverlay({ preloadPath: ${JSON.stringify(preload)} });
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
  overlay.show({ ttlMs: 30000, items: [{ type: 'card', variant: 'dashboard',
    x: x + width - 1, y: y + height - 1, title: 'Run summary', body: 'Run complete.',
    metrics: [{ label: 'Passed', value: '48', tone: 'positive' }, { label: 'Pending', value: '2' }]
  }] });
});`)
  const app = await _electron.launch({ executablePath: resolveElectronBinary([resolve('.')]), args: [join(directory, 'main.cjs')] })
  try {
    const page = await app.firstWindow()
    const card = page.locator('.annotation-card[data-variant="dashboard"]')
    await expect(card).toBeVisible()
    await expect(card).toHaveCSS('background-color', 'rgb(23, 25, 31)')
    await expect(card).toHaveCSS('padding-top', '22px')
    await expect(card).toHaveCSS('font-size', '15px')
    await expect(card).toHaveCSS('line-height', '22px')
    await expect(card.locator('strong')).toHaveCSS('font-size', '14px')
    await expect(card.locator('strong')).toHaveCSS('font-weight', '600')
    await expect(card.locator('.annotation-metrics')).toHaveCSS('display', 'grid')
    await expect(card.locator('dd')).toHaveText(['48', '2'])
    const geometry = await card.evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { width: rect.width, expectedWidth: Math.min(560, innerWidth - 24), rightGap: innerWidth - rect.right, bottomGap: innerHeight - rect.bottom }
    })
    expect(geometry).toEqual({ width: geometry.expectedWidth, expectedWidth: geometry.expectedWidth, rightGap: 12, bottomGap: 12 })
    await testInfo.attach('stage-dashboard', { body: await card.screenshot(), contentType: 'image/png' })
  } finally {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Always-on Orbit starts tucked, pins across blur and hands its live chat back without closing', async ({}, testInfo) => {
  test.setTimeout(240_000)
  // Use two disposable homes and a loopback gateway so the smoke does not
  // depend on the machine's Desktop install, gateway owner or provider.
  const client = createCoreSandbox('hud-client')
  const server = createCoreSandbox('hud-server')
  const provider = await startScriptedProvider()
  const release = gate()
  const question = 'Point and Chat HUD smoke'
  provider.scriptPrompt('hud', question, [{ text: ['HUD reply', ' finished'], holdAfterFirstChunk: release }])
  const locale = 'display:\n  language: en\n'
  writeProviderHome(server.hermesHome, provider.url, locale)
  writeProviderHome(client.hermesHome, provider.url, locale)
  let remote: Awaited<ReturnType<typeof startRemoteBackend>> | undefined
  let live: Awaited<ReturnType<typeof launchCoreApp>> | undefined
  try {
    remote = await startRemoteBackend(server)
    live = await launchCoreApp(coreAppEnv(client, remoteEnv(remote)), ['--use-fake-device-for-media-stream'])
    const fixture = live
    await waitForInteractive(fixture.app, fixture.page, 90_000)
    const getHud = () => fixture.app.windows().find(page => page.url().includes('win=hud'))
    await expect.poll(() => Boolean(getHud())).toBe(true)
    const hud = getHud()!
    const shell = hud.locator('[data-hud-shell]')
    await expect(shell).toHaveAttribute('data-hud-mode', 'orb')
    expect(await fixture.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some(win => win.isVisible() && !win.webContents.getURL().includes('win=hud'))
    )).toBe(true)
    await fixture.page.evaluate(() => (window as unknown as { hermesDesktop: { hud: { open: () => Promise<unknown> } } }).hermesDesktop.hud.open())
    const input = hud.locator('[data-slot="composer-rich-input"]').first()
    await expect(input).toBeEditable({ timeout: 45_000 })
    await expect(shell).toHaveAttribute('data-hud-mode', 'chat')
    await expect(hud.locator('[data-hud-call]')).toHaveAttribute('data-hud-call', 'idle')
    await expect(hud.getByRole('button', { name: 'Read replies aloud' })).toHaveAttribute('aria-pressed', 'false')
    const freshRoute = await hud.evaluate(() => location.hash)
    await input.fill(question)
    await expect(input).toHaveText(question)
    const send = hud.getByRole('button', { name: 'Send', exact: true })
    await expect(send).toBeEnabled({ timeout: 30_000 })
    await send.click()
    await expect.poll(() => hud.evaluate(() => location.hash), { timeout: 30_000 }).not.toBe(freshRoute)
    const sessionRoute = await hud.evaluate(() => location.hash)
    await expect(hud.getByText('HUD reply', { exact: true })).toBeVisible()
    if (process.platform === 'darwin') {
      const speed = hud.getByRole('combobox', { name: 'Cursor speed' })
      await expect(speed).toHaveCount(0)
      await hud.getByRole('button', { name: 'Settings', exact: true }).click()
      await expect(speed).toHaveValue('balanced')
      await speed.selectOption('fast')
      await expect(speed).toBeEnabled()
      await expect(speed).toHaveValue('fast')
      await hud.keyboard.press('Escape')
      await expect(speed).toHaveCount(0)
      const geometry = () => fixture.app.evaluate(({ BrowserWindow, screen }) => {
        const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('win=hud'))!
        const bounds = win.getBounds()
        const area = screen.getDisplayMatching(bounds).workArea
        return {
          centered: Math.abs(bounds.x + bounds.width / 2 - area.x - area.width / 2) <= 1,
          top: bounds.y === area.y,
          height: bounds.height,
          width: bounds.width
        }
      })
      await expect(hud.locator('[data-skydive-orb] [data-slot="agent-orb"]')).toBeVisible()
      await testInfo.attach('notch-expanded', { body: await hud.screenshot(), contentType: 'image/png' })
      await hud.locator('[data-skydive-orb]').click()
      await expect.poll(geometry).toEqual({ centered: true, top: true, width: 204, height: 36 })
      await expect(shell).toHaveAttribute('data-notch-tucked', '')
      await testInfo.attach('notch-tucked', { body: await hud.screenshot(), contentType: 'image/png' })
      const handle = hud.locator('[data-notch-handle]')
      await handle.hover()
      await expect(shell).toHaveAttribute('data-notch-tucked', '')
      expect(await geometry()).toMatchObject({ width: 204, height: 36 })
      await handle.click()
      await expect.poll(geometry).toMatchObject({ centered: true, top: true, width: 620 })
      await expect(hud.getByText('HUD reply', { exact: true })).toBeVisible()
      expect(await hud.evaluate(() => location.hash)).toBe(sessionRoute)
    }
    const pin = hud.getByRole('button', { name: 'Pin HUD' })
    await pin.click()
    await expect(pin).toHaveAttribute('aria-pressed', 'true')
    await hud.evaluate(() => window.dispatchEvent(new Event('blur')))
    await expect(shell).toHaveAttribute('data-hud-pinned', '')
    await expect(shell).toHaveAttribute('data-hud-held', '')
    await hud.getByRole('button', { name: 'Open in Chat' }).click()
    await expect(shell).toHaveAttribute('data-hud-mode', 'orb')
    expect(hud.isClosed()).toBe(false)
    // Main omits the default-profile query; HUD includes it. The route path is the stored session ID.
    const storedSessionPath = sessionRoute.split('?')[0]
    await expect.poll(() => fixture.page.evaluate(() => location.hash.split('?')[0])).toBe(storedSessionPath)
    release.open()
    const userTurn = fixture.page.locator('[data-slot="aui_user-message-root"]')
    const assistantTurn = fixture.page.locator('[data-slot="aui_assistant-message-root"]')
    await expect(userTurn.getByText(question, { exact: true })).toBeVisible()
    await expect(assistantTurn.getByText('HUD reply finished', { exact: true })).toBeVisible({ timeout: 30_000 })
    console.log('Pinned HUD stream resumed in the same stored session in the main window')
  } finally {
    release.open()
    await live?.app.close().catch(() => undefined)
    await remote?.kill()
    await provider.close()
    client.cleanup()
    server.cleanup()
  }
})
