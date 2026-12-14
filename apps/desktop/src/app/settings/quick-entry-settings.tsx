import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'
import { isSubmitEnter } from '@/lib/ime'
import {
  $quickEntry,
  canUseQuickEntry,
  loadQuickEntrySettings,
  QUICK_ENTRY_DEFAULT_SHORTCUT,
  saveQuickEntrySettings
} from '@/store/quick-entry'

import type { PointAndChatStatus } from '../../../electron/point-and-chat'

import { ListRow, ToggleRow } from './primitives'
import { SETTING_IDS, settingElementId } from './settings-manifest'

interface ShortcutRowProps {
  id: string
  title: string
  description: string
  shortcut: string
  placeholder: string
  disabled: boolean
  status?: string | null
  warning?: boolean
  onSave: (shortcut: string) => void
}

function ShortcutRow({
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

export function QuickEntrySettings() {
  const { t } = useI18n()
  const q = t.settings.quickEntry
  const state = useStore($quickEntry)

  useEffect(() => {
    void loadQuickEntrySettings()
  }, [])

  if (!canUseQuickEntry()) {
    return null
  }

  const status =
    state.error === 'taken'
      ? q.takenBy
      : state.error === 'invalid'
        ? q.invalidShortcut
        : state.enabled && state.registered
          ? q.active
          : null

  return (
    <>
      <ToggleRow
        checked={state.enabled}
        description={q.enabledDesc}
        id={settingElementId(SETTING_IDS.advanced.quickEntry)}
        label={q.enabledTitle}
        onChange={enabled => void saveQuickEntrySettings({ enabled })}
      />
      <ShortcutRow
        description={q.shortcutDesc}
        disabled={!state.enabled}
        id={settingElementId(SETTING_IDS.advanced.quickEntryShortcut)}
        onSave={shortcut => {
          if (shortcut) {
            void saveQuickEntrySettings({ shortcut })
          }
        }}
        placeholder={QUICK_ENTRY_DEFAULT_SHORTCUT}
        shortcut={state.shortcut}
        status={status}
        title={q.shortcutTitle}
        warning={Boolean(state.error)}
      />
      {window.hermesDesktop?.pointAndChat && <PointAndChatSettings api={window.hermesDesktop.pointAndChat} />}
    </>
  )
}

function PointAndChatSettings({ api }: { api: NonNullable<Window['hermesDesktop']['pointAndChat']> }) {
  const { t } = useI18n()
  const q = t.settings.pointAndChat
  const [state, setState] = useState<PointAndChatStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const [reload, setReload] = useState(0)
  const [permissionOpenFailed, setPermissionOpenFailed] = useState(false)
  const [openingPermission, setOpeningPermission] = useState(false)

  useEffect(() => {
    let cancelled = false
    setFailed(false)
    void api.getSettings().then(
      result => {
        if (!cancelled) {
          setState(result)
        }
      },
      () => {
        if (!cancelled) {
          setFailed(true)
        }
      }
    )

    return () => {
      cancelled = true
    }
  }, [api, reload])

  const save = async (patch: { enabled?: boolean; shortcut?: string }) => {
    if (!state || pending) {
      return
    }

    const previous = state
    if (patch.enabled !== undefined) {
      setState({ ...state, enabled: patch.enabled })
    }
    setPending(true)
    setFailed(false)
    try {
      setState(await api.setSettings(patch))
    } catch {
      setState(previous)
      setFailed(true)
    } finally {
      setPending(false)
    }
  }

  const openAccessibilitySettings = async () => {
    setPermissionOpenFailed(false)
    setOpeningPermission(true)
    try {
      await api.openAccessibilitySettings()
    } catch {
      setPermissionOpenFailed(true)
    } finally {
      setOpeningPermission(false)
    }
  }

  const status = failed
    ? q.settingsFailed
    : state?.error === 'taken'
      ? q.shortcutTaken
      : state?.error === 'invalid'
        ? t.settings.quickEntry.invalidShortcut
        : state?.enabled && state.registered
          ? t.settings.quickEntry.active
          : null

  return (
    <>
      <ToggleRow
        checked={state?.enabled ?? true}
        description={q.description}
        disabled={!state || pending}
        id={settingElementId(SETTING_IDS.advanced.pointAndChat)}
        label={q.title}
        onChange={enabled => void save({ enabled })}
      />
      <ShortcutRow
        description={t.settings.quickEntry.shortcutDesc}
        disabled={!state?.enabled || pending}
        id={settingElementId(SETTING_IDS.advanced.pointAndChatShortcut)}
        onSave={shortcut => void save({ shortcut })}
        placeholder="Option+Space"
        shortcut={state?.shortcut ?? ''}
        status={status}
        title={q.shortcutTitle}
        warning={failed || Boolean(state?.error)}
      />
      <ListRow
        action={
          failed && !state ? (
            <Button onClick={() => setReload(count => count + 1)} size="sm" variant="secondary">
              {q.retry}
            </Button>
          ) : (
            <Button
              loading={openingPermission}
              onClick={() => void openAccessibilitySettings()}
              size="sm"
              variant="secondary"
            >
              {q.openAccessibilitySettings}
            </Button>
          )
        }
        below={
          permissionOpenFailed && (
            <div className="text-xs text-ds-warning/90" role="status">
              {q.permissionOpenFailed}
            </div>
          )
        }
        title={q.permissionTitle}
      />
    </>
  )
}
