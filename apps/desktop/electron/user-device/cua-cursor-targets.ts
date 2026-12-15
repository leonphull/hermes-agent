import { extractCuaPointerIntent } from '../cua-killswitch'

export interface ResolvedCuaCursor {
  point: { x: number; y: number; clicking?: boolean } | null
  clicking: boolean
  action?: string
}

interface ElementCenter {
  x: number
  y: number
}

export interface CuaCaptureTargets {
  byIndex: Map<number, ElementCenter>
  byToken: Map<string, ElementCenter>
  windowOrigin: ElementCenter | null
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseBoundsCenter(bounds: unknown, origin: ElementCenter | null): ElementCenter | null {
  const ox = origin?.x ?? 0
  const oy = origin?.y ?? 0
  if (Array.isArray(bounds) && bounds.length >= 4 && bounds.every(finite)) {
    return { x: Math.round(ox + bounds[0] + bounds[2] / 2), y: Math.round(oy + bounds[1] + bounds[3] / 2) }
  }
  if (bounds && typeof bounds === 'object') {
    const b = bounds as Record<string, unknown>
    if (finite(b.x) && finite(b.y) && finite(b.width) && finite(b.height)) {
      return { x: Math.round(ox + b.x + b.width / 2), y: Math.round(oy + b.y + b.height / 2) }
    }
  }
  return null
}

function parseOrigin(obj: Record<string, unknown>): ElementCenter | null {
  const wb = obj.window_bounds ?? obj.windowBounds ?? obj.bounds
  if (Array.isArray(wb) && wb.length >= 2 && finite(wb[0]) && finite(wb[1])) {
    return { x: wb[0], y: wb[1] }
  }
  if (wb && typeof wb === 'object') {
    const b = wb as Record<string, unknown>
    if (finite(b.x) && finite(b.y)) {
      return { x: b.x, y: b.y }
    }
  }
  return null
}

function extractElements(parsed: Record<string, unknown>): unknown[] {
  const structured = parsed.structuredContent as Record<string, unknown> | undefined
  const data = parsed.data as Record<string, unknown> | undefined
  for (const cand of [parsed.elements, structured?.elements, data?.elements]) {
    if (Array.isArray(cand)) {
      return cand
    }
  }
  return []
}

function recordElement(
  raw: unknown,
  origin: ElementCenter | null,
  byIndex: Map<number, ElementCenter>,
  byToken: Map<string, ElementCenter>
): void {
  if (!raw || typeof raw !== 'object') {
    return
  }
  const el = raw as Record<string, unknown>
  const center = parseBoundsCenter(el.bounds ?? el.bbox ?? el.frame, origin)
  if (!center) {
    return
  }
  const idx = el.element_index ?? el.index
  if (finite(idx)) {
    byIndex.set(idx, center)
  }
  const tok = el.element_token ?? el.token
  if (typeof tok === 'string' && tok) {
    byToken.set(tok, center)
  }
}

export function extractCaptureTargets(output: string): CuaCaptureTargets | null {
  const start = output.indexOf('{')
  if (start < 0) {
    return null
  }
  try {
    const parsed = JSON.parse(output.slice(start)) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    const structured = (parsed.structuredContent as Record<string, unknown> | undefined) ?? parsed
    const origin = parseOrigin(structured) ?? parseOrigin(parsed)
    const byIndex = new Map<number, ElementCenter>()
    const byToken = new Map<string, ElementCenter>()
    for (const raw of extractElements(parsed)) {
      recordElement(raw, origin, byIndex, byToken)
    }
    return byIndex.size > 0 || byToken.size > 0 || origin ? { byIndex, byToken, windowOrigin: origin } : null
  } catch {
    return null
  }
}

function matchArgNum(tail: string, key: string): number | null {
  const match = new RegExp(String.raw`["']?` + key + String.raw`["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)`, 'i').exec(tail)
  const val = match ? Number(match[1]) : NaN
  return Number.isFinite(val) ? val : null
}

function matchArgStr(tail: string, key: string): string | null {
  const match = new RegExp(String.raw`["']?` + key + String.raw`["']?\s*[:=]\s*["']([^"']+)["']`, 'i').exec(tail)
  return match?.[1] ?? null
}

const TOOL_ACTION: Record<string, string> = {
  click: 'clicking',
  double_click: 'clicking',
  drag: 'moving',
  scroll: 'scrolling',
  type_text: 'typing',
  type: 'typing',
  key: 'typing',
  hotkey: 'typing',
  set_value: 'typing'
}

export function resolveCuaCursorTarget(command: string, targets: CuaCaptureTargets | null): ResolvedCuaCursor | null {
  const match = /\bcua-driver(?:\.exe)?"?\s+call\s+['"]?(click|double_click|drag|scroll|type_text|type|key|hotkey|set_value)\b['"]?([\s\S]*)/i.exec(command)
  if (!match) {
    return null
  }
  const tool = match[1].toLowerCase()
  const tail = match[2] || ''
  const action = TOOL_ACTION[tool]
  const clicking = tool === 'click' || tool === 'double_click'
  const direct = extractCuaPointerIntent(command)
  if (direct?.point) {
    return { point: { ...direct.point, clicking }, clicking, action }
  }
  if (targets) {
    const tok = matchArgStr(tail, 'element_token')
    const byTok = tok ? targets.byToken.get(tok) : undefined
    if (byTok) {
      return { point: { ...byTok, clicking }, clicking, action }
    }
    const idx = matchArgNum(tail, 'element_index') ?? matchArgNum(tail, 'element')
    const byIdx = idx !== null ? targets.byIndex.get(idx) : undefined
    if (byIdx) {
      return { point: { ...byIdx, clicking }, clicking, action }
    }
    const rx = tool === 'drag' ? (matchArgNum(tail, 'to_x') ?? matchArgNum(tail, 'x')) : matchArgNum(tail, 'x')
    const ry = tool === 'drag' ? (matchArgNum(tail, 'to_y') ?? matchArgNum(tail, 'y')) : matchArgNum(tail, 'y')
    if (rx !== null && ry !== null && targets.windowOrigin) {
      return { point: { x: Math.round(targets.windowOrigin.x + rx), y: Math.round(targets.windowOrigin.y + ry), clicking }, clicking, action }
    }
  }
  return { point: null, clicking, action }
}
