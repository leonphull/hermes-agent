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

function appendLabel(container: HTMLElement, text: string, x: number, y: number, color: string) {
  const pill = document.createElement('div')
  pill.className = 'item-label'
  pill.textContent = text
  pill.style.borderColor = color
  container.appendChild(pill)
  const left = Math.max(8, Math.min(x - pill.offsetWidth / 2, innerWidth - pill.offsetWidth - 8))
  const top = Math.max(8, Math.min(y - pill.offsetHeight - 10, innerHeight - pill.offsetHeight - 8))
  pill.style.left = `${left}px`
  pill.style.top = `${top}px`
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
  wrap.className = item.clicking ? 'agent-cursor clicking' : 'agent-cursor'
  wrap.style.transitionDuration = `${item.transitionMs}ms`
  wrap.style.transform = `translate3d(${item.fromX - 6}px, ${item.fromY - 4}px, 0)`
  const ptr = svgEl('svg', { viewBox: '0 0 36 36', width: 38, height: 38, fill: 'none' })
  ptr.appendChild(
    svgEl('path', {
      d: 'M7 4L28 17.5L18.2 19.6L14.3 29.5L7 4Z',
      fill: '#0d0f15',
      stroke: item.color,
      'stroke-width': 2.5,
      'stroke-linejoin': 'round'
    })
  )
  ptr.appendChild(svgEl('circle', { cx: 7, cy: 4, r: 3, fill: item.color }))
  wrap.appendChild(ptr)
  labels.appendChild(wrap)
  if (item.fromX !== item.x || item.fromY !== item.y) {
    const move = () => {
      wrap.style.transform = `translate3d(${item.x - 6}px, ${item.y - 4}px, 0)`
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
    appendLabel(labels, item.label, item.x + 14, item.y - 6, item.color)
  }
}

function renderAnnotationItem(svg: SVGSVGElement, labels: HTMLElement, item: SanitizedAnnotationItem) {
  if (item.type === 'card') {
    const card = document.createElement('div')
    card.className = 'item-label annotation-card'
    card.style.borderColor = item.color
    const heading = document.createElement('strong')
    const body = document.createElement('div')
    heading.textContent = item.title
    body.textContent = item.body
    card.append(heading, body)
    if (item.checklist?.length) {
      const checklist = document.createElement('ul')
      checklist.className = 'annotation-checklist'
      for (const entry of item.checklist) {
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
      card.appendChild(checklist)
    }
    labels.appendChild(card)
    card.style.left = `${Math.max(12, Math.min(item.x + 16, innerWidth - card.offsetWidth - 12))}px`
    card.style.top = `${Math.max(12, Math.min(item.y + 16, innerHeight - card.offsetHeight - 12))}px`
    return
  }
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
  const labels = document.querySelector<HTMLElement>('#labels')
  const caption = document.querySelector<HTMLElement>('#caption')
  if (!svg || !labels || !caption) {
    return
  }

  ipcRenderer.on('hermes:annotations:render', (_event, payload: DisplayAnnotationPayload | null) => {
    svg.replaceChildren()
    labels.replaceChildren()
    if (!payload) {
      caption.hidden = true
      caption.textContent = ''
      return
    }
    for (const item of payload.items) {
      renderAnnotationItem(svg, labels, item)
    }
    renderCaption(caption, payload)
  })
})
