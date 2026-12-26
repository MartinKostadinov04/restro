// A venue's menu languages, read and written (D77, D218; adjustments L1, I3). ../languages.ts is
// pure and decides; this module reads the facts for it, records the connector's report after a
// complete full read, and makes the changes people make. Every write takes the venue row for
// itself first and decides on what it reads there, so two changes at the same moment never undo
// each other. Only this folder may import the write side of the database.
//
// A language becomes the main one only when every item and section guests see has a name in it.
// The settings show the number and the writer refuses by it: both count here, on the menus as they
// stand in the Studio, because that is what guests get when the change reaches them.

import { type DbPool, type ReadTx, type Venue, venues, withTenant } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { eq, sql } from 'drizzle-orm'

import { z } from 'zod'

import { idSchema, isId, type NodeId } from '../ids'
import {
  changedLanguages,
  type LanguageChange,
  LanguageChangeSchema,
  type LanguageRefusal,
  type LanguageReport,
  LanguageReportSchema,
  languagesAfterReport,
  MENU_LANGUAGES_KEY,
  type VenueLanguages,
  venueLanguages,
} from '../languages'
import type { Locale } from '../locales'
import { missingNames } from '../resolve/missing-names'
import { resolve } from '../resolve/resolve'
import type { ResolvedMenu } from '../resolve/types'
import { isoInTimeZone, snapshotEditions } from '../service-day'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { readMenuDocument } from './load-document'
import { resolveRoutesIn } from './menu-routes'
import { ProvisionError } from './provision'
import { lockLiveVenue, type VenueRefusal, venueRefusalText } from './venue-lock'

const LANGUAGE_COLUMNS = {
  defaultLocale: venues.defaultLocale,
  enabledLocales: venues.enabledLocales,
  settings: venues.settings,
}

/**
 * The venue's languages inside a transaction the caller owns (the publisher, the tag writers), or
 * null when the tenant has no such venue.
 */
export async function venueLanguagesIn(
  tx: ReadTx,
  venueId: string,
): Promise<VenueLanguages | null> {
  const [venue] = await tx.select(LANGUAGE_COLUMNS).from(venues).where(eq(venues.id, venueId))
  return venue === undefined ? null : venueLanguages(venue)
}

/** The venue's languages. Throws `ProvisionError` (`venue_missing`) when the tenant has no such venue. */
export async function readVenueLanguages(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<VenueLanguages> {
  if (!isId('tn', tenantId)) throw new ProvisionError('invalid_input', 'tenantId must be a tn_ id')
  if (!isId('vn', venueId)) throw new ProvisionError('invalid_input', 'venueId must be a vn_ id')
  const languages = await withTenant(pool, tenantId, (tx) => venueLanguagesIn(tx, venueId))
  if (languages === null) {
    throw new ProvisionError('venue_missing', venueRefusalText(venueId, 'venue_missing'))
  }
  return languages
}

/** What counting the missing names needs from the caller. */
export interface NameCountOptions {
  /**
   * The nodes whose POS name is the POS's own internal one (D75). Which these are is read from the
   * connector's records, so the connector's side says; none when the caller names nobody.
   */
  readonly tillOwnNames?: (tx: ReadTx) => Promise<readonly NodeId[]>
  /** The clock (tests); now by default. */
  readonly now?: Date
}

/** Counts the names missing per language on the menus guests see: the live one and the routed ones. */
async function nameCounter(
  tx: ReadTx,
  venue: Venue,
  { tillOwnNames, now = new Date() }: NameCountOptions,
): Promise<(locale: Locale) => number> {
  const routes = await resolveRoutesIn(tx, venue.id)
  const menuIds = new Set([venue.liveMenuId, ...routes.areas.values(), ...routes.tables.values()])
  const menus: ResolvedMenu[] = []
  for (const menuId of menuIds) {
    if (menuId === null) continue
    menus.push(
      resolve(VENUE_MENU_TEMPLATE, await readMenuDocument(tx, menuId), {
        venueScope: `venue:${venue.id as `vn_${string}`}`,
        edition: snapshotEditions(venue.id),
        locales: venueLanguages(venue).shown,
        now: isoInTimeZone(now, venue.timezone),
      }),
    )
  }
  const ownNames = new Set(await tillOwnNames?.(tx))
  return (locale) => missingNames(menus, locale, ownNames)
}

/** The venue's languages as the settings show them. */
export interface LanguageList {
  readonly languages: VenueLanguages
  /** Per listed language: the items and sections guests see that have no name in it. */
  readonly missing: Readonly<Partial<Record<Locale, number>>>
}

/** The languages with what each still misses. Throws `LanguagesError` for a venue that is not there. */
export async function readLanguageList(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  options: NameCountOptions = {},
): Promise<LanguageList> {
  if (!isId('tn', tenantId)) throw new LanguagesError('invalid_input', 'tenantId must be a tn_ id')
  if (!isId('vn', venueId)) throw new LanguagesError('invalid_input', 'venueId must be a vn_ id')
  return withTenant(pool, tenantId, async (tx) => {
    const [venue] = await tx.select().from(venues).where(eq(venues.id, venueId))
    if (venue === undefined) {
      throw new LanguagesError('venue_missing', venueRefusalText(venueId, 'venue_missing'))
    }
    const languages = venueLanguages(venue)
    const missingIn = await nameCounter(tx, venue, options)
    return {
      languages,
      missing: Object.fromEntries(languages.listed.map((locale) => [locale, missingIn(locale)])),
    }
  })
}

/**
 * Records what a connector found after a complete full read of the venue's till (D77, I3): the
 * languages the till offers and how many guest-facing texts it fills in each. The report replaces
 * the previous one. A language the till fills for the first time gets its switch here, once (D218);
 * every other switch and every language a person added stays. Returns the venue's languages as
 * they are now. Refuses a malformed report (`invalid_input`), a venue the tenant does not have
 * (`venue_missing`) and a deleted one (`venue_archived`).
 */
export async function recordLanguageReport(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  report: LanguageReport,
): Promise<VenueLanguages> {
  if (!isId('tn', tenantId)) throw new ProvisionError('invalid_input', 'tenantId must be a tn_ id')
  if (!isId('vn', venueId)) throw new ProvisionError('invalid_input', 'venueId must be a vn_ id')
  const parsed = LanguageReportSchema.safeParse(report)
  if (!parsed.success) {
    throw new ProvisionError(
      'invalid_input',
      `the language report is not valid: ${parsed.error.issues[0]?.message ?? 'unknown problem'}`,
    )
  }
  return withTenantWrite(pool, tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new ProvisionError(locked.refused, venueRefusalText(venueId, locked.refused))
    }
    // Decided on the row read under the lock, so a change a person makes at the same moment is
    // either in it already or waits for this one. Only the languages' own keys are replaced.
    const patch = JSON.stringify(languagesAfterReport(locked.venue, parsed.data))
    const [row] = await tx
      .update(venues)
      .set({ settings: sql`(${venues.settings} || ${patch}::jsonb)` })
      .where(eq(venues.id, venueId))
      .returning(LANGUAGE_COLUMNS)
    if (row === undefined) {
      throw new ProvisionError('venue_missing', venueRefusalText(venueId, 'venue_missing'))
    }
    return venueLanguages(row)
  })
}

/** Why `changeVenueLanguages` refused. Nothing was written. */
export type LanguagesErrorCode =
  | 'invalid_input'
  | VenueRefusal
  | LanguageRefusal
  /** The language cannot be the main one yet: `missing` items and sections have no name in it. */
  | 'names_missing'

/** Thrown by `changeVenueLanguages` and `readLanguageList`. */
export class LanguagesError extends Error {
  override name = 'LanguagesError'
  readonly code: LanguagesErrorCode
  /** With `names_missing`: how many. */
  readonly missing: number

  constructor(code: LanguagesErrorCode, message: string, missing = 0) {
    super(message)
    this.code = code
    this.missing = missing
  }
}

const ChangeInputSchema = z.strictObject({
  venueId: idSchema('vn'),
  change: LanguageChangeSchema,
})

/** What `changeVenueLanguages` needs. */
export type ChangeVenueLanguagesInput = z.input<typeof ChangeInputSchema>

/**
 * Records who changed the languages, inside the change's own transaction. The writer calls it only
 * when it changed something, and never catches what it throws: a record that cannot be written
 * rolls the change back. The caller's function, as `ChangeTrace` is, for the same reason.
 */
export type LanguageTrace = (
  tx: WriteTx,
  change: { readonly venue: Venue; readonly change: LanguageChange },
) => Promise<void>

/** What a change left. */
export interface ChangedVenueLanguages {
  readonly languages: VenueLanguages
  /** The change that takes this one back, or null when there is nothing to take back. */
  readonly undo: LanguageChange | null
  /** After a language was switched on: how many names guests read in another language. */
  readonly missing: number
}

/**
 * One change a person makes to the venue's menu languages (D218): list or remove one, let guests
 * see it or not, make it the main one, or take one of these back. A change that is already so
 * writes nothing. No text is touched, and guests see it with the next publish.
 */
export async function changeVenueLanguages(
  pool: DbPool,
  tenantId: string,
  input: ChangeVenueLanguagesInput,
  options: NameCountOptions & { readonly trace?: LanguageTrace } = {},
): Promise<ChangedVenueLanguages> {
  if (!isId('tn', tenantId)) throw new LanguagesError('invalid_input', 'tenantId must be a tn_ id')
  const parsed = ChangeInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new LanguagesError(
      'invalid_input',
      `the change is not valid: ${parsed.error.issues[0]?.message ?? 'unknown problem'}`,
    )
  }
  const { venueId, change } = parsed.data
  return withTenantWrite(pool, tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new LanguagesError(locked.refused, venueRefusalText(venueId, locked.refused))
    }
    const { venue } = locked
    const step = changedLanguages(venue, change)
    if (!step.ok) {
      throw new LanguagesError(step.refused, `${change.kind} ${change.language}: ${step.refused}`)
    }
    if (step.next === null) return { languages: venueLanguages(venue), undo: null, missing: 0 }
    // An Undo is not refused: it returns to a state the venue was already in.
    const counted = change.kind === 'main' || (change.kind === 'show' && change.shown)
    const missing = counted ? (await nameCounter(tx, venue, options))(change.language) : 0
    if (change.kind === 'main' && missing > 0) {
      throw new LanguagesError(
        'names_missing',
        `${missing} names are missing in ${change.language}`,
        missing,
      )
    }
    const { defaultLocale, enabledLocales, choice } = step.next
    const patch = JSON.stringify({ [MENU_LANGUAGES_KEY]: choice })
    const [row] = await tx
      .update(venues)
      .set({
        defaultLocale,
        enabledLocales,
        settings: sql`(${venues.settings} || ${patch}::jsonb)`,
      })
      .where(eq(venues.id, venueId))
      .returning(LANGUAGE_COLUMNS)
    if (row === undefined) {
      throw new LanguagesError('venue_missing', venueRefusalText(venueId, 'venue_missing'))
    }
    await options.trace?.(tx, { venue, change })
    return { languages: venueLanguages(row), undo: step.undo, missing }
  })
}
