import { isOrbitReflexAppName, type OrbitReflexAction } from '../../../electron/orbit-reflex-action'

import type { OrbitSpeedMode } from './fast-voice-pipeline'

export type { OrbitReflexAction }
export type OrbitReasoning = 'low' | 'medium' | 'high' | 'xhigh'
export type OrbitReplyMode = 'text-only' | 'speech-and-text'
export type OrbitControl = 'stop' | 'pause' | 'resume' | 'retry' | 'independent-review' | 'clear-overlay'

export type OrbitLocalCommand =
  | { type: 'switch_model'; model: string }
  | { type: 'set_reasoning'; effort: OrbitReasoning }
  | { type: 'set_speed_mode'; mode: OrbitSpeedMode }
  | { type: 'set_reply_mode'; mode: OrbitReplyMode }
  | { type: 'control'; action: OrbitControl }
  | { type: 'reflex'; action: OrbitReflexAction }

const MODELS = new Map([
  ['neon', 'gemini-4-neon'], ['astra', 'gpt-6.3-astra'], ['sol', 'gpt-6.2-sol'],
  ['opus', 'claude-opus-5-5[1m]'], ['glm', 'glm-5.3']
])
const CANONICAL_MODELS = new Set(MODELS.values())
const MODEL_TOKEN = /^[a-z\d][a-z\d-]*(?:\/[a-z\d][a-z\d._:-]*)+(?:\[\d+[km]\])?$/i
const DE_SWITCH = '(?:wechsel(?:e)?|wechsle|stell(?:e)?|geh(?:e)?) (?:mal |bitte ){0,2}'
const MODEL_COMMAND = new RegExp(`^(?:${DE_SWITCH}(?:(?:dein )?modell (?:von [\\w.-]+ )?)?auf|switch (?:(?:your )?model (?:from [\\w.-]+ )?)?to) (.+)$`, 'i')
const EFFORT = 'minimal|low|medium|high|xhigh|extra[ -]high'
const REASONING_COMMAND = new RegExp(`^(?:reasoning |mach (?:mal |bitte ){0,2}reasoning |${DE_SWITCH}(?:auf reasoning |reasoning auf |von reasoning (?:${EFFORT}) auf )|(?:set|switch) reasoning to )(${EFFORT})$`)
const SPEED_COMMAND = new RegExp(`^(?:${DE_SWITCH}auf |switch to |set speed to )?(deliberate|balanced|fast|ultrafast)(?: (?:mode|modus))?$`)
const TEXT_ONLY = /^(?:nur text|text only|leise)$/
const VOICE_AND_TEXT = /^(?:text und sprache|sprache und text|mit sprache|sprich wieder|voice and text|text and voice|speak again)$/
const CONTROLS: ReadonlyArray<readonly [RegExp, OrbitControl]> = [
  [/^(?:stop|stopp|stoppe|halt|halt an|abbrechen)$/, 'stop'],
  [/^(?:pause|pausier(?:e)?)$/, 'pause'],
  [/^(?:weiter|mach weiter|hör zu|hoer zu|listen|resume|continue)$/, 'resume'],
  [/^(?:mach das (?:ganze )?noch ?mal|nochmal|retry|try again)$/, 'retry'],
  [/^(?:hol(?:e)? (?:dir )?(?:einen|['’]?nen) (?:unabhängigen )?reviewer|independent review|get an independent reviewer)$/, 'independent-review'],
  [/^(?:blende (?:die )?karten aus|karten ausblenden|clear (?:the )?overlay)$/, 'clear-overlay']
]
// Whole-utterance matches only: anything longer is a sentence for the agent, not a reflex.
const REFLEXES: ReadonlyArray<readonly [RegExp, OrbitReflexAction]> = [
  [/^(?:scroll runter|seite runter|runter scrollen|scroll down|page down)$/, { kind: 'scroll', direction: 'down' }],
  [/^(?:scroll hoch|seite hoch|hoch scrollen|scroll up|page up)$/, { kind: 'scroll', direction: 'up' }],
  [/^(?:nächster tab|next tab)$/, { kind: 'tab', direction: 'next' }],
  [/^(?:vorheriger tab|previous tab|prev tab)$/, { kind: 'tab', direction: 'previous' }],
  [/^(?:zoom rein|zoom in)$/, { kind: 'zoom', direction: 'in' }],
  [/^(?:zoom raus|zoom out)$/, { kind: 'zoom', direction: 'out' }],
  [/^(?:zoom zurück|zoom zurueck|reset zoom)$/, { kind: 'zoom', direction: 'reset' }],
  [/^(?:(?:gehe? )?zurück|(?:gehe? )?zurueck|go back)$/, { kind: 'nav', direction: 'back' }],
  [/^(?:vorwärts|vorwaerts|go forward)$/, { kind: 'nav', direction: 'forward' }]
]
const OPEN_APP = /^(?:öffne|oeffne|open) (.+)$/i

function parseReflex(original: string, text: string): OrbitReflexAction | null {
  const reflex = REFLEXES.find(([phrase]) => phrase.test(text))
  if (reflex) {
    return { ...reflex[1] }
  }
  const app = OPEN_APP.exec(original)?.[1]
  return app && isOrbitReflexAppName(app) ? { kind: 'open_app', app } : null
}

export function orbitCommandText(input: string): string {
  return input.normalize('NFC').trim().replace(/[.!?]+$/, '').trimEnd().replace(/\s+/gu, ' ')
}

const BUILTIN_NAMES = ['hermes', 'orbit'] as const
const GENERIC_NAMES = new Set(['default', 'all', '__all__', 'local', 'agent', 'assistant', 'profile'])
const VOCATIVE_END = String.raw`(?=\s*[,;:.!?？؟–—]|\s*$)`
const WAKE_SEPARATOR = String.raw`[\s,;:.!–—-]*`

function wakeNamesPattern(agentNames: readonly string[]): string {
  const names = new Set<string>(BUILTIN_NAMES)
  for (const raw of agentNames) {
    const name = raw.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()
    if ([...name].length >= 2 && /\p{L}/u.test(name) && !GENERIC_NAMES.has(name)) {
      names.add(name)
    }
  }
  return `(?:${[...names].sort((a, b) => b.length - a.length).map(name =>
    name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll(' ', String.raw`\s+`)
  ).join('|')})`
}

// Bare names inside a sentence are mentions unless set off as a vocative.
function wakePrefixPattern(names: string): RegExp {
  return new RegExp(String.raw`^(?:hey[\s,]+${names}(?![\p{L}\p{M}\p{N}_-])|${names}${VOCATIVE_END})${WAKE_SEPARATOR}`, 'iu')
}

function wakeVocativePattern(names: string): RegExp {
  return new RegExp(String.raw`[,;:]\s*(?:hey\s+)?${names}${VOCATIVE_END}${WAKE_SEPARATOR}`, 'iu')
}

const BUILTIN_PREFIX = wakePrefixPattern(wakeNamesPattern([]))
const BUILTIN_VOCATIVE = wakeVocativePattern(wakeNamesPattern([]))

export function orbitWakePrefix(input: string, agentNames?: readonly string[]): string | null {
  const text = input.normalize('NFC').trim()
  const wake = agentNames?.length ? wakePrefixPattern(wakeNamesPattern(agentNames)) : BUILTIN_PREFIX
  const found = wake.exec(text)
  return found ? text.slice(found[0].length).trim() : null
}

export function orbitWakeAddress(input: string, agentNames?: readonly string[]): string | null {
  const text = input.normalize('NFC').trim()
  const prefix = orbitWakePrefix(text, agentNames)
  if (prefix !== null) {
    return prefix
  }
  const wake = (agentNames?.length ? wakeVocativePattern(wakeNamesPattern(agentNames)) : BUILTIN_VOCATIVE).exec(text)
  return wake ? [text.slice(0, wake.index).trim(), text.slice(wake.index + wake[0].length).trim()].filter(Boolean).join(' ').replace(/\s+(?=[?？؟])/gu, '') : null
}

const SPOKEN_MODEL_ALIASES = new Map<string, string>([
  ['neon', 'gemini-4-neon'],
  ['4 neon', 'gemini-4-neon'],
  ['gemini neon', 'gemini-4-neon'],
  ['gemini 4 neon', 'gemini-4-neon'],
  ['astra', 'gpt-6.3-astra'],
  ['astra 6.3', 'gpt-6.3-astra'],
  ['6.3 astra', 'gpt-6.3-astra'],
  ['gpt 6.3 astra', 'gpt-6.3-astra'],
  ['gpt-6.3 astra', 'gpt-6.3-astra'],
  ['gpt astra 6.3', 'gpt-6.3-astra'],
  ['sol', 'gpt-6.2-sol'],
  ['sol 6.2', 'gpt-6.2-sol'],
  ['6.2 sol', 'gpt-6.2-sol'],
  ['gpt 6.2 sol', 'gpt-6.2-sol'],
  ['gpt-6.2 sol', 'gpt-6.2-sol'],
  ['opus', 'claude-opus-5-5[1m]'],
  ['opus 5.5', 'claude-opus-5-5[1m]'],
  ['claude opus', 'claude-opus-5-5[1m]'],
  ['glm', 'glm-5.3'],
  ['glm 5.3', 'glm-5.3']
])

function parseModelTarget(input: string): string | null {
  const raw = MODEL_COMMAND.exec(input)?.[1]?.trim()
  if (!raw) {
    return null
  }
  const cleaned = raw.toLowerCase().replace(/\s+/g, ' ')
  const alias = SPOKEN_MODEL_ALIASES.get(cleaned)
  if (alias) {
    return alias
  }
  const slug = cleaned.replace(/\s+/g, '-')
  if (CANONICAL_MODELS.has(slug)) {
    return slug
  }
  if (!cleaned.includes(' ') && MODEL_TOKEN.test(raw)) {
    return raw
  }
  return null
}

export const isOrbitQuestion = (text: string): boolean => /[?？؟]/u.test(text)

export function parseOrbitCommand(input: string, agentNames?: readonly string[]): OrbitLocalCommand | null {
  const addressed = orbitWakeAddress(input, agentNames)
  const body = addressed ?? input
  if (isOrbitQuestion(body)) {
    return null
  }
  const original = orbitCommandText(body)
  const text = original.toLowerCase()
  const model = parseModelTarget(original)
  if (model) {
    return { type: 'switch_model', model }
  }

  const effort = REASONING_COMMAND.exec(text)?.[1]
  if (effort) {
    return { type: 'set_reasoning', effort: effort === 'minimal' ? 'low' : effort.startsWith('extra') ? 'xhigh' : effort as OrbitReasoning }
  }
  const mode = SPEED_COMMAND.exec(text)?.[1]
  if (mode && (mode === 'ultrafast' || text !== mode)) {
    return { type: 'set_speed_mode', mode: mode as OrbitSpeedMode }
  }
  if (TEXT_ONLY.test(text) || VOICE_AND_TEXT.test(text)) {
    return { type: 'set_reply_mode', mode: TEXT_ONLY.test(text) ? 'text-only' : 'speech-and-text' }
  }
  if (addressed !== null && text === 'warte kurz') {
    return { type: 'control', action: 'pause' }
  }
  const control = CONTROLS.find(([phrase]) => phrase.test(text))
  if (control) {
    return { type: 'control', action: control[1] }
  }
  const reflex = parseReflex(original, text)
  return reflex ? { type: 'reflex', action: reflex } : null
}

const VISUAL_CONTEXT = /(?<!\p{L})(?:bildschir\p{L}*|fenster|webseite|seite|screenshot\p{L}*|screen\p{L}*|window|page|anzeige|sichtbar\p{L}*|visible|vor mir|on display|ausgewähl\p{L}*|markier\p{L}*|highlight\p{L}*|select\p{L}*|cursor|pointer|mauszeiger|bild|image|photo|grafik|chart|zeile|tab|button|hier oben|hier unten)(?!\p{L})/iu
const CONVERSATIONAL = /^(?:bitte |please )?(?:erklär(?:e)?|erläutere|explain|fasse? (?:das )?zusammen|fass (?:das )?zusammen|summari[sz]e|kannst du (?:das )?(?:erklären|zusammenfassen)|can you (?:explain|summari[sz]e)|warum|why|was meinst du|what do you mean)(?:$|\s)/iu

export function shouldSkipScreenshot(input: string, agentNames?: readonly string[]): boolean {
  if (parseOrbitCommand(input, agentNames)) {
    return true
  }
  const text = orbitCommandText(orbitWakeAddress(input, agentNames) ?? input)
  return !VISUAL_CONTEXT.test(text) && CONVERSATIONAL.test(text)
}
