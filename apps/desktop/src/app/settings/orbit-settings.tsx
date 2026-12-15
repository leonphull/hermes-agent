import { useStore } from '@nanostores/react'
import { type ReactNode, useEffect, useRef, useState } from 'react'

import {
  $orbitMicSensitivity,
  $orbitReplyMode,
  $orbitSpeedMode,
  ORBIT_MIC_SENSITIVITIES,
  ORBIT_REPLY_MODES,
  ORBIT_SPEED_MODES
} from '@/app/hud/orbit-prefs'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import { type IconComponent, Keyboard, Mic, Monitor } from '@/lib/icons'
import { usePortalShell } from '@/store/shell-variant'

import type {
  CursorSpeed,
  OrbitPermissions,
  PointAndChatSettings,
  PointAndChatStatus
} from '../../../electron/point-and-chat'

import { ListRow, Pill, SettingsContent, SettingsSection, ToggleRow } from './primitives'
import { SettingsCard, SettingsGroup, SettingsOverview } from './settings-card'
import { SETTING_IDS, settingElementId } from './settings-manifest'
import { ShortcutRow } from './shortcut-row'
import { useSettingDeepLink } from './use-setting-deep-link'

const ids = SETTING_IDS.orbit
const cursorSpeeds = ['deliberate', 'balanced', 'fast'] as const satisfies readonly CursorSpeed[]
const permissions = ['screen', 'accessibility', 'microphone'] as const
const replyModes = ['auto', ...ORBIT_REPLY_MODES] as const

type OrbitBridge = NonNullable<Window['hermesDesktop']['pointAndChat']>

function OrbitGroup({ children, icon, title }: { children: ReactNode; icon: IconComponent; title: string }) {
  const portal = usePortalShell()
  return portal ? (
    <SettingsGroup title={title}>
      <SettingsCard>{children}</SettingsCard>
    </SettingsGroup>
  ) : (
    <SettingsSection icon={icon} title={title}>
      {children}
    </SettingsSection>
  )
}

function OrbitSelect<Value extends string>({
  choices,
  id,
  label,
  labels,
  onChange,
  value,
  disabled
}: {
  choices: readonly Value[]
  id: string
  label: string
  labels: Record<Value, string>
  onChange: (choice: Value) => void
  value: Value | ''
  disabled?: boolean
}) {
  return (
    <ListRow
      action={
        <Select
          disabled={disabled}
          onValueChange={choice => {
            const next = choices.find(candidate => candidate === choice)
            if (next !== undefined) {
              onChange(next)
            }
          }}
          value={value}
        >
          <SelectTrigger aria-label={label} size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {choices.map(choice => (
              <SelectItem key={choice} value={choice}>
                {labels[choice]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
      id={settingElementId(id)}
      title={label}
    />
  )
}

function DevicePermissions({ api, isMac }: { api: OrbitBridge; isMac: boolean }) {
  const { t } = useI18n()
  const copy = t.settings.orbit
  const pointAndChat = t.settings.pointAndChat
  const [values, setValues] = useState<OrbitPermissions | null>(null)
  const [opening, setOpening] = useState(false)
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    let generation = 0
    const refresh = async () => {
      const attempt = ++generation
      const result = await api.getPermissions().catch(() => null)
      if (attempt === generation) {
        setValues(result)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      window.removeEventListener('focus', refresh)
    }
  }, [api])

  const openAccessibilitySettings = async () => {
    setOpening(true)
    setOpenFailed(false)
    try {
      await api.openAccessibilitySettings()
    } catch {
      setOpenFailed(true)
    } finally {
      setOpening(false)
    }
  }

  return (
    <OrbitGroup icon={Monitor} title={isMac ? copy.thisMac : copy.thisDevice}>
      {permissions.map(key => {
        const status = values?.[key] ?? 'unknown'
        const accessibility = key === 'accessibility'
        return (
          <ListRow
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={status === 'granted' ? 'success' : status === 'denied' || status === 'restricted' ? 'warn' : 'muted'}>{copy.permissionStatus[status]}</Pill>
                {isMac && accessibility && status !== 'granted' && (
                  <Button
                    loading={opening}
                    onClick={() => void openAccessibilitySettings()}
                    size="sm"
                    variant="secondary"
                  >
                    {pointAndChat.openAccessibilitySettings}
                  </Button>
                )}
              </div>
            }
            below={accessibility && openFailed && <div role="alert">{pointAndChat.permissionOpenFailed}</div>}
            id={settingElementId(ids[key])}
            key={key}
            title={copy[key]}
          />
        )
      })}
    </OrbitGroup>
  )
}

function NativeOrbitSettings({ api, isMac }: { api: OrbitBridge; isMac: boolean }) {
  const { t } = useI18n()
  useSettingDeepLink('orbit')
  const copy = t.settings.orbit
  const pointAndChat = t.settings.pointAndChat
  const speed = useStore($orbitSpeedMode)
  const reply = useStore($orbitReplyMode)
  const sensitivity = useStore($orbitMicSensitivity)
  const [state, setState] = useState<PointAndChatStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const [reload, setReload] = useState(0)
  const saving = useRef(false)
  const readGeneration = useRef(0)

  useEffect(() => {
    let mounted = true
    const refresh = async () => {
      if (saving.current) {
        return
      }
      const attempt = ++readGeneration.current
      try {
        const next = await api.getSettings()
        if (mounted && attempt === readGeneration.current) {
          setState(next)
          setFailed(false)
        }
      } catch {
        if (mounted && attempt === readGeneration.current) {
          setFailed(true)
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      mounted = false
      window.removeEventListener('focus', refresh)
    }
  }, [api, reload])

  const save = async (patch: Partial<PointAndChatSettings>) => {
    if (!state || saving.current) {
      return
    }
    readGeneration.current++
    saving.current = true
    setPending(true)
    setFailed(false)
    setState({ ...state, ...patch })
    try {
      setState(await api.setSettings(patch))
    } catch {
      setState(state)
      setFailed(true)
    } finally {
      saving.current = false
      setPending(false)
    }
  }

  const error = failed
    ? pointAndChat.settingsFailed
    : state?.error === 'taken'
      ? pointAndChat.shortcutTaken
      : state?.error === 'invalid'
        ? t.settings.quickEntry.invalidShortcut
        : null
  const cursorLabels = {
    deliberate: pointAndChat.cursorSpeedDeliberate,
    balanced: pointAndChat.cursorSpeedBalanced,
    fast: pointAndChat.cursorSpeedFast
  }

  return (
    <SettingsContent>
      <SettingsOverview>
      <OrbitGroup icon={Keyboard} title={copy.shortcuts}>
        <ToggleRow
          checked={state?.enabled ?? false}
          disabled={!state || pending}
          id={settingElementId(ids.pointAndChat)}
          label={pointAndChat.title}
          onChange={enabled => void save({ enabled })}
        />
        <ShortcutRow
          disabled={!state?.enabled || pending}
          id={settingElementId(ids.openShortcut)}
          onSave={shortcut => void save({ shortcut })}
          placeholder={isMac ? 'Option+Space' : 'Alt+Space'}
          shortcut={state?.shortcut ?? ''}
          status={error}
          title={copy.openShortcut}
          warning={Boolean(error)}
        />
        {failed && !state && (
          <Button onClick={() => setReload(value => value + 1)} size="sm" variant="secondary">
            {pointAndChat.retry}
          </Button>
        )}
        <ListRow action={<Kbd>Esc × 2</Kbd>} id={settingElementId(ids.stopShortcut)} title={copy.stopShortcut} />
      </OrbitGroup>
      <OrbitGroup icon={Mic} title={copy.speedVoice}>
        <OrbitSelect
          choices={ORBIT_SPEED_MODES}
          id={ids.voiceSpeed}
          label={copy.voiceSpeed}
          labels={{ ...cursorLabels, ultrafast: copy.ultrafast }}
          onChange={$orbitSpeedMode.set}
          value={speed}
        />
        <OrbitSelect
          choices={cursorSpeeds}
          disabled={!state || pending}
          id={ids.cursorSpeed}
          label={pointAndChat.cursorSpeed}
          labels={cursorLabels}
          onChange={cursorSpeed => void save({ cursorSpeed })}
          value={state?.cursorSpeed ?? ''}
        />
        <OrbitSelect
          choices={replyModes}
          id={ids.replyMode}
          label={copy.replyMode}
          labels={copy.replyModes}
          onChange={mode => $orbitReplyMode.set(mode === 'auto' ? null : mode)}
          value={reply ?? 'auto'}
        />
        <OrbitSelect
          choices={ORBIT_MIC_SENSITIVITIES}
          id={ids.micSensitivity}
          label={copy.micSensitivity}
          labels={copy.sensitivities}
          onChange={$orbitMicSensitivity.set}
          value={sensitivity}
        />
      </OrbitGroup>
        <DevicePermissions api={api} isMac={isMac} />
      </SettingsOverview>
    </SettingsContent>
  )
}

export function OrbitSettings() {
  const desktop = window.hermesDesktop
  return desktop?.pointAndChat
    ? <NativeOrbitSettings api={desktop.pointAndChat} isMac={desktop.platform === 'darwin'} />
    : null
}
