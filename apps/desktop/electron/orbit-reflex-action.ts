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
// App names are 1-3 tokens: "Safari", "Google Chrome", "Visual Studio Code", "1Password 8".
const MAX_APP_TOKENS = 3
// Conjunctions and prepositions mean a second clause; articles mean a description, not an app
// name; verbs mean a compound or destructive request ("open Safari search X"). All of these belong
// to the agent, not to a 0-LLM reflex.
const NON_APP_WORDS = new Set([
  'and', 'und', 'then', 'dann', 'or', 'oder', 'also', 'auch', 'with', 'mit',
  'for', 'für', 'fuer', 'to', 'in', 'on', 'auf', 'nach', 'from', 'von', 'at', 'bei',
  'the', 'a', 'an', 'my', 'der', 'die', 'das', 'den', 'dem', 'ein', 'eine', 'einen', 'mein', 'meine',
  'search', 'find', 'click', 'type', 'scroll', 'go', 'visit', 'run', 'write', 'send', 'delete', 'close',
  'check', 'show', 'read', 'tell', 'ask', 'quit', 'shutdown', 'remove', 'kill',
  'suche', 'such', 'finde', 'klick', 'klicke', 'tippe', 'schreib', 'schreibe', 'sende', 'lösche',
  'schließe', 'zeige', 'lies', 'beende'
])

const startsUpper = (token: string) => /^[A-Z]/.test(token)
const startsLower = (token: string) => /^[a-z]/.test(token)

export function isOrbitReflexAppName(value: string): boolean {
  if (!APP_NAME.test(value) || value.includes('..')) {
    return false
  }
  const tokens = value.split(' ')
  if (tokens.length > MAX_APP_TOKENS || !tokens.every(token => token && !NON_APP_WORDS.has(token.toLowerCase()))) {
    return false
  }
  // Product names keep their casing ("Google Chrome", "Visual Studio Code"). A lowercase word after
  // a capitalized name is a sentence ("Safari pricing page"), not an app.
  return !(startsUpper(tokens[0]) && tokens.slice(1).some(startsLower))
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
