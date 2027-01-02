// What the Hours and Ordering sections draw (#87, plan `2026-10-27-settings-hours-ordering-plan.md`):
// the venue's saved ordering settings (the defaults where none are saved) and, for the venue's spot,
// when it was last set: the Log's `settings.changed` entry that names it (nothing else keeps the
// time, and no table is added). Reads only; plain data safe for the browser.
import {
  type Can,
  hasPrivacyNotice,
  hoursConfigured,
  type LegalDetails,
  type OrderingSettings,
  proves,
  readGuestFeatures,
  readLegalDetails,
  readModules,
  readOrderingSettings,
} from '@restro/core'
import { serviceHoursWindow } from '@restro/core/service'
import { integrations, logEntries, type Venue, withTenant } from '@restro/db'
import { and, desc, eq, sql } from 'drizzle-orm'

import { tillVenueLinks } from '../../connectors/till-venues'
import { getPool } from '../db'
import { tillLabelOfKind } from '../till-label'

/** Everything the two sections draw. */
export interface OrderingView {
  readonly venueId: string
  readonly settings: OrderingSettings
  /** When the venue's service day ends, `HH:MM`. */
  readonly dayEndsAt: string
  /** The venue's time zone: the spot's date reads in it. */
  readonly timezone: string
  /** The venue's currency, for the cap. */
  readonly currency: string
  /** True when the person holds the permission to change them: otherwise the values are read-only. */
  readonly canChange: boolean
  /** True for a venue with a POS: only then is there a connection to check before opening. */
  readonly hasPos: boolean
  /** The name of the venue's POS (`{source}` in the hours text); '' for a venue without one. */
  readonly tillLabel: string
  /**
   * True while a night is open now: a change of hours then applies from now (plan §6). False for a
   * venue that has opened no weekday: it has no night to be in, though it is always in service.
   */
  readonly openNow: boolean
  /** When the spot was last set (ISO), or null. */
  readonly spotSetAt: string | null
  /** The signed-in person's email, for the password again. */
  readonly email: string
  /**
   * True when the venue has a privacy notice link on file: until then the location check doesn't
   * turn on (RR-O15).
   */
  readonly privacyNotice: boolean
  /** True while ordering from the phone is on (the Design tab's guest features). */
  readonly orderingOn: boolean
  /**
   * True while the venue's Ordering module is on (D155, #461). Off, Hours is Reservations' and
   * shows none of Ordering's parts (the pre-opening check, the wording about phones ordering).
   */
  readonly orderingModule: boolean
  /**
   * The venue's legal details with its privacy notice link (#198), or null until all four are
   * filled in: the section's form for them, the same one Settings › Paying draws (#288).
   */
  readonly legal: LegalDetails | null
  /** True when the person holds `account.legal`, the right that saves the details. */
  readonly canEditLegal: boolean
}

/** The time of the Log entry that last changed the spot, or null. */
async function spotSetAt(tenantId: string, venueId: string): Promise<Date | null> {
  const [row] = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({ at: logEntries.at })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.venueId, venueId),
          eq(logEntries.kind, 'settings.changed'),
          sql`${logEntries.details} ->> 'keys' ~ '(^|,)spot(,|$)'`,
        ),
      )
      .orderBy(desc(logEntries.at))
      .limit(1),
  )
  return row?.at ?? null
}

/** The admin's name of the POS serving the venue, or ''. */
async function tillLabelOfVenue(tenantId: string, venueId: string): Promise<string> {
  const [row] = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({ kind: integrations.kind })
      .from(tillVenueLinks)
      .innerJoin(integrations, eq(integrations.id, tillVenueLinks.integrationId))
      .where(eq(tillVenueLinks.venueId, venueId))
      .limit(1),
  )
  if (row === undefined) return ''
  return tillLabelOfKind(row.kind)
}

/** The sections' view of a venue for a person who does or doesn't hold the permission to change them. */
export async function loadOrderingView(input: {
  readonly tenantId: string
  readonly can: Can<'venue.see'>
  readonly venue: Venue
  readonly hasPos: boolean
  readonly canChange: boolean
  readonly canEditLegal: boolean
  readonly email: string
}): Promise<OrderingView> {
  const here = { tenantId: input.tenantId, venueId: input.venue.id }
  if (!proves(input.can, 'venue.see', here)) throw new Error('the proof is for another venue')
  const settings = readOrderingSettings(input.venue.settings)
  const tillLabel = input.hasPos ? await tillLabelOfVenue(input.tenantId, input.venue.id) : ''
  const at = settings.spot === null ? null : await spotSetAt(input.tenantId, input.venue.id)
  return {
    venueId: input.venue.id,
    settings,
    dayEndsAt: input.venue.serviceDayEndsAt.slice(0, 5),
    timezone: input.venue.timezone,
    currency: input.venue.currency,
    canChange: input.canChange,
    hasPos: input.hasPos,
    tillLabel,
    openNow:
      hoursConfigured(settings.serviceHours) &&
      serviceHoursWindow(settings, input.venue.timezone, input.venue.serviceDayEndsAt, new Date())
        .inService,
    spotSetAt: at === null ? null : at.toISOString(),
    email: input.email,
    privacyNotice: hasPrivacyNotice(input.venue.settings),
    orderingOn: readGuestFeatures(input.venue.settings).ordering,
    orderingModule: readModules(input.venue.settings).ordering,
    legal: readLegalDetails(input.venue.settings),
    canEditLegal: input.canEditLegal,
  }
}
