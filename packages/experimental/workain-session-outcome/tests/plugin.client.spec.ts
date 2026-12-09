// @vitest-environment jsdom
/**
 * The browser half registers one header utility over a real SlotRegistry, and fiber teardown removes it (HMR safety).
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { apply, inject, SLOT } from '../src/client/index.ts'
import type { OutcomeActionInjected } from '../src/client/OutcomeAction.tsx'
import { apply as applyHost } from '../src/index.ts'

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({ name: 'root', children: { [SLOT]: { kind: 'list', scope: 'session' } } } as never, () => null)
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('remote', { $on: () => () => {} } as never)
  ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber }
}

const ids = (ctx: Context): (string | undefined)[] => ctx.slots.entries(SLOT).map(entry => entry.options.id)

describe('workain-session-outcome browser half', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('registers the header control with an API that is unavailable off the door', async () => {
    const { ctx, fiber } = await bench()
    expect(ids(ctx)).toEqual(['workain-session-outcome'])
    const entry = ctx.slots.entries(SLOT)[0]
    const face = (entry?.inject as (() => OutcomeActionInjected) | undefined)?.()
    expect(face?.api.available()).toBe(false)
    document.body.innerHTML = '<div id="__hc_door_id" data-hc-ws="3"></div>'
    expect(face?.api.available()).toBe(true)
    document.body.innerHTML = ''
    await fiber.dispose()
    expect(ids(ctx)).toEqual([])
  })

  it('has no host behavior', () => {
    expect(applyHost()).toBeUndefined()
  })
})
