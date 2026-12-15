import { useState } from 'react'

import { Input } from '@/components/ui/input'
import { isSubmitEnter } from '@/lib/ime'

import { ListRow } from './primitives'

interface ShortcutRowProps {
  id: string
  title: string
  description?: string
  shortcut: string
  placeholder: string
  disabled: boolean
  status?: string | null
  warning?: boolean
  onSave: (shortcut: string) => void
}

export function ShortcutRow({
  id,
  title,
  description,
  shortcut,
  placeholder,
  disabled,
  status,
  warning,
  onSave
}: ShortcutRowProps) {
  // Commit on blur or Enter, never while a chord is half typed.
  const [draft, setDraft] = useState<null | string>(null)
  const commit = () => {
    const next = draft?.trim()
    setDraft(null)

    if (next !== undefined && next !== shortcut) {
      onSave(next)
    }
  }

  return (
    <ListRow
      action={
        <Input
          aria-label={title}
          disabled={disabled}
          onBlur={commit}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (isSubmitEnter(event)) {
              event.preventDefault()
              commit()
            }
          }}
          placeholder={placeholder}
          value={draft ?? shortcut}
        />
      }
      below={
        status && (
          <div
            className={
              warning
                ? 'mt-1 text-[length:var(--conversation-caption-font-size)] text-ds-warning/90'
                : 'mt-1 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)'
            }
            role="status"
          >
            {status}
          </div>
        )
      }
      description={description}
      id={id}
      title={title}
    />
  )
}
