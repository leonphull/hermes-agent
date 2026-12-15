import { useStore } from '@nanostores/react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

import {
  $orbitAlwaysOn,
  $orbitAutoListen,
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

import { type OrbitBridge, OrbitPermissionCheck, ORBIT_PERMISSION_KEYS as permissions } from './orbit-permission-check'
import { OrbitPermissionDialog, type OrbitPermissionKey } from './orbit-permission-dialog'
import { OrbitVisionSettings } from './orbit-vision-settings'
import { ListRow, Pill, SettingsContent, SettingsSection, ToggleRow } from './primitives'
import { SettingsCard, SettingsGroup, SettingsOverview } from './settings-card'
import { SETTING_IDS, settingElementId } from './settings-manifest'
import { ShortcutRow } from './shortcut-row'
import { useSettingDeepLink } from './use-setting-deep-link'

const ids = SETTING_IDS.orbit
const cursorSpeeds = ['deliberate', 'balanced', 'fast'] as const satisfies readonly CursorSpeed[]
const replyModes = ['auto', ...ORBIT_REPLY_MODES] as const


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

function DevicePermissions({ api, platform }: { api: OrbitBridge; platform?: NodeJS.Platform }) {
  const { t } = useI18n()
  const copy = t.settings.orbit
  const [values, setValues] = useState<OrbitPermissions | null>(null)
  const [requesting, setRequesting] = useState<OrbitPermissionKey | null>(null)
  const [guideKey, setGuideKey] = useState<OrbitPermissionKey | null>(null)
  const [screenSetup, setScreenSetup] = useState(false)
  const restartSuggested = platform === 'darwin' && screenSetup && values?.screen === 'granted'

  const refresh = useCallback(async () => {
    try {
      const next = await api.getPermissions()
      setValues(next)
    } catch {
      setValues({ accessibility: 'unknown', microphone: 'unknown', screen: 'unknown' })
    }
  }, [api])

  useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void refresh()
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const request = async (key: OrbitPermissionKey) => {
    setGuideKey(key)
    if (key === 'screen' && platform === 'darwin') {
      setScreenSetup(true)
    }
    setRequesting(key)
    try {
      if (api.requestPermission) {
        setValues(await api.requestPermission(key))
      } else if (key === 'accessibility') {
        await api.openAccessibilitySettings()
        await refresh()
      }
    } catch {
      // System settings handoff failure stays quiet; the guided dialog stays open.
    } finally {
      setRequesting(null)
    }
  }

  const missing = permissions.filter(key => (values?.[key] ?? 'unknown') !== 'granted')
  const grantedCount = permissions.length - missing.length

  // Auto-advance guided setup to the next missing permission as soon as the current one turns green.
  useEffect(() => {
    if (!guideKey || !values) {
      return
    }
    if (values[guideKey] === 'granted' && !(guideKey === 'screen' && restartSuggested && api.relaunch)) {
      const nextMissing = permissions.find(key => values[key] !== 'granted')
      setGuideKey(nextMissing ?? null)
    }
  }, [api.relaunch, guideKey, restartSuggested, values])

  return (
    <>
      <OrbitGroup icon={Monitor} title={platform === 'darwin' ? copy.thisMac : copy.thisDevice}>
        {missing.length > 0 && (
          <ListRow
            action={
              <Button
                loading={requesting !== null}
                onClick={() => void request(missing[0])}
                size="sm"
                variant="default"
              >
                {copy.grantPermission} ({grantedCount}/{permissions.length})
              </Button>
            }
            title={copy.permissionGuide.openSystemSettings}
          />
        )}
        {permissions.map(key => {
          const status = values?.[key] ?? 'unknown'
          return (
            <ListRow
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Pill tone={status === 'granted' ? 'success' : status === 'denied' || status === 'restricted' ? 'warn' : 'muted'}>
                    {copy.permissionStatus[status]}
                  </Pill>
                  {status !== 'granted' && (
                    <Button
                      loading={requesting === key}
                      onClick={() => void request(key)}
                      size="sm"
                      variant="outline"
                    >
                      {copy.grantPermission}
                    </Button>
                  )}
                </div>
              }
              id={settingElementId(ids[key])}
              key={key}
              title={copy[key]}
            />
          )
        })}
        <OrbitPermissionCheck api={api} restartSuggested={restartSuggested} />
      </OrbitGroup>
      <OrbitPermissionDialog
        api={api}
        onOpenChange={open => { if (!open) { setGuideKey(null) } }}
        onPermissionsChange={setValues}
        permission={guideKey}
        platform={platform}
        restartSuggested={restartSuggested}
        status={guideKey ? (values?.[guideKey] ?? 'unknown') : 'unknown'}
      />
    </>
  )
}

function NativeOrbitSettings({ api, platform }: { api: OrbitBridge; platform?: NodeJS.Platform }) {
  const isMac = platform === 'darwin'
  const { t } = useI18n()
  useSettingDeepLink('orbit')
  const copy = t.settings.orbit
  const pointAndChat = t.settings.pointAndChat
  const alwaysOn = useStore($orbitAlwaysOn)
  const autoListen = useStore($orbitAutoListen)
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
          $orbitAlwaysOn.set(next.alwaysOn ?? true)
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
      const next = await api.setSettings(patch)
      setState(next)
      $orbitAlwaysOn.set(next.alwaysOn ?? true)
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
        <ToggleRow
          checked={state?.alwaysOn ?? alwaysOn}
          disabled={!state?.enabled || pending}
          id={settingElementId(ids.alwaysOn)}
          label={copy.alwaysOn}
          onChange={value => void save({ alwaysOn: value })}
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
        <ToggleRow
          checked={autoListen}
          id={settingElementId(ids.autoListen)}
          label={copy.autoListen}
          onChange={$orbitAutoListen.set}
        />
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
        {window.hermesDesktop?.orbitVision && <OrbitVisionSettings api={window.hermesDesktop.orbitVision} />}
        <DevicePermissions api={api} platform={platform} />
      </SettingsOverview>
    </SettingsContent>
  )
}

export function OrbitSettings() {
  const desktop = window.hermesDesktop
  return desktop?.pointAndChat
    ? <NativeOrbitSettings api={desktop.pointAndChat} platform={desktop.platform} />
    : null
}
