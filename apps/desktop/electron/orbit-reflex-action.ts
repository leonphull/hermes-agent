// Shared by the renderer grammar (orbit-commands.ts) and main's IPC re-validation (orbit-reflex.ts).
// Pure: no Node or Electron imports, so the renderer bundle can import it.

export type OrbitReflexAction =
  | { kind: 'scroll'; direction: 'up' | 'down' }
  | { kind: 'tab'; direction: 'next' | 'previous' }
  | { kind: 'zoom'; direction: 'in' | 'out' | 'reset' }
  | { kind: 'nav'; direction: 'back' | 'forward' }
  | { kind: 'open_app'; app: string }

const DIRECTIONS: Readonly<Record<Exclude<OrbitReflexAction['kind'], 'open_app'>, readonly string[]>> = {
  scroll: ['up', 'down'],
  tab: ['next', 'previous'],
  zoom: ['in', 'out', 'reset'],
  nav: ['back', 'forward']
}

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 .+-]{0,48}$/
// A single word is an app name unless it is a function word, a pronoun, a UI noun, or a verb:
// "open it", "open tab", "open settings", "open delete" all belong to the agent.
const NON_APP_WORDS = new Set([
  'it', 'that', 'this', 'here', 'there', 'tab', 'window', 'page', 'settings', 'back', 'forward',
  'es', 'hier', 'dort', 'seite', 'fenster',
  'and', 'und', 'then', 'dann', 'or', 'oder', 'also', 'auch', 'with', 'mit',
  'for', 'für', 'fuer', 'to', 'in', 'on', 'auf', 'nach', 'from', 'von', 'at', 'bei',
  'the', 'a', 'an', 'my', 'der', 'die', 'das', 'den', 'dem', 'ein', 'eine', 'einen', 'mein', 'meine',
  'search', 'find', 'click', 'type', 'scroll', 'go', 'visit', 'run', 'write', 'send', 'delete', 'close',
  'check', 'show', 'read', 'tell', 'ask', 'quit', 'shutdown', 'remove', 'kill',
  'suche', 'such', 'finde', 'klick', 'klicke', 'tippe', 'schreib', 'schreibe', 'sende', 'lösche',
  'schließe', 'zeige', 'lies', 'beende'
])

// A multi-word name is only an app when it is a known app. Anything else ("open chrome tab",
// "open Safari pricing", "open 1Password settings") is a sentence, and the agent handles it.
// Lowercase, single-spaced; matched case-insensitively.
const MULTI_WORD_APPS = new Set([
  'google chrome', 'visual studio code', 'vs code', 'activity monitor', 'system settings', 'system preferences',
  'app store', 'apple music', 'apple tv', 'voice memos', 'quicktime player', 'disk utility', 'screen sharing',
  'brave browser', 'arc browser', 'microsoft edge', 'microsoft word', 'microsoft excel', 'microsoft powerpoint',
  'microsoft teams', 'microsoft outlook', 'davinci resolve', 'adobe photoshop', 'adobe premiere', 'final cut pro',
  'logic pro', 'hermes desktop', 'iterm 2', 'libreoffice writer', 'libreoffice calc', 'sublime text',
  'android studio', 'intellij idea', 'photo booth', 'font book', 'keychain access', 'script editor',
  'cleanmymac x', 'bambu studio'
])

export function isOrbitReflexAppName(value: string): boolean {
  if (!APP_NAME.test(value) || value.includes('..')) {
    return false
  }
  const name = value.toLowerCase()
  return name.includes(' ') ? MULTI_WORD_APPS.has(name) : !NON_APP_WORDS.has(name)
}

/** Rebuilds a fresh action from untrusted input, or returns null. Unknown fields are dropped. */
export function parseOrbitReflexAction(raw: unknown): OrbitReflexAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const { kind, direction, app } = raw as Record<string, unknown>
  if (kind === 'open_app') {
    return typeof app === 'string' && isOrbitReflexAppName(app) ? { kind, app } : null
  }
  const allowed = typeof kind === 'string' && Object.hasOwn(DIRECTIONS, kind) ? DIRECTIONS[kind as keyof typeof DIRECTIONS] : null
  return allowed && typeof direction === 'string' && allowed.includes(direction)
    ? ({ kind, direction } as OrbitReflexAction)
    : null
}

/** The ledger label: a verb, never the app name or any user text. */
export function orbitReflexLabel(action: OrbitReflexAction): string {
  return action.kind === 'open_app' ? 'open_app' : `${action.kind}.${action.direction}`
}
