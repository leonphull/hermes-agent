import { isOrbitQuestion, orbitCommandText, orbitWakeAddress, orbitWakePrefix } from './orbit-commands'

export interface OrbitAddressingContext {
  alwaysOn: boolean
  openPanel?: boolean
  awaitingConfirmation?: boolean
  agentNames?: readonly string[]
}

export type OrbitAddressingDecision =
  | { decision: 'accept'; cleanedText: string }
  | { decision: 'ignore_ambient'; cleanedText: '' }

const STRIP_NON_SPEECH_TAGS = /(?:^|\s)(?:\[[^\]]+\]|\([^)]+\)|\*[^*]+\*|♪[^♪]*♪?)(?=$|\s|[.,!?;:])/gu
const FILLER = /^(?:(?:äh+m?|öh+m?|um+|uh+|h+m+|m+h+m+|genau|okay|ok|ja|yeah|yep|moment|just a moment)(?:\s+|$))+$/iu
const CONFIRMATION = /^(?:ja|yes|jetzt|now|ok(?:ay)? mach|okay|ok|abbrechen|nein|no|cancel|confirm|bestätigen|go ahead)$/iu
const POSSIBLY_ADDRESSED = /^(?:(?:bitte|please)\b|(?:kannst|könntest|würdest|sollst) du\b|(?:could|can|would|will) you\b|(?:zeig\p{L}*|prüf\p{L}*|schreib\p{L}*|erklär\p{L}*|öffne\p{L}*|such\p{L}*|lies|mach\p{L}*|beende\p{L}*|starte\p{L}*|klick\p{L}*|schließ\p{L}*|wechsel\p{L}*|sag\p{L}*|fasse?|zeige?|sende?|find|show|check|write|explain|open|search|read|do|start|click|close|switch|tell|send|run|summari[sz]e)(?!\p{L}))/iu
// STT can add vocative commas after ordinary sentence starters, especially in German.
const SENTENCE_STARTERS = new Set((
  'hör hor hörst horst listen hey hi hello hallo grüß grüss aber ach achso also danach danke dann das dass der die ein eine einen er es falls genau gut heute hier ich ihr im in ist ja jetzt kann kannst kein klar könnte könntest lasst man mir mit nein noch nur ob oder okay ok sie so sonst und vom von wann warum was weil wenn wer werde werden will willst wie wir wo würde würdest zu zuerst zum zur ' +
  'a about actually after am an and are as at before but by could did do does for from good here how i if in is it just let maybe my no not now of oh ok okay on only or our right shall should so some still thanks that the then there these they this those to well we what when where which who why will with would yes you your ' +
  'bitte halt stopp stop warte warten wart wartest zeig prüf frag gib geh gehe hol komm lass lauf leg lösch nimm öffne pausier pausiere schau setz stell stelle such tu vergleiche wechsel wechsle wechselst weiter zeige ' +
  'abbrechen blende check clear close compare continue explain find get go hold keep look make move open pause please read remove repeat resume retry run say send set show speak start summarize summarise switch take tell try wait write'
).split(' '))
const GREETING = /^(?:hey|hi|hello|hallo|moin|guten (?:morgen|tag|abend))[\s,]+([\p{L}][\p{L}\p{M}\p{N}'’-]*)/iu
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

const accept = (cleanedText: string): OrbitAddressingDecision => ({ decision: 'accept', cleanedText })

function confirmationDecision(body: string, awaiting: boolean | undefined): OrbitAddressingDecision | undefined {
  if (!awaiting) {
    return undefined
  }
  if (isOrbitQuestion(body)) {
    return IGNORE
  }
  return isOrbitConfirmation(body) ? accept(body) : undefined
}

/** Optional explicit addressing overrides room chatter, never an explicit third-party address. */
export function evaluateOrbitAddressing(transcript: string, context: OrbitAddressingContext): OrbitAddressingDecision {
  const raw = transcript.trim()
  if (!context.alwaysOn) {
    return accept(raw)
  }
  const text = raw.replace(STRIP_NON_SPEECH_TAGS, ' ').replace(/\s+/g, ' ').trim()
  if (!text) {
    return IGNORE
  }

  const addressed = orbitWakeAddress(text, context.agentNames)
  if (isThirdPartyAddress(text) && (addressed === null || orbitWakePrefix(text, context.agentNames) === null)) {
    return IGNORE
  }
  const body = addressed ?? text
  const normalized = orbitCommandText(body.replace(/[,;:]/g, ' '))
  const confirmation = confirmationDecision(body, context.awaitingConfirmation)
  if (confirmation) {
    return confirmation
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
  return accept(text)
}
