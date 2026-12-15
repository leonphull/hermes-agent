import { ipcRenderer } from 'electron'

import type { DisplayAnnotationPayload, SanitizedAnnotationItem } from './point-and-chat-annotation-overlay'

const SVG_NS = 'http://www.w3.org/2000/svg'

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value))
  }
  return el
}

function appendLabel(container: HTMLElement, text: string, x: number, y: number, color: string, actionPill = false) {
  const pill = document.createElement('div')
  pill.className = actionPill ? 'item-label agent-cursor-pill' : 'item-label'
  pill.textContent = text
  pill.style.borderColor = color
  container.appendChild(pill)
  const left = Math.max(8, Math.min(actionPill ? x : x - pill.offsetWidth / 2, innerWidth - pill.offsetWidth - 8))
  const top = Math.max(8, Math.min(actionPill ? y : y - pill.offsetHeight - 10, innerHeight - pill.offsetHeight - 8))
  pill.style.left = `${left}px`
  pill.style.top = `${top}px`
  return pill
}

function renderCursorItem(
  svg: SVGSVGElement,
  labels: HTMLElement,
  item: Extract<SanitizedAnnotationItem, { type: 'cursor' }>
) {
  if (item.clicking) {
    svg.appendChild(
      svgEl('circle', {
        cx: item.x,
        cy: item.y,
        r: 18,
        fill: `${item.color}30`,
        stroke: item.color,
        'stroke-width': 2.5,
        class: 'cursor-ripple'
      })
    )
  }
  const wrap = document.createElement('div')
  wrap.className = ['agent-cursor', item.clicking && 'clicking', item.visualExpiresAt && 'live'].filter(Boolean).join(' ')
  const fadeDelay = Math.max(0, (item.visualExpiresAt ?? Date.now()) - Date.now())
  wrap.style.animationDelay = `${fadeDelay}ms`
  wrap.style.transitionDuration = `${item.transitionMs}ms`
  wrap.style.transform = `translate3d(${item.fromX - 10}px, ${item.fromY - 6}px, 0)`
  const ptr = svgEl('svg', { viewBox: '0 0 36 36', width: 52, height: 52, fill: 'none' })
  ptr.appendChild(
    svgEl('path', {
      d: 'M7 4L28 17.5L18.2 19.6L14.3 29.5L7 4Z',
      fill: item.isLiveCursor ? item.color : '#0d0f15',
      stroke: item.isLiveCursor ? '#101218' : item.color,
      'stroke-width': 3,
      'stroke-linejoin': 'round'
    })
  )
  ptr.appendChild(svgEl('circle', { cx: 7, cy: 4, r: 3, fill: item.color }))
  wrap.appendChild(ptr)
  labels.appendChild(wrap)
  if (item.fromX !== item.x || item.fromY !== item.y) {
    const move = () => {
      wrap.style.transform = `translate3d(${item.x - 10}px, ${item.y - 6}px, 0)`
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      wrap.style.transitionDuration = '0ms'
      move()
    } else {
      // Establish the starting transform before requesting the destination frame.
      void wrap.offsetWidth
      requestAnimationFrame(move)
    }
  }
  if (item.label) {
    const label = appendLabel(labels, item.label, item.x + 28, item.y + 21, item.color, item.isLiveCursor)
    label.style.animationDelay = `${fadeDelay}ms`
  }
}

type StageCard = Extract<SanitizedAnnotationItem, { type: 'card' }>

function typeOn(body: HTMLElement, text: string) {
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  if (motion.matches) {
    return
  }
  const ends = [...new Intl.Segmenter().segment(text)].map(({ index, segment }) => index + segment.length)
  const shown = document.createTextNode('')
  const rest = document.createElement('span')
  rest.className = 'annotation-card-untyped'
  rest.textContent = text
  body.replaceChildren(shown, rest)
  let started: number | undefined
  const duration = Math.min(1200, ends.length * 22)
  const reveal = (now: number) => {
    if (!body.isConnected) {
      return
    }
    started ??= now
    const elapsed = now - started
    if (motion.matches || elapsed >= duration) {
      body.textContent = text
      return
    }
    const end = ends[Math.floor(elapsed / duration * ends.length) - 1] ?? 0
    shown.data = text.slice(0, end)
    rest.textContent = text.slice(end)
    requestAnimationFrame(reveal)
  }
  requestAnimationFrame(reveal)
}

function renderChecklist(items: NonNullable<StageCard['checklist']>) {
  const checklist = document.createElement('ul')
  checklist.className = 'annotation-checklist'
  for (const entry of items) {
    const row = document.createElement('li')
    row.className = entry.checked ? 'checked' : 'unchecked'
    const mark = document.createElement('span')
    mark.textContent = entry.checked ? '☑' : '☐'
    const text = document.createElement('span')
    text.className = 'checklist-text'
    text.textContent = entry.text
    row.append(mark, text)
    checklist.appendChild(row)
  }
  return checklist
}

function renderMetrics(items: NonNullable<StageCard['metrics']>) {
  const grid = document.createElement('dl')
  grid.className = 'annotation-metrics'
  for (const metric of items) {
    const cell = document.createElement('div')
    const label = document.createElement('dt')
    const value = document.createElement('dd')
    label.textContent = metric.label
    value.textContent = metric.value
    if (metric.tone) {
      value.dataset.tone = metric.tone
    }
    cell.append(label, value)
    grid.appendChild(cell)
  }
  return grid
}

function renderBars(items: NonNullable<StageCard['bars']>) {
  const list = document.createElement('div')
  list.className = 'annotation-bars'
  for (const bar of items) {
    const row = document.createElement('div')
    row.className = 'annotation-bar-row'
    const meta = document.createElement('div')
    meta.className = 'annotation-bar-meta'
    const label = document.createElement('span')
    label.className = 'annotation-bar-label'
    label.textContent = bar.label
    const val = document.createElement('span')
    val.className = 'annotation-bar-val'
    val.textContent = bar.display ?? `${bar.value}/${bar.max}`
    meta.append(label, val)
    const track = document.createElement('div')
    track.className = 'annotation-bar-track'
    const fill = document.createElement('div')
    fill.className = 'annotation-bar-fill'
    fill.style.width = `${Math.max(0, Math.min(100, (bar.value / bar.max) * 100))}%`
    if (bar.tone) {
      fill.dataset.tone = bar.tone
    }
    track.appendChild(fill)
    row.append(meta, track)
    list.appendChild(row)
  }
  return list
}

function placeCard(card: HTMLElement, { x, y }: StageCard) {
  card.style.left = `${Math.max(12, Math.min(x + 16, innerWidth - card.offsetWidth - 12))}px`
  card.style.top = `${Math.max(12, Math.min(y + 16, innerHeight - card.offsetHeight - 12))}px`
}

function renderCard(cards: HTMLElement, item: StageCard) {
  const card = document.createElement('div')
  card.className = 'annotation-card'
  card.style.borderColor = item.color
  if (item.variant) {
    card.dataset.variant = item.variant
  }
  const heading = document.createElement('strong')
  const body = document.createElement('div')
  heading.textContent = item.title
  body.textContent = item.body
  card.append(heading, body)
  if (item.checklist?.length) {
    card.appendChild(renderChecklist(item.checklist))
  }
  if (item.bars?.length) {
    card.appendChild(renderBars(item.bars))
  }
  if (item.metrics?.length) {
    card.appendChild(renderMetrics(item.metrics))
  }
  cards.appendChild(card)
  placeCard(card, item)
  if (item.variant === 'say') {
    typeOn(body, item.body)
  }
}

function renderAnnotationItem(svg: SVGSVGElement, labels: HTMLElement, item: Exclude<SanitizedAnnotationItem, StageCard>) {
  if (item.type === 'text') {
    const text = document.createElement('div')
    text.className = 'annotation-text'
    text.textContent = item.text
    text.style.color = item.color
    text.style.fontSize = `${item.fontSize}px`
    text.style.fontWeight = item.fontWeight
    labels.appendChild(text)
    text.style.left = `${Math.max(12, Math.min(item.x, innerWidth - text.offsetWidth - 12))}px`
    text.style.top = `${Math.max(12, Math.min(item.y, innerHeight - text.offsetHeight - 12))}px`
    return
  }
  if (item.type === 'circle' || item.type === 'ring') {
    svg.appendChild(
      svgEl('circle', {
        cx: item.x,
        cy: item.y,
        r: item.radius + 5,
        fill: 'none',
        stroke: item.color,
        'stroke-width': 1.5,
        'stroke-opacity': 0.45,
        class: 'ring-pulse'
      })
    )
    svg.appendChild(
      svgEl('circle', {
        cx: item.x,
        cy: item.y,
        r: item.radius,
        fill: item.type === 'circle' ? `${item.color}22` : 'none',
        stroke: item.color,
        'stroke-width': 2.5
      })
    )
    if (item.label) {
      appendLabel(labels, item.label, item.x, item.y - item.radius, item.color)
    }
    return
  }

  if (item.type === 'rect') {
    svg.appendChild(
      svgEl('rect', {
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        rx: 6,
        fill: `${item.color}18`,
        stroke: item.color,
        'stroke-width': 2
      })
    )
    if (item.label) {
      appendLabel(labels, item.label, item.x + item.width / 2, item.y, item.color)
    }
    return
  }

  if (item.type === 'cursor') {
    renderCursorItem(svg, labels, item)
    return
  }

  const dx = item.toX - item.fromX
  const dy = item.toY - item.fromY
  const len = Math.hypot(dx, dy)
  const headLen = Math.min(14, Math.max(8, len * 0.25))
  const angle = Math.atan2(dy, dx)
  const shaftEndX = len > headLen ? item.toX - Math.cos(angle) * (headLen * 0.7) : item.toX
  const shaftEndY = len > headLen ? item.toY - Math.sin(angle) * (headLen * 0.7) : item.toY
  svg.appendChild(
    svgEl('line', {
      x1: item.fromX,
      y1: item.fromY,
      x2: shaftEndX,
      y2: shaftEndY,
      stroke: item.color,
      'stroke-width': 2.5,
      'stroke-linecap': 'round'
    })
  )
  const leftX = item.toX - headLen * Math.cos(angle - Math.PI / 6)
  const leftY = item.toY - headLen * Math.sin(angle - Math.PI / 6)
  const rightX = item.toX - headLen * Math.cos(angle + Math.PI / 6)
  const rightY = item.toY - headLen * Math.sin(angle + Math.PI / 6)
  svg.appendChild(
    svgEl('polygon', {
      points: `${item.toX},${item.toY} ${leftX},${leftY} ${rightX},${rightY}`,
      fill: item.color
    })
  )
  if (item.label) {
    appendLabel(labels, item.label, (item.fromX + item.toX) / 2, Math.min(item.fromY, item.toY), item.color)
  }
}

function renderCaption(caption: HTMLElement, payload: DisplayAnnotationPayload) {
  if (!payload.caption) {
    caption.hidden = true
    caption.textContent = ''
    return
  }
  caption.textContent = payload.caption
  caption.hidden = false
  if (payload.captionPoint) {
    const left = Math.max(12, Math.min(payload.captionPoint.x + 16, innerWidth - caption.offsetWidth - 12))
    const top = Math.max(12, Math.min(payload.captionPoint.y + 18, innerHeight - caption.offsetHeight - 12))
    caption.style.left = `${left}px`
    caption.style.top = `${top}px`
    caption.style.transform = 'none'
  } else {
    caption.style.left = '50%'
    caption.style.top = '28px'
    caption.style.transform = 'translateX(-50%)'
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const svg = document.querySelector<SVGSVGElement>('#layer')
  const cards = document.querySelector<HTMLElement>('#cards')
  const labels = document.querySelector<HTMLElement>('#labels')
  const caption = document.querySelector<HTMLElement>('#caption')
  if (!svg || !cards || !labels || !caption) {
    return
  }
  let cardKey: string | undefined
  let placed: StageCard[] = []
  window.addEventListener('resize', () => {
    placed.forEach((item, index) => placeCard(cards.children[index] as HTMLElement, item))
  })

  ipcRenderer.on('hermes:annotations:render', (_event, payload: DisplayAnnotationPayload | null) => {
    svg.replaceChildren()
    labels.replaceChildren()
    const stage = payload?.items.filter(item => item.type === 'card') ?? []
    const key = JSON.stringify(stage)
    // Cursor-only refreshes must not restart a stage card's type-on animation.
    if (key !== cardKey) {
      cardKey = key
      placed = stage
      cards.replaceChildren()
      stage.forEach(item => renderCard(cards, item))
    }
    if (!payload) {
      caption.hidden = true
      caption.textContent = ''
      return
    }
    for (const item of payload.items) {
      if (item.type !== 'card') {
        renderAnnotationItem(svg, labels, item)
      }
    }
    renderCaption(caption, payload)
  })
})
