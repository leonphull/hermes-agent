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

import { type OrbitBridge, OrbitPermissionCheck } from './orbit-permission-check'
import { Pill } from './primitives'

export type OrbitPermissionKey = keyof OrbitPermissions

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
  restartSuggested,
  status
}: {
  api: OrbitBridge
  onPermissionsChange: (next: OrbitPermissions) => void
  onOpenChange: (open: boolean) => void
  permission: OrbitPermissionKey | null
  platform?: NodeJS.Platform
  restartSuggested: boolean
  status: OrbitPermissions[OrbitPermissionKey]
}) {
  const { t } = useI18n()
  const copy = t.settings.orbit
  const [appName, setAppName] = useState('Hermes')
  const [appPath, setAppPath] = useState('')
  const [icon, setIcon] = useState<string | null>(null)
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
        setIcon(info.iconDataUrl ?? null)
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
    } catch {
      // Leave setup open so the user can try again or reveal the app manually.
    } finally {
      setBusy(false)
    }
  }

  const canOpenSystem = platform === 'darwin' || platform === 'win32'
  const canReveal = Boolean(api.revealApp) && (platform === 'darwin' || platform === 'win32')
  const canDrag = Boolean(api.startAppDrag && appPath) && canOpenSystem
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
              <span
                className={canDrag
                  ? 'flex cursor-grab select-none items-center gap-2 rounded-md border border-border bg-background px-2 py-1 font-semibold shadow-sm active:cursor-grabbing'
                  : 'flex items-center gap-2 font-semibold'}
                draggable={canDrag}
                onDragStart={event => {
                  event.preventDefault()
                  if (canDrag) {
                    void api.startAppDrag?.().catch(() => undefined)
                  }
                }}
              >
                {icon && <img alt="" className="size-6" draggable={false} src={icon} />}
                {appName}
              </span>
            </div>
            {canReveal && (
              <Button className="mt-2" onClick={() => void api.revealApp?.().catch(() => undefined)} size="sm" variant="outline">
                {platform === 'darwin' ? copy.permissionGuide.revealInFinder : copy.permissionGuide.revealApp}
              </Button>
            )}
            {appPath && <div className="mt-1 truncate font-mono text-xs text-muted-foreground">{appPath}</div>}
          </div>
          <ol className="list-decimal space-y-2 pl-5 text-foreground">
            {steps.map(step => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <OrbitPermissionCheck api={api} restartSuggested={restartSuggested} />
        </div>
        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex flex-wrap gap-2">
            {canOpenSystem && (
              <Button loading={busy} onClick={() => void openSystem()} size="sm" variant="default">
                {copy.permissionGuide.openSystemSettings}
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
