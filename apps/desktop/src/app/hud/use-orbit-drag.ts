import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from 'react'

interface Grab {
  id: number
  x: number
  y: number
  moved: boolean
}

export function useOrbitDrag() {
  const hud = window.hermesDesktop?.hud
  const clientMoves = Boolean(hud?.beginMove) && hud?.windowing?.clientPlacement !== false
  const grab = useRef<Grab | null>(null)
  const suppressClick = useRef(false)
  const [dragging, setDragging] = useState(false)
  useEffect(() => () => {
    if (grab.current) {
      hud?.endMove?.()
    }
  }, [hud])

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    suppressClick.current = false
    if (!clientMoves || event.button !== 0 || grab.current) {
      return
    }
    grab.current = { id: event.pointerId, x: event.screenX, y: event.screenY, moved: false }
    event.currentTarget.setPointerCapture?.(event.pointerId)
    hud?.beginMove('orbit')
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const press = grab.current
    if (!press || press.id !== event.pointerId) {
      return
    }
    if (!press.moved) {
      if (Math.hypot(event.screenX - press.x, event.screenY - press.y) < 5) {
        return
      }
      press.moved = true
      setDragging(true)
    }
    hud?.moveBy?.()
  }
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const press = grab.current
    if (!press || press.id !== event.pointerId) {
      return
    }
    suppressClick.current = press.moved
    grab.current = null
    hud?.endMove?.()
    setDragging(false)
  }
  const onClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (suppressClick.current && event.detail !== 0) {
      event.preventDefault()
      event.stopPropagation()
    }
    suppressClick.current = false
  }
  return { dragging, onClickCapture, onPointerDown, onPointerMove, onPointerUp }
}
