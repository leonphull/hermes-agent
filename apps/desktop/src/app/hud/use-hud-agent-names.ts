import { useMemo } from 'react'

import { useAgentName } from '../chat/composer/portal/portal-voice-strip'
import type { ComposerScope } from '../chat/composer/scope'
import type { ChatBarProps } from '../chat/composer/types'

/** Use the same connection-qualified name that Desktop displays for this composer. */
export function useHudAgentNames(enabled: boolean, scope: ComposerScope, profile: ChatBarProps['profile']): readonly string[] | undefined {
  const name = useAgentName(scope.profile ?? profile, scope.connectionId)
  return useMemo(() => enabled ? [name] : undefined, [enabled, name])
}
