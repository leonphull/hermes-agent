export const HUD_WIDTH = 620
export const HUD_HEIGHT = 320
export const HUD_BOTTOM_MARGIN = 72
export const ORBIT_NOTCH_WIDTH = { rest: 108, listening: 158, working: 204, awaiting: 204 } as const
export type OrbitNotchMode = keyof typeof ORBIT_NOTCH_WIDTH

export interface HudWorkArea {
  height: number
  width: number
  x: number
  y: number
}

/** External displays normally have a 24-point menu bar, not a camera housing. */
export function hasDisplayNotch(display: Pick<Electron.Display, 'bounds' | 'workArea'>): boolean {
  return display.workArea.y - display.bounds.y > 28
}

/** Client placement uses global DIP coordinates, including negative display origins. */
export function notchBounds(area: HudWorkArea, tucked: boolean, orbit: OrbitNotchMode = 'rest'): HudWorkArea {
  const width = Math.min(tucked ? ORBIT_NOTCH_WIDTH[orbit] : HUD_WIDTH, area.width)
  const height = Math.min(tucked ? 36 : 480, area.height)
  return { width, height, x: area.x + Math.round((area.width - width) / 2), y: area.y }
}

/** Display-aware default bounds used to spawn and recover the HUD layout. */
export function defaultHudBounds(area?: HudWorkArea): {
  height: number
  width: number
  x?: number
  y?: number
} {
  if (!area) {
    return { width: HUD_WIDTH, height: HUD_HEIGHT, x: undefined, y: undefined }
  }

  const width = Math.min(HUD_WIDTH, area.width)
  const height = Math.min(HUD_HEIGHT, area.height)

  return {
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(Math.max(area.y, area.y + area.height - height - HUD_BOTTOM_MARGIN))
  }
}

/** Place the composer below the target, falling back only to the work-area clamp. */
export function hudBoundsBelowPick(target: HudWorkArea, area: HudWorkArea): HudWorkArea {
  const width = Math.min(HUD_WIDTH, area.width)
  const height = Math.min(HUD_HEIGHT, area.height)
  const x = target.x + (target.width - width) / 2
  const y = target.y + target.height + 12

  return {
    width,
    height,
    x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - height)))
  }
}

export interface HudBoundsWindow {
  isDestroyed(): boolean
  isResizable(): boolean
  setBounds(bounds: { height: number; width: number; x?: number; y?: number }): void
  setResizable(resizable: boolean): void
}

export interface HudResizeBounds {
  height: number
  width: number
  x: number
  y: number
}

/** Validate renderer-provided resize geometry before it reaches native APIs. */
export function normalizeHudResizeBounds(value: unknown): HudResizeBounds | null {
  if (!value || typeof value !== 'object') {
    return null
  }

  const candidate = value as Partial<Record<keyof HudResizeBounds, unknown>>
  const x = Number(candidate.x)
  const y = Number(candidate.y)
  const width = Number(candidate.width)
  const height = Number(candidate.height)

  if (![x, y, width, height].every(Number.isFinite)) {
    return null
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(380, Math.round(width)),
    height: Math.max(160, Math.round(height))
  }
}

/**
 * Apply recovery bounds. The HUD is created non-resizable (a transparent
 * frameless window must not expose a system resize hot-zone), which on
 * Windows/Linux also blocks programmatic setBounds sizing — flip it on
 * briefly, same as the corner-resize IPC.
 *
 * On native Wayland the compositor ignores the position half of setBounds
 * (clients cannot place themselves). Size still applies, which is what
 * unsticks the tall/narrow persisted geometry from #87055.
 */
export function applyHudResetBounds(
  win: HudBoundsWindow,
  bounds: { height: number; width: number; x?: number; y?: number }
): boolean {
  try {
    const wasResizable = win.isResizable()

    if (!wasResizable) {
      win.setResizable(true)
    }

    try {
      win.setBounds(bounds)
    } finally {
      if (!wasResizable && !win.isDestroyed()) {
        win.setResizable(false)
      }
    }

    return true
  } catch {
    return false
  }
}
