import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectOrbitAmbientContext } from './orbit-ambient-context'

const TINY_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='

describe('collectOrbitAmbientContext', () => {
  afterEach(() => {
    delete (window as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('attaches latest RAM frame and Stage 2 timeline notes when no explicit attachments exist', async () => {
    const store: Array<{ id: string; kind: 'image'; label: string }> = []
    const removed: string[] = []
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      orbitVision: {
        getAmbientVisualContext: vi.fn().mockResolvedValue({
          latest: { timestamp: 1_700_000_000_000, dataUrl: TINY_JPEG, window: { app: 'Safari', title: 'Phullcutz' } },
          keyframes: [],
          timeline: [{ timestamp: 1_700_000_000_000, text: 'Shopify Admin: JRL Onyx 189 EUR' }]
        })
      }
    }

    const res = await collectOrbitAmbientContext({
      hasExplicitAttachments: false,
      attachImageBlob: (_blob, _cur, onAttached) => {
        store.push({ id: 'img-1', kind: 'image', label: 'orbit-screen-now.jpg' })
        onAttached?.('img-1')
      },
      readAttachments: () => store,
      removeAttachment: id => { removed.push(id) }
    })

    expect(res.note).toContain('Active window: Safari — Phullcutz')
    expect(res.note).toContain('Shopify Admin: JRL Onyx 189 EUR')
    expect(res.attachments).toHaveLength(1)
    expect(res.attachments?.[0]?.id).toBe('img-1')
    expect(removed).toEqual(['img-1'])
  })

  it('keeps timeline note but skips ambient frames when explicit attachments are already present', async () => {
    const attach = vi.fn()
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = {
      orbitVision: {
        getAmbientVisualContext: vi.fn().mockResolvedValue({
          latest: { timestamp: 1_700_000_000_000, dataUrl: TINY_JPEG, window: { app: 'Figma', title: 'Mockup' } },
          keyframes: [],
          timeline: []
        })
      }
    }

    const res = await collectOrbitAmbientContext({
      hasExplicitAttachments: true,
      attachImageBlob: attach,
      readAttachments: () => []
    })

    expect(res.note).toContain('Active window: Figma — Mockup')
    expect(res.attachments).toBeUndefined()
    expect(attach).not.toHaveBeenCalled()
  })
})
