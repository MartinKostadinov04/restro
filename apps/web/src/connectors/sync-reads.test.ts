import { describe, expect, it } from 'vitest'

import {
  absenceHeldOf,
  type FullPullRunRow,
  hasPublicName,
  heldSyncsOf,
  menuChangedALotOf,
  noteCodesOf,
  tablesHeldOf,
  usesOwnName,
  venueHintOf,
} from './sync-reads'

describe('absenceHeldOf (details.absence_held of a run)', () => {
  it('reads the held conclusion of a run', () => {
    expect(
      absenceHeldOf({
        notes: [],
        refused: [],
        absence_held: { reason: 'too_many_missing', would_hide: 61, active: 65 },
      }),
    ).toEqual({ reason: 'too_many_missing', wouldHide: 61, active: 65 })
    expect(
      absenceHeldOf({ absence_held: { reason: 'empty_read', would_hide: 65, active: 65 } }),
    ).toEqual({ reason: 'empty_read', wouldHide: 65, active: 65 })
  })

  it('is null for a run without it, or with something that does not look right', () => {
    expect(absenceHeldOf(null)).toBeNull()
    expect(absenceHeldOf({ notes: [], refused: [] })).toBeNull()
    expect(absenceHeldOf({ absence_held: null })).toBeNull()
    expect(
      absenceHeldOf({ absence_held: { reason: 'other', would_hide: 1, active: 2 } }),
    ).toBeNull()
    expect(
      absenceHeldOf({ absence_held: { reason: 'empty_read', would_hide: -1, active: 2 } }),
    ).toBeNull()
    expect(
      absenceHeldOf({ absence_held: { reason: 'empty_read', would_hide: '3', active: 2 } }),
    ).toBeNull()
  })
})

describe('tablesHeldOf (details.tables_held of a full menu read, #1157)', () => {
  it('reads the tables hold apart from the menu hold', () => {
    const details = {
      absence_held: { reason: 'too_many_missing', would_hide: 61, active: 65 },
      tables_held: { reason: 'empty_read', would_hide: 92, active: 92 },
    }
    expect(tablesHeldOf(details)).toEqual({ reason: 'empty_read', wouldHide: 92, active: 92 })
    expect(absenceHeldOf(details)).toEqual({
      reason: 'too_many_missing',
      wouldHide: 61,
      active: 65,
    })
    expect(tablesHeldOf({ absence_held: details.absence_held })).toBeNull()
    expect(tablesHeldOf({ tables_held: { reason: 'other', would_hide: 1, active: 2 } })).toBeNull()
  })
})

describe('noteCodesOf (details.note_codes of a run, #942)', () => {
  it('reads the coded notes of a run, with a count where one is given', () => {
    expect(
      noteCodesOf({
        notes: [],
        refused: [],
        note_codes: [{ code: 'floor_paused' }, { code: 'floor_claimed_elsewhere', count: 3 }],
      }),
    ).toEqual([
      { code: 'floor_paused', count: null },
      { code: 'floor_claimed_elsewhere', count: 3 },
    ])
  })

  it('is empty for a run without them, and leaves out an entry that does not look right', () => {
    expect(noteCodesOf(null)).toEqual([])
    expect(noteCodesOf({ notes: ['a text note'], refused: [] })).toEqual([])
    expect(noteCodesOf({ note_codes: 'floor_paused' })).toEqual([])
    expect(
      noteCodesOf({
        note_codes: [
          null,
          { code: 'Not A Code' },
          { code: 'floor_failed', count: -1 },
          { code: 'floor_failed', count: '2' },
          { code: 'floor_failed' },
        ],
      }),
    ).toEqual([{ code: 'floor_failed', count: null }])
  })
})

describe('menuChangedALotOf (details.menu_changed_a_lot of a run, D191)', () => {
  it('reads the counts of a read adopted as read', () => {
    expect(
      menuChangedALotOf({
        notes: [],
        refused: [],
        menu_changed_a_lot: { hidden: 61, added: 0, active: 65 },
      }),
    ).toEqual({ hidden: 61, added: 0, active: 65 })
  })

  it('is null for a run without it, or with something that does not look right', () => {
    expect(menuChangedALotOf(null)).toBeNull()
    expect(menuChangedALotOf({ notes: [], refused: [] })).toBeNull()
    expect(menuChangedALotOf({ menu_changed_a_lot: null })).toBeNull()
    expect(
      menuChangedALotOf({ menu_changed_a_lot: { hidden: -1, added: 0, active: 2 } }),
    ).toBeNull()
    expect(
      menuChangedALotOf({ menu_changed_a_lot: { hidden: 3, added: '1', active: 5 } }),
    ).toBeNull()
  })
})

describe('venueHintOf (the stored record of a venue)', () => {
  it('takes the public address and the public category', () => {
    expect(
      venueHintOf({ public_address: '  Sofia, 108 Vitosha Blvd ', public_cat_id: 1171 }),
    ).toEqual({
      address: 'Sofia, 108 Vitosha Blvd',
      publicCatId: 1171,
    })
  })

  it('has no address for a missing or blank one, and no category for null or a non-number', () => {
    expect(venueHintOf({ public_address: null, public_cat_id: null })).toEqual({
      address: null,
      publicCatId: null,
    })
    expect(venueHintOf({ public_address: '   ', public_cat_id: '1171' })).toEqual({
      address: null,
      publicCatId: null,
    })
    expect(venueHintOf({})).toEqual({ address: null, publicCatId: null })
  })

  it('cuts a very long address, and ignores a record that is not an object', () => {
    const hint = venueHintOf({ public_address: 'x'.repeat(500) })
    expect(hint?.address).toHaveLength(200)
    expect(venueHintOf(null)).toBeNull()
    expect(venueHintOf('text')).toBeNull()
    expect(venueHintOf([])).toBeNull()
  })
})

describe('heldSyncsOf (the held full pulls, per venue)', () => {
  const held = (venue: string | null, over: Partial<FullPullRunRow> = {}): FullPullRunRow => ({
    counters: { failed_pages: 0 },
    details: {
      notes: [],
      refused: [],
      absence_held: { reason: 'too_many_missing', would_hide: 60, active: 65 },
      ...(venue === null ? {} : { venue_id: venue }),
    },
    finishedAt: new Date('2026-10-11T09:00:00Z'),
    ...over,
  })
  const clean = (venue: string | null): FullPullRunRow => ({
    counters: { failed_pages: 0 },
    details: { notes: [], refused: [], ...(venue === null ? {} : { venue_id: venue }) },
    finishedAt: new Date('2026-10-11T10:00:00Z'),
  })

  it('names each venue whose newest complete full pull was held', () => {
    const entries = heldSyncsOf([held('vn_a'), held('vn_b'), clean('vn_c')])
    expect(entries.map((entry) => entry.venueId)).toEqual(['vn_a', 'vn_b'])
    expect(entries[0]?.held).toMatchObject({
      reason: 'too_many_missing',
      wouldHide: 60,
      active: 65,
      finishedAt: '2026-10-11T09:00:00.000Z',
    })
  })

  it('a venue’s newer clean pull clears its hold; an older hold under it does not come back', () => {
    expect(heldSyncsOf([clean('vn_a'), held('vn_a')])).toEqual([])
    expect(heldSyncsOf([held('vn_a'), clean('vn_a')]).map((entry) => entry.venueId)).toEqual([
      'vn_a',
    ])
  })

  it('passes over a pull that failed a page: it concluded nothing', () => {
    const failed = held('vn_a', { counters: { failed_pages: 1 } })
    expect(heldSyncsOf([failed])).toEqual([])
    expect(heldSyncsOf([failed, held('vn_a')]).map((entry) => entry.venueId)).toEqual(['vn_a'])
  })

  it('a run recorded before runs named a venue stands for no venue, until a named pull completed', () => {
    expect(heldSyncsOf([held(null)]).map((entry) => entry.venueId)).toEqual([null])
    // A venue's own complete pull came after it: the old one is old news.
    expect(heldSyncsOf([clean('vn_a'), held(null)])).toEqual([])
    expect(heldSyncsOf([held('vn_a'), held(null)]).map((entry) => entry.venueId)).toEqual(['vn_a'])
  })

  it('is empty without runs', () => {
    expect(heldSyncsOf([])).toEqual([])
  })
})

describe('hasPublicName / usesOwnName (D75: the till has no public name, so its own stands in)', () => {
  it('a plain public name, or text in any language we hold, is a public name', () => {
    expect(hasPublicName('Negroni', null)).toBe(true)
    expect(hasPublicName(null, { bg_BG: 'Негрони' })).toBe(true)
    expect(hasPublicName('', { bg_BG: '', en_US: 'Negroni' })).toBe(true)
    // The mapping reads these keys as bg_BG and sr_RS.
    expect(hasPublicName(null, { 'bg-BG': 'Негрони' })).toBe(true)
    expect(hasPublicName(null, { 'sr_RS@latin': 'Negroni' })).toBe(true)
  })

  it('empty, blank, null, missing and unknown-language text is not', () => {
    expect(hasPublicName(null, null)).toBe(false)
    expect(hasPublicName(undefined, undefined)).toBe(false)
    expect(hasPublicName('  ', { bg_BG: '', en_US: ' ', de_DE: null })).toBe(false)
    expect(hasPublicName(null, {})).toBe(false)
    expect(hasPublicName(null, { xx_XX: 'Negroni' })).toBe(false)
    expect(hasPublicName(null, ['Negroni'])).toBe(false)
    expect(hasPublicName(5, 'Negroni')).toBe(false)
  })

  it('only an article or a category record can hold the stand-in, and only without a public name', () => {
    const row = (externalType: string, plain: unknown, perLanguage: unknown, carries = true) => ({
      externalType,
      carriesPublicFields: carries,
      plain,
      perLanguage,
    })
    expect(usesOwnName(row('article', null, { bg_BG: '' }))).toBe(true)
    expect(usesOwnName(row('category', '', null))).toBe(true)
    expect(usesOwnName(row('article', 'Негрони', null))).toBe(false)
    expect(usesOwnName(row('article_supplements', null, null))).toBe(false)
  })

  it('an article read without the public-name fields says nothing: the mapping used no stand-in for it', () => {
    expect(
      usesOwnName({
        externalType: 'article',
        carriesPublicFields: false,
        plain: undefined,
        perLanguage: undefined,
      }),
    ).toBe(false)
    // A category is always mapped, with or without the fields.
    expect(
      usesOwnName({
        externalType: 'category',
        carriesPublicFields: false,
        plain: undefined,
        perLanguage: undefined,
      }),
    ).toBe(true)
  })
})
