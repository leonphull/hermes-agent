import { IconExternalLink, IconPin, IconX } from '@tabler/icons-react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { isSlashCommandText } from '@/lib/chat-runtime'
import { dataUrlToBlob } from '@/lib/embedded-images'
import { $selectedStoredSessionId } from '@/store/session'

import {
  formatPointAndChatNote,
  formatPointAndChatPrompt,
  type PointAndChatMode,
  type PointedPick
} from '../../../electron/point-and-chat'
import type { ComposerTarget } from '../chat/composer/focus'
import type { ChatBarProps } from '../chat/composer/types'

import type { HudDisplayCard, HudVoicePhase } from './fast-voice-pipeline'
import { HudVoiceIndicator } from './voice-indicator'

const HudControls = createContext<{
  pinned: boolean
  togglePin: () => void
  openInChat: () => void
} | null>(null)

export const HudControlsProvider = HudControls.Provider

export function usePointedComposer({
  hudMode,
  loading,
  onAttachImageBlob,
  onRemoveAttachment,
  target
}: {
  hudMode: boolean
  loading: boolean
  onAttachImageBlob: ChatBarProps['onAttachImageBlob']
  onRemoveAttachment: ChatBarProps['onRemoveAttachment']
  target: ComposerTarget
}) {
  const enabled = hudMode && target === 'main'
  const [pick, setPick] = useState<PointedPick | null>(null)
  const [mode, setMode] = useState<PointAndChatMode>('ask')
  const [staged, setStaged] = useState<PointedPick | null>(null)
  const current = useRef<PointedPick | null>(null)
  const attachedId = useRef<string | null>(null)
  const attachmentActions = useRef({ onAttachImageBlob, onRemoveAttachment })
  attachmentActions.current = { onAttachImageBlob, onRemoveAttachment }

  const clear = useCallback(() => {
    current.current = null
    if (attachedId.current) {
      attachmentActions.current.onRemoveAttachment?.(attachedId.current)
    }
    attachedId.current = null
    setPick(null)
    setStaged(null)
    setMode('ask')
  }, [])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- owns an IPC delivery lease, not an atom mirror
  useEffect(() => {
    const api = window.hermesDesktop?.hud
    if (!enabled || !api?.onPointedPick || !api.readPointedPick) {
      return
    }
    let live = true
    let seenId = 0
    const receive = () => {
      void api
        .readPointedPick()
        .then(next => {
          if (live && next && next.id > seenId) {
            seenId = next.id
            clear()
            current.current = next.pick
            setPick(next.pick)
            return api.ackPointedPick(next.id)
          }
        })
        .catch(() => undefined)
    }
    const off = api.onPointedPick(receive)
    const offGoto = api.onGoto?.(clear)
    const offSession = $selectedStoredSessionId.listen((id, previous) => {
      if (previous && previous !== id) {
        clear()
      }
    })
    // Subscribe before draining so a cold window cannot miss its first pick.
    receive()

    return () => {
      live = false
      current.current = null
      off()
      offGoto?.()
      offSession()
    }
  }, [clear, enabled])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- records the specific attachment this pick owns
  useEffect(() => {
    if (!pick?.jpeg || loading || staged === pick || current.current !== pick) {
      return
    }
    const blob = dataUrlToBlob(pick.jpeg)
    const attach = attachmentActions.current.onAttachImageBlob
    if (!blob || !attach) {
      setStaged(pick)
      return
    }
    // A rerender, clear or retarget cannot let a late save into another draft.
    let active = true
    const isCurrent = () => active && current.current === pick
    void Promise.resolve(
      attach(new File([blob], 'point-and-chat.jpg', { type: blob.type }), isCurrent, id => {
        if (isCurrent()) {
          attachedId.current = id
        }
      })
    )
      .catch(() => undefined)
      .finally(() => {
        if (isCurrent()) {
          setStaged(pick)
        }
      })

    return () => {
      active = false
    }
  }, [loading, pick, staged])

  const canFormat = (text: string) => !isSlashCommandText(text) && Boolean(text.trim())
  const pending = Boolean(pick?.jpeg && staged !== pick)

  return {
    pick,
    mode,
    clear,
    setMode,
    pending,
    canSubmit: (draftCanSubmit: boolean) => draftCanSubmit && !pending,
    format: pick?.context
      ? (text: string) => (canFormat(text) ? formatPointAndChatPrompt(text, pick.context, mode) : text)
      : undefined,
    note: pick?.context
      ? (text: string) =>
          !isSlashCommandText(text) && pick.context ? '\n\n' + formatPointAndChatNote(pick.context, mode) : undefined
      : undefined
  }
}

export function HudComposerChrome({
  hudMode,
  onDismissVoiceCard,
  onStopVoice,
  pointed,
  voiceCard,
  voicePhase = 'idle'
}: {
  hudMode: boolean
  onDismissVoiceCard?: () => void
  onStopVoice?: () => void
  pointed: ReturnType<typeof usePointedComposer>
  voiceCard?: HudDisplayCard | null
  voicePhase?: HudVoicePhase
}) {
  const hud = useContext(HudControls)
  const { t } = useI18n()
  if (!hudMode || !hud) {
    return null
  }

  const copy = t.settings.pointAndChat
  const { pick, mode, clear, setMode } = pointed
  const context = pick?.context
  const snippet = context?.redacted ? null : context?.text.replace(/\s+/g, ' ').slice(0, 100)
  const summary = [context?.appName || context?.bundleId, context?.windowTitle, snippet].filter(Boolean).join(' · ')
  const issue =
    pick?.issue === 'accessibility'
      ? copy.permissionMissing
      : pick?.issue === 'screen-permission'
        ? copy.screenPermission
        : pick?.issue === 'redacted'
          ? copy.redacted
          : pick?.issue === 'unavailable'
            ? copy.unavailable
            : null

  return (
    <div className="flex min-w-0 flex-col gap-1" data-hud-composer-chrome>
      <div className="flex items-center justify-between gap-1">
        <HudVoiceIndicator
          displayCard={voiceCard}
          onDismissCard={onDismissVoiceCard}
          onStop={onStopVoice}
          phase={voicePhase}
        />
        <div className="ml-auto flex items-center justify-end gap-1">
          <Button
            aria-label={copy.pin}
            aria-pressed={hud.pinned}
            onClick={hud.togglePin}
            size="icon-sm"
            title={copy.pin}
            type="button"
            variant={hud.pinned ? 'secondary' : 'ghost'}
          >
            <IconPin aria-hidden />
          </Button>
          <Button onClick={hud.openInChat} size="sm" type="button" variant="secondary">
            <IconExternalLink aria-hidden /> {copy.openInChat}
          </Button>
        </div>
      </div>
      {pick && (
        <div className="min-w-0 rounded-md bg-muted px-2 py-1 text-xs" data-pointed-context>
          <div className="flex min-w-0 items-center gap-1">
            {context?.appIcon && <img alt="" className="size-4 shrink-0" src={context.appIcon} />}
            <span className="min-w-0 flex-1 truncate" title={summary || copy.region}>
              {summary || copy.region}
            </span>
            <Button
              aria-pressed={mode === 'ask'}
              onClick={() => setMode('ask')}
              size="xs"
              type="button"
              variant={mode === 'ask' ? 'secondary' : 'ghost'}
            >
              {copy.ask}
            </Button>
            <Button
              aria-pressed={mode === 'act'}
              disabled={!context?.windowId}
              onClick={() => setMode('act')}
              size="xs"
              title={copy.actTarget}
              type="button"
              variant={mode === 'act' ? 'secondary' : 'ghost'}
            >
              {copy.act}
            </Button>
            <Button
              aria-label={copy.clearContext}
              onClick={clear}
              size="icon-xs"
              title={copy.clearContext}
              type="button"
              variant="ghost"
            >
              <IconX aria-hidden />
            </Button>
          </div>
          {issue && (
            <div role="status">
              {issue}{' '}
              {pick.issue === 'accessibility' && (
                <Button
                  onClick={() => void window.hermesDesktop?.pointAndChat?.openAccessibilitySettings()}
                  size="xs"
                  type="button"
                  variant="link"
                >
                  {copy.openAccessibilitySettings}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
