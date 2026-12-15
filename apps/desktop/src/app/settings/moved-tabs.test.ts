import { describe, expect, it } from 'vitest'

import { movedSettingsTabRedirect } from './moved-tabs'

describe('movedSettingsTabRedirect', () => {
  it('sends the retired Settings MCP tab to Capabilities, keeping the row selector', () => {
    expect(movedSettingsTabRedirect('?tab=mcp&server=github')).toBe('/capabilities?tab=connectors&server=github')
  })

  it.each([
    ['point-and-chat', 'point-and-chat'],
    ['point-and-chat-shortcut', 'open-shortcut']
  ])('moves the legacy %s setting link to Orbit', (previous, current) => {
    expect(movedSettingsTabRedirect(`?tab=config%3Aadvanced&page=desktop&setting=advanced.${previous}`)).toBe(
      `/settings?tab=orbit&setting=orbit.${current}`
    )
  })

  it('leaves live Settings tabs alone', () => {
    // `tab=plugins` is live again: Settings ▸ Plugins hosts every plugin's
    // own settings pages (the inventory stays in Capabilities ▸ Plugins).
    expect(movedSettingsTabRedirect('?tab=plugins&plugin=agent%3Anotes')).toBeNull()
    expect(movedSettingsTabRedirect('?tab=providers&pview=keys')).toBeNull()
    expect(movedSettingsTabRedirect('')).toBeNull()
  })
})
