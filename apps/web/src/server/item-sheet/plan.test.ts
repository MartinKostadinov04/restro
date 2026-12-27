import {
  ALLERGENS,
  type FieldDefinition,
  type FieldWrite,
  findField,
  LOCALES,
  type Locale,
  type LocalizedText,
  VENUE_MENU_TEMPLATE,
  validateWrite,
} from '@restro/core'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { LayerEntry, LayerView } from './layers'
import {
  fieldAccess,
  type Plan,
  type PlanContext,
  type PlannedWrite,
  planConfirmTranslation,
  planFieldSave,
  planKeepOverride,
  planRevert,
  sameFieldValue,
  shownText,
} from './plan'

function definition(key: string): FieldDefinition {
  const found = findField(VENUE_MENU_TEMPLATE, 'item', key)
  if (!found) throw new Error(`no item field ${key}`)
  return found
}

const entry = (value: unknown, basis: unknown | null = null): LayerEntry => ({
  value,
  basis,
  scope: 'master',
  observedAt: '2026-10-01T10:00:00.000Z',
})

function context(key: string, options: { linked?: boolean; layers?: LayerView } = {}): PlanContext {
  return {
    definition: definition(key),
    linkedToTill: options.linked ?? true,
    layers: options.layers ?? {},
  }
}

function writesOf(plan: Plan): readonly PlannedWrite[] {
  if (!plan.ok) throw new Error(`refused: ${plan.refusal}`)
  return plan.writes
}

const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })

describe('builder-owned fields go to the manual layer', () => {
  it('writes the manual layer of abv, order_mode and internal_note', () => {
    expect(writesOf(planFieldSave(context('abv'), 24))).toEqual([
      { kind: 'set', layer: 'manual', value: 24 },
    ])
    expect(writesOf(planFieldSave(context('order_mode'), 'ask_waiter'))).toEqual([
      { kind: 'set', layer: 'manual', value: 'ask_waiter' },
    ])
    expect(writesOf(planFieldSave(context('internal_note'), 'Order Campari'))).toEqual([
      { kind: 'set', layer: 'manual', value: 'Order Campari' },
    ])
  })

  it('clearing a builder-owned value removes the manual value, and nothing if there is none', () => {
    const layers = { manual: entry(24) }
    expect(writesOf(planFieldSave(context('abv', { layers }), undefined))).toEqual([
      { kind: 'clear', layer: 'manual' },
    ])
    expect(writesOf(planFieldSave(context('abv'), undefined))).toEqual([])
  })

  it('never overrides a builder-owned field, even when till holds a value', () => {
    const layers = { till: entry(24) }
    expect(writesOf(planFieldSave(context('abv', { layers }), 25))).toEqual([
      { kind: 'set', layer: 'manual', value: 25 },
    ])
  })
})

describe('the description: ours over the text of till, per language (#1381)', () => {
  it('is a plain manual value where till holds no description', () => {
    expect(writesOf(planFieldSave(context('description'), { bg_BG: 'Горчив' }))).toEqual([
      { kind: 'set', layer: 'manual', value: { bg_BG: 'Горчив' } },
    ])
  })

  it('does not copy a text of till into our layers: only what changed is written', () => {
    const layers = { till: entry({ bg_BG: 'От till', en_US: 'From till' }) }
    // The editor holds both resolved texts; the person only changed English.
    const writes = writesOf(
      planFieldSave(context('description', { layers }), {
        bg_BG: 'От till',
        en_US: 'Our own words',
      }),
    )
    expect(writes).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { en_US: 'Our own words' },
        basis: { bg_BG: 'От till', en_US: 'From till' },
      },
    ])
    // Saving the untouched texts writes nothing.
    expect(
      writesOf(
        planFieldSave(context('description', { layers }), {
          bg_BG: 'От till',
          en_US: 'From till',
        }),
      ),
    ).toEqual([])
  })

  it('keeps a language already in the manual layer even when it equals the text of till', () => {
    const layers = {
      till: entry({ bg_BG: 'Същото' }),
      manual: entry({ bg_BG: 'Същото', en_US: 'Same' }),
    }
    expect(
      writesOf(
        planFieldSave(context('description', { layers }), { bg_BG: 'Същото', en_US: 'Same' }),
      ),
    ).toEqual([])
  })

  it('removes a language the person emptied, and the whole value when none is left', () => {
    const layers = { manual: entry({ bg_BG: 'Едно', en_US: 'One' }) }
    expect(writesOf(planFieldSave(context('description', { layers }), { bg_BG: 'Едно' }))).toEqual([
      { kind: 'set', layer: 'manual', value: { bg_BG: 'Едно' } },
    ])
    expect(writesOf(planFieldSave(context('description', { layers }), undefined))).toEqual([
      { kind: 'clear', layer: 'manual' },
    ])
  })
})

describe('till-owned, overridable fields: override with a basis, or manual', () => {
  it("overrides a linked item's allergens with till's current value as the basis", () => {
    const layers = { till: entry(['gluten']) }
    expect(writesOf(planFieldSave(context('allergens', { layers }), ['gluten', 'milk']))).toEqual([
      { kind: 'set', layer: 'override', value: ['gluten', 'milk'], basis: ['gluten'] },
    ])
  })

  it('writes the manual layer when till holds no value for the field', () => {
    expect(writesOf(planFieldSave(context('allergens'), ['milk']))).toEqual([
      { kind: 'set', layer: 'manual', value: ['milk'] },
    ])
    expect(writesOf(planFieldSave(context('portion'), { value: 80, unit: 'ml' }))).toEqual([
      { kind: 'set', layer: 'manual', value: { value: 80, unit: 'ml' } },
    ])
  })

  it('writes the manual layer for an item with no till link, whatever the field', () => {
    for (const [key, value] of [
      ['allergens', ['milk']],
      ['portion', { value: 80, unit: 'ml' }],
      ['price', eur(900)],
    ] as const) {
      expect(writesOf(planFieldSave(context(key, { linked: false }), value))).toEqual([
        { kind: 'set', layer: 'manual', value },
      ])
    }
  })

  it("says nothing new when a source_first field is set to till's own value", () => {
    const layers = {
      till: entry({ value: 80, unit: 'ml' }),
      override: entry({ value: 90, unit: 'ml' }, { value: 80, unit: 'ml' }),
    }
    expect(
      writesOf(planFieldSave(context('portion', { layers }), { value: 80, unit: 'ml' })),
    ).toEqual([{ kind: 'clear', layer: 'override' }])
    expect(
      writesOf(
        planFieldSave(context('portion', { layers: { till: layers.till } }), {
          value: 80,
          unit: 'ml',
        }),
      ),
    ).toEqual([])
  })

  it("records an override even for till's own value on a must_agree field (it settles a conflict)", () => {
    const layers = { till: entry(['gluten']), manual: entry(['milk']) }
    expect(writesOf(planFieldSave(context('allergens', { layers }), ['gluten']))).toEqual([
      { kind: 'set', layer: 'override', value: ['gluten'], basis: ['gluten'] },
    ])
  })

  it('clearing an overridden value reverts it', () => {
    const layers = { till: entry(['gluten']), override: entry(['milk'], ['gluten']) }
    expect(writesOf(planFieldSave(context('allergens', { layers }), undefined))).toEqual([
      { kind: 'clear', layer: 'override' },
    ])
  })

  it('refreshes the basis when an override is saved again after till changed', () => {
    const layers = { till: entry(['gluten', 'eggs']), override: entry(['milk'], ['gluten']) }
    expect(writesOf(planFieldSave(context('allergens', { layers }), ['milk']))).toEqual([
      { kind: 'set', layer: 'override', value: ['milk'], basis: ['gluten', 'eggs'] },
    ])
  })
})

describe('the display name: per language (D24)', () => {
  const layers: LayerView = { till: entry({ bg_BG: 'Негрони' }) }

  it("overrides a language till holds, with till's whole name as the basis", () => {
    expect(
      writesOf(planFieldSave(context('name', { layers }), { bg_BG: 'Негрони Класик' })),
    ).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Негрони Класик' },
        basis: { bg_BG: 'Негрони' },
      },
    ])
  })

  it('saves a language till lacks as a manual translation, not an override', () => {
    expect(
      writesOf(planFieldSave(context('name', { layers }), { bg_BG: 'Негрони', en_US: 'Negroni' })),
    ).toEqual([{ kind: 'set', layer: 'manual', value: { en_US: 'Negroni' } }])
  })

  it('splits one edit of both languages into the override and the manual layer', () => {
    const writes = writesOf(
      planFieldSave(context('name', { layers }), { bg_BG: 'Негрони Класик', en_US: 'Negroni' }),
    )
    expect(writes).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Негрони Класик' },
        basis: { bg_BG: 'Негрони' },
      },
      { kind: 'set', layer: 'manual', value: { en_US: 'Negroni' } },
    ])
  })

  it('writes nothing when the editor comes back unchanged', () => {
    expect(writesOf(planFieldSave(context('name', { layers }), { bg_BG: 'Негрони' }))).toEqual([])
  })

  it('drops the override of a language once it says what till says again', () => {
    const withOverride: LayerView = {
      till: entry({ bg_BG: 'Негрони' }),
      override: entry({ bg_BG: 'Негрони Класик' }, { bg_BG: 'Негрони' }),
    }
    expect(
      writesOf(planFieldSave(context('name', { layers: withOverride }), { bg_BG: 'Негрони' })),
    ).toEqual([{ kind: 'clear', layer: 'override' }])
  })

  // Staff typed the English name before till had one (#1381): ours shows, and the plan leaves it
  // alone until someone changes that language.
  describe('a translation of ours in a language till holds since (#1381)', () => {
    const TILL = { bg_BG: 'Негрони', en_US: 'Negroni (till)', de_DE: 'Negroni (Kasse)' }
    const MANUAL = { en_US: 'Negroni (ours)', fr_FR: 'Negroni (à nous)' }
    const view: LayerView = { till: entry(TILL), manual: entry(MANUAL) }
    const SHOWN = { ...TILL, ...MANUAL }
    const save = (edited: LocalizedText) =>
      writesOf(planFieldSave(context('name', { layers: view }), edited))

    it('writes nothing for a language nobody touched', () => {
      expect(save(SHOWN)).toEqual([])
      expect(save({ ...SHOWN, bg_BG: 'Негрони Класик' })).toEqual([
        { kind: 'set', layer: 'override', value: { bg_BG: 'Негрони Класик' }, basis: TILL },
      ])
      expect(save({ ...SHOWN, fr_FR: 'Le Negroni' })).toEqual([
        { kind: 'set', layer: 'manual', value: { ...MANUAL, fr_FR: 'Le Negroni' } },
      ])
    })

    it('a new text of ours goes over the one of till, and the manual layer is not rewritten', () => {
      expect(save({ ...SHOWN, en_US: 'House Negroni' })).toEqual([
        { kind: 'set', layer: 'override', value: { en_US: 'House Negroni' }, basis: TILL },
      ])
    })

    it('typing the text of till, or emptying the language, gives that language back to till', () => {
      for (const en_US of [TILL.en_US, '', undefined]) {
        expect(save({ ...SHOWN, en_US })).toEqual([
          { kind: 'set', layer: 'manual', value: { fr_FR: MANUAL.fr_FR } },
        ])
      }
    })
  })

  it('a language edited after till lost its value shows the edit: it leaves the override', () => {
    const lost: LayerView = {
      override: entry({ bg_BG: 'Наше', en_US: 'Ours' }, { bg_BG: 'Негрони', en_US: 'Negroni' }),
    }
    const edited = { bg_BG: 'Наше', en_US: 'House Negroni' }
    expect(writesOf(planFieldSave(context('name', { layers: lost }), edited))).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Наше' },
        basis: { bg_BG: 'Негрони', en_US: 'Negroni' },
        basisLocales: [],
      },
      { kind: 'set', layer: 'manual', value: { en_US: 'House Negroni' } },
    ])
  })

  it('an item without a POS link takes no override: what is left of one moves into our own layer', () => {
    const layers: LayerView = {
      override: entry({ bg_BG: 'Наше', en_US: 'Ours' }, { bg_BG: 'Негрони', en_US: 'Negroni' }),
      manual: entry({ bg_BG: 'Негрони', en_US: 'Negroni', de_DE: 'Negroni DE' }),
    }
    const unlinked = context('name', { linked: false, layers })
    const same = { bg_BG: 'Наше', en_US: 'Ours', de_DE: 'Negroni DE' }
    expect(writesOf(planFieldSave(unlinked, same))).toEqual([])
    expect(writesOf(planFieldSave(unlinked, { ...same, en_US: 'House Negroni' }))).toEqual([
      { kind: 'clear', layer: 'override' },
      { kind: 'set', layer: 'manual', value: { ...same, en_US: 'House Negroni' } },
    ])
    expect(writesOf(planRevert(unlinked, 'en_US'))).toEqual([
      { kind: 'clear', layer: 'override' },
      { kind: 'set', layer: 'manual', value: { ...same, en_US: 'Negroni' } },
    ])
  })

  // The reference of an override moves only for the languages changed (#1378): the plan names them,
  // and `apply()` keeps the stored reference of the others.
  describe('names the languages changed, so the others keep their reference (#1378)', () => {
    const WAS = { bg_BG: 'Негрони', en_US: 'Negroni' }
    const NOW = { bg_BG: 'Негрони', en_US: 'Negroni Sbagliato' }
    const OURS = { bg_BG: 'Негрони Класик', en_US: 'Negroni, ours' }
    const save = (edited: LocalizedText, view: LayerView) =>
      writesOf(planFieldSave(context('name', { layers: view }), edited))
    const marked: LayerView = { till: entry(NOW), override: entry(OURS, WAS) }

    it('one language of two', () => {
      const edited = { ...OURS, bg_BG: 'Негрони на бара' }
      expect(save(edited, marked)).toEqual([
        { kind: 'set', layer: 'override', value: edited, basis: NOW, basisLocales: ['bg_BG'] },
      ])
    })

    it('both, when both were changed', () => {
      const edited = { bg_BG: 'Негрони на бара', en_US: 'House Negroni' }
      expect(save(edited, marked)).toEqual([
        {
          kind: 'set',
          layer: 'override',
          value: edited,
          basis: NOW,
          basisLocales: ['bg_BG', 'en_US'],
        },
      ])
    })

    it('a language given back to the till, or emptied, was changed too', () => {
      for (const edited of [{ ...OURS, en_US: NOW.en_US }, { bg_BG: OURS.bg_BG }]) {
        expect(save(edited, marked)).toEqual([
          {
            kind: 'set',
            layer: 'override',
            value: { bg_BG: OURS.bg_BG },
            basis: NOW,
            basisLocales: ['en_US'],
          },
        ])
      }
    })

    it('a language the till does not hold leaves the override alone', () => {
      expect(save({ ...OURS, de_DE: 'Negroni nach Art des Hauses' }, marked)).toEqual([
        { kind: 'set', layer: 'manual', value: { de_DE: 'Negroni nach Art des Hauses' } },
      ])
    })

    it('an editor that comes back unchanged settles nothing', () => {
      expect(save(OURS, marked)).toEqual([])
    })

    it('counts only what was changed as looked at when the reference is unknown', () => {
      const unknown: LayerView = { till: entry(NOW), override: entry(OURS, null) }
      const edited = { ...OURS, bg_BG: 'Негрони на бара' }
      expect(save(edited, unknown)).toEqual([
        { kind: 'set', layer: 'override', value: edited, basis: NOW, basisLocales: ['bg_BG'] },
      ])
      expect(save(OURS, unknown)).toEqual([])
    })

    it('"Keep ours" settles every language: it names none', () => {
      expect(writesOf(planKeepOverride(context('name', { layers: marked })))).toEqual([
        { kind: 'set', layer: 'override', value: OURS, basis: NOW },
      ])
    })
  })

  it('is a plain manual value on an item with no till link', () => {
    expect(
      writesOf(
        planFieldSave(context('name', { linked: false }), { bg_BG: 'Домашно', en_US: 'House' }),
      ),
    ).toEqual([{ kind: 'set', layer: 'manual', value: { bg_BG: 'Домашно', en_US: 'House' } }])
  })
})

describe('locked and read-only fields', () => {
  it('refuses the price of a linked item: change it in till', () => {
    const plan = planFieldSave(context('price', { layers: { till: entry(eur(450)) } }), eur(500))
    expect(plan).toEqual({ ok: false, refusal: 'locked' })
  })

  it('refuses the flags that can only get more cautious elsewhere', () => {
    expect(planFieldSave(context('visible'), false)).toEqual({ ok: false, refusal: 'read_only' })
    expect(planFieldSave(context('for_sale'), false)).toEqual({ ok: false, refusal: 'read_only' })
    expect(planFieldSave(context('visible', { linked: false }), true)).toEqual({
      ok: false,
      refusal: 'read_only',
    })
  })
})

describe('how a field is edited from the sheet', () => {
  it('gives the availability field no edit access: its editor is not built', () => {
    expect(fieldAccess(context('availability'), undefined)).toEqual({ kind: 'display' })
    expect(fieldAccess(context('availability', { linked: false }), undefined)).toEqual({
      kind: 'display',
    })
  })

  it('keeps edit access for a field whose editor exists', () => {
    expect(fieldAccess(context('portion'), undefined)).toEqual({ kind: 'edit' })
  })
})

describe('revert and keep', () => {
  it('reverting clears the override; nothing to revert is refused', () => {
    const layers = { till: entry(['gluten']), override: entry(['milk'], ['gluten']) }
    expect(writesOf(planRevert(context('allergens', { layers })))).toEqual([
      { kind: 'clear', layer: 'override' },
    ])
    expect(planRevert(context('allergens'))).toEqual({ ok: false, refusal: 'nothing_to_revert' })
  })

  it("keeping re-records the override over till's current value", () => {
    const layers = { till: entry(['gluten', 'eggs']), override: entry(['milk'], ['gluten']) }
    expect(writesOf(planKeepOverride(context('allergens', { layers })))).toEqual([
      { kind: 'set', layer: 'override', value: ['milk'], basis: ['gluten', 'eggs'] },
    ])
  })

  it('cannot keep an override when till no longer holds a value, or when there is none', () => {
    expect(
      planKeepOverride(context('allergens', { layers: { override: entry(['milk'], ['gluten']) } })),
    ).toEqual({ ok: false, refusal: 'no_basis' })
    expect(planKeepOverride(context('allergens'))).toEqual({
      ok: false,
      refusal: 'nothing_to_revert',
    })
  })
})

describe('revert and keep, one language of a text (#1381)', () => {
  const WAS = { bg_BG: 'Негрони', en_US: 'Negroni' }
  const NOW = { bg_BG: 'Негрони 2', en_US: 'Negroni 2', de_DE: 'Negroni (Kasse)' }
  const OVERRIDE = { bg_BG: 'Наше', en_US: 'Ours' }
  const MANUAL = { de_DE: 'Unser', fr_FR: 'Le nôtre' }
  const view: LayerView = {
    till: entry(NOW),
    override: entry(OVERRIDE, WAS),
    manual: entry(MANUAL),
  }
  const name = (layers: LayerView) => context('name', { layers })

  it('keeps one overridden language: only its reference moves', () => {
    expect(writesOf(planKeepOverride(name(view), 'en_US'))).toEqual([
      { kind: 'set', layer: 'override', value: OVERRIDE, basis: NOW, basisLocales: ['en_US'] },
    ])
  })

  it('keeps a translation typed before till had the language: it goes over the one of till', () => {
    expect(writesOf(planKeepOverride(name(view), 'de_DE'))).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { ...OVERRIDE, de_DE: 'Unser' },
        basis: NOW,
        basisLocales: ['de_DE'],
      },
    ])
  })

  it('takes the text of till in one language: ours goes from every layer, the others stay', () => {
    expect(writesOf(planRevert(name(view), 'en_US'))).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Наше' },
        basis: NOW,
        basisLocales: ['en_US'],
      },
    ])
    expect(writesOf(planRevert(name(view), 'de_DE'))).toEqual([
      { kind: 'set', layer: 'manual', value: { fr_FR: 'Le nôtre' } },
    ])
    const both: LayerView = {
      till: entry(NOW),
      override: entry({ de_DE: 'Unser, neu' }, NOW),
      manual: entry({ de_DE: 'Unser' }),
    }
    expect(writesOf(planRevert(name(both), 'de_DE'))).toEqual([
      { kind: 'clear', layer: 'override' },
      { kind: 'clear', layer: 'manual' },
    ])
  })

  it('takes the text of till in every language when none is named, and keeps what till lacks', () => {
    expect(writesOf(planRevert(name(view)))).toEqual([
      { kind: 'clear', layer: 'override' },
      { kind: 'set', layer: 'manual', value: { fr_FR: 'Le nôtre' } },
    ])
  })

  it('keeps every language when none is named, translations over a text of till too', () => {
    expect(writesOf(planKeepOverride(name(view)))).toEqual([
      { kind: 'set', layer: 'override', value: { ...OVERRIDE, de_DE: 'Unser' }, basis: NOW },
    ])
  })

  it('never brings an older translation of ours back where till dropped the language', () => {
    // Typed before till had German, typed again over its text, and till has none now.
    const layers: LayerView = {
      till: entry({ bg_BG: 'Негрони' }),
      override: entry({ de_DE: 'Unser, neu' }, { bg_BG: 'Негрони', de_DE: 'Negroni' }),
      manual: entry({ de_DE: 'Unser, alt', fr_FR: 'Le nôtre' }),
    }
    const taken = [
      { kind: 'clear', layer: 'override' },
      { kind: 'set', layer: 'manual', value: { fr_FR: 'Le nôtre' } },
    ]
    expect(writesOf(planRevert(name(layers), 'de_DE'))).toEqual(taken)
    expect(writesOf(planRevert(name(layers)))).toEqual(taken)
  })

  it('shows the copy of the text of till again on an item that lost its link', () => {
    const layers: LayerView = {
      override: entry({ en_US: 'House soup' }, { en_US: 'Soup' }),
      manual: entry({ en_US: 'Soup' }),
    }
    expect(writesOf(planRevert(context('name', { linked: false, layers }), 'en_US'))).toEqual([
      { kind: 'clear', layer: 'override' },
    ])
  })

  it('never removes a translation in a language till does not hold', () => {
    expect(planRevert(name(view), 'fr_FR')).toEqual({ ok: false, refusal: 'nothing_to_revert' })
    expect(
      planRevert(context('name', { linked: false, layers: { manual: entry(MANUAL) } })),
    ).toEqual({ ok: false, refusal: 'nothing_to_revert' })
  })

  it('refuses a language where nothing of ours shows, and keeping with no text of till', () => {
    expect(planRevert(name({ till: entry(NOW) }), 'de_DE')).toEqual({
      ok: false,
      refusal: 'nothing_to_revert',
    })
    expect(planKeepOverride(name({ till: entry(NOW) }), 'de_DE')).toEqual({
      ok: false,
      refusal: 'nothing_to_revert',
    })
    expect(planKeepOverride(name({ override: entry(OVERRIDE, WAS) }), 'en_US')).toEqual({
      ok: false,
      refusal: 'no_basis',
    })
  })

  it('takes one language back after till lost its value: the others keep their reference', () => {
    expect(writesOf(planRevert(name({ override: entry(OVERRIDE, WAS) }), 'en_US'))).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Наше' },
        basis: WAS,
        basisLocales: [],
      },
    ])
  })
})

// One language edited, as the item panel saves it: the whole text with that language changed.
function planTranslation(of: PlanContext, locale: Locale, text: string | undefined) {
  return planFieldSave(of, { ...shownText(of.layers), [locale]: text })
}

describe('translations', () => {
  it('adds a language till lacks to the manual layer, keeping the others', () => {
    const layers = { till: entry({ bg_BG: 'Негрони' }), manual: entry({ de_DE: 'Negroni' }) }
    expect(writesOf(planTranslation(context('name', { layers }), 'en_US', 'Negroni'))).toEqual([
      { kind: 'set', layer: 'manual', value: { en_US: 'Negroni', de_DE: 'Negroni' } },
    ])
  })

  it("may write a description over till's text", () => {
    const layers = { till: entry({ bg_BG: 'От till' }) }
    expect(writesOf(planTranslation(context('description', { layers }), 'bg_BG', 'Наше'))).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Наше' },
        basis: { bg_BG: 'От till' },
      },
    ])
  })

  it('may change a name of ours in a language till holds, or give the language back (#1381)', () => {
    const till = { bg_BG: 'Негрони', en_US: 'Negroni (till)' }
    const layers = { till: entry(till), manual: entry({ en_US: 'Negroni (ours)' }) }
    expect(writesOf(planTranslation(context('name', { layers }), 'en_US', 'House'))).toEqual([
      { kind: 'set', layer: 'override', value: { en_US: 'House' }, basis: till },
    ])
    expect(writesOf(planTranslation(context('name', { layers }), 'en_US', ''))).toEqual([
      { kind: 'clear', layer: 'manual' },
    ])
  })

  it('removes a language when the text is emptied, and the layer when none is left', () => {
    const layers = { manual: entry({ en_US: 'Negroni' }) }
    expect(writesOf(planTranslation(context('name', { layers }), 'en_US', '  '))).toEqual([
      { kind: 'clear', layer: 'manual' },
    ])
    expect(writesOf(planTranslation(context('name'), 'en_US', undefined))).toEqual([])
  })

  it('writes nothing when the text did not change', () => {
    const layers = { manual: entry({ en_US: 'Negroni' }) }
    expect(writesOf(planTranslation(context('name', { layers }), 'en_US', 'Negroni'))).toEqual([])
  })
})

describe('confirming a translation flagged for review (#828)', () => {
  it('re-sends the manual value as it is, marked as a confirmation of one language', () => {
    const layers = {
      till: entry({ bg_BG: 'Негрони' }),
      manual: entry({ en_US: 'Negroni', de_DE: 'Negroni (DE)' }),
    }
    expect(
      writesOf(planConfirmTranslation(context('name', { layers }), 'en_US', 'Negroni')),
    ).toEqual([
      {
        kind: 'set',
        layer: 'manual',
        value: { en_US: 'Negroni', de_DE: 'Negroni (DE)' },
        confirmLocale: 'en_US',
      },
    ])
  })

  it('puts the text sent into the value, so core refuses one that is not the stored text', () => {
    const layers = { manual: entry({ en_US: 'Negroni' }) }
    expect(writesOf(planConfirmTranslation(context('name', { layers }), 'en_US', 'Other'))).toEqual(
      [{ kind: 'set', layer: 'manual', value: { en_US: 'Other' }, confirmLocale: 'en_US' }],
    )
  })

  it('refuses a field that is not text in several languages', () => {
    expect(planConfirmTranslation(context('abv'), 'en_US', 'x')).toEqual({
      ok: false,
      refusal: 'read_only',
    })
  })
})

describe('sameFieldValue', () => {
  it('compares sets without regard to order and falls back to JSON for unreadable values', () => {
    const allergens = definition('allergens')
    expect(sameFieldValue(allergens, ['milk', 'gluten'], ['gluten', 'milk'])).toBe(true)
    expect(sameFieldValue(allergens, ['milk'], ['gluten'])).toBe(false)
    expect(sameFieldValue(allergens, { a: 1 }, { a: 1 })).toBe(true)
    expect(sameFieldValue(allergens, 5, undefined)).toBe(false)
  })
})

// --- property: whatever the plan writes, apply() would accept it (rule 5 and the ownership matrix)

const localeText = fc
  .dictionary(
    fc.constantFrom(...LOCALES),
    fc
      .string({ minLength: 1, maxLength: 20 })
      .filter((text) => text.trim() !== '' && !/[\r\n]/.test(text)),
  )
  .map((text) => text as LocalizedText)
const allergenSet = fc.subarray([...ALLERGENS]).map((set) => [...set])
const measurement = fc.record({
  value: fc.integer({ min: 1, max: 2000 }),
  unit: fc.constantFrom('g', 'ml', 'cl'),
})

function asWrite(key: string, write: PlannedWrite): FieldWrite | null {
  if (write.kind === 'clear') return null
  return {
    op: 'setField',
    node: { id: 'nd_0123456789ABCDEFGHIJKL' },
    fieldKey: key,
    layer: write.layer,
    scope: 'master',
    value: write.value as FieldWrite['value'],
    ...(write.layer === 'override'
      ? { basis: write.basis as FieldWrite['basis'], basisLocales: write.basisLocales }
      : {}),
  } as FieldWrite
}

describe('every planned write passes write validation (property)', () => {
  const cases: [string, fc.Arbitrary<unknown>, fc.Arbitrary<LayerView>][] = [
    [
      'name',
      localeText,
      fc.record({
        till: fc.option(
          localeText.map((v) => entry(v)),
          { nil: undefined },
        ),
        override: fc.option(
          fc.tuple(localeText, localeText).map(([v, basis]) => entry(v, basis)),
          { nil: undefined },
        ),
        manual: fc.option(
          localeText.map((v) => entry(v)),
          { nil: undefined },
        ),
      }),
    ],
    [
      'description',
      localeText,
      fc.record({
        till: fc.option(
          localeText.map((v) => entry(v)),
          { nil: undefined },
        ),
        manual: fc.option(
          localeText.map((v) => entry(v)),
          { nil: undefined },
        ),
      }),
    ],
    [
      'allergens',
      allergenSet,
      fc.record({
        till: fc.option(
          allergenSet.map((v) => entry(v)),
          { nil: undefined },
        ),
      }),
    ],
    [
      'portion',
      measurement,
      fc.record({
        till: fc.option(
          measurement.map((v) => entry(v)),
          { nil: undefined },
        ),
      }),
    ],
  ]

  for (const [key, edited, layers] of cases) {
    for (const linked of [true, false]) {
      it(`${key}, ${linked ? 'linked' : 'hand-made'}`, () => {
        fc.assert(
          fc.property(edited, layers, (value, view) => {
            // A hand-made item has no till value.
            const effective: LayerView = linked ? view : {}
            const plan = planFieldSave(context(key, { linked, layers: effective }), value)
            if (!plan.ok) return
            for (const write of plan.writes) {
              const candidate = asWrite(key, write)
              if (candidate === null) continue
              const verdict = validateWrite(VENUE_MENU_TEMPLATE, 'item', candidate, {
                linkedToTill: linked,
              })
              expect(verdict, JSON.stringify(write)).toEqual({ ok: true })
              // Only a linked item has an override. Over a value till holds, or, once till holds
              // none, only what was already in the stored override, with its stored reference.
              if (write.layer === 'override') {
                expect(linked).toBe(true)
                if (effective.till === undefined && write.kind === 'set') {
                  const stored = effective.override
                  expect(stored).toBeDefined()
                  expect(stored?.value).toMatchObject(write.value as Record<string, unknown>)
                  expect(write.basis).toEqual(stored?.basis)
                }
              }
            }
          }),
          { numRuns: 200 },
        )
      })
    }
  }

  it('keeps the other language of an override after till lost its name', () => {
    const override = entry({ bg_BG: 'Биттер', tr_TR: 'Acı' }, {})
    const plan = planFieldSave(context('name', { layers: { override } }), { bg_BG: 'Биттер' })
    expect(writesOf(plan)).toEqual([
      {
        kind: 'set',
        layer: 'override',
        value: { bg_BG: 'Биттер' },
        basis: {},
        basisLocales: [],
      },
    ])
  })

  it('a manual price is written only for an item with no till link', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100000 }), fc.boolean(), (minor, linked) => {
        const plan = planFieldSave(context('price', { linked }), eur(minor))
        expect(plan.ok).toBe(!linked)
        if (plan.ok) {
          const candidate = asWrite('price', plan.writes[0] as PlannedWrite) as FieldWrite
          expect(
            validateWrite(VENUE_MENU_TEMPLATE, 'item', candidate, { linkedToTill: linked }),
          ).toEqual({ ok: true })
        }
      }),
    )
  })
})
