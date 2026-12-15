import { orbitCommandText, orbitWakeAddress } from './orbit-commands'

export interface OrbitAddressingContext {
  alwaysOn: boolean
  awaitingConfirmation?: boolean
  /** Elapsed time since the last live assistant turn in this conversation. */
  lastAgentTurnMs?: number
}

export interface OrbitAddressingOptions {
  decisionModelCheck?: (transcript: string) => Promise<boolean>
  timeoutMs?: number
}

export type OrbitAddressingDecision =
  | { decision: 'accept'; cleanedText: string }
  | { decision: 'ignore_ambient'; cleanedText: '' }

const FILLER = /^(?:(?:äh+m?|öh+m?|um+|uh+|h+m+|m+h+m+|genau|okay|ok|ja|yeah|yep|moment|just a moment)(?:\s+|$))+$/iu
const CONFIRMATION = /^(?:ja|yes|jetzt|now|ok(?:ay)? mach|okay|ok|abbrechen|nein|no|cancel|confirm|bestätigen|go ahead)$/iu
const POSSIBLY_ADDRESSED = /^(?:(?:bitte|please)\b|(?:kannst|könntest|würdest|sollst) du\b|(?:could|can|would|will) you\b|(?:zeig\p{L}*|prüf\p{L}*|schreib\p{L}*|erklär\p{L}*|öffne\p{L}*|such\p{L}*|lies|mach\p{L}*|beende\p{L}*|starte\p{L}*|klick\p{L}*|schließ\p{L}*|wechsel\p{L}*|sag\p{L}*|fasse?|zeige?|sende?|find|show|check|write|explain|open|search|read|do|start|click|close|switch|tell|send|run|summari[sz]e)(?!\p{L}))/iu
const IGNORE: OrbitAddressingDecision = { decision: 'ignore_ambient', cleanedText: '' }
const FOLLOW_UP_MS = 12_000
const DECISION_TIMEOUT_MS = 850

const accept = (cleanedText: string): OrbitAddressingDecision => ({ decision: 'accept', cleanedText })

/** Hot paths are synchronous; only ambiguous addressed speech may wait on the optional classifier. */
export function evaluateOrbitAddressing(
  transcript: string,
  context: OrbitAddressingContext,
  options: OrbitAddressingOptions = {}
): OrbitAddressingDecision | Promise<OrbitAddressingDecision> {
  const text = transcript.trim()
  if (!context.alwaysOn) {
    return accept(text)
  }

  const addressed = orbitWakeAddress(text)
  const body = addressed ?? text
  const normalized = orbitCommandText(body.replace(/[,;:]/g, ' '))
  if (CONFIRMATION.test(normalized) && context.awaitingConfirmation) {
    return /[?？؟]/u.test(body) ? IGNORE : accept(body)
  }
  if (!/[\p{L}\p{N}]/u.test(normalized) || FILLER.test(normalized)) {
    return IGNORE
  }
  if (addressed !== null) {
    return accept(addressed)
  }
  const elapsed = context.lastAgentTurnMs ?? Infinity
  if (elapsed >= 0 && elapsed <= FOLLOW_UP_MS) {
    return accept(text)
  }
  return options.decisionModelCheck && POSSIBLY_ADDRESSED.test(normalized)
    ? checkAddressing(text, options.decisionModelCheck, options.timeoutMs ?? DECISION_TIMEOUT_MS)
    : IGNORE
}

async function checkAddressing(
  text: string,
  check: NonNullable<OrbitAddressingOptions['decisionModelCheck']>,
  timeoutMs: number
): Promise<OrbitAddressingDecision> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = Math.min(DECISION_TIMEOUT_MS, Math.max(0, timeoutMs))
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), deadline) })
    const admitted = await Promise.race([timeout, check(text)])
    return admitted === true ? accept(text) : IGNORE
  } catch {
    return IGNORE
  } finally {
    clearTimeout(timer)
  }
}
