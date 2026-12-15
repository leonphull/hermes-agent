import { isOrbitQuestion, orbitCommandText, orbitWakeAddress, orbitWakePrefix } from './orbit-commands'

export interface OrbitAddressingContext {
  alwaysOn: boolean
  awaitingConfirmation?: boolean
  agentNames?: readonly string[]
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
// STT can add vocative commas after ordinary sentence starters, especially in German.
const SENTENCE_STARTERS = new Set((
  'aber ach achso also danach danke dann das dass der die ein eine einen er es falls genau gut heute hier ich ihr im in ist ja jetzt kann kannst kein klar könnte könntest lasst man mir mit nein noch nur ob oder okay ok sie so sonst und vom von wann warum was weil wenn wer werde werden will willst wie wir wo würde würdest zu zuerst zum zur ' +
  'a about actually after am an and are as at before but by could did do does for from good here how i if in is it just let maybe my no not now of oh ok okay on only or our right shall should so some still thanks that the then there these they this those to well we what when where which who why will with would yes you your ' +
  'bitte halt stopp stop warte warten wart wartest zeig prüf frag gib geh gehe hol komm lass lauf leg lösch nimm öffne pausier pausiere schau setz stell stelle such tu vergleiche wechsel wechsle wechselst weiter zeige ' +
  'abbrechen blende check clear close compare continue explain find get go hold keep look make move open pause please read remove repeat resume retry run say send set show speak start summarize summarise switch take tell try wait write'
).split(' '))
const GREETING = /^(?:hey|hi|hello|hallo|moin|guten (?:morgen|tag|abend))[\s,]+([\p{L}][\p{L}\p{M}'’-]*)/iu
const VOCATIVE = /^(\p{Lu}[\p{Lu}\p{M}'’-]*\p{Ll}[\p{L}\p{M}'’-]*)\s*,\s*\S/u
const ROOM_SPEECH = /^(?:warte (?:mal )?kurz|(?:ich )?bin gleich da|komm(?:st du)? (?:mal )?her|einen moment bitte|ich ruf(?:e)? dich (?:gleich )?zurück|hallo hier ist|entschuldigung|hold on (?:a|one) (?:second|sec|moment)|hang on (?:a|one) (?:second|sec|moment)|(?:i['’]ll )?be right back|(?:hi |hello )?this is [\p{L}]+ (?:speaking|calling)|(?:hi|hello) this is|i['’]ll call you back|come here)(?=\s|$)/iu

function isThirdPartyAddress(text: string): boolean {
  const name = GREETING.exec(text)?.[1] ?? VOCATIVE.exec(text)?.[1]
  return name !== undefined && !SENTENCE_STARTERS.has(name.toLowerCase()) && !POSSIBLY_ADDRESSED.test(name)
}

export function isOrbitConfirmation(input: string): boolean {
  return !isOrbitQuestion(input) && CONFIRMATION.test(orbitCommandText(input.replace(/[,;:]/g, ' ')))
}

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

  const addressed = orbitWakeAddress(text, context.agentNames)
  if (isThirdPartyAddress(text) && (addressed === null || orbitWakePrefix(text, context.agentNames) === null)) {
    return IGNORE
  }
  const body = addressed ?? text
  const normalized = orbitCommandText(body.replace(/[,;:]/g, ' '))
  if (context.awaitingConfirmation) {
    if (isOrbitQuestion(body)) {
      return IGNORE
    }
    if (isOrbitConfirmation(body)) {
      return accept(body)
    }
  }
  if (!/[\p{L}\p{N}]/u.test(normalized) || FILLER.test(normalized)) {
    return IGNORE
  }
  if (addressed !== null) {
    return accept(addressed)
  }
  if (ROOM_SPEECH.test(normalized)) {
    return IGNORE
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
