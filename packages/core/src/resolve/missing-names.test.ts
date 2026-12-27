import { describe, expect, it } from 'vitest'

import type { NodeId } from '../ids'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { CONTEXT, type DocBuilder, nd, oneItemMenu } from './fixtures'
import { missingNames, tillTextShown } from './missing-names'
import { resolve } from './resolve'

const ITEM = nd('negroni')
const SECTION = nd('cocktails')
const NONE: ReadonlySet<NodeId> = new Set()

const run = (builder: DocBuilder) => resolve(VENUE_MENU_TEMPLATE, builder.build(), CONTEXT)

/** The one-item menu with these names: a Bulgarian-only section over a till item. */
function named(name: Record<string, string>, title: Record<string, string>): DocBuilder {
  const builder = oneItemMenu()
  builder.unset(ITEM, 'name')
  builder.set(ITEM, 'name', 'till', name)
  builder.unset(SECTION, 'title')
  return builder.set(SECTION, 'title', 'till', title)
}

describe('missingNames (D218)', () => {
  it('counts the items and sections guests see that have no name in the language', () => {
    const menu = run(named({ bg_BG: 'Негрони', en_US: 'Negroni' }, { bg_BG: 'Коктейли' }))
    expect(missingNames([menu], 'bg_BG', NONE)).toBe(0)
    expect(missingNames([menu], 'en_US', NONE)).toBe(1)
    expect(missingNames([menu], 'de_DE', NONE)).toBe(2)
  })

  it('counts an item or a section of two menus once', () => {
    const menu = run(named({ bg_BG: 'Негрони' }, { bg_BG: 'Коктейли' }))
    expect(missingNames([menu, menu], 'en_US', NONE)).toBe(2)
  })

  it('does not count what guests do not see', () => {
    const builder = named({ bg_BG: 'Негрони' }, { bg_BG: 'Коктейли' }).status(ITEM, 'hidden')
    expect(missingNames([run(builder)], 'en_US', NONE)).toBe(0)
  })

  it('does not count an item shown under the POS’s own internal name (D75), until it is renamed', () => {
    const internal = new Set([ITEM])
    const builder = named({ bg_BG: 'NEGR 0.2' }, { bg_BG: 'Коктейли', en_US: 'Cocktails' })
    expect(missingNames([run(builder)], 'en_US', internal)).toBe(0)
    // Renamed here in its only language: the name guests read is a person's, so it counts.
    builder.set(ITEM, 'name', 'override', { bg_BG: 'Негрони' }, { basis: { bg_BG: 'NEGR 0.2' } })
    expect(missingNames([run(builder)], 'en_US', internal)).toBe(1)
  })
})

describe('tillTextShown', () => {
  it('is true while one language of the resolved name comes from the till', () => {
    const builder = named({ bg_BG: 'NEGR 0.2' }, { bg_BG: 'Коктейли' })
    const nameOf = () => run(builder).items[ITEM]?.fields.name
    expect(tillTextShown(nameOf())).toBe(true)
    builder.set(ITEM, 'name', 'override', { bg_BG: 'Негрони' }, { basis: { bg_BG: 'NEGR 0.2' } })
    expect(tillTextShown(nameOf())).toBe(false)
    expect(tillTextShown(undefined)).toBe(false)
  })
})
