import { BrowserWindow, ipcMain, screen } from 'electron'

import { ORBIT_CURSOR_FADE_MS, ORBIT_CURSOR_HOLD_MS, orbitCursorLabel, type OrbitCursorReceipt } from './orbit-pointer-receipt'
import { intersectScreenBounds, type ScreenBounds } from './point-and-chat'
import { configureOverlayWindow, overlayWindowOptions, showPassiveOverlay } from './point-and-chat-overlay-window'
import { extractMacWindowId } from './point-and-chat-pick-overlay'

export const ANNOTATION_SHOW_CHANNEL = 'hermes:annotations:show'
export const ANNOTATION_CLEAR_CHANNEL = 'hermes:annotations:clear'
const ANNOTATION_RENDER_EVENT = 'hermes:annotations:render'

export const DEFAULT_ANNOTATION_TTL_MS = 4000
export const MIN_ANNOTATION_TTL_MS = 250
export const MAX_ANNOTATION_TTL_MS = 30_000
export const DEFAULT_CURSOR_TRANSITION_MS = 260
const MAX_ANNOTATION_ITEMS = 24
const DEFAULT_COLOR = '#53c3d8'
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

export interface AnnotationCircleItem {
  type: 'circle' | 'ring'
  x: number
  y: number
  radius?: number
  color?: string
  label?: string
}

export interface AnnotationArrowItem {
  type: 'arrow'
  fromX: number
  fromY: number
  toX: number
  toY: number
  color?: string
  label?: string
}

export interface AnnotationRectItem {
  type: 'rect'
  x: number
  y: number
  width: number
  height: number
  color?: string
  label?: string
}

export interface AnnotationCursorItem {
  type: 'cursor'
  x: number
  y: number
  fromX?: number
  fromY?: number
  clicking?: boolean
  transitionMs?: number
  color?: string
  label?: string
}

export interface AnnotationChecklistItem {
  text: string
  checked: boolean
}

export interface AnnotationTextItem {
  type: 'text'
  x: number
  y: number
  text: string
  color?: string
  fontSize?: number
  fontWeight?: 'normal' | 'bold'
}

export interface AnnotationCardMetric {
  label: string
  value: string
  tone?: 'neutral' | 'positive' | 'warning'
}

export interface AnnotationCardBar {
  label: string
  value: number
  max: number
  display?: string
  tone?: 'neutral' | 'positive' | 'warning'
}

export interface AnnotationCardItem {
  type: 'card'
  x: number
  y: number
  title: string
  body: string
  variant?: 'say' | 'checklist' | 'dashboard'
  checklist?: AnnotationChecklistItem[]
  metrics?: AnnotationCardMetric[]
  bars?: AnnotationCardBar[]
  color?: string
}

export type AnnotationItem = AnnotationTextItem | AnnotationCardItem | AnnotationCircleItem | AnnotationArrowItem | AnnotationRectItem | AnnotationCursorItem

export interface AnnotationShowPayload {
  items?: AnnotationItem[]
  caption?: string
  captionPoint?: { x: number; y: number }
  ttlMs?: number
}

export type SanitizedAnnotationItem =
  | (AnnotationCardItem & { color: string })
  | Required<AnnotationTextItem>
  | { type: 'circle'; x: number; y: number; radius: number; color: string; label: string }
  | { type: 'ring'; x: number; y: number; radius: number; color: string; label: string }
  | { type: 'arrow'; fromX: number; fromY: number; toX: number; toY: number; color: string; label: string }
  | { type: 'rect'; x: number; y: number; width: number; height: number; color: string; label: string }
  | { type: 'cursor'; x: number; y: number; fromX: number; fromY: number; clicking: boolean; transitionMs: number; color: string; label: string; isLiveCursor?: true; visualExpiresAt?: number }

export interface SanitizedAnnotationPayload {
  items: SanitizedAnnotationItem[]
  caption: string
  captionPoint: { x: number; y: number } | null
  ttlMs: number
}

export interface DisplayAnnotationPayload {
  items: SanitizedAnnotationItem[]
  caption: string
  captionPoint: { x: number; y: number } | null
}

const annotationPage = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; pointer-events: none; user-select: none; }
#layer { position: fixed; inset: 0; width: 100%; height: 100%; overflow: visible; }
#labels { position: fixed; inset: 0; pointer-events: none; }
.ring-pulse { transform-box: fill-box; transform-origin: center; animation: hermes-pulse 1.4s ease-out infinite; }
@keyframes hermes-pulse {
  0% { transform: scale(0.92); opacity: 0.7; }
  70% { transform: scale(1.18); opacity: 0.15; }
  100% { transform: scale(1.25); opacity: 0; }
}
.agent-cursor {
  position: fixed; left: 0; top: 0; width: 52px; height: 52px; pointer-events: none;
  transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.75));
}
.agent-cursor.live, .agent-cursor-pill { animation: orbit-cursor-fade 180ms ease-in forwards; }
@keyframes orbit-cursor-fade { to { opacity: 0; } }
.agent-cursor-pill { padding: 3px 8px; background: #101218; font-size: 12px; font-weight: 600; }
.agent-cursor.clicking svg { animation: hermes-click-press 220ms ease-out; }
@keyframes hermes-click-press {
  0% { transform: scale(1); }
  45% { transform: scale(0.84); }
  100% { transform: scale(1); }
}
.cursor-ripple {
  transform-box: fill-box; transform-origin: center;
  animation: hermes-cursor-ripple 480ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
@keyframes hermes-cursor-ripple {
  0% { transform: scale(0.25); opacity: 0.95; }
  100% { transform: scale(2.4); opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
.item-label { position: absolute; padding: 2px 7px; border-radius: 999px;
  background: rgba(13, 13, 15, 0.86); color: #f5f6f8; border: 1px solid #53c3d8;
  font: 500 11px/1.35 -apple-system, BlinkMacSystemFont, sans-serif;
  white-space: nowrap; max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.annotation-card {
  position: fixed; box-sizing: border-box; width: min(480px, 100vw - 24px);
  max-height: calc(100vh - 24px); overflow: hidden; overflow-wrap: anywhere;
  border: 1px solid; border-radius: 16px; padding: 22px;
  background: #17191f; color: #f5f6f8; box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
  font: 400 15px/22px "Mona Sans", system-ui, sans-serif;
}
.annotation-card[data-variant='dashboard'] { width: min(560px, 100vw - 24px); }
.annotation-card strong { display: block; margin-bottom: 6px; font-size: 14px; font-weight: 600; }
.annotation-card-untyped { color: transparent; }
.annotation-metrics {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(126px, 100%), 1fr));
  gap: 12px 16px; margin: 14px 0 0; padding-top: 12px; border-top: 1px solid #474b54;
}
.annotation-metrics dt { color: #b6becb; font-size: 13px; }
.annotation-metrics dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
.annotation-metrics [data-tone='positive'] { color: #8fd7aa; }
.annotation-metrics [data-tone='warning'] { color: #ffce80; }
.annotation-bars { display: flex; flex-direction: column; gap: 9px; margin: 12px 0 0; }
.annotation-bar-meta { display: flex; justify-content: space-between; font-size: 13px; gap: 8px; }
.annotation-bar-label { color: #d6dce6; }
.annotation-bar-val { font-weight: 600; font-variant-numeric: tabular-nums; }
.annotation-bar-track { height: 8px; border-radius: 999px; background: #272a34; overflow: hidden; margin-top: 4px; }
.annotation-bar-fill { height: 100%; border-radius: 999px; background: #8585ff; }
.annotation-bar-fill[data-tone='positive'] { background: #8fd7aa; }
.annotation-bar-fill[data-tone='warning'] { background: #ffce80; }
.annotation-checklist { list-style: none; margin: 8px 0 0; padding: 0; }
.annotation-checklist li { display: flex; gap: 7px; margin-top: 4px; }
.annotation-checklist .checked { opacity: 0.65; }
.annotation-checklist .checked .checklist-text { text-decoration: line-through; }
.annotation-text { position: fixed; max-width: calc(100vw - 24px); max-height: calc(100vh - 24px);
  overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap; pointer-events: none;
  font-family: "Mona Sans", system-ui, sans-serif; line-height: 1.4;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.85); }
#caption { position: fixed; padding: 5px 11px; border-radius: 999px;
  background: rgba(13, 13, 15, 0.88); color: #f5f6f8; border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
  font: 500 12px/1.3 -apple-system, BlinkMacSystemFont, sans-serif;
  white-space: nowrap; max-width: min(360px, 80vw); overflow: hidden; text-overflow: ellipsis; }
</style><svg id="layer"></svg><div id="cards"></div><div id="labels"></div><div id="caption" hidden></div>`

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 100_000
}

function sanitizeText(value: unknown, maxLen: number): string | null {
  if (value === undefined) {
    return ''
  }
  if (typeof value !== 'string') {
    return null
  }
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function sanitizeColor(value: unknown): string | null {
  if (value === undefined) {
    return DEFAULT_COLOR
  }
  return typeof value === 'string' && HEX_COLOR_RE.test(value) ? value : null
}

const ITEM_FIELDS: Record<string, readonly string[]> = {
  card: ['type', 'x', 'y', 'color', 'title', 'body', 'variant', 'checklist', 'metrics', 'bars'],
  text: ['type', 'x', 'y', 'text', 'color', 'fontSize', 'fontWeight'],
  circle: ['type', 'x', 'y', 'radius', 'color', 'label'],
  ring: ['type', 'x', 'y', 'radius', 'color', 'label'],
  arrow: ['type', 'fromX', 'fromY', 'toX', 'toY', 'color', 'label'],
  rect: ['type', 'x', 'y', 'width', 'height', 'color', 'label'],
  cursor: ['type', 'x', 'y', 'fromX', 'fromY', 'clicking', 'transitionMs', 'color', 'label']
}

function sanitizeCircleItem(
  raw: Record<string, unknown>,
  type: 'circle' | 'ring',
  color: string,
  label: string
): SanitizedAnnotationItem | null {
  if (!isFiniteCoord(raw.x) || !isFiniteCoord(raw.y)) {
    return null
  }
  const radius =
    raw.radius === undefined
      ? 18
      : isFiniteCoord(raw.radius) && raw.radius >= 4 && raw.radius <= 600
        ? raw.radius
        : null
  return radius === null ? null : { type, x: raw.x, y: raw.y, radius, color, label }
}

function sanitizeArrowItem(raw: Record<string, unknown>, color: string, label: string): SanitizedAnnotationItem | null {
  if (!isFiniteCoord(raw.fromX) || !isFiniteCoord(raw.fromY) || !isFiniteCoord(raw.toX) || !isFiniteCoord(raw.toY)) {
    return null
  }
  if (Math.hypot(raw.toX - raw.fromX, raw.toY - raw.fromY) < 4) {
    return null
  }
  return { type: 'arrow', fromX: raw.fromX, fromY: raw.fromY, toX: raw.toX, toY: raw.toY, color, label }
}

function sanitizeRectItem(raw: Record<string, unknown>, color: string, label: string): SanitizedAnnotationItem | null {
  if (
    !isFiniteCoord(raw.x) ||
    !isFiniteCoord(raw.y) ||
    !isFiniteCoord(raw.width) ||
    !isFiniteCoord(raw.height) ||
    raw.width <= 0 ||
    raw.height <= 0
  ) {
    return null
  }
  return { type: 'rect', x: raw.x, y: raw.y, width: raw.width, height: raw.height, color, label }
}

function sanitizeCursorItem(
  raw: Record<string, unknown>, color: string, label: string, defaultTransitionMs: number
): SanitizedAnnotationItem | null {
  if (!isFiniteCoord(raw.x) || !isFiniteCoord(raw.y)) {
    return null
  }
  const hasFromX = raw.fromX !== undefined
  const hasFromY = raw.fromY !== undefined
  if (hasFromX !== hasFromY) {
    return null
  }
  const fromX = hasFromX ? raw.fromX : raw.x
  const fromY = hasFromY ? raw.fromY : raw.y
  if (!isFiniteCoord(fromX) || !isFiniteCoord(fromY)) {
    return null
  }
  if (raw.clicking !== undefined && typeof raw.clicking !== 'boolean') {
    return null
  }
  if (raw.transitionMs !== undefined &&
    (typeof raw.transitionMs !== 'number' || !Number.isFinite(raw.transitionMs))) {
    return null
  }
  return {
    type: 'cursor',
    x: raw.x,
    y: raw.y,
    fromX,
    fromY,
    clicking: raw.clicking === true,
    transitionMs: clampCursorTransitionMs(raw.transitionMs ?? defaultTransitionMs),
    color,
    label
  }
}

export function clampCursorTransitionMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(40, Math.min(1200, value))
    : DEFAULT_CURSOR_TRANSITION_MS
}

function sanitizeChecklist(value: unknown): AnnotationChecklistItem[] | null {
  if (!Array.isArray(value) || value.length > 12) {
    return null
  }
  const items: AnnotationChecklistItem[] = []
  for (const entry of value) {
    if (!isRecord(entry) || Object.keys(entry).some(key => key !== 'text' && key !== 'checked') ||
      typeof entry.checked !== 'boolean' || typeof entry.text !== 'string' || entry.text.length > 160) {
      return null
    }
    const text = sanitizeText(entry.text, 160)
    if (!text) {
      return null
    }
    items.push({ text, checked: entry.checked })
  }
  return items
}

function sanitizeTextItem(raw: Record<string, unknown>, color: string): SanitizedAnnotationItem | null {
  const text = sanitizeText(raw.text, 360)
  const fontSize = raw.fontSize === undefined ? 20 : raw.fontSize
  const fontWeight = raw.fontWeight === undefined ? 'normal' : raw.fontWeight
  if (!text || !isFiniteCoord(raw.x) || !isFiniteCoord(raw.y) ||
    typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize < 12 || fontSize > 72 ||
    (fontWeight !== 'normal' && fontWeight !== 'bold')) {
    return null
  }
  return { type: 'text', x: raw.x, y: raw.y, text, color, fontSize, fontWeight }
}

function sanitizeMetrics(value: unknown): AnnotationCardMetric[] | null {
  if (!Array.isArray(value) || value.length > 6) {
    return null
  }
  const metrics: AnnotationCardMetric[] = []
  for (const entry of value) {
    if (!isRecord(entry) || Object.keys(entry).some(key => !['label', 'value', 'tone'].includes(key)) ||
      typeof entry.label !== 'string' || entry.label.length > 80 ||
      typeof entry.value !== 'string' || entry.value.length > 80) {
      return null
    }
    const { tone } = entry
    const label = sanitizeText(entry.label, 80)
    const text = sanitizeText(entry.value, 80)
    if (!label || !text || (tone !== undefined && tone !== 'neutral' && tone !== 'positive' && tone !== 'warning')) {
      return null
    }
    metrics.push({ label, value: text, ...(tone === undefined ? {} : { tone }) })
  }
  return metrics
}

const BAR_KEYS = new Set(['label', 'value', 'max', 'display', 'tone'])
const BAR_TONES = new Set(['neutral', 'positive', 'warning'])

function validBarRange(val: unknown, max: unknown): val is number {
  if (typeof val !== 'number' || typeof max !== 'number') {
    return false
  }
  return Number.isFinite(val) && Number.isFinite(max) && val >= 0 && max > 0 && max <= 1e9 && val <= max
}

function sanitizeBarDisplay(raw: unknown): string | undefined | null {
  if (raw === undefined) {
    return undefined
  }
  if (typeof raw !== 'string' || raw.length > 40) {
    return null
  }
  return sanitizeText(raw, 40) || null
}

function sanitizeBar(entry: unknown): AnnotationCardBar | null {
  if (!isRecord(entry) || Object.keys(entry).some(key => !BAR_KEYS.has(key))) {
    return null
  }
  const label = typeof entry.label === 'string' && entry.label.length <= 80 ? sanitizeText(entry.label, 80) : null
  if (!label || !validBarRange(entry.value, entry.max)) {
    return null
  }
  const display = sanitizeBarDisplay(entry.display)
  const tone = entry.tone as AnnotationCardBar['tone'] | undefined
  if (display === null || (tone !== undefined && !BAR_TONES.has(tone))) {
    return null
  }
  return {
    label,
    value: entry.value,
    max: entry.max as number,
    ...(display === undefined ? {} : { display }),
    ...(tone === undefined ? {} : { tone })
  }
}

function sanitizeBars(value: unknown): AnnotationCardBar[] | null {
  if (!Array.isArray(value) || value.length > 6) {
    return null
  }
  const bars: AnnotationCardBar[] = []
  for (const entry of value) {
    const bar = sanitizeBar(entry)
    if (!bar) {
      return null
    }
    bars.push(bar)
  }
  return bars
}

function sanitizeCardItem(raw: Record<string, unknown>, color: string): SanitizedAnnotationItem | null {
  const title = sanitizeText(raw.title, 80)
  const body = sanitizeText(raw.body, 360)
  if (!title || !body || !isFiniteCoord(raw.x) || !isFiniteCoord(raw.y)) {
    return null
  }
  const { variant } = raw
  if (variant !== undefined && variant !== 'say' && variant !== 'checklist' && variant !== 'dashboard') {
    return null
  }
  const checklist = raw.checklist === undefined ? undefined : sanitizeChecklist(raw.checklist)
  const metrics = raw.metrics === undefined ? undefined : sanitizeMetrics(raw.metrics)
  const bars = raw.bars === undefined ? undefined : sanitizeBars(raw.bars)
  if (checklist === null || metrics === null || bars === null) {
    return null
  }
  return {
    type: 'card', title, body, x: raw.x, y: raw.y, color,
    ...(variant === undefined ? {} : { variant }),
    ...(checklist === undefined ? {} : { checklist }),
    ...(metrics === undefined ? {} : { metrics }),
    ...(bars === undefined ? {} : { bars })
  }
}

function sanitizeItem(raw: unknown, defaultTransitionMs: number): SanitizedAnnotationItem | null {
  if (!isRecord(raw)) {
    return null
  }
  const fields =
    typeof raw.type === 'string' && Object.hasOwn(ITEM_FIELDS, raw.type) ? ITEM_FIELDS[raw.type] : undefined
  if (!fields || Object.keys(raw).some(key => !fields.includes(key))) {
    return null
  }
  const color = sanitizeColor(raw.color)
  const label = sanitizeText(raw.label, 80)
  if (color === null || label === null) {
    return null
  }

  if (raw.type === 'card') {
    return sanitizeCardItem(raw, color)
  }
  if (raw.type === 'text') {
    return sanitizeTextItem(raw, color)
  }
  if (raw.type === 'circle' || raw.type === 'ring') {
    return sanitizeCircleItem(raw, raw.type, color, label)
  }
  if (raw.type === 'arrow') {
    return sanitizeArrowItem(raw, color, label)
  }
  if (raw.type === 'rect') {
    return sanitizeRectItem(raw, color, label)
  }
  if (raw.type === 'cursor') {
    return sanitizeCursorItem(raw, color, label, defaultTransitionMs)
  }
  return null
}

function parseAnnotationTtl(value: unknown): number | null {
  if (value === undefined) {
    return DEFAULT_ANNOTATION_TTL_MS
  }
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_ANNOTATION_TTL_MS &&
    value <= MAX_ANNOTATION_TTL_MS
    ? value
    : null
}

export function sanitizeAnnotationPayload(
  raw: unknown, defaultTransitionMs = DEFAULT_CURSOR_TRANSITION_MS
): SanitizedAnnotationPayload | null {
  if (!isRecord(raw)) {
    return null
  }
  if (Object.keys(raw).some(key => !['items', 'caption', 'captionPoint', 'ttlMs'].includes(key))) {
    return null
  }
  if (raw.items !== undefined && (!Array.isArray(raw.items) || raw.items.length > MAX_ANNOTATION_ITEMS)) {
    return null
  }

  const items: SanitizedAnnotationItem[] = []
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      const sanitized = sanitizeItem(entry, defaultTransitionMs)
      if (!sanitized) {
        return null
      }
      items.push(sanitized)
    }
  }

  const caption = sanitizeText(raw.caption, 160)
  if (caption === null) {
    return null
  }
  let captionPoint: { x: number; y: number } | null = null
  const point = raw.captionPoint
  if (point !== undefined) {
    if (
      !isRecord(point) || Object.keys(point).some(key => key !== 'x' && key !== 'y') ||
      !isFiniteCoord(point.x) || !isFiniteCoord(point.y)
    ) {
      return null
    }
    captionPoint = { x: point.x, y: point.y }
  }

  if (!items.length && !caption) {
    return null
  }

  const ttlMs = parseAnnotationTtl(raw.ttlMs)
  if (ttlMs === null) {
    return null
  }

  return { items, caption, captionPoint, ttlMs }
}

function itemBoundingBox(item: Exclude<SanitizedAnnotationItem, { type: 'card' | 'text' }>): ScreenBounds {
  if (item.type === 'circle' || item.type === 'ring') {
    const pad = item.radius + 8
    return { x: item.x - pad, y: item.y - pad, width: pad * 2, height: pad * 2 }
  }
  if (item.type === 'rect') {
    return { x: item.x, y: item.y, width: item.width, height: item.height }
  }
  if (item.type === 'cursor') {
    const pad = 44
    const minX = Math.min(item.fromX, item.x) - pad
    const minY = Math.min(item.fromY, item.y) - pad
    const maxX = Math.max(item.fromX, item.x) + pad
    const maxY = Math.max(item.fromY, item.y) + pad
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
  }
  const minX = Math.min(item.fromX, item.toX) - 16
  const minY = Math.min(item.fromY, item.toY) - 16
  const maxX = Math.max(item.fromX, item.toX) + 16
  const maxY = Math.max(item.fromY, item.toY) + 16
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

function pointInBounds(point: { x: number; y: number }, bounds: ScreenBounds): boolean {
  return (
    point.x >= bounds.x &&
    point.x < bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y < bounds.y + bounds.height
  )
}

function projectAnchoredItem(
  item: Extract<SanitizedAnnotationItem, { type: 'card' | 'text' }>, bounds: ScreenBounds
): SanitizedAnnotationItem[] {
  return pointInBounds(item, bounds) ? [{ ...item, x: item.x - bounds.x, y: item.y - bounds.y }] : []
}

function projectCaption(
  payload: SanitizedAnnotationPayload,
  displayBounds: ScreenBounds,
  anchor: SanitizedAnnotationItem | undefined,
  isPrimary: boolean
): Pick<DisplayAnnotationPayload, 'caption' | 'captionPoint'> {
  const empty = { caption: '', captionPoint: null }
  if (!payload.caption) {
    return empty
  }
  const { caption, captionPoint } = payload
  if (captionPoint) {
    return pointInBounds(captionPoint, displayBounds)
      ? { caption, captionPoint: { x: captionPoint.x - displayBounds.x, y: captionPoint.y - displayBounds.y } }
      : empty
  }
  if (!anchor) {
    return isPrimary && !payload.items.some(item => item.type === 'card' || item.type === 'text')
      ? { caption, captionPoint: null }
      : empty
  }
  if (anchor.type === 'arrow') {
    return { caption, captionPoint: { x: anchor.toX, y: anchor.toY } }
  }
  if (anchor.type === 'rect') {
    return { caption, captionPoint: { x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height } }
  }
  if (anchor.type === 'ring' || anchor.type === 'circle') {
    return { caption, captionPoint: { x: anchor.x, y: anchor.y + anchor.radius } }
  }
  return { caption, captionPoint: { x: anchor.x + 18, y: anchor.y + 24 } }
}

export function projectAnnotationsForDisplay(
  payload: SanitizedAnnotationPayload,
  displayBounds: ScreenBounds,
  isPrimary: boolean
): DisplayAnnotationPayload | null {
  const localItems: SanitizedAnnotationItem[] = []
  for (const item of payload.items) {
    if (item.type === 'card' || item.type === 'text') {
      localItems.push(...projectAnchoredItem(item, displayBounds))
      continue
    }
    if (!intersectScreenBounds(itemBoundingBox(item), displayBounds)) {
      continue
    }
    if (item.type === 'circle' || item.type === 'ring') {
      localItems.push({ ...item, x: item.x - displayBounds.x, y: item.y - displayBounds.y })
    } else if (item.type === 'rect') {
      localItems.push({ ...item, x: item.x - displayBounds.x, y: item.y - displayBounds.y })
    } else if (item.type === 'cursor') {
      localItems.push({
        ...item,
        x: item.x - displayBounds.x,
        y: item.y - displayBounds.y,
        fromX: item.fromX - displayBounds.x,
        fromY: item.fromY - displayBounds.y
      })
    } else {
      localItems.push({
        ...item,
        fromX: item.fromX - displayBounds.x,
        fromY: item.fromY - displayBounds.y,
        toX: item.toX - displayBounds.x,
        toY: item.toY - displayBounds.y
      })
    }
  }

  const isLiveCursorItem = (item: SanitizedAnnotationItem) => item.type === 'cursor' && item.isLiveCursor === true
  const hasNonCursorPayloadItem = payload.items.some(item => item.type !== 'cursor')
  const captionAnchor = hasNonCursorPayloadItem
    ? localItems.find(item => item.type !== 'cursor')
    : localItems.find(item => !isLiveCursorItem(item))
  const { caption, captionPoint } = projectCaption(payload, displayBounds, captionAnchor, isPrimary)

  if (!localItems.length && !caption) {
    return null
  }
  return { items: localItems, caption, captionPoint }
}

export interface AnnotationOverlayOptions {
  platform?: NodeJS.Platform
  preloadPath: string
  getCursorTransitionMs?: () => number
  isAllowedSender?: (event: Electron.IpcMainInvokeEvent) => boolean
}

/** Minimal Skydive-style click-through, non-activating on-screen annotation overlay per display. */
export function createAnnotationOverlay({
  preloadPath, isAllowedSender, getCursorTransitionMs, platform = process.platform
}: AnnotationOverlayOptions) {
  const panels = new Map<number, { window: BrowserWindow; bounds: ScreenBounds; ready: boolean }>()
  let clearTimer: ReturnType<typeof setTimeout> | undefined
  let cursorClearTimer: ReturnType<typeof setTimeout> | undefined
  let latestPayload: SanitizedAnnotationPayload | null = null
  let latestCursor: Extract<SanitizedAnnotationItem, { type: 'cursor' }> | null = null
  let ipcRegistered = false
  let readLegacyPointer: ((point: AnnotationCursorItem) => OrbitCursorReceipt | undefined) | undefined
  let stageSink: ((sender: Electron.WebContents) => ((card: AnnotationCardItem | null) => void) | undefined) | undefined
  let activeStage: ((card: AnnotationCardItem | null) => void) | undefined

  const destroyPanels = () => {
    for (const { window } of panels.values()) {
      if (!window.isDestroyed()) {
        window.destroy()
      }
    }
    panels.clear()
  }

  const combinedPayload = (): SanitizedAnnotationPayload | null => {
    if (!latestPayload && !latestCursor) {
      return null
    }
    const baseItems = latestPayload ? latestPayload.items : []
    const liveItem = latestCursor ? { ...latestCursor, isLiveCursor: true as const } : null
    const items = liveItem ? [...baseItems, liveItem] : baseItems
    return {
      items,
      caption: latestPayload?.caption ?? '',
      captionPoint: latestPayload?.captionPoint ?? null,
      ttlMs: latestPayload?.ttlMs ?? DEFAULT_ANNOTATION_TTL_MS
    }
  }

  const refreshPanels = () => {
    const merged = combinedPayload()
    if (!merged) {
      destroyPanels()
      return
    }
    ensurePanels(screen.getPrimaryDisplay().id)
  }

  const clearStage = () => {
    activeStage?.(null)
    activeStage = undefined
  }

  const clearAnnotationsOnly = () => {
    clearStage()
    clearTimeout(clearTimer)
    clearTimer = undefined
    latestPayload = null
    refreshPanels()
  }

  const clearCursorOnly = () => {
    clearTimeout(cursorClearTimer)
    cursorClearTimer = undefined
    if (!latestCursor) {
      return
    }
    latestCursor = null
    refreshPanels()
  }

  const clear = () => {
    clearStage()
    clearTimeout(clearTimer)
    clearTimer = undefined
    clearTimeout(cursorClearTimer)
    cursorClearTimer = undefined
    latestPayload = null
    latestCursor = null
    destroyPanels()
  }

  const pushToPanel = (displayId: number, primaryId: number) => {
    const entry = panels.get(displayId)
    if (!entry || entry.window.isDestroyed() || !entry.ready) {
      return
    }
    const merged = combinedPayload()
    const projected = merged
      ? projectAnnotationsForDisplay(merged, entry.bounds, displayId === primaryId)
      : null
    entry.window.webContents.send(ANNOTATION_RENDER_EVENT, projected)
    if (projected) {
      showPassiveOverlay(entry.window, platform)
    } else {
      entry.window.hide()
    }
  }

  const ensurePanels = (primaryId: number) => {
    const displays = screen.getAllDisplays()
    const liveIds = new Set(displays.map(d => d.id))
    for (const [id, entry] of panels) {
      if (!liveIds.has(id) || entry.window.isDestroyed()) {
        if (!entry.window.isDestroyed()) {
          entry.window.destroy()
        }
        panels.delete(id)
      }
    }

    for (const display of displays) {
      const existing = panels.get(display.id)
      if (existing) {
        existing.bounds = display.bounds
        existing.window.setBounds(display.bounds)
        pushToPanel(display.id, primaryId)
        continue
      }
      const win = new BrowserWindow({
        ...overlayWindowOptions(display.bounds, platform),
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          devTools: false
        }
      })
      const entry = { window: win, bounds: display.bounds, ready: false }
      panels.set(display.id, entry)
      configureOverlayWindow(win, platform, 'screen-saver')
      win.setBounds(display.bounds)
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', event => event.preventDefault())
      win.once('closed', () => {
        if (panels.get(display.id)?.window === win) {
          panels.delete(display.id)
        }
      })
      win.webContents.once('did-finish-load', () => {
        entry.ready = true
        pushToPanel(display.id, primaryId)
      })
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(annotationPage)}`).catch(() => {
        if (!win.isDestroyed()) {
          win.destroy()
        }
      })
    }
  }

  const show = (raw: unknown, sender?: Electron.WebContents): { ok: true } | { ok: false; error: 'invalid' } => {
    const payload = sanitizeAnnotationPayload(raw, clampCursorTransitionMs(getCursorTransitionMs?.()))
    if (!payload || payload.items.some(item =>
      (item.type === 'card' || item.type === 'text') && !screen.getAllDisplays().some(display => pointInBounds(item, display.bounds))
    )) {
      return { ok: false, error: 'invalid' }
    }
    clearStage()
    const stage = payload.items.findLast(item => item.type === 'card')
    if (sender && stage?.type === 'card') {
      activeStage = stageSink?.(sender)
      activeStage?.(stage)
    }
    const items = activeStage ? payload.items.filter(item => item.type !== 'card') : payload.items
    latestPayload = items.length || payload.caption ? { ...payload, items } : null
    clearTimeout(clearTimer)
    clearTimer = setTimeout(clearAnnotationsOnly, payload.ttlMs)
    refreshPanels()
    return { ok: true }
  }

  const setCursor = (
    raw: AnnotationCursorItem | null,
    ttlMs?: number,
    appearance?: OrbitCursorReceipt
  ): { ok: true } | { ok: false; error: 'invalid' } => {
    if (raw === null) {
      clearCursorOnly()
      return { ok: true }
    }
    const now = Date.now()
    const receipt = appearance ?? (ttlMs === undefined ? readLegacyPointer?.(raw) : undefined) ?? raw
    const hold = ttlMs ?? Math.max(MIN_ANNOTATION_TTL_MS, Math.round(('visualExpiresAt' in receipt && typeof receipt.visualExpiresAt === 'number'
      ? receipt.visualExpiresAt - now
      : ORBIT_CURSOR_HOLD_MS) + ORBIT_CURSOR_FADE_MS))
    const sanitized = sanitizeAnnotationPayload(
      { items: [{ ...raw, label: raw.label || orbitCursorLabel(receipt) }], ttlMs: hold },
      clampCursorTransitionMs(getCursorTransitionMs?.())
    )
    const cursorItem = sanitized?.items[0]
    if (!sanitized || !cursorItem || cursorItem.type !== 'cursor') {
      return { ok: false, error: 'invalid' }
    }
    latestCursor = { ...cursorItem, visualExpiresAt: now + Math.max(0, sanitized.ttlMs - ORBIT_CURSOR_FADE_MS) }
    clearTimeout(cursorClearTimer)
    cursorClearTimer = setTimeout(clearCursorOnly, sanitized.ttlMs)
    refreshPanels()
    return { ok: true }
  }

  const isOverlayWebContents = (sender: Electron.WebContents): boolean => {
    for (const { window } of panels.values()) {
      if (!window.isDestroyed() && window.webContents === sender) {
        return true
      }
    }
    return false
  }

  const validateSender = (event: Electron.IpcMainInvokeEvent): boolean => {
    if (event.senderFrame !== event.sender.mainFrame || isOverlayWebContents(event.sender)) {
      return false
    }
    return isAllowedSender?.(event) === true
  }

  const registerIpc = () => {
    if (ipcRegistered) {
      return
    }
    ipcRegistered = true
    ipcMain.handle(ANNOTATION_SHOW_CHANNEL, (event, payload: unknown) => {
      if (!validateSender(event)) {
        return { ok: false, error: 'unauthorized' }
      }
      return show(payload, event.sender)
    })
    ipcMain.handle(ANNOTATION_CLEAR_CHANNEL, event => {
      if (!validateSender(event)) {
        return { ok: false, error: 'unauthorized' }
      }
      clear()
      return { ok: true }
    })
  }

  const getWindowIds = (): number[] => {
    const ids: number[] = []
    for (const { window } of panels.values()) {
      const id = extractMacWindowId(window)
      if (id !== null) {
        ids.push(id)
      }
    }
    return ids
  }

  return {
    show,
    setCursor,
    setAgentCursor(point: (OrbitCursorReceipt & { x: number; y: number }) | null) {
      if (!point) {
        return setCursor(null)
      }
      const { x, y, clicking } = point
      return setCursor({ type: 'cursor', x, y, clicking, fromX: latestCursor?.x ?? x, fromY: latestCursor?.y ?? y }, undefined, point)
    },
    bindOrbitHud({ legacyPointer, stage }: { legacyPointer: typeof readLegacyPointer; stage: typeof stageSink }) {
      readLegacyPointer = legacyPointer
      stageSink = stage
    },
    clear,
    dispose: clear,
    getWindowIds,
    registerIpc
  }
}
