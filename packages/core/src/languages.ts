// One central source of a venue's menu languages (D218, D77; adjustments L1). Every workflow that
// needs to know which languages a venue's menu has asks `venueLanguages`; nothing reads
// `venues.enabled_locales` on its own (scripts/enabled-locales.test.ts keeps it so). It answers
// with two lists, and every caller says which one it means:
//
// - `listed`: every language of the menu. Where people write texts: the Studio, the item panel,
//   tags, "Fill in from a file". A translation can be finished before guests see it.
// - `shown`: the languages guests see. The publisher, the guest page, every reminder of a missing
//   text, except the list in the venue's settings, which counts every listed language (#1374).
//
// The main language is a menu setting: it moves nothing outside the menu. What everything else
// follows, the country a typed phone number is read in and the language Restro writes to staff in,
// is the venue's home language (`homeLanguage`): the one it was created with.
//
// The facts are stored in four places of the venue's row:
// - `default_locale`, the main language, and `enabled_locales`, the languages people chose (at
//   creation, by hand in the settings) and the main one, which the database keeps in that list;
// - `settings.languages_report`: which languages the POS offers and how many guest-facing texts
//   it fills in each, written by the connector after every complete full read;
// - `settings.menu_languages`: the switch of every listed language and the languages the POS has
//   filled. The switch of a language from the POS is decided once, by the coverage rule (D77),
//   when the POS first fills it; after that only a person changes it (D218). A venue from before
//   the choice was stored has none: the rule in force until then answers for it, and the first
//   write of any kind stores that answer before it changes anything;
// - `settings.home_language`: the main language the venue was created with, stored by the first
//   change of the main one and never written again. A venue that never changed it has none.
//
// The language of a POS's untagged text is not decided here: it is the connector instance's
// setting (D82).
//
// Pure: no I/O. `apply/languages.ts` reads and writes the row.

import { z } from 'zod'

import { isLocale, LOCALES, type Locale, LocaleSchema } from './locales'

/** From this share of filled guest-facing texts on, a language from the POS starts switched on (D77). */
export const LANGUAGE_COVERAGE_THRESHOLD = 0.2

/** The key of the connector's report in `venues.settings`. */
export const LANGUAGE_REPORT_KEY = 'languages_report'

/** The key of the venue's own choice in `venues.settings` (D218). */
export const MENU_LANGUAGES_KEY = 'menu_languages'

/** The key of the language the venue was created with, in `venues.settings` (D218). */
export const HOME_LANGUAGE_KEY = 'home_language'

/**
 * What a connector reports after a complete full read (D77): the languages the till offers, as
 * our locale keys, and how many guest-facing texts (names and descriptions of sections, items
 * and options) the till fills in each, out of how many there are. Stored snake_case.
 */
export const LanguageReportSchema = z.strictObject({
  /** When the till was read, ISO 8601 with an offset. */
  reported_at: z.iso.datetime({ offset: true }),
  offered: z.array(LocaleSchema).max(LOCALES.length),
  filled: z.partialRecord(LocaleSchema, z.int().nonnegative()),
  total: z.int().nonnegative(),
})

export type LanguageReport = z.output<typeof LanguageReportSchema>

/** The venue's choice as it is stored (D218). Snake_case, like every setting. */
export const MenuLanguagesSchema = z.strictObject({
  /** Whether guests see each listed language; the main one is always true. */
  shown: z.partialRecord(LocaleSchema, z.boolean()),
  /** Every language the POS has filled a text in: from the POS for good, so never removed. */
  from_till: z.array(LocaleSchema).max(LOCALES.length),
  /**
   * What making `of` the main language replaced, for its Undo: the main language until then and
   * the switch `of` had. Kept here and not sent by the screen, so that an Undo can only return to
   * a state the venue really had.
   */
  main_before: z
    .strictObject({ of: LocaleSchema, main: LocaleSchema, shown: z.boolean() })
    .optional(),
})

export type MenuLanguages = z.output<typeof MenuLanguagesSchema>

/** What `venueLanguages` reads of a venue: the columns and the settings that hold the rest. */
export interface VenueLanguageFacts {
  readonly defaultLocale: string
  readonly enabledLocales: readonly string[]
  /** `venues.settings`; only the three keys above are read from it. */
  readonly settings?: Readonly<Record<string, unknown>> | null | undefined
}

/** A venue's menu languages, decided once for every workflow. */
export interface VenueLanguages {
  /** The main language (D77): the menu opens in it. Always listed, always shown. */
  readonly main: Locale
  /** Every language of the menu: the main one first, then the rest in `LOCALES` order. */
  readonly listed: readonly Locale[]
  /** The listed languages guests see, in the same order. */
  readonly shown: readonly Locale[]
  /** The listed languages the POS fills or has filled; the others were added by hand. */
  readonly fromTill: readonly Locale[]
  /**
   * The share of guest-facing texts the till fills per offered language, 0 to 1; null without a
   * report (a hand-made venue, or a till venue before its first complete read).
   */
  readonly coverage: Readonly<Partial<Record<Locale, number>>> | null
  readonly report: LanguageReport | null
}

/** The given locales, each once, in `LOCALES` order. */
function inLocaleOrder(locales: Iterable<Locale>): Locale[] {
  const wanted = new Set(locales)
  return LOCALES.filter((locale) => wanted.has(locale))
}

function settingOf<T>(settings: unknown, key: string, schema: z.ZodType<T>): T | null {
  if (typeof settings !== 'object' || settings === null) return null
  const parsed = schema.safeParse((settings as Readonly<Record<string, unknown>>)[key])
  return parsed.success ? parsed.data : null
}

/** The connector's report held in a venue's settings, or null when there is none or it is unreadable. */
export function languageReportOf(settings: unknown): LanguageReport | null {
  return settingOf(settings, LANGUAGE_REPORT_KEY, LanguageReportSchema)
}

/** The stored home language, or null when the main one never changed or the value is unreadable. */
function storedHomeOf(settings: unknown): Locale | null {
  return settingOf(settings, HOME_LANGUAGE_KEY, LocaleSchema)
}

/**
 * The language of everything that is not the menu: the country a typed phone number is read in,
 * and what Restro writes to staff (alerts, reminders, the night report, a note at the POS). The
 * language the venue was created with, whatever became the menu's main one since (D218).
 */
export function homeLanguage(
  venue: Pick<VenueLanguageFacts, 'defaultLocale' | 'settings'>,
): string {
  return storedHomeOf(venue.settings) ?? venue.defaultLocale
}

/** The share of all texts that are filled in a language, 0 to 1. */
function shareOf(report: LanguageReport, locale: Locale): number {
  return report.total === 0 ? 0 : Math.min(1, (report.filled[locale] ?? 0) / report.total)
}

/** The share of texts filled per offered language (0 to 1), in `LOCALES` order. */
export function coverageOf(report: LanguageReport): Partial<Record<Locale, number>> {
  const coverage: Partial<Record<Locale, number>> = {}
  for (const locale of inLocaleOrder(report.offered)) coverage[locale] = shareOf(report, locale)
  return coverage
}

/** The languages the POS fills at least one text in, by a report. */
function filledIn(report: LanguageReport | null): Locale[] {
  return report === null ? [] : LOCALES.filter((locale) => (report.filled[locale] ?? 0) > 0)
}

/** The venue's menu languages (see the header). */
export function venueLanguages(venue: VenueLanguageFacts): VenueLanguages {
  const chosen = inLocaleOrder(venue.enabledLocales.filter(isLocale))
  const main: Locale = isLocale(venue.defaultLocale) ? venue.defaultLocale : (chosen[0] ?? 'bg_BG')
  const report = languageReportOf(venue.settings)
  const coverage = report === null ? null : coverageOf(report)
  const choice = settingOf(venue.settings, MENU_LANGUAGES_KEY, MenuLanguagesSchema)

  const fromTill = inLocaleOrder([...(choice?.from_till ?? []), ...filledIn(report)])
  const listed = [
    main,
    ...inLocaleOrder([...chosen, ...fromTill]).filter((locale) => locale !== main),
  ]
  // The rule before the choice was stored: switched on by a person, or offered and well filled.
  const countedBefore = (locale: Locale) =>
    chosen.includes(locale) || (coverage?.[locale] ?? 0) >= LANGUAGE_COVERAGE_THRESHOLD
  const shown = listed.filter(
    (locale) => locale === main || (choice?.shown[locale] ?? countedBefore(locale)),
  )
  return { main, listed, shown, fromTill, coverage, report }
}

/** The venue's choice with nothing left to a rule: what every write starts from. */
function choiceOf(venue: VenueLanguageFacts): MenuLanguages {
  const { listed, shown, fromTill } = venueLanguages(venue)
  const before = settingOf(venue.settings, MENU_LANGUAGES_KEY, MenuLanguagesSchema)?.main_before
  return {
    shown: Object.fromEntries(listed.map((locale) => [locale, shown.includes(locale)])),
    from_till: [...fromTill],
    ...(before === undefined ? {} : { main_before: before }),
  }
}

/**
 * The settings to store when a connector reports a complete read: its report, and the choice in
 * which every language the POS now fills for the first time has its switch decided (D77, D218).
 * No other switch moves, whatever the read filled.
 */
export function languagesAfterReport(
  venue: VenueLanguageFacts,
  report: LanguageReport,
): Readonly<Record<string, unknown>> {
  const choice = choiceOf(venue)
  const filled = filledIn(report)
  const shown = { ...choice.shown }
  for (const locale of filled) {
    shown[locale] ??= shareOf(report, locale) >= LANGUAGE_COVERAGE_THRESHOLD
  }
  return {
    [LANGUAGE_REPORT_KEY]: report,
    [MENU_LANGUAGES_KEY]: {
      ...choice,
      shown,
      from_till: inLocaleOrder([...choice.from_till, ...filled]),
    } satisfies MenuLanguages,
  }
}

/** One change a person makes to the venue's languages (D218). */
export const LanguageChangeSchema = z.discriminatedUnion('kind', [
  /** Lists a language, off for guests unless `shown` says otherwise (the Undo of a removal does). */
  z.strictObject({
    kind: z.literal('add'),
    language: LocaleSchema,
    shown: z.boolean().optional(),
  }),
  /** Takes a language off the list. `shown`: only while its switch still stands so (an Undo). */
  z.strictObject({
    kind: z.literal('remove'),
    language: LocaleSchema,
    shown: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('show'), language: LocaleSchema, shown: z.boolean() }),
  z.strictObject({ kind: z.literal('main'), language: LocaleSchema }),
  /** Takes back that `language` became the main one. */
  z.strictObject({ kind: z.literal('undo_main'), language: LocaleSchema }),
])

export type LanguageChange = z.output<typeof LanguageChangeSchema>

/** Why a change is refused by the list itself (missing names are the writer's to count). */
export type LanguageRefusal =
  /** The language is not in the venue's list. */
  | 'not_listed'
  /** The main language can be neither removed nor switched off. */
  | 'is_main'
  /** A language from the POS is switched off, never removed. */
  | 'from_till'
  /** An Undo whose change no longer stands: somebody changed the same language, or the main one, since. */
  | 'undo_gone'

/** The columns a change leaves behind, and the settings it replaces: the rest stay as they are. */
export interface LanguageState {
  readonly defaultLocale: Locale
  readonly enabledLocales: Locale[]
  readonly settings: Readonly<Record<string, unknown>>
}

export type LanguageStep =
  | { readonly ok: false; readonly refused: LanguageRefusal }
  /** `next` is null when the venue is already so; `undo` is the change that takes this one back. */
  | { readonly ok: true; readonly next: LanguageState | null; readonly undo: LanguageChange | null }

const refused = (reason: LanguageRefusal): LanguageStep => ({ ok: false, refused: reason })
const ALREADY_SO: LanguageStep = { ok: true, next: null, undo: null }

/** What a change makes of the venue's languages, or why it is refused. */
export function changedLanguages(venue: VenueLanguageFacts, change: LanguageChange): LanguageStep {
  const { main, listed, shown, fromTill } = venueLanguages(venue)
  const { language } = change
  const choice = choiceOf(venue)
  const chosen = inLocaleOrder([main, ...venue.enabledLocales.filter(isLocale)])
  const isListed = listed.includes(language)
  const isShown = shown.includes(language)
  const next = (
    over: {
      readonly defaultLocale?: Locale
      readonly enabledLocales?: Locale[]
      readonly choice: MenuLanguages
      readonly home?: Locale
    },
    undo: LanguageChange | null,
  ): LanguageStep => ({
    ok: true,
    next: {
      defaultLocale: over.defaultLocale ?? main,
      enabledLocales: over.enabledLocales ?? chosen,
      settings: {
        [MENU_LANGUAGES_KEY]: over.choice,
        ...(over.home === undefined ? {} : { [HOME_LANGUAGE_KEY]: over.home }),
      },
    },
    undo,
  })
  const switched = (locale: Locale, on: boolean) => ({ ...choice.shown, [locale]: on })

  switch (change.kind) {
    case 'add': {
      const shows = change.shown ?? isShown
      if (isListed) return shows === isShown ? ALREADY_SO : refused('undo_gone')
      return next(
        {
          enabledLocales: inLocaleOrder([...chosen, language]),
          choice: { ...choice, shown: switched(language, shows) },
        },
        { kind: 'remove', language, shown: shows },
      )
    }
    case 'remove': {
      if (!isListed) return ALREADY_SO
      if (language === main) return refused('is_main')
      if (fromTill.includes(language)) return refused('from_till')
      if (change.shown !== undefined && change.shown !== isShown) return refused('undo_gone')
      const { [language]: _, ...others } = choice.shown
      return next(
        {
          enabledLocales: chosen.filter((locale) => locale !== language),
          choice: { ...choice, shown: others },
        },
        { kind: 'add', language, shown: isShown },
      )
    }
    case 'show':
      if (!isListed) return refused('not_listed')
      if (isShown === change.shown) return ALREADY_SO
      if (language === main) return refused('is_main')
      return next(
        { choice: { ...choice, shown: switched(language, change.shown) } },
        { kind: 'show', language, shown: isShown },
      )
    case 'main':
      if (!isListed) return refused('not_listed')
      if (language === main) return ALREADY_SO
      return next(
        {
          defaultLocale: language,
          // The database keeps the main language in the venue's own list.
          enabledLocales: inLocaleOrder([...chosen, language]),
          choice: {
            ...choice,
            shown: switched(language, true),
            main_before: { of: language, main, shown: isShown },
          },
          // The first change keeps the language the venue was created with; no later one moves it.
          ...(storedHomeOf(venue.settings) === null ? { home: main } : {}),
        },
        { kind: 'undo_main', language },
      )
    case 'undo_main': {
      const { main_before: before, ...rest } = choice
      if (before === undefined || before.of !== language || main !== language) {
        return refused('undo_gone')
      }
      if (!listed.includes(before.main)) return refused('undo_gone')
      return next(
        {
          defaultLocale: before.main,
          enabledLocales: inLocaleOrder([...chosen, before.main]),
          choice: { ...rest, shown: { ...switched(language, before.shown), [before.main]: true } },
        },
        null,
      )
    }
  }
}
