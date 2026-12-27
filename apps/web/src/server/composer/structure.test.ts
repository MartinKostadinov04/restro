// The plans behind the composer's structure actions (brief S6), on a small hand-made document:
// which ops deleting a section and renaming write, and what they refuse. Pure; the actions'
// database tests are in `@/composer/structure-actions.test.ts`.
import type { MenuDocument, NodeId } from '@restro/core'
import type { MenuSummary } from '@restro/core/apply'
import { describe, expect, it } from 'vitest'

import { pickMenu } from './menu'
import { deleteSectionPlan, renamePlan, sectionSubtree } from './structure'

const id = (name: string) => `nd_${name.padEnd(22, '0')}` as NodeId
const MENU = id('menu')
const DRINKS = id('drinks')
const CLASSICS = id('classics')
const BEER = id('beer')
const MOJITO = id('mojito')
const LAGER = id('lager')
const VENUE = 'vn_0123456789ABCDEFGHIJKL'

function value(
  nodeId: NodeId,
  fieldKey: string,
  layer: 'till' | 'manual' | 'override',
  v: unknown,
) {
  return {
    nodeId,
    fieldKey,
    layer,
    scope: 'master' as const,
    value: v,
    valueHash: 'x',
    source: layer === 'till' ? ('till:in_x' as const) : ('manual' as const),
    observedAt: '2026-10-13T10:00:00Z',
    basis: null,
    valid: true,
  }
}

/** Drinks > Classics (ours), Beer (the till's); Mojito in Drinks and Classics, Lager in Beer. */
function document(): MenuDocument {
  const node = (nodeId: NodeId, type: 'menu' | 'section' | 'item', parentId: NodeId | null) => ({
    id: nodeId,
    type,
    parentId,
    status: 'active' as const,
    revision: 1,
    sortKey: type === 'section' ? 'a0' : null,
  })
  return {
    menu: {
      id: MENU,
      venueId: VENUE,
      templateKey: 'venue-menu',
      templateVersion: 1,
      rootNodeId: MENU,
    },
    nodes: [
      node(MENU, 'menu', null),
      node(DRINKS, 'section', MENU),
      node(CLASSICS, 'section', DRINKS),
      node(BEER, 'section', MENU),
      node(MOJITO, 'item', null),
      node(LAGER, 'item', null),
    ],
    placements: [
      { itemId: MOJITO, sectionId: DRINKS, sortKey: 'a0' },
      { itemId: MOJITO, sectionId: CLASSICS, sortKey: 'a0' },
      { itemId: LAGER, sectionId: BEER, sortKey: 'a0' },
    ],
    values: [
      value(DRINKS, 'title', 'manual', { bg_BG: 'Напитки', en_US: 'Drinks' }),
      value(BEER, 'title', 'till', { bg_BG: 'Бира' }),
      value(MOJITO, 'name', 'manual', { bg_BG: 'Мохито' }),
    ],
    links: [
      { nodeId: BEER, source: 'till:in_x', externalType: 'category', state: 'active' },
      { nodeId: LAGER, source: 'till:in_x', externalType: 'article', state: 'active' },
    ],
  }
}

const rename = (nodeId: NodeId, text: Record<string, string>, nodeType = 'section' as const) =>
  renamePlan({
    doc: document(),
    nodeId,
    nodeType,
    venueId: VENUE,
    text,
    languages: ['bg_BG', 'en_US'],
  })

describe('deleting a section', () => {
  it('takes the section and the sections under it out, their items out of them', () => {
    expect(sectionSubtree(document(), DRINKS)).toEqual([CLASSICS, DRINKS])
    expect(deleteSectionPlan(document(), DRINKS)).toEqual({
      ok: true,
      ops: [
        { op: 'removePlacement', item: { id: MOJITO }, section: { id: DRINKS } },
        { op: 'removePlacement', item: { id: MOJITO }, section: { id: CLASSICS } },
        { op: 'setNodeStatus', node: { id: CLASSICS }, status: 'archived' },
        { op: 'setNodeStatus', node: { id: DRINKS }, status: 'archived' },
      ],
    })
  })

  it('refuses a section of the till, and one that holds a section of the till', () => {
    expect(deleteSectionPlan(document(), BEER)).toEqual({ ok: false, error: 'till_section' })
    const doc = document()
    const moved = {
      ...doc,
      nodes: doc.nodes.map((node) => (node.id === BEER ? { ...node, parentId: DRINKS } : node)),
    }
    expect(deleteSectionPlan(moved, DRINKS)).toEqual({ ok: false, error: 'till_section' })
  })

  it('refuses what is not a live section', () => {
    expect(deleteSectionPlan(document(), MOJITO)).toEqual({ ok: false, error: 'invalid' })
    expect(deleteSectionPlan(document(), id('nowhere'))).toEqual({ ok: false, error: 'invalid' })
  })
})

describe('renaming', () => {
  it('a section of our own: the manual title, the other languages kept', () => {
    expect(rename(DRINKS, { en_US: 'Bar' })).toEqual({
      ok: true,
      ops: [
        {
          op: 'setField',
          node: { id: DRINKS },
          fieldKey: 'title',
          layer: 'manual',
          scope: 'master',
          value: { bg_BG: 'Напитки', en_US: 'Bar' },
        },
      ],
    })
  })

  it('a section of the till: our name over the till’s, with its text as the basis', () => {
    expect(rename(BEER, { bg_BG: 'Наливна' })).toEqual({
      ok: true,
      ops: [
        {
          op: 'setField',
          node: { id: BEER },
          fieldKey: 'title',
          layer: 'override',
          scope: 'master',
          value: { bg_BG: 'Наливна' },
          basis: { bg_BG: 'Бира' },
        },
      ],
    })
    // A language the till lacks is a translation of ours (D24).
    expect(rename(BEER, { en_US: 'Beer' })).toMatchObject({
      ok: true,
      ops: [{ layer: 'manual', value: { en_US: 'Beer' } }],
    })
  })

  it('an item made by hand renames its name', () => {
    expect(rename(MOJITO, { bg_BG: 'Мохито без алкохол' }, 'item' as never)).toMatchObject({
      ok: true,
      ops: [{ fieldKey: 'name', layer: 'manual', value: { bg_BG: 'Мохито без алкохол' } }],
    })
  })

  it('the same text writes nothing; a blank, an unknown language or the wrong node is refused', () => {
    expect(rename(DRINKS, { bg_BG: 'Напитки' })).toEqual({ ok: true, ops: [] })
    expect(rename(DRINKS, { bg_BG: '  ' })).toEqual({ ok: false })
    expect(rename(DRINKS, { de_DE: 'Getränke' })).toEqual({ ok: false })
    expect(rename(DRINKS, {})).toEqual({ ok: false })
    expect(rename(MOJITO, { bg_BG: 'X' })).toEqual({ ok: false })
  })
})

describe('which menu the composer opens', () => {
  const menu = (menuId: string, live: boolean) => ({ id: menuId, live }) as unknown as MenuSummary
  const MENUS = [menu('nd_a', false), menu('nd_b', true), menu('nd_c', false)]

  it('the one the URL names, else the live one, else the first, else none', () => {
    expect(pickMenu(MENUS, 'nd_c')?.id).toBe('nd_c')
    expect(pickMenu(MENUS, 'nd_binned')?.id).toBe('nd_b')
    expect(pickMenu(MENUS, undefined)?.id).toBe('nd_b')
    expect(pickMenu([menu('nd_a', false)], ['nd_a'])?.id).toBe('nd_a')
    expect(pickMenu([], 'nd_a')).toBeNull()
  })
})

describe('taking a rename back (the Undo puts back what was stored, not what was shown)', () => {
  const planFor = (
    doc: MenuDocument,
    nodeId: NodeId,
    nodeType: 'section' | 'item',
    text: Record<string, string>,
    clear?: readonly ('bg_BG' | 'en_US')[],
  ) =>
    renamePlan({
      doc,
      nodeId,
      nodeType,
      venueId: VENUE,
      text,
      ...(clear === undefined ? {} : { clear }),
      languages: ['bg_BG', 'en_US'],
    })

  /** The document with Mojito's English name typed in, as the rename just wrote it. */
  const withEnglishMojito = () => {
    const doc = document()
    return {
      ...doc,
      values: doc.values.map((entry) =>
        entry.nodeId === MOJITO && entry.fieldKey === 'name'
          ? { ...entry, value: { bg_BG: 'Мохито', en_US: 'Mojito' } }
          : entry,
      ),
    }
  }

  it('a language that had no name of ours is cleared, not filled with the fallback text shown', () => {
    // Before the rename the item showed its Bulgarian name in English too (a fallback). Writing
    // that text back would store an English name nobody typed.
    expect(planFor(withEnglishMojito(), MOJITO, 'item', {}, ['en_US'])).toEqual({
      ok: true,
      ops: [
        {
          op: 'setField',
          node: { id: MOJITO },
          fieldKey: 'name',
          layer: 'manual',
          scope: 'master',
          value: { bg_BG: 'Мохито' },
        },
      ],
    })
  })

  it('a section of our own is cleared the same way', () => {
    const doc = document()
    const titled = {
      ...doc,
      values: doc.values.map((entry) =>
        entry.nodeId === DRINKS ? { ...entry, value: { bg_BG: 'Напитки', en_US: 'Bar' } } : entry,
      ),
    }
    expect(planFor(titled, DRINKS, 'section', {}, ['en_US'])).toMatchObject({
      ok: true,
      ops: [{ fieldKey: 'title', layer: 'manual', value: { bg_BG: 'Напитки' } }],
    })
  })

  describe('a section of the till (D75, D87)', () => {
    const renamed = () => {
      const doc = document()
      return {
        ...doc,
        values: [
          ...doc.values,
          { ...value(BEER, 'title', 'override', { bg_BG: 'Наливна' }), basis: { bg_BG: 'Бира' } },
        ],
      }
    }

    it('with no override before, saying the till’s own text again leaves no override', () => {
      expect(planFor(document(), BEER, 'section', { bg_BG: 'Бира' })).toEqual({
        ok: true,
        ops: [],
      })
    })

    it('after a rename, saying the till’s text again removes the override the rename made', () => {
      expect(planFor(renamed(), BEER, 'section', { bg_BG: 'Бира' })).toEqual({
        ok: true,
        ops: [
          {
            op: 'clearField',
            node: { id: BEER },
            fieldKey: 'title',
            layer: 'override',
            scope: 'master',
          },
        ],
      })
    })

    describe('a translation of ours in a language the till has since (#1381)', () => {
      const bothInEnglish = () => {
        const doc = document()
        return {
          ...doc,
          values: [
            ...doc.values.filter((row) => row.nodeId !== BEER),
            value(BEER, 'title', 'till', { bg_BG: 'Бира', en_US: 'Draught' }),
            value(BEER, 'title', 'manual', { en_US: 'Craft beer' }),
          ],
        }
      }

      it('another language renamed leaves it alone', () => {
        expect(planFor(bothInEnglish(), BEER, 'section', { bg_BG: 'Наливна' })).toMatchObject({
          ok: true,
          ops: [{ layer: 'override', value: { bg_BG: 'Наливна' } }],
        })
      })

      it('renamed again it goes over the till’s text, with that text as the basis', () => {
        expect(planFor(bothInEnglish(), BEER, 'section', { en_US: 'On tap' })).toMatchObject({
          ok: true,
          ops: [
            {
              op: 'setField',
              layer: 'override',
              value: { en_US: 'On tap' },
              basis: { bg_BG: 'Бира', en_US: 'Draught' },
            },
          ],
        })
      })

      it('saying the till’s text gives the language back to it', () => {
        expect(planFor(bothInEnglish(), BEER, 'section', { en_US: 'Draught' })).toEqual({
          ok: true,
          ops: [
            {
              op: 'clearField',
              node: { id: BEER },
              fieldKey: 'title',
              layer: 'manual',
              scope: 'master',
            },
          ],
        })
      })
    })

    it('a language the till lacks is cleared like one of a hand-made venue (a translation of ours)', () => {
      const doc = renamed()
      const translated = {
        ...doc,
        values: [...doc.values, value(BEER, 'title', 'manual', { en_US: 'Beer' })],
      }
      expect(planFor(translated, BEER, 'section', {}, ['en_US'])).toEqual({
        ok: true,
        ops: [
          {
            op: 'clearField',
            node: { id: BEER },
            fieldKey: 'title',
            layer: 'manual',
            scope: 'master',
          },
        ],
      })
    })
  })

  it('refuses a clear that leaves no name in any language, or names a language twice', () => {
    expect(planFor(document(), MOJITO, 'item', {}, ['bg_BG'])).toEqual({ ok: false })
    expect(planFor(withEnglishMojito(), MOJITO, 'item', { en_US: 'X' }, ['en_US'])).toEqual({
      ok: false,
    })
    expect(planFor(document(), MOJITO, 'item', {}, [])).toEqual({ ok: false })
  })
})

describe('a name that is missing in the main language (#1373, D218)', () => {
  /** What the main language is changes nothing here: Bulgarian is it, and the names say English. */
  const planFor = (
    doc: MenuDocument,
    nodeId: NodeId,
    nodeType: 'section' | 'item',
    text: Record<string, string>,
    clear?: readonly ('bg_BG' | 'en_US')[],
  ) =>
    renamePlan({
      doc,
      nodeId,
      nodeType,
      venueId: VENUE,
      text,
      ...(clear === undefined ? {} : { clear }),
      languages: ['bg_BG', 'en_US'],
    })

  /** Drinks and Mojito by hand and Beer from the POS, each named in the languages given. */
  const named = (ours: Record<string, string>): MenuDocument => ({
    ...document(),
    values: [
      value(DRINKS, 'title', 'manual', ours),
      value(MOJITO, 'name', 'manual', ours),
      value(BEER, 'title', 'till', { en_US: 'Beer' }),
    ],
  })
  const written = (nodeId: NodeId, fieldKey: 'title' | 'name', text: Record<string, string>) => ({
    ok: true,
    ops: [
      {
        op: 'setField',
        node: { id: nodeId },
        fieldKey,
        layer: 'manual',
        scope: 'master',
        value: text,
      },
    ],
  })

  it('is corrected in the one language it has', () => {
    const doc = named({ en_US: 'Drikns' })
    expect(planFor(doc, DRINKS, 'section', { en_US: 'Drinks' })).toEqual(
      written(DRINKS, 'title', { en_US: 'Drinks' }),
    )
    expect(planFor(doc, MOJITO, 'item', { en_US: 'Mojito' })).toEqual(
      written(MOJITO, 'name', { en_US: 'Mojito' }),
    )
  })

  it('is corrected over the POS’s own, which has none in the main language either', () => {
    expect(planFor(named({}), BEER, 'section', { en_US: 'Beers' })).toMatchObject({
      ok: true,
      ops: [{ op: 'setField', layer: 'override', value: { en_US: 'Beers' } }],
    })
  })

  it('is added, and the Undo takes it out again', () => {
    expect(planFor(named({ en_US: 'Drinks' }), DRINKS, 'section', { bg_BG: 'Напитки' })).toEqual(
      written(DRINKS, 'title', { bg_BG: 'Напитки', en_US: 'Drinks' }),
    )
    const added = named({ bg_BG: 'Напитки', en_US: 'Drinks' })
    expect(planFor(added, DRINKS, 'section', {}, ['bg_BG'])).toEqual(
      written(DRINKS, 'title', { en_US: 'Drinks' }),
    )
  })

  it('refuses to empty the last name, in whichever language it is', () => {
    expect(planFor(named({ en_US: 'Drinks' }), DRINKS, 'section', {}, ['en_US'])).toEqual({
      ok: false,
    })
    const both = named({ bg_BG: 'Напитки', en_US: 'Drinks' })
    expect(planFor(both, DRINKS, 'section', {}, ['bg_BG', 'en_US'])).toEqual({ ok: false })
  })
})

describe('a rename over names changed since they were loaded (#1370)', () => {
  const loaded = { own: { bg_BG: 'Напитки', en_US: 'Drinks' }, pos: {} }
  const planned = (loadedNames: typeof loaded | { own: object; pos: object }) =>
    renamePlan({
      doc: document(),
      nodeId: DRINKS,
      nodeType: 'section',
      venueId: VENUE,
      text: { en_US: 'Bar' },
      languages: ['bg_BG', 'en_US'],
      loaded: loadedNames as typeof loaded,
    })

  it('writes over what was loaded, telling apply() what it expects to find', () => {
    expect(planned(loaded)).toMatchObject({
      ok: true,
      ops: [{ layer: 'manual', expected: { bg_BG: 'Напитки', en_US: 'Drinks' } }],
    })
  })

  it('is refused when somebody else changed our name meanwhile', () => {
    const before = { own: { bg_BG: 'Напитки', en_US: 'Beverages' }, pos: {} }
    expect(planned(before)).toEqual({ ok: false, stale: true })
  })

  it('is refused when a POS read changed its name meanwhile', () => {
    expect(planned({ own: loaded.own, pos: { en_US: 'Old POS name' } })).toEqual({
      ok: false,
      stale: true,
    })
  })

  it('leaves a change in another language alone', () => {
    const before = { own: { bg_BG: 'Друго', en_US: 'Drinks' }, pos: {} }
    expect(planned(before)).toMatchObject({ ok: true })
  })
})
