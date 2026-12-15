import { useStore } from '@nanostores/react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { isSlashCommandText } from '@/lib/chat-runtime'
import { dataUrlToBlob } from '@/lib/embedded-images'
import { ExternalLink as IconExternalLink, Pin as IconPin, X as IconX } from '@/lib/icons'
import type { LiveEngineMode } from '@/lib/voice-live'
import { engineShortName } from '@/lib/voice-live-copy'
import { $selectedStoredSessionId } from '@/store/session'
import { $voiceLiveStatus, hudCallReady, selectedVoiceChatMode } from '@/store/voice-live'

import {
  flattenPointedPicks,
  formatMultiPointAndChatNote,
  formatMultiPointAndChatPrompt,
  type PointAndChatMode,
  type PointedContext,
  type PointedPick
} from '../../../electron/point-and-chat'
import type { ComposerTarget } from '../chat/composer/focus'
import type { useComposerVoice } from '../chat/composer/hooks/use-composer-voice'
import type { ChatBarProps } from '../chat/composer/types'

import type { HudDisplayCard, HudVoicePhase } from './fast-voice-pipeline'
import { HudVoiceIndicator } from './voice-indicator'

interface PickEntry {
  key: number
  pick: PointedPick
}

const HudControls = createContext<{
  expand: () => void
  pinned: boolean
  togglePin: () => void
  openInChat: () => void
} | null>(null)

export const HudControlsProvider = HudControls.Provider

function pickSummary(pick: PointedPick): string {
  const context = pick.context
  const snippet = context?.redacted ? null : context?.text.replace(/\s+/g, ' ').slice(0, 100)
  return [context?.appName || context?.bundleId, context?.windowTitle, snippet].filter(Boolean).join(' · ')
}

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
  const expand = useContext(HudControls)?.expand
  const enabled = hudMode && target === 'main'
  const [entries, setEntries] = useState<PickEntry[]>([])
  const [mode, setMode] = useState<PointAndChatMode>('ask')
  const [stagedKeys, setStagedKeys] = useState<ReadonlySet<number>>(() => new Set())
  const nextEntryKey = useRef(1)
  const liveKeys = useRef<Set<number>>(new Set())
  const stagingKeys = useRef<Set<number>>(new Set())
  const attachedIds = useRef<Map<number, string>>(new Map())
  const attachmentActions = useRef({ onAttachImageBlob, onRemoveAttachment })
  attachmentActions.current = { onAttachImageBlob, onRemoveAttachment }

  const clear = useCallback(() => {
    liveKeys.current.clear()
    stagingKeys.current.clear()
    for (const attachmentId of attachedIds.current.values()) {
      attachmentActions.current.onRemoveAttachment?.(attachmentId)
    }
    attachedIds.current.clear()
    setEntries([])
    setStagedKeys(new Set())
    setMode('ask')
  }, [])

  const removePick = useCallback((index: number) => {
    setEntries(previous => {
      const targetEntry = previous[index]
      if (!targetEntry) {
        return previous
      }
      liveKeys.current.delete(targetEntry.key)
      stagingKeys.current.delete(targetEntry.key)
      const attachmentId = attachedIds.current.get(targetEntry.key)
      if (attachmentId) {
        attachmentActions.current.onRemoveAttachment?.(attachmentId)
        attachedIds.current.delete(targetEntry.key)
      }
      const remaining = previous.filter((_, idx) => idx !== index)
      if (!remaining.some(entry => entry.pick.context?.windowId)) {
        setMode('ask')
      }
      setStagedKeys(prevStaged => {
        if (!prevStaged.has(targetEntry.key)) {
          return prevStaged
        }
        const nextStaged = new Set(prevStaged)
        nextStaged.delete(targetEntry.key)
        return nextStaged
      })
      return remaining
    })
  }, [])

  useEffect(() => {
    const api = window.hermesDesktop?.hud
    if (!enabled || !api?.onPointedPick || !api.readPointedPick) {
      return
    }
    const keys = liveKeys.current
    let live = true
    let seenId = 0
    const receive = () => {
      void api
        .readPointedPick()
        .then(next => {
          if (live && next && next.id > seenId) {
            seenId = next.id
            // Native placement signals expansion on success. A delayed pick
            // must not reopen a handle the user has since tucked again.
            if (!api.setTucked) {
              expand?.()
            }
            clear()
            const flat = flattenPointedPicks(next.pick)
            const nextEntries = flat.map(item => ({ key: nextEntryKey.current++, pick: item }))
            for (const entry of nextEntries) {
              keys.add(entry.key)
            }
            setEntries(nextEntries)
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
      keys.clear()
      off()
      offGoto?.()
      offSession()
    }
  }, [clear, enabled, expand])

  useEffect(() => {
    if (loading || !entries.length) {
      return
    }
    const attach = attachmentActions.current.onAttachImageBlob

    const markStaged = (key: number) => {
      setStagedKeys(prev => {
        if (prev.has(key)) {
          return prev
        }
        const next = new Set(prev)
        next.add(key)
        return next
      })
    }

    entries.forEach((entry, index) => {
      if (
        !entry.pick.jpeg ||
        stagedKeys.has(entry.key) ||
        stagingKeys.current.has(entry.key) ||
        !liveKeys.current.has(entry.key)
      ) {
        return
      }
      const blob = dataUrlToBlob(entry.pick.jpeg)
      if (!blob || !attach) {
        markStaged(entry.key)
        return
      }
      stagingKeys.current.add(entry.key)
      const isCurrent = () => liveKeys.current.has(entry.key)
      const filename = index === 0 ? 'point-and-chat.jpg' : `point-and-chat-${index + 1}.jpg`
      void Promise.resolve(
        attach(new File([blob], filename, { type: blob.type }), isCurrent, id => {
          if (isCurrent()) {
            attachedIds.current.set(entry.key, id)
          }
        })
      )
        .catch(() => undefined)
        .finally(() => {
          stagingKeys.current.delete(entry.key)
          if (isCurrent()) {
            markStaged(entry.key)
          }
        })
    })
  }, [entries, loading, stagedKeys])

  const picks = entries.map(entry => entry.pick)
  const pick = picks[0] ?? null
  const contexts = picks.map(item => item.context).filter((ctx): ctx is PointedContext => Boolean(ctx))
  const canFormat = (text: string) => !isSlashCommandText(text) && Boolean(text.trim())
  const pending = entries.some(entry => Boolean(entry.pick.jpeg) && !stagedKeys.has(entry.key))

  return {
    pick,
    picks,
    mode,
    clear,
    removePick,
    setMode,
    pending,
    canSubmit: (draftCanSubmit: boolean) => draftCanSubmit && !pending,
    format: contexts.length
      ? (text: string) => (canFormat(text) ? formatMultiPointAndChatPrompt(text, contexts, mode) : text)
      : undefined,
    note: contexts.length
      ? (text: string) => (!isSlashCommandText(text) ? '\n\n' + formatMultiPointAndChatNote(contexts, mode) : undefined)
      : undefined
  }
}

interface HudVoiceControls {
  active: boolean
  activeLiveMode: LiveEngineMode | null
  autoSpeak: boolean
  disabled: boolean
  end: () => void
  start: () => void
  toggleSpeech: () => void
}

export function hudVoiceControls(
  voice: ReturnType<typeof useComposerVoice>,
  autoSpeak: boolean,
  disabled: boolean
): HudVoiceControls {
  return {
    active: voice.voiceConversationActive,
    activeLiveMode: voice.activeLiveMode,
    autoSpeak,
    disabled: disabled || voice.voiceStatus !== 'idle',
    end: voice.endConversation,
    start: voice.startConversation,
    toggleSpeech: voice.handleToggleAutoSpeak
  }
}

function HudVoiceActions({ voice }: { voice: HudVoiceControls }) {
  const { t } = useI18n()
  const status = useStore($voiceLiveStatus)
  const copy = t.settings.pointAndChat
  const mode = voice.active ? voice.activeLiveMode ?? 'chained' : selectedVoiceChatMode(status)
  const engine = mode === 'chained' ? copy.chained : engineShortName(t.composer, mode)
  const ready = hudCallReady(status)

  return (
    <>
      <Button
        aria-pressed={voice.autoSpeak}
        disabled={voice.active || voice.disabled}
        onClick={voice.toggleSpeech}
        size="xs"
        type="button"
        variant={voice.autoSpeak ? 'secondary' : 'ghost'}
      >
        {t.composer.speakReplies}
      </Button>
      <Button
        aria-pressed={voice.active}
        data-hud-call={voice.active ? 'active' : 'idle'}
        disabled={!voice.active && (voice.disabled || !ready)}
        onClick={voice.active ? voice.end : voice.start}
        size="xs"
        type="button"
        variant={voice.active ? 'secondary' : 'ghost'}
      >
        {voice.active ? t.composer.endConversation : copy.alwaysOn}
        <span className="truncate">{voice.active || ready ? engine : copy.voiceUnavailable}</span>
      </Button>
    </>
  )
}

const isPermissionIssue = (issue: PointedPick['issue']) => issue === 'accessibility' || issue === 'screen-permission'

function requestPointedPermission(issue: PointedPick['issue']) {
  const pc = window.hermesDesktop?.pointAndChat
  const key = issue === 'screen-permission' ? 'screen' : 'accessibility'
  if (pc?.requestPermission) {
    void pc.requestPermission(key)
  } else if (issue === 'accessibility') {
    void pc?.openAccessibilitySettings()
  }
}

export function HudComposerChrome({
  hudMode,
  onDismissVoiceCard,
  onStopVoice,
  pointed,
  voice,
  voiceCard,
  voicePhase = 'idle'
}: {
  voice?: HudVoiceControls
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
  const { pick, picks, mode, clear, removePick, setMode } = pointed
  const hasActTarget = picks.some(item => Boolean(item.context?.windowId))
  const primaryIssue = picks.find(item => item.issue)?.issue
  const issue =
    primaryIssue === 'accessibility'
      ? copy.permissionMissing
      : primaryIssue === 'screen-permission'
        ? copy.screenPermission
        : primaryIssue === 'redacted'
          ? copy.redacted
          : primaryIssue === 'unavailable'
            ? copy.unavailable
            : null

  return (
    <div className="flex min-w-0 flex-col gap-1" data-hud-composer-chrome>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <HudVoiceIndicator
          displayCard={voiceCard}
          onDismissCard={onDismissVoiceCard}
          onStop={onStopVoice}
          phase={voicePhase}
        />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {voice && <HudVoiceActions voice={voice} />}
          <Tip label={copy.pin} placement="control">
            <Button
              aria-label={copy.pin}
              aria-pressed={hud.pinned}
              onClick={hud.togglePin}
              size="icon-sm"
              type="button"
              variant={hud.pinned ? 'secondary' : 'ghost'}
            >
              <IconPin aria-hidden />
            </Button>
          </Tip>
          <Button onClick={hud.openInChat} size="sm" type="button" variant="secondary">
            <IconExternalLink aria-hidden /> {copy.openInChat}
          </Button>
        </div>
      </div>
      {pick && (
        <div className="min-w-0 rounded-md bg-muted px-2 py-1 text-xs" data-pointed-context>
          {picks.length === 1 ? (
            <div className="flex min-w-0 items-center gap-1">
              {pick.context?.appIcon && <img alt="" className="size-4 shrink-0" src={pick.context.appIcon} />}
              <span className="min-w-0 flex-1 truncate" title={pickSummary(pick) || copy.region}>
                {pickSummary(pick) || copy.region}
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
              <Tip label={copy.actTarget} placement="control">
                <Button
                  aria-pressed={mode === 'act'}
                  disabled={!hasActTarget}
                  onClick={() => setMode('act')}
                  size="xs"
                  type="button"
                  variant={mode === 'act' ? 'secondary' : 'ghost'}
                >
                  {copy.act}
                </Button>
              </Tip>
              <Tip label={copy.clearContext} placement="control">
                <Button
                  aria-label={copy.clearContext}
                  onClick={clear}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <IconX aria-hidden />
                </Button>
              </Tip>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-1">
                <span className="min-w-0 flex-1 truncate font-medium">
                  {copy.context} ({picks.length})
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
                <Tip label={copy.actTarget} placement="control">
                  <Button
                    aria-pressed={mode === 'act'}
                    disabled={!hasActTarget}
                    onClick={() => setMode('act')}
                    size="xs"
                    type="button"
                    variant={mode === 'act' ? 'secondary' : 'ghost'}
                  >
                    {copy.act}
                  </Button>
                </Tip>
                <Tip label={copy.clearContext} placement="control">
                  <Button
                    aria-label={copy.clearContext}
                    onClick={clear}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <IconX aria-hidden />
                  </Button>
                </Tip>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                {picks.map((item, index) => {
                  const summary = pickSummary(item) || copy.region
                  return (
                    <div
                      className="flex min-w-0 items-center gap-1 rounded bg-background/50 px-1.5 py-0.5"
                      data-pointed-pick-item
                      key={`${item.context?.pid ?? 'r'}-${item.context?.bounds?.x ?? index}-${item.context?.bounds?.y ?? index}-${index}`}
                    >
                      {item.context?.appIcon && <img alt="" className="size-3.5 shrink-0" src={item.context.appIcon} />}
                      <span className="min-w-0 flex-1 truncate" title={summary}>
                        {summary}
                      </span>
                      <Button
                        aria-label={`${copy.clearContext} ${index + 1}`}
                        onClick={() => removePick(index)}
                        size="icon-xs"
                        type="button"
                        variant="ghost"
                      >
                        <IconX aria-hidden />
                      </Button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          {issue && (
            <div role="status">
              {issue}{' '}
              {isPermissionIssue(primaryIssue) && (
                <Button
                  onClick={() => requestPointedPermission(primaryIssue)}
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
