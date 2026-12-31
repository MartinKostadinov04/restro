// What a language still lacks over all menus of a venue, and where "Translate" leads (#1374).
// Pure; the reads are `server/untranslated.test.ts`'s.
import { type NodeId, newId, type TagId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { NO_SETTINGS_RIGHTS, screenAddressRedirect } from '@/components/admin/workspace-tab-defs'

import { makeTestView } from './test-view'
import { finishKinds } from './to-finish'
import { type Landing, lackingLanguages, landingHref, untranslatedIn } from './untranslated'
import type { ComposerIssue, ComposerItem, ComposerSection, ComposerView } from './view-model'

const missing: ComposerIssue = {
  code: 'V7',
  severity: 'warning',
  fieldKey: 'name',
  locale: 'de_DE',
}
const gone: ComposerIssue = { code: 'link_missing', severity: 'warning' }
const named = { own: {}, pos: { bg_BG: 'x', de_DE: 'x' } }
const unnamed = { own: {}, pos: { bg_BG: 'x' } }

function makeMenu(
  items: Partial<Record<keyof ReturnType<typeof makeTestView>['ids'], Partial<ComposerItem>>> = {},
  sections: Partial<
    Record<keyof ReturnType<typeof makeTestView>['ids'], Partial<ComposerSection>>
  > = {},
) {
  const { view, ids } = makeTestView()
  const patch = <T>(rows: Readonly<Record<NodeId, T>>, changes: object, base: Partial<T>) =>
    Object.fromEntries(
      Object.entries(rows as Record<string, T>).map(([id, row]) => {
        const name = Object.entries(ids).find(([, value]) => value === id)?.[0] as string
        return [id, { ...row, ...base, ...(changes as Record<string, object>)[name] }]
      }),
    ) as Record<NodeId, T>
  const made: ComposerView = {
    ...view,
    items: patch(view.items, items, {}),
    sections: patch(view.sections, sections, { names: named }),
  }
  return { menuId: ids.menu, view: made, ids }
}

const tag = (label: Record<string, string>, archived = false) => ({
  id: newId('tg'),
  label,
  archived,
})
const gap = { issues: [missing] }

describe('lackingLanguages', () => {
  it('names the languages a tag has no name in, a blank name included', () => {
    const label = { bg_BG: 'а', en_US: ' ' }
    expect(lackingLanguages(tag(label), ['bg_BG', 'en_US', 'de_DE'])).toEqual(['en_US', 'de_DE'])
    expect(lackingLanguages(tag(label), ['bg_BG'])).toEqual([])
  })

  it('asks nothing of an archived tag', () => {
    expect(lackingLanguages(tag({ bg_BG: 'а' }, true), ['bg_BG', 'en_US'])).toEqual([])
  })
})

describe('untranslatedIn', () => {
  it('counts what Structure shows per section, plus sections, plus tags', () => {
    const menu = makeMenu(
      { negroni: gap, daiquiri: { hiddenGaps: [missing] }, water: gap },
      { beer: { names: unnamed }, stirred: { names: unnamed } },
    )
    const tags = [tag({ bg_BG: 'a' }), tag({ bg_BG: 'b', de_DE: 'b' }), tag({ bg_BG: 'c' }, true)]
    const found = untranslatedIn([menu], tags, 'de_DE')
    const perSection = [
      ...Object.values(menu.view.placements).map((list) => list.map((one) => one.itemId)),
      menu.view.unsortedIds,
    ].reduce((sum, list) => sum + (finishKinds(menu.view, list, ['de_DE'])[0]?.ids.length ?? 0), 0)
    expect([found.items, found.sections, found.tags]).toEqual([perSection, 2, 1])
    expect(perSection).toBe(3)
  })

  it('counts an item that stands in two sections or two menus once', () => {
    const first = makeMenu({ negroni: gap })
    const shared = first.ids.negroni
    const second: typeof first = {
      ...first,
      menuId: newId('nd'),
      view: {
        ...first.view,
        placements: {
          ...first.view.placements,
          [first.ids.beer]: [{ itemId: shared, sortKey: 'a0' }],
        },
      },
    }
    expect(untranslatedIn([first, second], [], 'de_DE').items).toBe(1)
  })

  it('leaves out what the POS no longer lists', () => {
    const menu = makeMenu(
      { lager: { issues: [missing, gone] }, stout: { issues: [gone] } },
      { beer: { names: unnamed }, classics: { names: unnamed, issues: [gone] } },
    )
    // Beer: every item dropped, so the section is in the fold. Classics: no longer in the POS.
    expect(untranslatedIn([menu], [], 'de_DE')).toEqual({
      items: 0,
      sections: 0,
      tags: 0,
      landing: null,
    })
  })

  it('leads to the first section with such an item, then a section title, then a tag', () => {
    const tags = [tag({ bg_BG: 'a' })]
    const first = makeMenu({ water: gap })
    const second = makeMenu({ stout: gap }, { classics: { names: unnamed } })
    const land = (menus: (typeof first)[], of = tags) => untranslatedIn(menus, of, 'de_DE').landing
    // A section of the second menu comes before the first menu's Unsorted.
    expect(land([first, second])).toEqual({
      kind: 'items',
      menuId: second.menuId,
      sectionId: second.ids.beer,
    })
    expect(land([first])).toEqual({ kind: 'items', menuId: first.menuId, sectionId: null })
    expect(land([makeMenu(), second])).toMatchObject({ kind: 'items', menuId: second.menuId })
    const titles = makeMenu({}, { classics: { names: unnamed } })
    expect(land([makeMenu(), titles])).toEqual({
      kind: 'section',
      menuId: titles.menuId,
      sectionId: titles.ids.classics,
    })
    expect(land([makeMenu()])).toEqual({ kind: 'tag', tagId: tags[0]?.id })
  })

  it('writes the address of each landing', () => {
    const menuId = 'nd_0000000000000000000001' as NodeId
    const sectionId = 'nd_0000000000000000000002' as NodeId
    const tagId = 'tg_0000000000000000000003' as TagId
    const href = (landing: Parameters<typeof landingHref>[1]) =>
      landingHref('vn_1', landing, 'de_DE')
    expect(href({ kind: 'items', menuId, sectionId })).toBe(
      `/venues/vn_1/studio?menu=${menuId}&section=${sectionId}&untranslated=de_DE`,
    )
    expect(href({ kind: 'items', menuId, sectionId: null })).toBe(
      `/venues/vn_1/studio?menu=${menuId}&section=unsorted&untranslated=de_DE`,
    )
    expect(href({ kind: 'section', menuId, sectionId })).toBe(
      `/venues/vn_1/studio?menu=${menuId}&section=${sectionId}&names=1&untranslated=de_DE`,
    )
    expect(href({ kind: 'tag', tagId })).toBe(
      `/venues/vn_1/studio?sub=tags&tag=${tagId}&untranslated=de_DE`,
    )
  })
})

const OFFER = { rights: NO_SETTINGS_RIGHTS, hasTill: false }

describe('the address of "Translate" reaches the Studio whole (#1374)', () => {
  it('is redirected nowhere, whatever it asks for', () => {
    for (const landing of [
      { kind: 'items', menuId: 'nd_m', sectionId: null },
      { kind: 'section', menuId: 'nd_m', sectionId: 'nd_s' },
      { kind: 'tag', tagId: 'tg_t' },
    ] as Landing[]) {
      const url = new URL(landingHref('vn_1', landing, 'de_DE'), 'https://example.test')
      expect(
        screenAddressRedirect('vn_1', 'studio', Object.fromEntries(url.searchParams), OFFER),
      ).toBeNull()
    }
  })
})
