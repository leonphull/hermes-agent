import { ipcRenderer, type Point } from 'electron'

import type { ScreenBounds } from './point-and-chat'

interface PinnedSelection {
  bounds: ScreenBounds
  index: number
}

window.addEventListener('DOMContentLoaded', () => {
  const box = document.querySelector<HTMLElement>('#box')!
  const label = document.querySelector<HTMLElement>('#label')!
  const pinned = document.querySelector<HTMLElement>('#pinned')
  let start: Point | null = null
  const draw = ({ x, y, width, height }: ScreenBounds) => {
    box.style.left = `${x}px`
    box.style.top = `${y}px`
    box.style.width = `${width}px`
    box.style.height = `${height}px`
    box.hidden = false
  }
  ipcRenderer.on(
    'hermes:point-and-chat:hover',
    (_event, hit: { bounds: ScreenBounds; label: string; point: Point } | null) => {
      if (start) {
        return
      }
      if (!hit) {
        box.hidden = true
        label.hidden = true
        return
      }
      draw(hit.bounds)
      label.textContent = hit.label
      label.hidden = !hit.label
      label.style.left = `${Math.max(4, Math.min(hit.point.x + 14, innerWidth - label.offsetWidth - 4))}px`
      label.style.top = `${Math.max(4, Math.min(hit.point.y + 18, innerHeight - label.offsetHeight - 4))}px`
    }
  )
  ipcRenderer.on('hermes:point-and-chat:pinned', (_event, items: PinnedSelection[]) => {
    if (!pinned || !Array.isArray(items)) {
      return
    }
    pinned.replaceChildren()
    for (const item of items) {
      const el = document.createElement('div')
      el.className = 'pinned-box'
      el.style.left = `${item.bounds.x}px`
      el.style.top = `${item.bounds.y}px`
      el.style.width = `${item.bounds.width}px`
      el.style.height = `${item.bounds.height}px`
      const badge = document.createElement('span')
      badge.className = 'pinned-badge'
      badge.textContent = String(item.index)
      el.appendChild(badge)
      pinned.appendChild(el)
    }
  })
  const point = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY })
  document.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isTrusted) {
      return
    }
    start = point(event)
    label.hidden = true
    document.body.setPointerCapture(event.pointerId)
  })
  document.addEventListener('pointermove', event => {
    if (!start) {
      return
    }
    const { x, y } = point(event)
    draw({
      x: Math.min(x, start.x),
      y: Math.min(y, start.y),
      width: Math.abs(x - start.x),
      height: Math.abs(y - start.y)
    })
  })
  document.addEventListener('pointerup', event => {
    if (event.button !== 0 || !start || !event.isTrusted) {
      return
    }
    const from = start
    start = null
    box.hidden = true
    ipcRenderer.send('hermes:point-and-chat:pick', 'confirm', from, point(event), event.metaKey)
  })
  document.addEventListener('pointercancel', () => {
    start = null
    box.hidden = true
  })
  if (process.platform !== 'darwin') {
    document.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape') {
        event.preventDefault()
        ipcRenderer.send('hermes:point-and-chat:pick', 'cancel')
      }
    })
  }
  document.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (event.isTrusted) {
      ipcRenderer.send('hermes:point-and-chat:pick', 'cancel')
    }
  })
})
