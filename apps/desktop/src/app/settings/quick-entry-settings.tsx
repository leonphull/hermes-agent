import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { useI18n } from '@/i18n'
import {
  $quickEntry,
  canUseQuickEntry,
  loadQuickEntrySettings,
  QUICK_ENTRY_DEFAULT_SHORTCUT,
  saveQuickEntrySettings
} from '@/store/quick-entry'

import { ToggleRow } from './primitives'
import { SETTING_IDS, settingElementId } from './settings-manifest'
import { ShortcutRow } from './shortcut-row'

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
    </>
  )
}
