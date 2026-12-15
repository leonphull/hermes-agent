// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { useOrbitDrag } from './use-orbit-drag'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Handle({ toggle }: { toggle: () => void }) {
  const { onClickCapture, onPointerDown, onPointerMove, onPointerUp } = useOrbitDrag()
  return (
    <button onClick={toggle} onClickCapture={onClickCapture} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} type="button">
      Orbit
    </button>
  )
}

it.each([[2, 4, false], [3, 4, true], [6, 0, true]])('moves by (%d, %d) only past the drag threshold', (dx, dy, dragged) => {
  const hud = { beginMove: vi.fn(), endMove: vi.fn(), moveBy: vi.fn(), windowing: { clientPlacement: true } }
  vi.stubGlobal('hermesDesktop', { hud })
  const toggle = vi.fn()
  render(<Handle toggle={toggle} />)
  const handle = screen.getByRole('button')
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, screenX: 100, screenY: 100 })
  fireEvent.pointerMove(handle, { pointerId: 1, screenX: 100 + dx, screenY: 100 + dy })
  fireEvent.pointerUp(handle, { pointerId: 1 })
  fireEvent.click(handle, { detail: 1 })
  expect(hud.beginMove).toHaveBeenCalledExactlyOnceWith('orbit')
  expect(hud.moveBy).toHaveBeenCalledTimes(dragged ? 1 : 0)
  expect(hud.endMove).toHaveBeenCalledOnce()
  expect(toggle).toHaveBeenCalledTimes(dragged ? 0 : 1)
})
