import assert from 'node:assert/strict'

import { test } from 'vitest'

import { applyHudResetBounds, defaultHudBounds, HUD_HEIGHT, HUD_WIDTH, hudBoundsBelowPick, normalizeHudResizeBounds, notchBounds } from './hud-geometry'

test('defaultHudBounds restores the standard size, centered near the bottom of the work area', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 }
  const bounds = defaultHudBounds(area)

  assert.equal(bounds.width, HUD_WIDTH)
  assert.equal(bounds.height, HUD_HEIGHT)
  assert.equal(bounds.x! - area.x, area.x + area.width - (bounds.x! + bounds.width))
  assert.ok(bounds.y! + bounds.height <= area.y + area.height)
  assert.ok(bounds.y! > area.y + area.height / 2)
})

test('defaultHudBounds fits the default layout to a small work area', () => {
  assert.deepEqual(defaultHudBounds({ x: -800, y: 0, width: 480, height: 240 }), {
    x: -800,
    y: 0,
    width: 480,
    height: 240
  })
})

test('defaultHudBounds keeps the spawn fallback when no display is available', () => {
  assert.deepEqual(defaultHudBounds(), { x: undefined, y: undefined, width: HUD_WIDTH, height: HUD_HEIGHT })
})

test('pointed HUD stays below the target when possible and clamps to the selected display', () => {
  const area = { x: -1440, y: 25, width: 1440, height: 875 }
  const target = { x: -510, y: 120, width: 30, height: 20 }
  assert.deepEqual(hudBoundsBelowPick(target, area), { x: -805, y: 152, width: 620, height: 320 })
  assert.deepEqual(hudBoundsBelowPick({ ...target, x: -45, y: 850 }, area), { x: -620, y: 580, width: 620, height: 320 })
})

test('applyHudResetBounds restores the resize lock and reports native failure', () => {
  let resizable = false

  const win = {
    isDestroyed: () => false,
    isResizable: () => resizable,
    setResizable: (value: boolean) => {
      resizable = value
    },
    setBounds: () => {
      throw new Error('window disappeared')
    }
  }

  assert.equal(applyHudResetBounds(win, { x: 0, y: 0, width: 620, height: 320 }), false)
  assert.equal(resizable, false)
})

test('applyHudResetBounds flips resizable on while the size changes', () => {
  let resizable = false
  const applied: Array<{ height: number; width: number }> = []

  const win = {
    isDestroyed: () => false,
    isResizable: () => resizable,
    setResizable: (value: boolean) => {
      resizable = value
    },
    setBounds: (bounds: { height: number; width: number }) => {
      assert.equal(resizable, true)
      applied.push({ width: bounds.width, height: bounds.height })
    }
  }

  assert.equal(applyHudResetBounds(win, { x: 10, y: 20, width: 620, height: 320 }), true)
  assert.equal(resizable, false)
  assert.deepEqual(applied, [{ width: 620, height: 320 }])
})

test('normalizeHudResizeBounds rounds finite geometry and clamps the HUD minimums', () => {
  assert.deepEqual(normalizeHudResizeBounds({ x: 10.4, y: -20.6, width: 100, height: 80 }), {
    x: 10,
    y: -21,
    width: 380,
    height: 160
  })
})

test('normalizeHudResizeBounds rejects incomplete or non-finite native geometry', () => {
  assert.equal(normalizeHudResizeBounds(null), null)
  assert.equal(normalizeHudResizeBounds({ x: 0, y: 0, width: Number.NaN, height: 320 }), null)
  assert.equal(normalizeHudResizeBounds({ x: 0, y: 0, width: 620 }), null)
})

test('notch follows the work area on a raised secondary display and shrinks its native hit box', () => {
  const area = { x: -1280, y: -775, width: 1200, height: 750 }
  assert.deepEqual(notchBounds(area, true), { x: -752, y: -775, width: 144, height: 24 })
  assert.deepEqual(notchBounds(area, false), { x: -990, y: -775, width: 620, height: 480 })
})
