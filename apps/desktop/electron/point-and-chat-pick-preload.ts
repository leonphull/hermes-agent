import { ipcRenderer, type Point } from 'electron'

import type { ScreenBounds } from './point-and-chat'

window.addEventListener('DOMContentLoaded', () => {
  const box = document.querySelector<HTMLElement>('#box')!
  const label = document.querySelector<HTMLElement>('#label')!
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
    ipcRenderer.send('hermes:point-and-chat:pick', 'confirm', start, point(event))
    start = null
  })
  document.addEventListener('pointercancel', () => {
    start = null
    box.hidden = true
  })
  document.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (event.isTrusted) {
      ipcRenderer.send('hermes:point-and-chat:pick', 'cancel')
    }
  })
})
