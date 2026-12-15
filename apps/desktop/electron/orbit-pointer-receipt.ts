import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ORBIT_CURSOR_HOLD_MS = 2200
export const ORBIT_CURSOR_FADE_MS = 180

export interface OrbitCursorReceipt {
  action?: string
  clicking?: boolean
  visualExpiresAt?: number
}

const actions: Record<string, string> = {
  click: 'clicking', clicking: 'clicking', double_click: 'clicking', right_click: 'clicking',
  type: 'typing', type_text: 'typing', typing: 'typing',
  navigate: 'opening', open: 'opening', opening: 'opening',
  scroll: 'scrolling', scrolling: 'scrolling', move: 'moving', moving: 'moving'
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Visual deadlines never change the 250ms takeover fence. */
export function orbitPointerAppearance(value: Record<string, unknown>, now: number): OrbitCursorReceipt {
  const visual = finiteTime(value.visual_expires_at ?? value.visualExpiresAt)
  const expiry = finiteTime(value.expires_at ?? value.expiresAt)
  const rawAction = value.action ?? value.action_label
  const action = typeof rawAction === 'string' && Object.hasOwn(actions, rawAction) ? actions[rawAction] : undefined
  const explicit = visual && now > 1e12 && visual < 1e11 ? visual * 1000 : visual
  return {
    ...(action && { action }),
    ...(value.clicking === true && { clicking: true }),
    visualExpiresAt: explicit && explicit > now
      ? Math.min(explicit, now + 30_000 - ORBIT_CURSOR_FADE_MS)
      : Math.max(now, expiry && expiry <= now + 250 ? expiry : now) + ORBIT_CURSOR_HOLD_MS
  }
}

export function orbitCursorLabel(receipt: OrbitCursorReceipt, agentName = 'Hermes'): string {
  return `${agentName} · ${receipt.action ?? (receipt.clicking ? 'clicking' : 'moving')}`
}

/** The unchanged host watcher gates old browser receipts on freshness and safety. Recover only visual metadata here. */
export function readLegacyOrbitPointer(home: string, point: { x: number; y: number }): OrbitCursorReceipt | undefined {
  try {
    const value = JSON.parse(readFileSync(join(home, 'browser-pointer.json'), 'utf8'))
    const now = Date.now()
    if (value?.x === point.x && value?.y === point.y && value.expiresAt > now && value.expiresAt <= now + 250) {
      return orbitPointerAppearance(value, now)
    }
  } catch {
    // Missing or expired browser marker; the cursor can use its default hold.
  }
  return undefined
}
