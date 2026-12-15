import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { useI18n } from '@/i18n'

import type { OrbitPermissions } from '../../../electron/point-and-chat'

import { Pill } from './primitives'

export type OrbitPermissionKey = keyof OrbitPermissions

interface OrbitPermissionBridge {
  getAppIdentity?: () => Promise<{ appName: string; appPath: string; platform: NodeJS.Platform }>
  getPermissions: () => Promise<OrbitPermissions>
  openAccessibilitySettings: () => Promise<void>
  requestPermission?: (permission: OrbitPermissionKey) => Promise<OrbitPermissions>
  revealApp?: () => Promise<boolean>
}

function osSteps(
  platform: NodeJS.Platform | undefined,
  permission: OrbitPermissionKey,
  appName: string,
  guide: {
    stepMacOpen: string
    stepMacToggle: string
    stepMacDrag: string
    stepMacScreenRestart: string
    stepWinOpen: string
    stepWinToggle: string
    stepLinuxGrant: string
    stepReturn: string
  }
): string[] {
  const fill = (text: string) => text.replaceAll('{app}', appName)
  if (platform === 'darwin') {
    const steps = [fill(guide.stepMacOpen), fill(guide.stepMacToggle), fill(guide.stepMacDrag)]
    if (permission === 'screen') {
      steps.push(fill(guide.stepMacScreenRestart))
    }
    return steps
  }
  if (platform === 'win32') {
    return [fill(guide.stepWinOpen), fill(guide.stepWinToggle), fill(guide.stepReturn)]
  }
  return [fill(guide.stepLinuxGrant), fill(guide.stepReturn)]
}

export function OrbitPermissionDialog({
  api,
  onPermissionsChange,
  onOpenChange,
  permission,
  platform,
  status
}: {
  api: OrbitPermissionBridge
  onPermissionsChange: (next: OrbitPermissions) => void
  onOpenChange: (open: boolean) => void
  permission: OrbitPermissionKey | null
  platform?: NodeJS.Platform
  status: OrbitPermissions[OrbitPermissionKey]
}) {
  const { t } = useI18n()
  const copy = t.settings.orbit
  const [appName, setAppName] = useState('Hermes')
  const [appPath, setAppPath] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!permission) {
      return
    }
    let alive = true
    void api.getAppIdentity?.().then(info => {
      if (alive && info?.appName) {
        setAppName(info.appName)
        setAppPath(info.appPath || '')
      }
    }).catch(() => undefined)
    const timer = window.setInterval(() => {
      void api.getPermissions().then(next => {
        if (alive) {
          onPermissionsChange(next)
        }
      }).catch(() => undefined)
    }, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [api, onPermissionsChange, permission])

  const openSystem = async () => {
    if (!permission) {
      return
    }
    setBusy(true)
    try {
      if (api.requestPermission) {
        onPermissionsChange(await api.requestPermission(permission))
      } else if (permission === 'accessibility') {
        await api.openAccessibilitySettings()
      }
    } finally {
      setBusy(false)
    }
  }

  const canOpenSystem = platform === 'darwin' || platform === 'win32'
  const canReveal = Boolean(api.revealApp) && (platform === 'darwin' || platform === 'win32')
  const steps = permission ? osSteps(platform, permission, appName, copy.permissionGuide) : []
  const tone = status === 'granted' ? 'success' : status === 'denied' || status === 'restricted' ? 'warn' : 'muted'

  return (
    <Dialog onOpenChange={onOpenChange} open={Boolean(permission)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between gap-2 pr-6">
            <span>{permission ? copy[permission] : ''}</span>
            <Pill tone={tone}>{copy.permissionStatus[status]}</Pill>
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{copy.permissionGuide.appEntryLabel}</span>
              <span className="font-mono font-semibold text-foreground">{appName}</span>
            </div>
            {appPath && <div className="mt-1 truncate font-mono text-xs text-muted-foreground">{appPath}</div>}
          </div>
          <ol className="list-decimal space-y-2 pl-5 text-foreground">
            {steps.map(step => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex flex-wrap gap-2">
            {canOpenSystem && (
              <Button loading={busy} onClick={() => void openSystem()} size="sm" variant="default">
                {copy.permissionGuide.openSystemSettings}
              </Button>
            )}
            {canReveal && (
              <Button onClick={() => void api.revealApp?.()} size="sm" variant="outline">
                {platform === 'darwin' ? copy.permissionGuide.revealInFinder : copy.permissionGuide.revealApp}
              </Button>
            )}
          </div>
          <DialogClose asChild>
            <Button size="sm" variant="ghost">{copy.permissionGuide.done}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
