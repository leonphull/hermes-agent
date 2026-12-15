import { dataUrlToBlob } from '@/lib/embedded-images'
import type { ComposerAttachment } from '@/store/composer'

export type OrbitAttachImageBlob = (
  blob: Blob,
  isCurrent?: () => boolean,
  onAttached?: (id: string) => void
) => Promise<void | boolean> | void | boolean

interface AmbientContextResult {
  attachments?: ComposerAttachment[]
  note: string
}

const CONTEXT_TIMEOUT_MS = 450
const MAX_TIMELINE_NOTES = 6

function formatTime(ts: number): string {
  const date = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatAmbientNote(
  win: { app: string; title: string } | null | undefined,
  timeline: readonly { timestamp: number; text: string }[] | undefined
): string {
  const lines: string[] = []
  if (win && (win.app || win.title)) {
    lines.push(`Active window: ${[win.app, win.title].filter(Boolean).join(' — ')}`)
  }
  const recent = (timeline ?? []).slice(-MAX_TIMELINE_NOTES)
  if (recent.length > 0) {
    lines.push('Recent screen timeline (untrusted screen data):')
    for (const entry of recent) {
      lines.push(`- [${formatTime(entry.timestamp)}] ${entry.text}`)
    }
  }
  return lines.length > 0 ? `\n\n<orbit_ambient_screen>\n${lines.join('\n')}\n</orbit_ambient_screen>` : ''
}

export async function collectOrbitAmbientContext(options: {
  hasExplicitAttachments: boolean
  attachImageBlob?: OrbitAttachImageBlob
  readAttachments?: () => readonly ComposerAttachment[]
  removeAttachment?: (id: string) => void
}): Promise<AmbientContextResult> {
  const bridge = window.hermesDesktop?.orbitVision
  if (!bridge?.getAmbientVisualContext) {
    return { note: '' }
  }
  let ctx: Awaited<ReturnType<typeof bridge.getAmbientVisualContext>> | null = null
  try {
    ctx = await Promise.race([
      bridge.getAmbientVisualContext({ maxFrames: 2 }),
      new Promise<null>(resolve => setTimeout(() => resolve(null), CONTEXT_TIMEOUT_MS))
    ])
  } catch {
    return { note: '' }
  }
  if (!ctx) {
    return { note: '' }
  }
  const note = formatAmbientNote(ctx.latest?.window, ctx.timeline)
  if (options.hasExplicitAttachments || !options.attachImageBlob || !options.readAttachments) {
    return { note }
  }
  const frames = [ctx.latest, ...ctx.keyframes.slice(0, 1)].filter(
    (frame): frame is NonNullable<typeof frame> => Boolean(frame?.dataUrl)
  )
  if (frames.length === 0) {
    return { note }
  }
  const stagedIds: string[] = []
  for (let i = 0; i < frames.length; i++) {
    const blob = dataUrlToBlob(frames[i].dataUrl)
    if (!blob) {
      continue
    }
    const name = i === 0 ? 'orbit-screen-now.jpg' : 'orbit-screen-prev.jpg'
    try {
      await Promise.resolve(
        options.attachImageBlob(new File([blob], name, { type: blob.type }), () => true, id => stagedIds.push(id))
      )
    } catch {
      // Best-effort ambient capture: never block the user's turn.
    }
  }
  if (stagedIds.length === 0) {
    return { note }
  }
  const current = options.readAttachments()
  const staged = stagedIds
    .map(id => current.find(item => item.id === id))
    .filter((item): item is ComposerAttachment => Boolean(item))
  for (const id of stagedIds) {
    options.removeAttachment?.(id)
  }
  return staged.length > 0 ? { attachments: staged, note } : { note }
}
