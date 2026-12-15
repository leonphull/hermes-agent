import { ipcRenderer } from 'electron'

import type { DisplayAnnotationPayload } from './point-and-chat-annotation-overlay'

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
      if (item.type === 'circle' || item.type === 'ring') {
        const pulse = svgEl('circle', {
          cx: item.x,
          cy: item.y,
          r: item.radius + 5,
          fill: 'none',
          stroke: item.color,
          'stroke-width': 1.5,
          'stroke-opacity': 0.45,
          class: 'ring-pulse'
        })
        const ring = svgEl('circle', {
          cx: item.x,
          cy: item.y,
          r: item.radius,
          fill: item.type === 'circle' ? `${item.color}22` : 'none',
          stroke: item.color,
          'stroke-width': 2.5
        })
        svg.appendChild(pulse)
        svg.appendChild(ring)
        if (item.label) {
          appendLabel(labels, item.label, item.x, item.y - item.radius, item.color)
        }
      } else if (item.type === 'rect') {
        const rect = svgEl('rect', {
          x: item.x,
          y: item.y,
          width: item.width,
          height: item.height,
          rx: 6,
          fill: `${item.color}18`,
          stroke: item.color,
          'stroke-width': 2
        })
        svg.appendChild(rect)
        if (item.label) {
          appendLabel(labels, item.label, item.x + item.width / 2, item.y, item.color)
        }
      } else if (item.type === 'arrow') {
        const dx = item.toX - item.fromX
        const dy = item.toY - item.fromY
        const len = Math.hypot(dx, dy)
        const headLen = Math.min(14, Math.max(8, len * 0.25))
        const angle = Math.atan2(dy, dx)
        const shaftEndX = len > headLen ? item.toX - Math.cos(angle) * (headLen * 0.7) : item.toX
        const shaftEndY = len > headLen ? item.toY - Math.sin(angle) * (headLen * 0.7) : item.toY
        const line = svgEl('line', {
          x1: item.fromX,
          y1: item.fromY,
          x2: shaftEndX,
          y2: shaftEndY,
          stroke: item.color,
          'stroke-width': 2.5,
          'stroke-linecap': 'round'
        })
        const leftX = item.toX - headLen * Math.cos(angle - Math.PI / 6)
        const leftY = item.toY - headLen * Math.sin(angle - Math.PI / 6)
        const rightX = item.toX - headLen * Math.cos(angle + Math.PI / 6)
        const rightY = item.toY - headLen * Math.sin(angle + Math.PI / 6)
        const head = svgEl('polygon', {
          points: `${item.toX},${item.toY} ${leftX},${leftY} ${rightX},${rightY}`,
          fill: item.color
        })
        svg.appendChild(line)
        svg.appendChild(head)
        if (item.label) {
          appendLabel(labels, item.label, (item.fromX + item.toX) / 2, Math.min(item.fromY, item.toY), item.color)
        }
      }
    }

    if (payload.caption) {
      caption.textContent = payload.caption
      caption.hidden = false
      if (payload.captionPoint) {
        const left = Math.max(
          12,
          Math.min(payload.captionPoint.x + 16, innerWidth - caption.offsetWidth - 12)
        )
        const top = Math.max(
          12,
          Math.min(payload.captionPoint.y + 18, innerHeight - caption.offsetHeight - 12)
        )
        caption.style.left = `${left}px`
        caption.style.top = `${top}px`
        caption.style.transform = 'none'
      } else {
        caption.style.left = '50%'
        caption.style.top = '28px'
        caption.style.transform = 'translateX(-50%)'
      }
    } else {
      caption.hidden = true
      caption.textContent = ''
    }
  })
})
