import { translateNow } from '@/i18n'
import { getRuntimeI18nLocale } from '@/i18n/runtime'
import { isDesktopSlashCommand } from '@/lib/desktop-slash-commands'
import { surfaceModelSwitchConfirm } from '@/lib/guarded-model-switch'
import { requestGatewayForAgent } from '@/store/gateway'
import { notify } from '@/store/notifications'
import { $activeSessionId } from '@/store/session'
import { sessionOwnerRouteFromScope } from '@/store/session-request-router'
import { $sessionStates, knownOwnerForSession } from '@/store/session-states'

import type { ChatBarProps } from '../chat/composer/types'

import type { OrbitControl, OrbitLocalCommand } from './orbit-commands'
import { $orbitClearCards, $orbitReplyMode, $orbitSpeechPaused, $orbitSpeedMode } from './orbit-prefs'

interface CommandContext {
  sessionId: ChatBarProps['sessionId']
  onSubmit: ChatBarProps['onSubmit']
  busy: boolean
  onStop?: () => boolean | Promise<boolean>
}

interface CommandStatus {
  message: string
  kind: 'success' | 'info' | 'warning'
}

interface ModelReceipt {
  value: string
  confirm_required?: boolean
  confirm_message?: string
  deferred?: boolean
  warning?: string
}

function sessionCommandRoute(sessionId: CommandContext['sessionId']) {
  const owner = sessionId && sessionOwnerRouteFromScope(knownOwnerForSession(sessionId))
  return owner && sessionId ? { owner, sessionId } : null
}

// Command phrases and receipts are bilingual. Other app locales use English here.
function say(en: string, de: string): string {
  return getRuntimeI18nLocale() === 'de' ? de : en
}

const status = (message: string, kind: CommandStatus['kind'] = 'success'): CommandStatus => ({ message, kind })
const needsChat = () => status(say('Open a chat first.', 'Öffne zuerst einen Chat.'), 'warning')

async function switchOrbitModel(model: string, route: NonNullable<ReturnType<typeof sessionCommandRoute>>): Promise<CommandStatus> {
  const { owner, sessionId } = route
  const before = $sessionStates.get()[sessionId]
  const slash = model.indexOf('/')
  const value = slash === -1 ? `${model} --session` : `${model.slice(slash + 1)} --provider ${model.slice(0, slash)} --session`
  const request = (confirmed = false) => requestGatewayForAgent<ModelReceipt>(owner.connectionId, owner.profile, 'config.set', {
    session_id: sessionId, key: 'model', value, confirm_expensive_model: confirmed
  })
  const applied = await request()
  if (applied?.confirm_required) {
    void surfaceModelSwitchConfirm({
      model,
      confirmMessage: applied.confirm_message,
      failureMessage: translateNow('desktop.modelSwitchFailed'),
      isStale: () => {
        const current = $sessionStates.get()[sessionId]
        return $activeSessionId.get() !== sessionId || current?.model !== before?.model || current?.provider !== before?.provider
      },
      requestConfirmed: () => request(true),
      finish: receipt => { notify(modelResult(receipt, model)) }
    })
    return status(say('Confirm the model switch on screen.', 'Bestätige den Modellwechsel am Bildschirm.'), 'info')
  }
  return modelResult(applied, model)
}

function modelResult(receipt: ModelReceipt | undefined, model: string): CommandStatus {
  if (receipt?.deferred) {
    return status(say(`Next turn: ${model}.`, `Nächste Antwort: ${model}.`))
  }
  if (!receipt?.value || receipt.warning) {
    return status(say('Model switch not applied.', 'Modellwechsel nicht angewendet.'), 'warning')
  }
  return status(say(`Model: ${receipt.value}.`, `Modell: ${receipt.value}.`))
}

async function controlOrbit(action: OrbitControl, context: CommandContext): Promise<CommandStatus> {
  switch (action) {
    case 'pause':
    case 'resume': {
      $orbitSpeechPaused.set(action === 'pause')
      return status(action === 'pause'
        ? say('HUD speech paused.', 'HUD-Sprachausgabe pausiert.')
        : say('HUD speech resumed.', 'HUD-Sprachausgabe fortgesetzt.'))
    }
    case 'clear-overlay':
      $orbitClearCards.set($orbitClearCards.get() + 1)
      return status(say('HUD cards cleared.', 'HUD-Karten ausgeblendet.'))
    case 'stop': {
      if (!context.busy) {
        return status(say('Playback stopped.', 'Sprachausgabe gestoppt.'))
      }
      return await context.onStop?.()
        ? status(say('Stop requested.', 'Stopp angefordert.'))
        : status(say('Turn not stopped.', 'Antwort nicht gestoppt.'), 'warning')
    }
    case 'retry':
    case 'independent-review': {
      // A real slash action owns retries and reviews. Never synthesize a user prompt.
      const name = action === 'retry' ? 'retry' : 'review'
      if (!context.sessionId || !isDesktopSlashCommand(name)) {
        return status(say(`/${name} is unavailable here.`, `/${name} ist hier nicht verfügbar.`), 'warning')
      }
      const accepted = await context.onSubmit(`/${name}`, { sessionId: context.sessionId, attachments: [] })
      return accepted
        ? status(say(`/${name} requested.`, `/${name} angefordert.`))
        : status(say(`/${name} was not accepted.`, `/${name} wurde nicht angenommen.`), 'warning')
    }
  }
}

export async function executeOrbitCommand(command: OrbitLocalCommand, context: CommandContext): Promise<CommandStatus> {
  try {
    switch (command.type) {
      case 'control': return await controlOrbit(command.action, context)
      case 'set_reply_mode':
        $orbitReplyMode.set(command.mode)
        $orbitSpeechPaused.set(false)
        return status(command.mode === 'text-only' ? say('Replies: text only.', 'Antworten: nur Text.') : say('Replies: voice and text.', 'Antworten: Sprache und Text.'))
      case 'set_speed_mode':
        $orbitSpeedMode.set(command.mode)
        return status(say(`HUD voice speed: ${command.mode}.`, `HUD-Sprachtempo: ${command.mode}.`))
      case 'set_reasoning': {
        const route = sessionCommandRoute(context.sessionId)
        if (!route) {
          return needsChat()
        }
        const { owner, sessionId } = route
        const receipt = await requestGatewayForAgent<{ value?: string }>(owner.connectionId, owner.profile, 'config.set', {
          session_id: sessionId, key: 'reasoning', scope: 'session', value: command.effort
        })
        return receipt?.value === command.effort
          ? status(`Reasoning: ${command.effort}.`)
          : status(say('Reasoning not changed.', 'Reasoning nicht geändert.'), 'warning')
      }
      case 'switch_model': {
        const route = sessionCommandRoute(context.sessionId)
        return route ? await switchOrbitModel(command.model, route) : needsChat()
      }
    }
  } catch {
    return status(say('Command could not be applied.', 'Befehl konnte nicht angewendet werden.'), 'warning')
  }
}
