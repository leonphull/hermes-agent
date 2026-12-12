/**
 * Ownership helpers for the main-process descriptor cache (`backendPool` in
 * main.ts): keyed promises for gateway connection descriptors, never process
 * handles. A dial yields at the `gateway ensure` / update-clearance awaits, so
 * a profile delete, a retirement, or a faster sibling dial can replace or
 * forget the entry underneath it. Both helpers compare by identity so the
 * loser of that race can neither evict the winner nor resurrect itself.
 */

import { sshGatewayAttachErrorKind } from '../../shared/src/ssh-gateway-attach-errors'

export interface BackendDescriptorEntry {
  connectionPromise: Promise<unknown> | null
}

/** Drop a failed entry — only if it is still the installed one. */
export function forgetFailedDescriptor<TEntry extends BackendDescriptorEntry>(
  cache: Map<string, TEntry>,
  key: string,
  entry: TEntry,
  error?: unknown
): void {
  rememberRefusedDial(key, error)

  if (cache.get(key) === entry) {
    cache.delete(key)
  }
}

/** How long a refused dial is answered from memory before the host is asked again. */
export const REFUSED_DIAL_TTL_MS = 120_000

export interface RefusedDial {
  error: unknown
  until: number
}

/** The main process's memory of refusals, by pool key. The helpers take a map so tests own theirs. */
const refusedDials = new Map<string, RefusedDial>()

/**
 * Remember a dial the host refused for good (`gateway-attach-refused`: a parked profile, a standalone
 * host refusal). Dropping the failed entry alone leaves no trace, so every caller that polls the
 * profile dials again at once; once the refusal is fast, that loop runs as fast as the host answers.
 * Transient failures (`gateway-attach-retry`, transport errors) are never remembered.
 */
export function rememberRefusedDial(
  key: string,
  error: unknown,
  now: number = Date.now(),
  refused: Map<string, RefusedDial> = refusedDials
): void {
  if (sshGatewayAttachErrorKind(error) === 'gateway-attach-refused') {
    refused.set(key, { error, until: now + REFUSED_DIAL_TTL_MS })
  }
}

/** The error to replay for `key` while its refusal is fresh, else null (an expired one is dropped). */
export function recentRefusedDial(
  key: string,
  now: number = Date.now(),
  refused: Map<string, RefusedDial> = refusedDials
): unknown {
  const hit = refused.get(key)

  if (!hit) {
    return null
  }

  if (now >= hit.until) {
    refused.delete(key)

    return null
  }

  return hit.error
}

/** Throw the fresh refusal for `key`, if any: the caller answers from memory instead of dialing. */
export function assertNoRecentRefusal(key: string): void {
  const refusal = recentRefusedDial(key)

  if (refusal) {
    throw refusal
  }
}

/** Refuse to complete a dial whose entry is no longer the installed one. */
export function assertDescriptorStillOwned<TEntry extends BackendDescriptorEntry>(
  cache: Map<string, TEntry>,
  key: string,
  entry: TEntry
): void {
  if (cache.get(key) !== entry) {
    throw new Error(`Profile backend start for "${key}" was cancelled before spawn.`)
  }
}

/** Whether `candidate` is the descriptor `failed` names: the same object, or a shallow copy of it
 *  (the registry hands out `{ ...descriptor, connectionId }`), which shares its endpoint object. */
export function sameGatewayDescriptor(candidate: unknown, failed: unknown): boolean {
  if (!candidate || !failed) {
    return false
  }

  if (candidate === failed) {
    return true
  }

  const endpoint = (failed as { gatewayEndpoint?: unknown }).gatewayEndpoint

  return Boolean(endpoint) && (candidate as { gatewayEndpoint?: unknown }).gatewayEndpoint === endpoint
}

/**
 * Retire the entry at `key` when it holds the descriptor a redial found stale (`failed`), and only
 * then: another descriptor cached there, or installed while the check awaited, stays. Without
 * `failed` the caller named the key itself, and its entry is retired. Returns whether it was.
 */
export async function forgetStaleDescriptor<TEntry extends BackendDescriptorEntry>(
  cache: Map<string, TEntry>,
  key: string,
  failed?: unknown
): Promise<boolean> {
  const entry = cache.get(key)

  if (!entry) {
    return false
  }

  if (failed !== undefined) {
    const descriptor = await Promise.resolve(entry.connectionPromise).catch(() => null)

    if (!sameGatewayDescriptor(descriptor, failed)) {
      return false
    }
  }

  if (cache.get(key) !== entry) {
    return false
  }

  cache.delete(key)

  return true
}

/**
 * Retire the stale descriptor a non-local connection handed out for `profile`: its own entry, else
 * the connection's default entry. A named profile on an SSH host rides that default backend
 * (`resolveSharedSshProfileBackend` returns a copy of it, cached under no key of its own), so the
 * dead descriptor lives there. Matched by identity, as `forgetStaleDescriptor`; without `failed`
 * only the profile's own entry is retired. Returns the key retired, or null.
 */
export async function forgetStaleConnectionDescriptor<TEntry extends BackendDescriptorEntry>(
  cache: Map<string, TEntry>,
  scopeKey: (profile: string) => string,
  profile: unknown,
  failed?: unknown
): Promise<null | string> {
  const own = scopeKey(String(profile ?? '').trim() || 'default')

  for (const key of failed === undefined ? [own] : new Set([own, scopeKey('default')])) {
    if (await forgetStaleDescriptor(cache, key, failed)) {
      return key
    }
  }

  return null
}
