/**
 * The Host launch overlay decides what stays off: what goes to DeepSeek besides the request itself, and DeepSeek's
 * account (harness-control#3138).
 * It needs no plugin for that, and nothing below the overlay can switch these rows on.
 */
import { expect, it } from 'vitest'
import { composeEntries } from '@deepseek-ai/dsh-app-boot'
import { flatten } from '../src/patch.ts'
import { HOST_OFF, HOST_OFF_ROWS, repositoryPatches } from './host-overlay.ts'

const web = () => [...repositoryPatches('packages/bundle/base/cordis.patch.yml'), ...repositoryPatches('packages/bundle/web-app/cordis.patch.yml')]
const overlay = () => repositoryPatches('workain/host-package/roles.patch.yml')
/** Id, package and whether it is off for good; an expression that the Host evaluates at the start does not count. */
const composed = (...layers: ReturnType<typeof web>[]) => flatten(composeEntries(layers))
  .filter(row => HOST_OFF_ROWS.includes(row.id!)).map(({ id, name, disabled }) => [id, name, disabled === true]).sort()
const all = (disabled: boolean) => Object.entries(HOST_OFF).map(([id, name]) => [id, name, disabled]).sort()

it('switches them off without the brand plugin', () => {
  // Without the overlay none is off for good, and each id is the package meant here: the overlay itself names none.
  expect(composed(web())).toEqual(all(false))
  expect(composed(web(), overlay())).toEqual(all(true))
})

it('keeps them off when a bundle or the profile\'s own patch switches them on', () => {
  const on = HOST_OFF_ROWS.map(id => ({ id, disabled: false }))
  expect(composed(web(), on, overlay())).toEqual(all(true))
  expect(composed(web(), overlay(), on), 'only a layer above it could').toEqual(all(false))
})

it('covers every row that the brand plugin switches off', () => {
  const brand = repositoryPatches('workain/branding/plugin/cordis.patch.yml').filter(patch => patch.disabled === true)
  expect(brand).toHaveLength(6)
  for (const { id, name } of brand) expect(HOST_OFF, id).toHaveProperty([id!], name)
  expect(composed(web(), repositoryPatches('workain/branding/plugin/cordis.patch.yml'), overlay())).toEqual(all(true))
})
