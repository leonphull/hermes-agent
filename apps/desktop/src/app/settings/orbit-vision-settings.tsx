import { type FormEvent, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'
import { Monitor } from '@/lib/icons'
import { usePortalShell } from '@/store/shell-variant'

import type { OrbitVisionBridge, OrbitVisionStatus } from '../../../electron/orbit-vision-ipc'
import type { OrbitVisionConfig } from '../../../electron/orbit-vision-watcher'

import { ListRow, Pill, SettingsSection, ToggleRow } from './primitives'
import { SettingsCard, SettingsGroup } from './settings-card'

function WatcherFields({
  config,
  disabled,
  save
}: {
  config: OrbitVisionConfig
  disabled: boolean
  save: (patch: Partial<OrbitVisionConfig>) => void
}) {
  const { t } = useI18n()
  const copy = t.settings.orbit.ambientVision
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    save({
      endpoint: String(data.get('endpoint')).trim(),
      model: String(data.get('model')).trim(),
      intervalMs: Number(data.get('interval')) * 1000
    })
  }
  return (
    <form onSubmit={apply}>
      <ListRow
        action={
          <Input
            aria-label={copy.endpoint}
            defaultValue={config.endpoint}
            disabled={disabled}
            maxLength={512}
            name="endpoint"
            required
            size="sm"
            type="url"
          />
        }
        title={copy.endpoint}
      />
      <ListRow
        action={
          <Input
            aria-label={copy.model}
            defaultValue={config.model}
            disabled={disabled}
            maxLength={160}
            name="model"
            required
            size="sm"
          />
        }
        title={copy.model}
      />
      <ListRow
        action={
          <Input
            aria-label={copy.interval}
            defaultValue={config.intervalMs / 1000}
            disabled={disabled}
            max={10}
            min={3}
            name="interval"
            required
            size="sm"
            step={1}
            type="number"
          />
        }
        title={copy.interval}
      />
      <div className="flex justify-end py-2">
        <Button disabled={disabled} size="sm" type="submit" variant="secondary">
          {copy.apply}
        </Button>
      </div>
    </form>
  )
}

export function OrbitVisionSettings({ api }: { api: OrbitVisionBridge }) {
  const { t } = useI18n()
  const copy = t.settings.orbit.ambientVision
  const portal = usePortalShell()
  const [status, setStatus] = useState<OrbitVisionStatus | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const writing = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    let mounted = true
    const refresh = async () => {
      if (writing.current) {
        return
      }
      const read = ++generation.current
      try {
        const value = await api.status()
        if (mounted && read === generation.current) {
          setStatus(value)
        }
      } catch {
        if (mounted && read === generation.current) {
          setStatus(null)
        }
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 1500)
    return () => {
      mounted = false
      window.clearInterval(timer)
    }
  }, [api])

  const save = async (patch: Partial<OrbitVisionConfig>) => {
    if (writing.current) {
      return
    }
    const write = ++generation.current
    writing.current = true
    setPending(true)
    setFailed(false)
    try {
      const value = await api.configure(patch)
      if (write === generation.current) {
        setStatus(value)
      }
    } catch {
      if (write === generation.current) {
        setFailed(true)
      }
    } finally {
      writing.current = false
      if (write === generation.current) {
        setPending(false)
      }
    }
  }

  const current = status?.config
  const state = status?.state ?? 'idle'
  const label = state === 'watching' ? copy.watching(status?.frames ?? 0, status?.notes ?? 0) : copy[state]
  const pill = <Pill tone={state === 'watching' ? 'success' : 'muted'}>{label}</Pill>
  const fields = (
    <>
      <ToggleRow
        checked={current?.buffer ?? true}
        disabled={!current || pending}
        label={copy.buffer}
        onChange={buffer => void save(buffer ? { buffer } : { buffer, continuous: false })}
      />
      <ToggleRow
        checked={current?.continuous ?? false}
        disabled={!current?.buffer || pending}
        label={copy.continuous}
        onChange={continuous => void save({ continuous })}
      />
      {current?.continuous && (
        <WatcherFields
          config={current}
          disabled={pending}
          key={JSON.stringify([current.endpoint, current.model, current.intervalMs])}
          save={patch => void save(patch)}
        />
      )}
      {failed && (
        <Pill role="alert" tone="warn">
          {t.settings.pointAndChat.settingsFailed}
        </Pill>
      )}
    </>
  )
  return portal ? (
    <SettingsGroup action={pill} title={copy.title}>
      <SettingsCard>{fields}</SettingsCard>
    </SettingsGroup>
  ) : (
    <SettingsSection aside={pill} icon={Monitor} title={copy.title}>
      {fields}
    </SettingsSection>
  )
}
