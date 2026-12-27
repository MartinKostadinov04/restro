import { describe, expect, it } from 'vitest'
import { makeTestView } from './test-view'
import {
  coveredByFinish,
  type FinishGap,
  finishGaps,
  finishKinds,
  isKind,
  untitledIn,
} from './to-finish'
import type { ComposerIssue, ComposerItem, ComposerSection, ComposerView } from './view-model'

const { view, ids } = makeTestView()
const list = [ids.negroni, ids.spritz, ids.daiquiri]
const patched = (patch: Partial<Record<string, Partial<ComposerItem>>>): ComposerView => ({
  ...view,
  items: Object.fromEntries(
    Object.entries(view.items).map(([id, item]) => [
      id,
      { ...item, issues: [], reviewFields: [], nameFromTill: false, ...patch[id] },
    ]),
  ),
})
const allergens: ComposerIssue = { code: 'V4', severity: 'block_node', fieldKey: 'allergens' }
const missing = (locale: 'en_US' | 'de_DE'): ComposerIssue => ({
  code: 'V7',
  severity: 'warning',
  fieldKey: 'name',
  locale,
})
const found = (now: ComposerView) =>
  finishKinds(now, list, ['en_US', 'de_DE']).map(({ kind, ids: of }) => [kind, of])

describe('finishKinds', () => {
  it('lists only the kinds that occur, in the order of the line', () => {
    expect(found(patched({}))).toEqual([])
    const now = patched({
      [ids.negroni]: { nameFromTill: true, issues: [missing('de_DE'), allergens] },
      [ids.spritz]: { reviewFields: ['name'], issues: [missing('en_US'), missing('de_DE')] },
    })
    expect(found(now)).toEqual([
      ['changed', [ids.spritz]],
      ['allergens', [ids.negroni]],
      ['translation:en_US', [ids.spritz]],
      // Not Negroni: guests read the POS's own name for it, and the last line has it (#1374).
      ['translation:de_DE', [ids.spritz]],
      ['ownname', [ids.negroni]],
    ])
  })

  it('counts no item the POS no longer lists', () => {
    const now = patched({
      [ids.negroni]: {
        issues: [allergens, { code: 'link_missing', severity: 'warning' }],
        reviewFields: ['name'],
      },
    })
    expect(found(now)).toEqual([])
    expect(isKind(now, ids.negroni, 'allergens')).toBe(false)
  })
})

describe('finishGaps, the item panel’s lines (#1371)', () => {
  const gapsOf = (now: ComposerView, id: (typeof list)[number]) =>
    finishGaps(now, id, ['en_US', 'de_DE']).map(({ kind, field }) => `${kind} ${field}`)
  const everything = patched({
    [ids.negroni]: {
      nameFromTill: true,
      reviewFields: ['portion', 'description', 'name'],
      issues: [
        { ...missing('de_DE'), fieldKey: 'description' },
        missing('de_DE'),
        missing('en_US'),
        allergens,
      ],
    },
    [ids.spritz]: { reviewFields: ['description'] },
  })

  it('has a line for each field of each kind, the name before the description', () => {
    expect(gapsOf(everything, ids.negroni)).toEqual([
      'changed name',
      'changed description',
      'changed portion',
      'allergens allergens',
      // Guests read the POS's own name, so no name is missing: the "ownname" line has it (#1374).
      'translation:de_DE description',
      'ownname name',
    ])
    expect(gapsOf(everything, ids.spritz)).toEqual(['changed description'])
    expect(gapsOf(everything, ids.daiquiri)).toEqual([])
  })

  it('holds exactly the kinds Structure counts the item under', () => {
    for (const id of list) {
      expect(
        new Set(finishGaps(everything, id, ['en_US', 'de_DE']).map((gap) => gap.kind)),
      ).toEqual(new Set(finishKinds(everything, [id], ['en_US', 'de_DE']).map(({ kind }) => kind)))
    }
  })
})

describe('coveredByFinish (#1371)', () => {
  const gaps: FinishGap[] = [
    { kind: 'allergens', field: 'allergens' },
    { kind: 'changed', field: 'name' },
    { kind: 'translation:de_DE', field: 'name' },
  ]

  it('is true for a finding a line says, by its kind, field and language', () => {
    expect(coveredByFinish(allergens, gaps)).toBe(true)
    expect(coveredByFinish(missing('de_DE'), gaps)).toBe(true)
    expect(coveredByFinish({ code: 'stale_override', fieldKey: 'name' }, gaps)).toBe(true)
  })

  it('is false for another language, another field and a finding no line has', () => {
    expect(coveredByFinish(missing('en_US'), gaps)).toBe(false)
    expect(coveredByFinish({ ...missing('de_DE'), fieldKey: 'description' }, gaps)).toBe(false)
    expect(coveredByFinish({ code: 'stale_override', fieldKey: 'description' }, gaps)).toBe(false)
    expect(coveredByFinish({ code: 'translation_review', fieldKey: 'name' }, gaps)).toBe(false)
    expect(coveredByFinish({ code: 'V3', fieldKey: 'name' }, gaps)).toBe(false)
    expect(coveredByFinish(allergens, [])).toBe(false)
  })
})

describe('the rule the settings count with (#1374)', () => {
  it('counts no missing name for an item guests read under the POS own name (D75)', () => {
    const now = patched({
      [ids.negroni]: { nameFromTill: true, issues: [missing('en_US')] },
      [ids.spritz]: { issues: [missing('en_US')] },
    })
    expect(found(now)).toEqual([
      ['translation:en_US', [ids.spritz]],
      ['ownname', [ids.negroni]],
    ])
    // A description is still missing for it, and "Things to check" does not say the name again.
    const described = patched({
      [ids.negroni]: {
        nameFromTill: true,
        issues: [{ ...missing('en_US'), fieldKey: 'description' }, missing('en_US')],
      },
    })
    expect(isKind(described, ids.negroni, 'translation:en_US')).toBe(true)
    expect(finishGaps(described, ids.negroni, ['en_US']).map((gap) => gap.field)).toEqual([
      'description',
      'name',
    ])
    expect(coveredByFinish(missing('en_US'), finishGaps(now, ids.negroni, ['en_US']))).toBe(true)
  })

  it('counts the gaps of a language guests do not see only when asked for it', () => {
    const now = patched({ [ids.negroni]: { issues: [], hiddenGaps: [missing('de_DE')] } })
    expect(isKind(now, ids.negroni, 'translation:de_DE')).toBe(true)
    expect(finishKinds(now, list, ['en_US'])).toEqual([])
    expect(finishGaps(now, ids.negroni, ['en_US'])).toEqual([])
    expect(finishGaps(now, ids.negroni, ['de_DE'])).toEqual([
      { kind: 'translation:de_DE', field: 'name' },
    ])
  })

  it('says in which languages a section has no title, ours or the POS one', () => {
    const section = view.sections[ids.beer] as ComposerSection
    const named = { ...section, names: { own: { en_US: 'Beer' }, pos: { bg_BG: 'Бира' } } }
    expect(untitledIn(named, ['bg_BG', 'en_US', 'de_DE'])).toEqual(['de_DE'])
    expect(untitledIn(section, ['de_DE'])).toEqual([])
  })
})
