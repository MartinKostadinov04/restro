import { describe, expect, it } from 'vitest'

import {
  changedLanguages,
  HOME_LANGUAGE_KEY,
  homeLanguage,
  LANGUAGE_COVERAGE_THRESHOLD,
  LANGUAGE_REPORT_KEY,
  type LanguageChange,
  type LanguageReport,
  languageReportOf,
  languagesAfterReport,
  MENU_LANGUAGES_KEY,
  type VenueLanguageFacts,
  venueLanguages,
} from './languages'

const report = (over: Partial<LanguageReport> = {}): LanguageReport => ({
  reported_at: '2026-10-12T20:00:00.000Z',
  offered: ['bg_BG', 'en_US', 'de_DE', 'ru_RU'],
  filled: { bg_BG: 50, en_US: 30, de_DE: 12, ru_RU: 1 },
  total: 50,
  ...over,
})

/** A venue as the database holds it after a complete read reported `next`. */
function read(venue: VenueLanguageFacts, next: LanguageReport): VenueLanguageFacts {
  return { ...venue, settings: { ...venue.settings, ...languagesAfterReport(venue, next) } }
}

/** The venue after a change, and the change that takes it back. */
function change(
  venue: VenueLanguageFacts,
  asked: LanguageChange,
): { venue: VenueLanguageFacts; undo: LanguageChange | null } {
  const step = changedLanguages(venue, asked)
  if (!step.ok) throw new Error(`refused: ${step.refused}`)
  if (step.next === null) return { venue, undo: step.undo }
  const { settings, ...columns } = step.next
  return {
    venue: { ...columns, settings: { ...venue.settings, ...settings } },
    undo: step.undo,
  }
}

const refusal = (venue: VenueLanguageFacts, asked: LanguageChange) => {
  const step = changedLanguages(venue, asked)
  return step.ok ? null : step.refused
}

describe('venueLanguages', () => {
  it('a hand-made venue (no report): its own languages, listed and seen, the main one first', () => {
    const languages = venueLanguages({
      defaultLocale: 'en_US',
      enabledLocales: ['de_DE', 'en_US', 'bg_BG'],
    })
    expect(languages).toEqual({
      main: 'en_US',
      listed: ['en_US', 'bg_BG', 'de_DE'],
      shown: ['en_US', 'bg_BG', 'de_DE'],
      fromTill: [],
      coverage: null,
      report: null,
    })
  })

  it('ignores an unreadable report or choice and unknown locales, and falls back for a bad main language', () => {
    expect(languageReportOf({ [LANGUAGE_REPORT_KEY]: { offered: 'bg_BG' } })).toBeNull()
    expect(languageReportOf(null)).toBeNull()
    const languages = venueLanguages({
      defaultLocale: 'xx_XX',
      enabledLocales: ['en_US', 'xx_XX', 'en_US'],
      settings: {
        [LANGUAGE_REPORT_KEY]: { offered: ['bg_BG'] },
        [MENU_LANGUAGES_KEY]: { shown: { xx_XX: true } },
      },
    })
    expect(languages).toMatchObject({
      main: 'en_US',
      listed: ['en_US'],
      shown: ['en_US'],
      coverage: null,
    })
    expect(venueLanguages({ defaultLocale: '', enabledLocales: [] })).toMatchObject({
      listed: ['bg_BG'],
      shown: ['bg_BG'],
    })
  })
})

describe('a venue from before the choice was stored (D218)', () => {
  // The rule in force until then (D77): a language somebody switched on counts, and so does one
  // the POS offers and fills for 20% of the texts or more. Turkish was switched on by hand and
  // the POS fills none of it; Russian is thin (1 of 50).
  const venue: VenueLanguageFacts = {
    defaultLocale: 'bg_BG',
    enabledLocales: ['bg_BG', 'tr_TR'],
    settings: { [LANGUAGE_REPORT_KEY]: report() },
  }

  it('shows guests what it showed them, and lists the thin one switched off', () => {
    const languages = venueLanguages(venue)
    expect(languages.shown).toEqual(['bg_BG', 'en_US', 'de_DE', 'tr_TR'])
    expect(languages.listed).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU', 'tr_TR'])
    expect(languages.fromTill).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
    expect(languages.coverage).toEqual({ bg_BG: 1, en_US: 0.6, de_DE: 0.24, ru_RU: 0.02 })
    expect(LANGUAGE_COVERAGE_THRESHOLD).toBe(0.2)
  })

  it('shows the same after its next read, whatever that read fills', () => {
    const reads: LanguageReport[] = [
      report(),
      // German thins out, Russian fills up.
      report({ filled: { bg_BG: 50, en_US: 30, de_DE: 1, ru_RU: 50 } }),
      // The POS stops offering anything but Bulgarian.
      report({ offered: ['bg_BG'], filled: { bg_BG: 50 } }),
      report({ filled: {}, total: 0 }),
    ]
    for (const next of reads) {
      const after = venueLanguages(read(venue, next))
      expect(after.shown).toEqual(['bg_BG', 'en_US', 'de_DE', 'tr_TR'])
      expect(after.listed).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU', 'tr_TR'])
      expect(after.fromTill).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
      expect(after.report).toEqual(next)
    }
  })

  it('a language switched on by hand that the POS barely fills stays on', () => {
    const thin = { ...venue, enabledLocales: ['bg_BG', 'ru_RU'] }
    expect(venueLanguages(thin).shown).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
    expect(venueLanguages(read(thin, report())).shown).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
  })
})

describe('the first decision for a language from the POS (D218, D77)', () => {
  const venue: VenueLanguageFacts = {
    defaultLocale: 'bg_BG',
    enabledLocales: ['bg_BG'],
    settings: {},
  }

  it('20% filled is on, less is off, no text at all is not listed', () => {
    const languages = venueLanguages(
      read(
        venue,
        report({
          offered: ['bg_BG', 'en_US', 'de_DE', 'ru_RU'],
          filled: { bg_BG: 50, en_US: 10, de_DE: 9, ru_RU: 0 },
        }),
      ),
    )
    expect(languages.listed).toEqual(['bg_BG', 'en_US', 'de_DE'])
    expect(languages.shown).toEqual(['bg_BG', 'en_US'])
    expect(languages.fromTill).toEqual(['bg_BG', 'en_US', 'de_DE'])
  })

  it('a later read with more or less text changes no switch, and the same read twice changes nothing', () => {
    const once = read(venue, report())
    expect(venueLanguages(once).shown).toEqual(['bg_BG', 'en_US', 'de_DE'])
    expect(read(once, report())).toEqual(once)
    const later = read(once, report({ filled: { bg_BG: 50, en_US: 1, de_DE: 0, ru_RU: 50 } }))
    expect(venueLanguages(later).shown).toEqual(['bg_BG', 'en_US', 'de_DE'])
    expect(venueLanguages(later).listed).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
  })

  it('a later read changes no switch a person set', () => {
    let now = read(venue, report())
    now = change(now, { kind: 'show', language: 'en_US', shown: false }).venue
    now = change(now, { kind: 'show', language: 'ru_RU', shown: true }).venue
    now = read(now, report({ filled: { bg_BG: 50, en_US: 50, de_DE: 12, ru_RU: 0 } }))
    expect(venueLanguages(now).shown).toEqual(['bg_BG', 'de_DE', 'ru_RU'])
  })

  it('a language the POS starts to fill later is decided then', () => {
    const before = read(venue, report({ filled: { bg_BG: 50 } }))
    expect(venueLanguages(before).listed).toEqual(['bg_BG'])
    const after = read(before, report({ filled: { bg_BG: 50, en_US: 40, ru_RU: 2 } }))
    expect(venueLanguages(after).shown).toEqual(['bg_BG', 'en_US'])
    expect(venueLanguages(after).listed).toEqual(['bg_BG', 'en_US', 'ru_RU'])
  })

  it('a language added by hand that the POS then fills is from the POS and keeps its switch', () => {
    const added = change(venue, { kind: 'add', language: 'en_US' }).venue
    const off = read(added, report())
    expect(venueLanguages(off).fromTill).toContain('en_US')
    expect(venueLanguages(off).shown).toEqual(['bg_BG', 'de_DE'])
    expect(refusal(off, { kind: 'remove', language: 'en_US' })).toBe('from_till')

    const on = change(added, { kind: 'show', language: 'en_US', shown: true }).venue
    expect(venueLanguages(read(on, report({ filled: { bg_BG: 50, en_US: 1 } }))).shown).toEqual([
      'bg_BG',
      'en_US',
    ])
  })
})

const byHand: VenueLanguageFacts = {
  defaultLocale: 'bg_BG',
  enabledLocales: ['bg_BG', 'en_US'],
  settings: { theme: { brand: '#336699' } },
}
const fromPos: VenueLanguageFacts = read(
  { defaultLocale: 'bg_BG', enabledLocales: ['bg_BG'], settings: {} },
  report(),
)

describe.each([
  ['a venue made by hand', byHand],
  ['a POS venue', fromPos],
])('changing the languages of %s (D218)', (_name, venue) => {
  const before = venueLanguages(venue)

  it('adds a language, listed and switched off, and Undo takes it away', () => {
    const { venue: after, undo } = change(venue, { kind: 'add', language: 'it_IT' })
    const languages = venueLanguages(after)
    expect(languages.listed).toContain('it_IT')
    expect(languages.shown).toEqual(before.shown)
    expect(languages.fromTill).toEqual(before.fromTill)
    expect(venueLanguages(change(after, undo!).venue)).toEqual(before)
  })

  it('refuses the Undo of an added language once somebody switched it on', () => {
    const added = change(venue, { kind: 'add', language: 'it_IT' })
    const on = change(added.venue, { kind: 'show', language: 'it_IT', shown: true }).venue
    expect(refusal(on, added.undo!)).toBe('undo_gone')
    // Taking it off the list is still a person's to do.
    expect(refusal(on, { kind: 'remove', language: 'it_IT' })).toBeNull()
  })

  it('refuses the Undo of a removal once somebody added the language with the switch elsewhere', () => {
    const added = change(venue, { kind: 'add', language: 'it_IT' }).venue
    const on = change(added, { kind: 'show', language: 'it_IT', shown: true }).venue
    const removed = change(on, { kind: 'remove', language: 'it_IT' })
    const again = change(removed.venue, { kind: 'add', language: 'it_IT' }).venue
    expect(refusal(again, removed.undo!)).toBe('undo_gone')
  })

  it('switches a language on and off, and Undo puts the switch back', () => {
    const added = change(venue, { kind: 'add', language: 'it_IT' }).venue
    const on = change(added, { kind: 'show', language: 'it_IT', shown: true })
    expect(venueLanguages(on.venue).shown).toEqual([...before.shown, 'it_IT'])
    expect(venueLanguages(change(on.venue, on.undo!).venue)).toEqual(venueLanguages(added))

    const off = change(venue, { kind: 'show', language: 'en_US', shown: false })
    expect(venueLanguages(off.venue).listed).toEqual(before.listed)
    expect(venueLanguages(off.venue).shown).not.toContain('en_US')
    expect(venueLanguages(change(off.venue, off.undo!).venue)).toEqual(before)
  })

  it('removes a language added by hand; Undo brings it back with its switch', () => {
    const added = change(venue, { kind: 'add', language: 'it_IT' }).venue
    const on = change(added, { kind: 'show', language: 'it_IT', shown: true }).venue
    const removed = change(on, { kind: 'remove', language: 'it_IT' })
    expect(venueLanguages(removed.venue)).toEqual(before)
    expect(venueLanguages(change(removed.venue, removed.undo!).venue)).toEqual(venueLanguages(on))
    // Added again by a person it starts off, as any added language does.
    const again = change(removed.venue, { kind: 'add', language: 'it_IT' }).venue
    expect(venueLanguages(again).shown).toEqual(before.shown)
  })

  it('makes a listed language the main one, switched on, and Undo returns the earlier state', () => {
    const off = change(venue, { kind: 'show', language: 'en_US', shown: false }).venue
    const made = change(off, { kind: 'main', language: 'en_US' })
    const languages = venueLanguages(made.venue)
    expect(languages.main).toBe('en_US')
    expect(languages.listed[0]).toBe('en_US')
    expect(languages.shown).toEqual(expect.arrayContaining(['en_US', 'bg_BG']))
    expect([...languages.listed].sort()).toEqual([...before.listed].sort())
    // The database keeps the main language in the venue's own list.
    expect(made.venue.enabledLocales).toContain('en_US')
    expect(venueLanguages(change(made.venue, made.undo!).venue)).toEqual(venueLanguages(off))
  })

  it('refuses what would leave no main language, or one that is off', () => {
    expect(refusal(venue, { kind: 'show', language: 'bg_BG', shown: false })).toBe('is_main')
    expect(refusal(venue, { kind: 'remove', language: 'bg_BG' })).toBe('is_main')
  })

  it('refuses a language that is not in the list', () => {
    expect(refusal(venue, { kind: 'show', language: 'tr_TR', shown: true })).toBe('not_listed')
    expect(refusal(venue, { kind: 'main', language: 'tr_TR' })).toBe('not_listed')
  })

  it('a change that is already so changes nothing and has no Undo', () => {
    const asked: LanguageChange[] = [
      { kind: 'add', language: 'en_US' },
      { kind: 'show', language: 'en_US', shown: true },
      { kind: 'show', language: 'bg_BG', shown: true },
      { kind: 'main', language: 'bg_BG' },
      { kind: 'remove', language: 'tr_TR' },
    ]
    for (const one of asked) {
      expect(changedLanguages(venue, one)).toEqual({ ok: true, next: null, undo: null })
    }
  })
})

describe('Undo of a new main language', () => {
  const made = change(byHand, { kind: 'main', language: 'en_US' })

  it('is refused once another main language was chosen, or the earlier one was removed', () => {
    const third = change(change(made.venue, { kind: 'add', language: 'de_DE' }).venue, {
      kind: 'main',
      language: 'de_DE',
    }).venue
    expect(refusal(third, made.undo!)).toBe('undo_gone')
    const without = change(made.venue, { kind: 'remove', language: 'bg_BG' }).venue
    expect(refusal(without, made.undo!)).toBe('undo_gone')
  })

  it('works once', () => {
    const back = change(made.venue, made.undo!).venue
    expect(refusal(back, made.undo!)).toBe('undo_gone')
  })
})

describe('the home language: what everything outside the menu follows', () => {
  it('is the main language of a venue that never changed it, whatever else it changed', () => {
    expect(homeLanguage({ defaultLocale: 'en_US' })).toBe('en_US')
    const without = change(byHand, { kind: 'remove', language: 'en_US' }).venue
    expect(homeLanguage(change(without, { kind: 'add', language: 'de_DE' }).venue)).toBe('bg_BG')
    expect(without.settings).not.toHaveProperty(HOME_LANGUAGE_KEY)
  })

  it('stays the language the venue was created with, however often the main one changes', () => {
    const english = change(byHand, { kind: 'main', language: 'en_US' })
    expect(homeLanguage(english.venue)).toBe('bg_BG')
    const german = change(change(english.venue, { kind: 'add', language: 'de_DE' }).venue, {
      kind: 'main',
      language: 'de_DE',
    })
    expect(venueLanguages(german.venue).main).toBe('de_DE')
    expect(homeLanguage(german.venue)).toBe('bg_BG')
    // The Undo of either change leaves it where it is.
    expect(homeLanguage(change(german.venue, german.undo!).venue)).toBe('bg_BG')
    expect(homeLanguage(change(english.venue, english.undo!).venue)).toBe('bg_BG')
  })

  it('a stored value that is no language reads as none, and the next change stores a good one', () => {
    for (const value of ['', 'xx_XX', 7, null, { of: 'bg_BG' }]) {
      const broken = { ...byHand, settings: { ...byHand.settings, [HOME_LANGUAGE_KEY]: value } }
      expect(homeLanguage(broken)).toBe('bg_BG')
      expect(homeLanguage(change(broken, { kind: 'main', language: 'en_US' }).venue)).toBe('bg_BG')
    }
  })
})

describe('what the POS fills', () => {
  it('cannot be removed, not even after a read that fills none of it', () => {
    expect(refusal(fromPos, { kind: 'remove', language: 'ru_RU' })).toBe('from_till')
    const empty = read(fromPos, report({ offered: ['bg_BG'], filled: { bg_BG: 50 } }))
    expect(refusal(empty, { kind: 'remove', language: 'ru_RU' })).toBe('from_till')
    expect(venueLanguages(empty).listed).toEqual(venueLanguages(fromPos).listed)
  })
})
