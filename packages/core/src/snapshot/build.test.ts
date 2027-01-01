// buildSnapshot(), the strict schema, the leak guard and the live overlay on hand-made documents
// (brief S3-01a, unit tests). The property tests are in properties.test.ts.
import { describe, expect, it } from 'vitest'

import { type AttributeKey, isPublishedAttribute, venueTemplate } from '../attributes'
import type { AssetId, NodeId, TagId } from '../ids'
import type { LocalizedText } from '../locales'
import { resolve } from '../resolve'
import { CONTEXT, DocBuilder, eur, nd, ROOT, testId, VENUE, VENUE_ID } from '../resolve/fixtures'
import type { ResolveContext } from '../resolve/types'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import {
  ASSET_VARIANT_WIDTHS,
  buildSnapshot,
  DEFAULT_THEME,
  type SnapshotContext,
  snapshotContentHash,
} from './build'
import { SnapshotError } from './errors'
import {
  assertSnapshotSafe,
  attributeTexts,
  collectForbiddenValues,
  headingTexts,
} from './leak-guard'
import { buildLiveOverlay } from './overlay'
import { LiveOverlaySchema, MenuSnapshotSchema, menuSnapshotJsonSchema } from './schema'

/** A snapshot as plain JSON, for tests that break it on purpose. */
// biome-ignore lint/suspicious/noExplicitAny: the tests reach into JSON they are about to break
type Poke = Record<string, any>

const COCKTAILS = nd('cocktails')
const WINES = nd('wines')
const NEGRONI = nd('negroni')
const SPRITZ = nd('spritz')
const MERLOT = nd('merlot')
const PHOTO = testId('as', 'photo') as AssetId
const SIGNATURE = testId('tg', 'signature') as TagId

function context(overrides: Partial<SnapshotContext> = {}): SnapshotContext {
  return {
    template: VENUE_MENU_TEMPLATE,
    snapshotId: testId('sn', 'one'),
    version: 1,
    publishedAt: '2026-10-09T21:00:00+03:00',
    menuId: ROOT,
    venueId: VENUE_ID,
    edition: ['master', `venue:${VENUE_ID}`],
    locales: { default: 'bg_BG', available: ['bg_BG', 'en_US'] },
    currency: 'EUR',
    assets: {},
    tagVocabulary: {},
    ...overrides,
  }
}

/** Two sections (wines sorted after cocktails), three items, a manual price on the wine. */
function barMenu(): DocBuilder {
  const builder = new DocBuilder()
    .section(COCKTAILS, ROOT, 'active', 'a0')
    .section(WINES, ROOT, 'active', 'a1')
    .tillItem(NEGRONI, 1250)
    .tillItem(SPRITZ, 900)
    .item(MERLOT)
    .place(SPRITZ, COCKTAILS, 'a1')
    .place(NEGRONI, COCKTAILS, 'a0')
    .place(MERLOT, WINES, 'a0')
  builder.set(SPRITZ, 'name', 'till', { bg_BG: 'Шприц', en_US: 'Spritz' })
  builder.set(MERLOT, 'name', 'manual', { bg_BG: 'Мерло' })
  builder.set(MERLOT, 'price', 'manual', eur(3200))
  builder.set(MERLOT, 'allergens', 'manual', ['sulphites'])
  builder.set(NEGRONI, 'description', 'manual', { en_US: 'Gin, Campari, vermouth' })
  return builder
}

function snapshotOf(
  builder: DocBuilder,
  ctx = context(),
  resolveContext: ResolveContext = CONTEXT,
) {
  return buildSnapshot(resolve(VENUE_MENU_TEMPLATE, builder.build(), resolveContext), ctx)
}

describe('buildSnapshot', () => {
  it('keeps the resolver order of sections and items, every language, and money in minor units', () => {
    const snapshot = snapshotOf(barMenu())
    expect(snapshot.schema).toBe('menu-snapshot/1')
    expect(snapshot.menu.sections).toEqual([COCKTAILS, WINES])
    expect(snapshot.sections[COCKTAILS]?.items).toEqual([NEGRONI, SPRITZ])
    expect(snapshot.sections[WINES]?.items).toEqual([MERLOT])
    expect(snapshot.items[SPRITZ]?.name).toEqual({ bg_BG: 'Шприц', en_US: 'Spritz' })
    expect(snapshot.items[NEGRONI]?.description).toEqual({ en_US: 'Gin, Campari, vermouth' })
    expect(snapshot.items[NEGRONI]?.price).toEqual({ amount_minor: 1250, currency: 'EUR' })
    expect(snapshot.items[MERLOT]?.price).toEqual({ amount_minor: 3200, currency: 'EUR' })
    expect(snapshot.items[MERLOT]?.allergens).toEqual(['sulphites'])
    expect(snapshot.locales).toEqual({ default: 'bg_BG', available: ['bg_BG', 'en_US'] })
    expect(snapshot.snapshot).toMatchObject({ version: 1, menu_id: ROOT, venue_id: VENUE_ID })
    expect(snapshot.theme).toEqual(DEFAULT_THEME)
  })

  it('carries orderable and order mode: a till item is orderable, a hand-made one is not', () => {
    const snapshot = snapshotOf(barMenu())
    expect(snapshot.items[NEGRONI]).toMatchObject({ orderable: true, order_mode: 'orderable' })
    expect(snapshot.items[MERLOT]).toMatchObject({ orderable: false, order_mode: 'orderable' })
    const askWaiter = barMenu()
    askWaiter.set(NEGRONI, 'order_mode', 'manual', 'ask_waiter')
    expect(snapshotOf(askWaiter).items[NEGRONI]).toMatchObject({
      orderable: false,
      order_mode: 'ask_waiter',
    })
  })

  it('leaves out hidden items, groups and options, and sections with nothing left to show', () => {
    const builder = barMenu()
    builder.set(MERLOT, 'visible', 'manual', false)
    builder.set(SPRITZ, 'order_mode', 'manual', 'hidden')
    const group = nd('gin')
    const shown = nd('premium')
    const hidden = nd('house')
    builder.node(group, 'modifier_group', NEGRONI)
    builder.set(group, 'name', 'till', { en_US: 'Gin' })
    builder.set(group, 'min', 'till', 0)
    builder.set(group, 'max', 'till', 1)
    builder.node(shown, 'option', group, 'active', 'a0')
    builder.set(shown, 'name', 'till', { en_US: 'Premium gin' })
    builder.set(shown, 'price_delta', 'till', eur(300))
    builder.node(hidden, 'option', group, 'hidden', 'a1')
    builder.set(hidden, 'name', 'till', { en_US: 'House gin' })
    const snapshot = snapshotOf(builder)
    expect(Object.keys(snapshot.items)).toEqual([NEGRONI])
    expect(snapshot.menu.sections).toEqual([COCKTAILS])
    expect(Object.keys(snapshot.sections)).toEqual([COCKTAILS])
    expect(snapshot.items[NEGRONI]?.modifier_groups).toEqual([group])
    expect(snapshot.modifier_groups[group]).toEqual({
      name: { en_US: 'Gin' },
      min: 0,
      max: 1,
      options: [shown],
    })
    expect(Object.keys(snapshot.options)).toEqual([shown])
    expect(snapshot.options[shown]?.price_delta).toEqual(eur(300))
  })

  it('never carries an internal field, and puts public custom fields in `fields`', () => {
    const builder = barMenu()
    builder.set(NEGRONI, 'internal_note', 'manual', 'Ask Ivo before 23:00 — supplier issue')
    builder.set(NEGRONI, 'abv', 'manual', 24)
    const snapshot = snapshotOf(builder)
    expect(JSON.stringify(snapshot)).not.toContain('supplier issue')
    expect(JSON.stringify(snapshot)).not.toContain('internal_note')
    expect(snapshot.items[NEGRONI]?.fields).toEqual({ abv: 24 })
    expect(snapshot.items[SPRITZ]?.fields).toEqual({})
    expect(snapshot.field_types).toEqual({
      abv: { type: 'number', label: { bg_BG: 'Алкохолно съдържание', en_US: 'ABV' }, unit: '%' },
    })
  })

  it('carries no text in a language guests do not see, but keeps every name (D218)', () => {
    const builder = barMenu()
    // The same marker word stands in every German and Italian text, so one search finds any left.
    const off = (text: string) => ({ de_DE: `AUS ${text}`, it_IT: `AUS ${text}` })
    const group = nd('gin')
    const option = nd('premium')
    builder.set(NEGRONI, 'name', 'till', { bg_BG: 'Негрони', ...off('Negroni') })
    builder.set(NEGRONI, 'description', 'till', { bg_BG: 'Джин', ...off('Gin') })
    builder.set(SPRITZ, 'description', 'till', off('Nur auf Deutsch'))
    builder.set(COCKTAILS, 'title', 'till', { bg_BG: 'Коктейли', ...off('Cocktails') })
    builder.set(COCKTAILS, 'description', 'manual', off('Gerührt'))
    builder.set(ROOT, 'intro', 'manual', off('Willkommen'))
    builder.set(ROOT, 'title', 'manual', off('Karte'))
    builder.set(NEGRONI, 'image', 'manual', { asset_id: PHOTO, alt: off('Foto'), focal: null })
    builder.node(group, 'modifier_group', NEGRONI)
    builder.set(group, 'name', 'till', { en_US: 'Gin', ...off('Gin') })
    builder.set(group, 'min', 'till', 0)
    builder.set(group, 'max', 'till', 1)
    builder.node(option, 'option', group)
    builder.set(option, 'name', 'till', { bg_BG: 'Премиум', ...off('Premium') })
    const snapshot = snapshotOf(
      builder,
      context({
        assets: { [PHOTO]: { w: 1600, h: 1200, variants: ASSET_VARIANT_WIDTHS } },
        tagVocabulary: { [SIGNATURE]: { label: { bg_BG: 'Специалитет', ...off('Spezial') } } },
        venueName: 'Бар',
      }),
    )
    expect(JSON.stringify(snapshot)).not.toContain('AUS')
    expect(snapshot.items[NEGRONI]).toMatchObject({
      name: { bg_BG: 'Негрони' },
      description: { bg_BG: 'Джин' },
    })
    expect(snapshot.items[SPRITZ]?.description).toEqual({})
    expect(snapshot.menu.title).toEqual({ bg_BG: 'Бар' })
    expect(snapshot.modifier_groups[group]?.name).toEqual({ en_US: 'Gin' })
  })

  it('a name guests can read in no language of theirs is shown in one other, alone (D218)', () => {
    const only = { ru_RU: 'Негрони (ру)', de_DE: 'Negroni (de)' }
    const german = { de_DE: 'Negroni (de)' }
    const builder = barMenu()
    const group = nd('gin')
    const option = nd('premium')
    builder.unset(COCKTAILS, 'title')
    builder.set(NEGRONI, 'name', 'till', only)
    builder.set(COCKTAILS, 'title', 'till', only)
    builder.node(group, 'modifier_group', NEGRONI)
    builder.set(group, 'name', 'till', only)
    builder.set(group, 'min', 'till', 0)
    builder.set(group, 'max', 'till', 1)
    builder.node(option, 'option', group)
    builder.set(option, 'name', 'till', only)
    const snapshot = snapshotOf(
      builder,
      context({ tagVocabulary: { [SIGNATURE]: { label: only } } }),
    )
    expect(snapshot.items[NEGRONI]?.name).toEqual(german)
    expect(snapshot.sections[COCKTAILS]?.title).toEqual(german)
    expect(snapshot.modifier_groups[group]?.name).toEqual(german)
    expect(snapshot.options[option]?.name).toEqual(german)
    expect(snapshot.tags[SIGNATURE]?.label).toEqual(german)
    expect(JSON.stringify(snapshot)).not.toContain('(ру)')
  })

  it('marks an item that the till has off sale as sold out and never orderable', () => {
    // The till's own flag. A service-edition mark does not belong here any more (S3-08): the
    // publisher resolves a snapshot without the service edition, so tonight's marks reach guests
    // only through the live overlay (see "buildLiveOverlay" below and the publisher's tests).
    const builder = barMenu()
    builder.set(NEGRONI, 'for_sale', 'till', false, { scope: VENUE })
    const snapshot = snapshotOf(builder)
    expect(snapshot.items[NEGRONI]).toMatchObject({
      orderable: false,
      availability: { state: 'sold_out', schedule: null },
    })
    expect(snapshot.items[SPRITZ]?.availability.state).toBe('available')
  })

  it('includes an image only when its variants exist, with the paths S3-01b writes', () => {
    const builder = barMenu()
    const image = { asset_id: PHOTO, alt: { en_US: 'Negroni on ice' }, focal: { x: 0.5, y: 0.4 } }
    builder.set(NEGRONI, 'image', 'manual', image)
    builder.set(SPRITZ, 'image', 'manual', { ...image, alt: {}, focal: null })
    expect(snapshotOf(builder).items[NEGRONI]?.image).toBeNull()
    expect(snapshotOf(builder).assets).toEqual({})

    const withVariants = snapshotOf(
      builder,
      context({ assets: { [PHOTO]: { w: 1600, h: 1200, variants: ASSET_VARIANT_WIDTHS } } }),
    )
    expect(withVariants.items[NEGRONI]?.image).toBe(PHOTO)
    expect(withVariants.items[SPRITZ]?.image).toBe(PHOTO)
    // One entry per asset, with the alt text and focal point of its first use.
    expect(withVariants.assets).toEqual({
      [PHOTO]: {
        w: 1600,
        h: 1200,
        focal: { x: 0.5, y: 0.4 },
        alt: { en_US: 'Negroni on ice' },
        variants: {
          thumb: `/a/${PHOTO}/w320.webp`,
          card: `/a/${PHOTO}/w640.webp`,
          full: `/a/${PHOTO}/w1280.webp`,
        },
      },
    })
  })

  it('keeps only tags of the vocabulary, as tag ids, and carries no badge at all', () => {
    const builder = barMenu()
    builder.set(NEGRONI, 'tags', 'manual', ['signature', SIGNATURE, 'tg_nope'])
    builder.set(NEGRONI, 'dietary', 'manual', ['vegetarian', 'vegan'])
    const without = snapshotOf(builder, context(), CONTEXT)
    expect(without.items[NEGRONI]).toMatchObject({
      tags: [],
      dietary: ['vegan', 'vegetarian'],
      // Restro adds none (D152), and a dietary label or tag is never repeated here.
      badges: [],
    })
    expect(without.tags).toEqual({})

    const vocabulary = { [SIGNATURE]: { label: { en_US: 'Signature' } } }
    const withTags = snapshotOf(builder, context({ tagVocabulary: vocabulary }), CONTEXT)
    expect(withTags.items[NEGRONI]).toMatchObject({
      tags: [SIGNATURE],
      badges: [],
    })
    expect(withTags.tags).toEqual({ [SIGNATURE]: { label: { en_US: 'Signature' }, order: 0 } })
  })

  it('writes the colour token of a tag into the vocabulary, and only a known token', () => {
    const builder = barMenu()
    const colored = {
      [SIGNATURE]: { label: { en_US: 'Signature' }, color: 'accent_text' as const },
    }
    const snapshot = snapshotOf(builder, context({ tagVocabulary: colored }), CONTEXT)
    expect(snapshot.tags).toEqual({
      [SIGNATURE]: { label: { en_US: 'Signature' }, color: 'accent_text', order: 0 },
    })
    // A raw colour is not a token: the snapshot would not pass its own schema.
    const raw = { [SIGNATURE]: { label: { en_US: 'Signature' }, color: '#ff0000' as never } }
    expect(() => snapshotOf(builder, context({ tagVocabulary: raw }), CONTEXT)).toThrow()
  })

  it("accepts a tag's place in the venue's order, a whole number from 0 (#817)", () => {
    const builder = barMenu()
    const vocabulary = { [SIGNATURE]: { label: { en_US: 'Signature' }, color: 'accent' as const } }
    const snapshot = snapshotOf(builder, context({ tagVocabulary: vocabulary }), CONTEXT)
    const withOrder = (order: number) => ({
      ...snapshot,
      tags: { [SIGNATURE]: { ...snapshot.tags[SIGNATURE], order } },
    })
    expect(MenuSnapshotSchema.safeParse(withOrder(0)).success).toBe(true)
    expect(MenuSnapshotSchema.safeParse(withOrder(-1)).success).toBe(false)
    expect(MenuSnapshotSchema.safeParse(withOrder(1.5)).success).toBe(false)
  })

  it("writes each tag's place in the venue's order, not the id's, unused tags included (#817)", () => {
    const builder = barMenu()
    const SOUR = testId('tg', 'sour') as TagId
    const UNUSED = testId('tg', 'unused') as TagId
    builder.set(NEGRONI, 'tags', 'manual', [SOUR, SIGNATURE])
    // The venue's order: Signature first, a tag no item carries, then Sour, whose id sorts first.
    const vocabulary = {
      [SIGNATURE]: { label: { en_US: 'Signature' } },
      [UNUSED]: { label: { en_US: 'Unused' } },
      [SOUR]: { label: { en_US: 'Sour' } },
    }
    const snapshot = snapshotOf(builder, context({ tagVocabulary: vocabulary }), CONTEXT)
    expect(snapshot.tags[SIGNATURE]?.order).toBe(0)
    expect(snapshot.tags[UNUSED]?.order).toBe(1)
    expect(snapshot.tags[SOUR]?.order).toBe(2)
  })

  it('hashes the content without the header', () => {
    const one = snapshotOf(barMenu())
    const other = snapshotOf(
      barMenu(),
      context({
        snapshotId: testId('sn', 'two'),
        version: 7,
        publishedAt: '2026-10-10T01:00:00+03:00',
        edition: ['master', `venue:${VENUE_ID}`, 'service:2026-10-10'],
      }),
    )
    expect(other.snapshot.hash).toBe(one.snapshot.hash)
    expect(other.snapshot.hash).toBe(snapshotContentHash(one))
    expect(one.snapshot.hash).toMatch(/^[0-9a-f]{64}$/)

    const changed = barMenu()
    changed.set(NEGRONI, 'price', 'till', eur(1300), { scope: VENUE })
    expect(snapshotOf(changed).snapshot.hash).not.toBe(one.snapshot.hash)
  })

  it('gives the same JSON for the same document', () => {
    expect(JSON.stringify(snapshotOf(barMenu()))).toBe(JSON.stringify(snapshotOf(barMenu())))
  })

  // D92: the guest heading is the menu's header name, else the document's title, else the venue's
  // display name. A plain name is in the menu's main language: the shell falls back to it (R3).
  it('titles the menu with its header name, else the document title, else the venue name', () => {
    const names = { menuName: 'Club Sofia', venueName: 'Demo Club' }
    expect(snapshotOf(barMenu(), context(names)).menu.title).toEqual({ bg_BG: 'Club Sofia' })

    expect(snapshotOf(barMenu(), context({ ...names, menuName: null })).menu.title).toEqual({
      bg_BG: 'Бар',
      en_US: 'Bar',
    })

    const untitled = barMenu().unset(ROOT, 'title')
    expect(snapshotOf(untitled, context({ ...names, menuName: null })).menu.title).toEqual({
      bg_BG: 'Demo Club',
    })
    expect(
      snapshotOf(untitled, context({ menuName: '  ', venueName: ' Demo Club ' })).menu.title,
    ).toEqual({ bg_BG: 'Demo Club' })
    expect(snapshotOf(untitled).menu.title).toEqual({})
  })
})

describe('the strict schema', () => {
  const valid = () => structuredClone(snapshotOf(barMenu())) as unknown as Poke

  it.each([
    ['at the top', (s: Poke) => Object.assign(s, { barsy: 1 })],
    ['in the header', (s: Poke) => Object.assign(s.snapshot, { job_id: 'x' })],
    ['in an item', (s: Poke) => Object.assign(s.items[NEGRONI], { basis: 'x' })],
    ['in a price', (s: Poke) => Object.assign(s.items[NEGRONI].price, { cost: 1 })],
    ['in a section', (s: Poke) => Object.assign(s.sections[WINES], { bid: 7 })],
    ['in the menu', (s: Poke) => Object.assign(s.menu, { root: ROOT })],
    ['in the theme', (s: Poke) => Object.assign(s.theme, { css: 'x' })],
  ])('refuses an extra key %s', (_where, mutate) => {
    const snapshot = valid()
    mutate(snapshot)
    expect(MenuSnapshotSchema.safeParse(snapshot).success).toBe(false)
  })

  it('refuses an id of the wrong kind or a barsy id as a key', () => {
    const wrongKind = valid()
    wrongKind.menu.sections = [testId('as', 'cocktails')]
    expect(MenuSnapshotSchema.safeParse(wrongKind).success).toBe(false)

    const barsyKey = valid()
    barsyKey.items['102751'] = barsyKey.items[NEGRONI]
    expect(MenuSnapshotSchema.safeParse(barsyKey).success).toBe(false)
  })

  it('refuses a node that sits beside the tree (a hidden item smuggled in)', () => {
    const snapshot = valid()
    snapshot.items[nd('hidden')] = snapshot.items[NEGRONI]
    expect(MenuSnapshotSchema.safeParse(snapshot).success).toBe(false)
  })

  it('accepts what the builder makes, and exports as JSON Schema for faces', () => {
    expect(MenuSnapshotSchema.safeParse(valid()).success).toBe(true)
    const jsonSchema = menuSnapshotJsonSchema()
    expect(jsonSchema).toMatchObject({ type: 'object', additionalProperties: false })
    expect(JSON.stringify(jsonSchema)).toContain('menu-snapshot/1')
  })
})

describe('the leak guard', () => {
  it('refuses a forbidden string with its path, never echoing the value', () => {
    const snapshot = structuredClone(snapshotOf(barMenu())) as unknown as Poke
    snapshot.items[NEGRONI].description = { en_US: 'barsy-article-102751' }
    const forbidden = new Map([['barsy-article-102751', 'external_id' as const]])
    let error: unknown
    try {
      assertSnapshotSafe(snapshot, forbidden)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(SnapshotError)
    const refused = error as SnapshotError
    expect(refused.code).toBe('forbidden_value')
    expect(refused.problems).toEqual([
      { path: `items.${NEGRONI}.description.en_US`, code: 'external_id' },
    ])
    expect(refused.message).not.toContain('102751')
  })

  it('redacts a refused key in the path of a malformed snapshot', () => {
    const snapshot = structuredClone(snapshotOf(barMenu())) as unknown as Poke
    snapshot.items.SECRET_102751 = {}
    try {
      assertSnapshotSafe(snapshot, new Map([['SECRET_102751', 'external_id' as const]]))
      expect.unreachable()
    } catch (error) {
      expect((error as SnapshotError).code).toBe('invalid_snapshot')
      expect((error as Error).message).not.toContain('SECRET_102751')
    }
  })

  it('passes a clean snapshot', () => {
    const snapshot = snapshotOf(barMenu())
    expect(assertSnapshotSafe(snapshot, new Map())).toEqual(snapshot)
  })
})

describe('collectForbiddenValues', () => {
  it('refuses external ids, internal values and private override bases, not public text', () => {
    const builder = barMenu()
    builder.set(NEGRONI, 'internal_note', 'manual', 'cost 2.10 per glass')
    // An override of a name: the till's earlier BG name is private, its EN name is still public.
    builder.set(
      SPRITZ,
      'name',
      'override',
      { bg_BG: 'Апероль Шприц', en_US: 'Spritz' },
      {
        basis: { bg_BG: 'Шприц старо', en_US: 'Spritz' },
      },
    )
    // An override of allergens whose basis is the till's (public) codes.
    builder.set(NEGRONI, 'allergens', 'override', ['sulphites', 'milk'], { basis: ['sulphites'] })
    const forbidden = collectForbiddenValues({
      template: VENUE_MENU_TEMPLATE,
      doc: builder.build(),
      externalIds: ['102751', '88'],
      backendOnly: ['tenants/tn_x/as_y/original.jpg'],
    })
    expect(Object.fromEntries(forbidden)).toEqual({
      '102751': 'external_id',
      '88': 'external_id',
      'tenants/tn_x/as_y/original.jpg': 'backend_only',
      'cost 2.10 per glass': 'internal_value',
      'Шприц старо': 'override_basis',
    })
    // The snapshot of that document passes the guard built from it.
    const snapshot = snapshotOf(builder)
    expect(() => assertSnapshotSafe(snapshot, forbidden)).not.toThrow()
  })

  it('the till’s own name standing in for a public one (D75) is public text; ids, cost and internal notes stay refused', () => {
    const builder = barMenu()
    // The sync's till-layer name when the till has no public name: its own name, a `name` value.
    builder.set(NEGRONI, 'name', 'till', { bg_BG: 'Негрони (име в касата)' })
    builder.set(NEGRONI, 'internal_note', 'manual', 'cost 2.10 per glass')
    // A person typed a name over it: an override whose basis is that stand-in.
    builder.set(
      SPRITZ,
      'name',
      'override',
      { bg_BG: 'Апероль Шприц', en_US: 'Spritz' },
      { basis: { bg_BG: 'Шприц', en_US: 'Spritz' } },
    )
    const forbidden = collectForbiddenValues({
      template: VENUE_MENU_TEMPLATE,
      doc: builder.build(),
      externalIds: ['102751'],
    })
    // Nothing else was loosened: the id and the internal note are refused, the stand-in is not.
    expect(Object.fromEntries(forbidden)).toEqual({
      '102751': 'external_id',
      'cost 2.10 per glass': 'internal_value',
    })
    const snapshot = snapshotOf(builder)
    expect(JSON.stringify(snapshot)).toContain('Негрони (име в касата)')
    expect(JSON.stringify(snapshot)).not.toContain('cost 2.10')
    expect(() => assertSnapshotSafe(snapshot, forbidden)).not.toThrow()
    // Any of them found in a snapshot still stops the publish.
    for (const leak of ['102751', 'cost 2.10 per glass']) {
      const poked = structuredClone(snapshot) as unknown as Poke
      poked.items[NEGRONI].description = { en_US: leak }
      expect(() => assertSnapshotSafe(poked, forbidden)).toThrow(SnapshotError)
    }
  })
})

describe('the guard and a venue’s attributes (#1447)', () => {
  const VINTAGE = `attr_${'a'.repeat(24)}` as AttributeKey
  const SUPPLIER = `attr_${'b'.repeat(24)}` as AttributeKey
  const OTHER_VENUES = `attr_${'c'.repeat(24)}` as AttributeKey
  const template = venueTemplate([
    { key: VINTAGE, label: { bg_BG: 'Реколта' }, guestsSee: true },
    { key: SUPPLIER, label: { bg_BG: 'Доставчик' }, guestsSee: false },
  ])

  /** The file of a menu whose wine has both attributes, and the guard made for it. */
  function guarded(
    vintage: string,
    supplier: string,
    more: (builder: DocBuilder) => void = () => {},
  ) {
    const builder = barMenu()
    builder.set(MERLOT, VINTAGE, 'manual', { bg_BG: vintage })
    builder.set(MERLOT, SUPPLIER, 'manual', { bg_BG: supplier })
    more(builder)
    const sources = {
      ...{ template, doc: builder.build(), externalIds: ['2019', '88'] },
      backendOnly: ['tenants/tn_x/as_y/original.jpg'],
    }
    const file = buildSnapshot(resolve(template, sources.doc, CONTEXT), context({ template }))
    const check = (snapshot: unknown) =>
      assertSnapshotSafe(snapshot, collectForbiddenValues(sources), {
        attributes: attributeTexts(sources),
      })
    /** What the guard says of the file once `poke` has broken it. */
    const poked = (poke: (file: Poke) => void): unknown => {
      const broken = structuredClone(file) as unknown as Poke
      poke(broken)
      try {
        check(broken)
      } catch (error) {
        return (error as SnapshotError).problems.map(({ code }) => code)
      }
      return 'passed'
    }
    const key = Object.keys(file.field_types).find(isPublishedAttribute) ?? ''
    return { file, check, poked, key }
  }

  it('a value or a name guests see may read like a POS id, where the file carries it', () => {
    const { file, check, key } = guarded('2019', 'Изба')
    expect(file.items[MERLOT]?.fields[key]).toEqual({ bg_BG: '2019' })
    expect(check(file)).toEqual(file)
  })

  it('a POS id anywhere else is still refused, in the attribute’s own place too', () => {
    const { poked, key } = guarded('2019', 'Изба')
    const outcomes = [
      // The very text of the attribute, in another place.
      poked((file) => {
        file.items[MERLOT].description = { bg_BG: '2019' }
      }),
      // An id nobody typed, where the attribute's value and its name are.
      poked((file) => {
        file.items[MERLOT].fields[key] = { bg_BG: '88' }
      }),
      poked((file) => {
        file.field_types[key].label = { bg_BG: '88' }
      }),
    ]
    expect(outcomes).toEqual([['external_id'], ['external_id'], ['external_id']])
    expect(
      poked((file) => {
        file.items[MERLOT].fields[key] = { bg_BG: 'tenants/tn_x/as_y/original.jpg' }
      }),
    ).toEqual(['backend_only'])
  })

  it.each(['x', 'full', 'name', 'snapshot', 'items'])(
    'a value only staff see may be one of the format’s key names (%s)',
    (word) => {
      const { file, check } = guarded('1998', word)
      expect(check(file)).toEqual(file)
    },
  )

  it('a text only staff see is still refused, whatever text of the file it is in', () => {
    const { poked, key } = guarded('1998', 'Складът на Ивайло')
    for (const secret of ['Складът на Ивайло', 'Доставчик']) {
      expect([
        poked((file) => {
          file.items[NEGRONI].description = { en_US: secret }
        }),
        poked((file) => {
          file.items[MERLOT].fields[key] = { bg_BG: secret }
        }),
      ]).toEqual([['staff_only'], ['staff_only']])
    }
  })

  it('a key of an attribute only staff see, or of another venue’s, is refused anywhere', () => {
    const { poked, key } = guarded('1998', 'Изба', (builder) =>
      builder.set(MERLOT, OTHER_VENUES, 'manual', { bg_BG: 'Чужда бележка' }),
    )
    for (const hidden of [SUPPLIER, OTHER_VENUES]) {
      const published = hidden.replace('attr_', 'attr_0007_')
      expect([
        poked((file) => {
          file.items[MERLOT].fields[published] = { bg_BG: 'Нещо' }
          file.field_types[published] = file.field_types[key]
        }),
        poked((file) => {
          file.items[NEGRONI].description = { bg_BG: `виж ${hidden}` }
        }),
      ]).toEqual([['staff_only_key', 'staff_only_key'], ['staff_only_key']])
    }
    expect(
      poked((file) => {
        file.items[NEGRONI].description = { bg_BG: 'Чужда бележка' }
      }),
    ).toEqual(['staff_only'])
  })
})

describe('the guard and the venue’s translations of option headings (#1447)', () => {
  const GROUP = nd('bread')
  const OTHER = nd('sauce')
  const SECRET = 'tenants/tn_x/as_y/original.jpg'
  const name = { bg_BG: 'Избери си хляб', en_US: '2019' }

  /** What the guard says of a file with two groups, the first translated as `fills` say. */
  function guard(
    poke: (file: Poke) => void = () => {},
    fills: ReadonlyMap<NodeId, LocalizedText> = new Map([[GROUP, { en_US: '2019' }]]),
  ): unknown {
    const builder = barMenu()
    const file = structuredClone(snapshotOf(builder)) as unknown as Poke
    const option = nd('option')
    const second = nd('option2')
    file.modifier_groups = {
      [GROUP]: { name: { ...name }, min: 0, max: 1, options: [option] },
      [OTHER]: { name: { bg_BG: 'Сос' }, min: 0, max: 1, options: [second] },
    }
    for (const id of [option, second])
      file.options[id] = { name: { bg_BG: 'Да' }, price_delta: null }
    file.items[MERLOT].modifier_groups = [GROUP, OTHER]
    poke(file)
    const forbidden = collectForbiddenValues({
      ...{ template: VENUE_MENU_TEMPLATE, doc: builder.build() },
      ...{ externalIds: ['2019', '88'], backendOnly: [SECRET], publicStrings: ['2019'] },
    })
    try {
      assertSnapshotSafe(file, forbidden, { headings: headingTexts(fills, [SECRET]) })
    } catch (error) {
      return (error as SnapshotError).problems.map(({ code }) => code)
    }
    return 'passed'
  }

  it('a translation may read like a POS id, in the name of its group and its language', () => {
    expect(guard()).toBe('passed')
  })

  it('the same text is refused everywhere else, and with no translation', () => {
    const elsewhere = [
      guard((file) => {
        file.modifier_groups[OTHER].name.en_US = '2019'
      }),
      guard((file) => {
        file.modifier_groups[GROUP].name.bg_BG = '2019'
      }),
      guard((file) => {
        file.options[nd('option')].name.en_US = '2019'
      }),
      guard((file) => {
        file.items[MERLOT].description = { en_US: '2019' }
      }),
      guard(undefined, new Map()),
    ]
    expect(elsewhere).toEqual(elsewhere.map(() => ['external_id']))
  })

  it('another POS id in the translation’s place is refused, and a backend text always', () => {
    const put = (text: string) => (file: Poke) => {
      file.modifier_groups[GROUP].name.en_US = text
    }
    expect(guard(put('88'))).toEqual(['external_id'])
    expect(guard(put(SECRET), new Map([[GROUP, { en_US: SECRET }]]))).toEqual(['backend_only'])
  })
})

describe('buildLiveOverlay', () => {
  it('marks only items of the current snapshot that the service edition takes off sale', () => {
    const current = snapshotOf(barMenu())
    const tonight = barMenu()
    tonight.set(NEGRONI, 'for_sale', 'edition:service:2026-10-09', false)
    tonight.set(MERLOT, 'for_sale', 'edition:service:2026-10-09', false)
    const added = nd('added')
    tonight.tillItem(added).place(added, COCKTAILS, 'a2')
    tonight.set(added, 'for_sale', 'edition:service:2026-10-09', false)
    tonight.set(SPRITZ, 'visible', 'manual', false)
    const overlay = buildLiveOverlay(
      resolve(VENUE_MENU_TEMPLATE, tonight.build(), {
        ...CONTEXT,
        edition: ['service:2026-10-09'],
      }),
      current,
    )
    expect(overlay).toEqual({
      version: 1,
      items: { [MERLOT]: { sold_out: true }, [NEGRONI]: { sold_out: true } },
    })
    expect(LiveOverlaySchema.safeParse(overlay).success).toBe(true)
  })

  it('is read by a parser that has not heard of newer top-level keys (A5-P1), and stays strict inside', () => {
    const marks = { [NEGRONI]: { sold_out: true } }
    const newer = LiveOverlaySchema.safeParse({
      version: 3,
      items: marks,
      ordering: { state: 'on' },
    })
    expect(newer.success).toBe(true)
    expect(newer.data?.items).toEqual(marks)
    expect(newer.data?.version).toBe(3)
    // `version` and `items` and each mark stay strict.
    expect(LiveOverlaySchema.safeParse({ items: marks }).success).toBe(false)
    expect(LiveOverlaySchema.safeParse({ version: 0, items: marks }).success).toBe(false)
    expect(LiveOverlaySchema.safeParse({ version: 1, items: [] }).success).toBe(false)
    expect(
      LiveOverlaySchema.safeParse({ version: 1, items: { [NEGRONI]: { sold_out: false } } })
        .success,
    ).toBe(false)
    expect(
      LiveOverlaySchema.safeParse({ version: 1, items: { [NEGRONI]: { sold_out: true, x: 1 } } })
        .success,
    ).toBe(false)
    // The snapshot is not loosened.
    const base = snapshotOf(barMenu())
    expect(MenuSnapshotSchema.safeParse({ ...base, extra: 1 }).success).toBe(false)
  })
})
