import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

import type { OrbitPermissionVerification } from '../../../electron/point-and-chat'

import { Pill } from './primitives'

export type OrbitBridge = NonNullable<Window['hermesDesktop']['pointAndChat']>
export const ORBIT_PERMISSION_KEYS = ['screen', 'accessibility', 'microphone'] as const

const FAILED: OrbitPermissionVerification = {
  accessibility: { ok: false }, microphone: { ok: false }, screen: { ok: false, needsRestart: false }
}

async function hasAudioInput() {
  try {
    const devices = await navigator.mediaDevices?.enumerateDevices?.()
    return devices?.some(device => device.kind === 'audioinput') ?? false
  } catch {
    return false
  }
}

export function OrbitPermissionCheck({ api, restartSuggested }: { api: OrbitBridge; restartSuggested: boolean }) {
  const { t } = useI18n()
  const copy = t.settings.orbit
  const [results, setResults] = useState<OrbitPermissionVerification | null>(null)
  const [busy, setBusy] = useState(false)
  const check = async () => {
    if (!api.verifyPermissions) {
      return
    }
    setBusy(true)
    try {
      const [native, input] = await Promise.all([api.verifyPermissions(), hasAudioInput()])
      setResults({ ...native, microphone: { ok: native.microphone.ok && input } })
    } catch {
      setResults(FAILED)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {api.verifyPermissions && (
        <Button loading={busy} onClick={() => void check()} size="sm" variant="outline">
          {copy.liveCheck}
        </Button>
      )}
      {api.relaunch && (restartSuggested || results?.screen.needsRestart) && (
        <Button onClick={() => void api.relaunch?.().catch(() => undefined)} size="sm" variant="default">
          {copy.restartApp}
        </Button>
      )}
      {results && (
        <div aria-live="polite" className="flex flex-wrap gap-2">
          {ORBIT_PERMISSION_KEYS.map(key => (
            <Pill key={key} tone={results[key].ok ? 'success' : 'warn'}>
              {copy[key]}: {results[key].ok ? copy.liveVerified : copy.liveNotVerified}
            </Pill>
          ))}
        </div>
      )}
    </div>
  )
}
