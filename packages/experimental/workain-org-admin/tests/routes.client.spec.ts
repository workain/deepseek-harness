// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { hashForPanel, ME_PANEL, ORG_PANEL, panelForHash } from '../src/client/routes.ts'

describe('hash routes', () => {
  it('maps only this plugin\'s `#/` routes to pages', () => {
    expect(panelForHash('#/org/connections')).toBe(ORG_PANEL)
    expect(panelForHash('#/me/connections/extra')).toBe(ME_PANEL)
    expect(panelForHash('#/org/connectionsX')).toBeUndefined()
    expect(panelForHash('#dsh-board-session-v1:abc')).toBeUndefined()
  })

  it('writes the route when a page is selected and clears only its own route when another is', () => {
    window.history.replaceState(null, '', '/app/?x=1')
    expect(hashForPanel(ORG_PANEL, '')).toBe('#/org/connections')
    expect(hashForPanel(ORG_PANEL, '#/org/connections')).toBeUndefined()
    expect(hashForPanel(null, '#/me/connections')).toBe('/app/?x=1')
    expect(hashForPanel(null, '#dsh-board-session-v1:abc')).toBeUndefined()
  })
})
