// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

const on = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { on } }))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('renders literal card text and keeps its measured box inside the display', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
  const layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  layer.id = 'layer'
  document.body.replaceChildren(layer)
  for (const id of ['cards', 'labels', 'caption']) {
    document.body.appendChild(document.createElement('div')).id = id
  }
  await import('./point-and-chat-annotation-preload')
  window.dispatchEvent(new Event('DOMContentLoaded'))
  const render = on.mock.calls.find(([channel]) => channel === 'hermes:annotations:render')![1]
  const title = '<img src=x>'
  const body = '<script>alert(1)</script>'
  render(null, { items: [{ type: 'card', title, body, x: innerWidth - 1, y: innerHeight - 1 }], caption: '' })
  const card = document.querySelector<HTMLElement>('.annotation-card')!
  expect(card.textContent).toBe(title + body)
  expect(card.querySelector('img,script')).toBeNull()
  expect(card.style.left).toBe(`${innerWidth - 480 - 12}px`)
  expect(card.style.top).toBe(`${innerHeight - 100 - 12}px`)
  const narrowWidth = innerWidth - 100
  vi.stubGlobal('innerWidth', narrowWidth)
  window.dispatchEvent(new Event('resize'))
  expect(card.style.left).toBe(`${narrowWidth - 480 - 12}px`)
  expect(document.querySelector('.annotation-card')).toBe(card)
  render(null, null)
  expect(document.querySelector('.annotation-card')).toBeNull()
})


async function annotationRenderer() {
  vi.resetModules()
  on.mockClear()
  const layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  layer.id = 'layer'
  document.body.replaceChildren(layer)
  for (const id of ['cards', 'labels', 'caption']) {
    document.body.appendChild(document.createElement('div')).id = id
  }
  await import('./point-and-chat-annotation-preload')
  window.dispatchEvent(new Event('DOMContentLoaded'))
  return on.mock.calls.find(([channel]) => channel === 'hermes:annotations:render')![1]
}

it('replaces agent-owned checklist state without creating interactive or markup content', async () => {
  const render = await annotationRenderer()
  const card = { type: 'card', x: 10, y: 20, title: 'Steps', body: 'Progress', color: '#123456' }
  render(null, { items: [{ ...card, checklist: [{ text: '<img src=x>', checked: false }] }], caption: '' })
  expect(document.querySelector('.unchecked .checklist-text')?.textContent).toBe('<img src=x>')
  expect(document.querySelector('input,button,img')).toBeNull()
  render(null, { items: [{ ...card, checklist: [{ text: 'Finished', checked: true }] }], caption: '' })
  expect(document.querySelectorAll('.annotation-card')).toHaveLength(1)
  expect(document.querySelector('.unchecked')).toBeNull()
  expect(document.querySelector('.checked .checklist-text')?.textContent).toBe('Finished')
})

it('renders styled standalone text literally and bounds its measured position', async () => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(60)
  const render = await annotationRenderer()
  render(null, { items: [{ type: 'text', x: innerWidth, y: innerHeight, text: '<b>Literal</b>',
    color: '#123456', fontSize: 32, fontWeight: 'bold' }], caption: '' })
  const text = document.querySelector<HTMLElement>('.annotation-text')!
  expect(text.textContent).toBe('<b>Literal</b>')
  expect(text.querySelector('b')).toBeNull()
  expect(text.style.fontSize).toBe('32px')
  expect(text.style.fontWeight).toBe('bold')
  expect(text.style.left).toBe(`${innerWidth - 212}px`)
  expect(text.style.top).toBe(`${innerHeight - 72}px`)
})

it.each([false, true])('uses cursor duration and respects reduced motion (%s)', async reduced => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: reduced })))
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return 1 }))
  const render = await annotationRenderer()
  render(null, { items: [{ type: 'cursor', x: 100, y: 200, fromX: 10, fromY: 20,
    transitionMs: 700, clicking: false, color: '#123456', label: '' }], caption: '' })
  const cursor = document.querySelector<HTMLElement>('.agent-cursor')!
  expect(cursor.style.transitionDuration).toBe(reduced ? '0ms' : '700ms')
  expect(cursor.style.transform).toBe(reduced ? 'translate3d(90px, 194px, 0)' : 'translate3d(0px, 14px, 0)')
  expect(frames).toHaveLength(reduced ? 0 : 1)
  frames.forEach(callback => callback(0))
  expect(cursor.style.transform).toBe('translate3d(90px, 194px, 0)')
  vi.unstubAllGlobals()
})


it('renders dashboard metrics on one literal text surface', async () => {
  const render = await annotationRenderer()
  render(null, { items: [{ type: 'card', variant: 'dashboard', title: 'Result', body: 'Ready', x: 10, y: 20,
    metrics: [{ label: '<img src=x>', value: '48', tone: 'positive' }, { label: 'Pending', value: '2' }]
  }], caption: '' })
  const grid = document.querySelector('[data-variant="dashboard"] > .annotation-metrics')!
  expect([...grid.querySelectorAll('dt')].map(element => element.textContent)).toEqual(['<img src=x>', 'Pending'])
  expect(grid.querySelector('dd[data-tone="positive"]')?.textContent).toBe('48')
  expect(grid.querySelector('img')).toBeNull()
})

it.each([false, true])('types narration only with motion enabled (%s) and survives cursor refreshes', async reduced => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: reduced })))
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return 1 }))
  const render = await annotationRenderer()
  const card = { type: 'card', variant: 'say', x: 10, y: 20, title: 'Narration', body: 'A👩‍💻B' }
  render(null, { items: [card], caption: '' })
  const initial = document.querySelector('.annotation-card')!
  expect(initial.querySelector('.annotation-card-untyped')?.textContent).toBe(reduced ? undefined : card.body)
  expect(frames).toHaveLength(reduced ? 0 : 1)
  render(null, { items: [{ ...card }, { type: 'cursor', isLiveCursor: true, x: 1, y: 2, fromX: 1, fromY: 2,
    clicking: false, transitionMs: 260, color: '#123456', label: '' }], caption: '' })
  expect(document.querySelector('.annotation-card')).toBe(initial)
  if (!reduced) {
    frames.shift()!(0)
    frames.shift()!(45)
    expect(initial.querySelector('.annotation-card-untyped')?.textContent).toBe('B')
    frames.shift()!(66)
    expect(initial.querySelector('.annotation-card-untyped')).toBeNull()
  }
  expect(initial.textContent).toBe(card.title + card.body)
})
