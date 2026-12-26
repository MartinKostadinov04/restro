import { describe, expect, it } from 'vitest'
import { makeTestView } from './test-view'
import { finishKinds, isKind } from './to-finish'
import type { ComposerIssue, ComposerItem, ComposerView } from './view-model'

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
      ['translation:de_DE', [ids.negroni, ids.spritz]],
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
