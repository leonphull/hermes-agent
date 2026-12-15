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

import type { OrbitControl, OrbitLocalCommand, OrbitReflexAction } from './orbit-commands'
import { $orbitClearCards, $orbitReplyMode, $orbitSpeechPaused, $orbitSpeedMode } from './orbit-prefs'

interface CommandContext {
  sessionId: ChatBarProps['sessionId']
  onSubmit: ChatBarProps['onSubmit']
  busy: boolean
  onStop?: () => boolean | Promise<boolean>
  /** Ask mode: desktop reflexes are refused in Electron. Fail-closed: only an explicit `false` unlocks them. */
  readOnly?: boolean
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

type CommandRoute = NonNullable<ReturnType<typeof sessionCommandRoute>>

const configWrites = new Map<string, Promise<void>>()
const modelIntents = new Map<string, symbol>()

function routeKey({ owner, sessionId }: CommandRoute): string {
  return JSON.stringify([owner.connectionId, owner.profile, sessionId])
}

// Model and reasoning writes share a session. Preserve gesture order across text and voice,
// but never hold the lane while a model confirmation is waiting for the user.
function queueConfigWrite<T>(key: string, write: () => Promise<T>): Promise<T> {
  const previous = configWrites.get(key)
  const result = previous ? previous.then(write) : write()
  const settled = result.then(() => {}, () => {})
  configWrites.set(key, settled)
  void settled.then(() => {
    if (configWrites.get(key) === settled) {
      configWrites.delete(key)
    }
  })
  return result
}

async function switchOrbitModel(model: string, route: CommandRoute): Promise<CommandStatus> {
  const { owner, sessionId } = route
  const key = routeKey(route)
  const intent = Symbol()
  modelIntents.set(key, intent)
  const superseded = () => modelIntents.get(key) !== intent
  const clearIntent = () => {
    if (!superseded()) {
      modelIntents.delete(key)
    }
  }
  const slash = model.indexOf('/')
  const value = slash === -1 ? `${model} --session` : `${model.slice(slash + 1)} --provider ${model.slice(0, slash)} --session`
  const request = (confirmed = false) => requestGatewayForAgent<ModelReceipt>(owner.connectionId, owner.profile, 'config.set', {
    session_id: sessionId, key: 'model', value, confirm_expensive_model: confirmed
  })
  let waitingForConfirm = false
  try {
    const { before, applied } = await queueConfigWrite(key, async () => ({ before: $sessionStates.get()[sessionId], applied: await request() }))
    if (!applied?.confirm_required) {
      return modelResult(applied, model)
    }
    if (superseded()) {
      return status(translateNow('desktop.modelSwitchStaleNotice'), 'info')
    }
    const isStale = () => {
      const current = $sessionStates.get()[sessionId]
      return superseded() || $activeSessionId.get() !== sessionId ||
        current?.model !== before?.model || current?.provider !== before?.provider
    }
    const confirm = surfaceModelSwitchConfirm({
      model,
      confirmMessage: applied.confirm_message,
      failureMessage: translateNow('desktop.modelSwitchFailed'),
      isStale,
      requestConfirmed: () => queueConfigWrite(key, async () => {
        if (isStale()) {
          throw new Error(translateNow('desktop.modelSwitchStaleNotice'))
        }
        return request(true)
      }),
      finish: receipt => { notify(modelResult(receipt, model)) }
    })
    waitingForConfirm = true
    void confirm.then(clearIntent, clearIntent)
    return status(say('Confirm the model switch on screen.', 'Bestätige den Modellwechsel am Bildschirm.'), 'info')
  } finally {
    if (!waitingForConfirm) {
      clearIntent()
    }
  }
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

async function runReflex(action: OrbitReflexAction, readOnly: boolean): Promise<CommandStatus> {
  const bridge = window.hermesDesktop?.orbitReflex
  if (!bridge) {
    return status(say('Desktop actions are unavailable here.', 'Desktop-Aktionen sind hier nicht verfügbar.'), 'warning')
  }
  // Electron records the Six-Clocks entry for every reflex, including refusals.
  const result = await bridge.run(action, { readOnly })
  if (result.ok) {
    return status(say('Done.', 'Erledigt.'))
  }
  switch (result.blocked) {
    case 'read_only_mode':
      return status(say('Ask mode: desktop actions are off.', 'Fragemodus: Desktop-Aktionen sind aus.'), 'info')
    case 'safety_paused':
      return status(say('Computer control is paused.', 'Computersteuerung ist pausiert.'), 'warning')
    case 'safety_stopped':
      return status(say('Computer control is stopped.', 'Computersteuerung ist gestoppt.'), 'warning')
    case 'hud_focused':
      return status(say('Hermes has the keyboard focus. Click the target app, then try again.', 'Hermes hat den Tastaturfokus. Klicke die Ziel-App an und versuche es erneut.'), 'warning')
    default:
      return status(say('Desktop action failed.', 'Desktop-Aktion fehlgeschlagen.'), 'warning')
  }
}

export async function executeOrbitCommand(command: OrbitLocalCommand, context: CommandContext): Promise<CommandStatus> {
  try {
    switch (command.type) {
      case 'control': return await controlOrbit(command.action, context)
      case 'reflex': return await runReflex(command.action, context.readOnly !== false)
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
        const receipt = await queueConfigWrite(routeKey(route), () =>
          requestGatewayForAgent<{ value?: string }>(owner.connectionId, owner.profile, 'config.set', {
            session_id: sessionId, key: 'reasoning', scope: 'session', value: command.effort
          })
        )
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
