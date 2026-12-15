import { expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'

import { orbitReplyText } from './orbit-reply'

const text = (id: string, value: string, role: ChatMessage['role'] = 'assistant'): ChatMessage => ({
  id, role, parts: [{ type: 'text', text: value }]
})

it('shows only the current answer and omits the third sentence and tool logs', () => {
  const tool: ChatMessage = { id: 'tool', role: 'assistant', parts: [{ type: 'tool-call', toolName: 'computer_use', toolCallId: 'call', args: {} }] }
  expect(orbitReplyText([text('prior', 'Old answer.'), text('user', 'New question', 'user'), tool])).toBe('')
  expect(orbitReplyText([text('prior', 'Old answer.'), text('user', 'New question', 'user'), tool, text('answer', 'First sentence. Second sentence. Third sentence.')])).toBe('First sentence. Second sentence.')
})
