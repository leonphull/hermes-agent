import type { OrbitSpeedMode } from './fast-voice-pipeline'

export type OrbitReasoning = 'low' | 'medium' | 'high' | 'xhigh'
export type OrbitReplyMode = 'text-only' | 'speech-and-text'
export type OrbitControl = 'stop' | 'pause' | 'resume' | 'retry' | 'independent-review' | 'clear-overlay'

export type OrbitLocalCommand =
  | { type: 'switch_model'; model: string }
  | { type: 'set_reasoning'; effort: OrbitReasoning }
  | { type: 'set_speed_mode'; mode: OrbitSpeedMode }
  | { type: 'set_reply_mode'; mode: OrbitReplyMode }
  | { type: 'control'; action: OrbitControl }

const MODELS = new Map([
  ['neon', 'gemini-4-neon'], ['astra', 'gpt-6.3-astra'], ['sol', 'gpt-6.2-sol'],
  ['opus', 'claude-opus-5-5[1m]'], ['glm', 'glm-5.3']
])
const CANONICAL_MODELS = new Set(MODELS.values())
const MODEL_TOKEN = /^[a-z\d][a-z\d-]*(?:\/[a-z\d][a-z\d._:-]*)+(?:\[\d+[km]\])?$/i
const MODEL_COMMAND = /^(?:(?:wechs(?:el|le)|stell(?:e)?) (?:auf|(?:dein )?modell (?:von [\w.-]+ )?auf)|switch (?:to|(?:your )?model (?:from [\w.-]+ )?to)) (\S+)$/i
const REASONING_COMMAND = /^(?:reasoning |(?:wechsel von reasoning (?:minimal|low|medium|high|xhigh|extra high) auf|(?:set|switch) reasoning to) )(minimal|low|medium|high|xhigh|extra[ -]high)$/
const SPEED_COMMAND = /^(?:(?:geh(?:e)? auf|switch to|set speed to) )?(deliberate|balanced|fast|ultrafast)(?: (?:mode|modus))?$/
const VOICE_ONLY = /^(?:nur text|text only|leise)$/
const VOICE_AND_TEXT = /^(?:text und sprache|sprache und text|voice and text|text and voice)$/
const CONTROLS: ReadonlyArray<readonly [RegExp, OrbitControl]> = [
  [/^(?:stop|stopp|stoppe)$/, 'stop'],
  [/^(?:pause|pausier(?:e)?)$/, 'pause'],
  [/^(?:weiter|mach weiter|resume|continue)$/, 'resume'],
  [/^(?:mach das noch ?mal|retry|try again)$/, 'retry'],
  [/^(?:hol(?:e)? einen unabhängigen reviewer|independent review)$/, 'independent-review'],
  [/^(?:blende (?:die )?karten aus|clear (?:the )?overlay)$/, 'clear-overlay']
]

export function orbitCommandText(input: string): string {
  return input.normalize('NFC').trim().replace(/[.!?]+$/, '').trimEnd().replace(/\s+/gu, ' ')
}

// Bare names inside a sentence are mentions unless set off as a vocative.
const WAKE_PREFIX = /^(?:hey[\s,]+(?:hermes|orbit)(?![\p{L}\p{N}_-])|(?:hermes|orbit)(?=\s*[,;:.!?–—]|\s*$))[\s,;:.!?–—-]*/iu
const WAKE_VOCATIVE = /[,;:]\s*(?:hey\s+)?(?:hermes|orbit)(?=\s*[,;:.!?–—]|\s*$)[\s,;:.!?–—-]*/iu

export function orbitWakePrefix(input: string): string | null {
  const text = input.trim()
  return WAKE_PREFIX.test(text) ? text.replace(WAKE_PREFIX, '').trim() : null
}

export function orbitWakeAddress(input: string): string | null {
  const prefix = orbitWakePrefix(input)
  if (prefix !== null) {
    return prefix
  }
  const wake = WAKE_VOCATIVE.exec(input)
  return wake ? [input.slice(0, wake.index).trim(), input.slice(wake.index + wake[0].length).trim()].filter(Boolean).join(' ') : null
}

export function parseOrbitCommand(input: string): OrbitLocalCommand | null {
  if (/[?？؟]\s*$/u.test(input)) {
    return null
  }
  const original = orbitCommandText(orbitWakeAddress(input) ?? input)
  const text = original.toLowerCase()
  const target = MODEL_COMMAND.exec(original)?.[1]
  if (target) {
    const alias = MODELS.get(target.toLowerCase())
    const model = alias ?? (CANONICAL_MODELS.has(target.toLowerCase()) ? target.toLowerCase() : null)
    return model || MODEL_TOKEN.test(target) ? { type: 'switch_model', model: model ?? target } : null
  }

  const effort = REASONING_COMMAND.exec(text)?.[1]
  if (effort) {
    return { type: 'set_reasoning', effort: effort === 'minimal' ? 'low' : effort.startsWith('extra') ? 'xhigh' : effort as OrbitReasoning }
  }
  const mode = SPEED_COMMAND.exec(text)?.[1]
  if (mode && (mode === 'ultrafast' || text !== mode)) {
    return { type: 'set_speed_mode', mode: mode as OrbitSpeedMode }
  }
  if (VOICE_ONLY.test(text) || VOICE_AND_TEXT.test(text)) {
    return { type: 'set_reply_mode', mode: VOICE_ONLY.test(text) ? 'text-only' : 'speech-and-text' }
  }
  const control = CONTROLS.find(([phrase]) => phrase.test(text))
  return control ? { type: 'control', action: control[1] } : null
}

const VISUAL_CONTEXT = /(?<!\p{L})(?:bildschir\p{L}*|fenster|webseite|seite|screenshot\p{L}*|screen\p{L}*|window|page|anzeige|sichtbar\p{L}*|visible|vor mir|on display|ausgewähl\p{L}*|markier\p{L}*|highlight\p{L}*|select\p{L}*|cursor|pointer|mauszeiger|bild|image|photo|grafik|chart|zeile|tab|button|hier oben|hier unten)(?!\p{L})/iu
const CONVERSATIONAL = /^(?:bitte |please )?(?:erklär(?:e)?|erläutere|explain|fasse? (?:das )?zusammen|fass (?:das )?zusammen|summari[sz]e|kannst du (?:das )?(?:erklären|zusammenfassen)|can you (?:explain|summari[sz]e)|warum|why|was meinst du|what do you mean)(?:$|\s)/iu

export function shouldSkipScreenshot(input: string): boolean {
  if (parseOrbitCommand(input)) {
    return true
  }
  const text = orbitCommandText(orbitWakePrefix(input) ?? input)
  return !VISUAL_CONTEXT.test(text) && CONVERSATIONAL.test(text)
}
