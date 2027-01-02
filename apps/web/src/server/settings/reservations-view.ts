// What Settings › Reservations draws (#325, #397): the venue's reservation rules, one-off closed dates
// and its floor plan as the editor changes it (plans, spots with their numbers, spot kinds, the
// Tables a spot may name) and the online booking switch with its page's address (#577) and embed code (#581), as plain
// data safe for the browser. Reads only; the writes are the server
// actions in `reservations-actions.ts`, which the service write path checks again. Part 2's values
// are not read here: no screen shows them (spec #321, decision 9).
import {
  type Can,
  guestBookingPath,
  hoursConfigured,
  readModules,
  readOrderingSettings,
  serviceDate,
  type VenuePathQuery,
} from '@restro/core'
import { organizationAddress } from '@restro/core/apply'
import {
  type PlanEditorRead,
  type ReservationSettingsView,
  readPlanEditor,
  readReservationSettings,
} from '@restro/core/service'
import type { Venue } from '@restro/db'

import {
  hoursQueryOf,
  hoursScreenOf,
  type SettingsVenueScreen,
} from '@/components/admin/workspace-tab-defs'

import { getPool } from '../db'
import { defaultQrBaseUrl } from '../env'
import { type PrepaymentTerms, prepaymentTermsOf } from '../prepayment-terms'

/** The parts of the section, each changed with its own permission. */
export interface ReservationSettingsMay {
  readonly rules: boolean
  readonly closed: boolean
  readonly online: boolean
  readonly prepay: boolean
  readonly plan: boolean
}

/** Everything the section draws. */
export interface ReservationsView {
  readonly venueId: string
  readonly settings: ReservationSettingsView
  /**
   * The venue's booking page (#577): `<guest pages' origin>/book/<organisation>/<venue>`, the
   * address a web designer links or frames (#581); null when the organisation has no address yet,
   * or when no absolute origin is configured (a bare path framed on the club's own site would load
   * that site's own `/book/…`, a page it does not have).
   */
  readonly bookingAddress: string | null
  /** The floor plan as the editor draws it (#397). */
  readonly plan: PlanEditorRead
  /**
   * A booking's prepayment (#582): whether the platform lets the switch show at all, whether
   * Paying is set up, the currency and the provider's smallest amount.
   */
  readonly prepayment: PrepaymentTerms
  /**
   * The Settings screen that shows the venue's Hours (D155, #461: Ordering's while Ordering is on,
   * this one's otherwise), or null with neither module on.
   */
  readonly hoursScreen: SettingsVenueScreen | null
  /** The query that opens Hours there: `?section=hours` while Ordering's Settings opens on Ordering (#1137). */
  readonly hoursQuery: VenuePathQuery
  /** Which parts the person may change, each by its own permission (D212). */
  readonly may: ReservationSettingsMay
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/** The origin of an http(s) address, or null when there is none or it is not one. */
function originOf(base: string | null): string | null {
  if (base === null) return null
  try {
    const url = new URL(base)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

/**
 * The booking page's full address, or null when the names cannot make one or no absolute origin is
 * known. Its origin is the guest pages' (`PUBLIC_BASE_URL`, else `BETTER_AUTH_URL`: the guest link
 * in an email uses the same).
 */
export function bookingAddressOf(
  organization: string | null,
  venue: string,
  base: string | null,
): string | null {
  const origin = originOf(base)
  if (organization === null || origin === null) return null
  try {
    return `${origin}${guestBookingPath({ organization, venue })}`
  } catch {
    return null
  }
}

/** The venue's Reservations view. */
export async function loadReservationsView(input: {
  /** For the organisation's address, which the booking link starts with. */
  readonly can: Can<'booking_settings.see'>
  readonly tenantId: string
  readonly venue: Venue
  readonly may: ReservationSettingsMay
  readonly email: string
  /** Holds `venue.see`: the words about the opening hours link to them. */
  readonly seesHours: boolean
}): Promise<ReservationsView> {
  const today = serviceDate(new Date(), input.venue.timezone, input.venue.serviceDayEndsAt)
  const [settings, plan, organization, prepayment] = await Promise.all([
    readReservationSettings(getPool(), input.tenantId, input.venue.id),
    readPlanEditor(getPool(), input.tenantId, input.venue.id, today),
    organizationAddress(getPool(), input.can),
    prepaymentTermsOf(input.tenantId, input.venue),
  ])
  return {
    venueId: input.venue.id,
    settings,
    bookingAddress: bookingAddressOf(
      organization?.slug ?? null,
      input.venue.slug,
      defaultQrBaseUrl(),
    ),
    plan,
    prepayment,
    hoursScreen: input.seesHours ? hoursScreenOf(readModules(input.venue.settings)) : null,
    hoursQuery: hoursQueryOf(
      readModules(input.venue.settings),
      hoursConfigured(readOrderingSettings(input.venue.settings).serviceHours),
    ),
    may: input.may,
    email: input.email,
  }
}
