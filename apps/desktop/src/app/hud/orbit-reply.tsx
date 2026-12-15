import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { useEffect, useState } from 'react'

import type { ChatMessage } from '@/lib/chat-messages'
import { $messages } from '@/store/session'

import type { AnnotationCardItem } from '../../../electron/point-and-chat-annotation-overlay'

import type { HudDisplayCard } from './fast-voice-pipeline'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })

/** Work logs are distinct parts; never serialize them into the reply preview. */
export function orbitReplyText(messages: readonly ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.hidden) {
      continue
    }
    if (message.role === 'user') {
      return ''
    }
    if (message.role !== 'assistant') {
      continue
    }
    const prose = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ')
      .replace(/```[\s\S]*?(?:```|$)/g, '')
      .replace(/\s+/g, ' ').trim()
    if (!prose) {
      continue
    }
    const iterator = sentences.segment(prose)[Symbol.iterator]()
    const preview = (iterator.next().value?.segment ?? '') + (iterator.next().value?.segment ?? '')
    return preview.length > 300 ? `${preview.slice(0, 299).trimEnd()}…` : preview.trim()
  }
  return ''
}

export const $orbitReply = computed($messages, orbitReplyText)

export function OrbitReply({ enabled, stage }: { enabled: boolean; stage?: HudDisplayCard | null }) {
  return enabled ? <OrbitReplyCard stage={stage} /> : null
}

function OrbitReplyCard({ stage }: { stage?: HudDisplayCard | null }) {
  const reply = useStore($orbitReply)
  const [annotation, setAnnotation] = useState<AnnotationCardItem | null>(null)
  useEffect(() => window.hermesDesktop?.hud?.onStageCard?.(setAnnotation), [])
  const card = annotation ?? stage
  if (!reply && !card) {
    return null
  }
  return (
    <div data-orbit-reply>
      <div data-orbit-reply-body>
          {reply && <p>{reply}</p>}
          {card && <div data-orbit-stage><strong>{card.title}</strong><p>{card.body}</p></div>}
          {annotation?.checklist?.length ? (
            <ul>{annotation.checklist.map((item, index) => <li key={index}>{item.checked ? '☑' : '☐'} {item.text}</li>)}</ul>
          ) : null}
          {annotation?.metrics?.length ? (
            <dl>{annotation.metrics.map((item, index) => <div key={index}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>
          ) : null}
          {annotation?.bars?.map((item, index) => (
            <div key={index}>{item.label} <meter aria-label={item.label} max={item.max} value={item.value} /> {item.display}</div>
          ))}
      </div>
    </div>
  )
}
