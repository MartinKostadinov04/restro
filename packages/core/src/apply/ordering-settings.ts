// The writers of a venue's ordering settings, `venues.settings.ordering` (spec #64 Implementation
// Decisions 3; ticket #66). Rule 1 keeps every write of the venue's data in core/apply. The service
// path's settings commands change some keys with `patchOrderingSettingsIn`, somebody leaving the team
// drops off the alerts with `dropAlertRecipientIn`, and the Log's `record` entry is written beside
// either (D122 §7). `setOrderingSettings` saves the whole object; no screen or job calls it.

import { type DbPool, venues } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { eq } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority, Can, VenueKey } from '../access'
import { idSchema } from '../ids'
import { hasPrivacyNotice } from '../legal-details'
import {
  type OrderingSettings,
  OrderingSettingsSchema,
  readOrderingSettings,
  serviceHoursProblem,
  WEEKDAYS,
} from '../ordering-settings'
import { requireAt, requireProof, requireProofs } from './place-check'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why `setOrderingSettings` refused. */
export type OrderingSettingsErrorCode =
  /** The input does not pass its checks; nothing was written. */
  | 'invalid_input'
  /** The tenant has no such venue. */
  | 'venue_not_found'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /**
   * The location check was being turned on while the venue has no privacy notice link on file
   * (RR-O15): nothing was written. One already on stays on.
   */
  | 'privacy_missing'

/** Thrown by `setOrderingSettings`. */
export class OrderingSettingsError extends Error {
  override name = 'OrderingSettingsError'
  readonly code: OrderingSettingsErrorCode

  constructor(code: OrderingSettingsErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** The permission each setting falls under. */
const KEY_OF = {
  capMinor: 'venue.order_rules',
  pacePer15Minutes: 'venue.order_rules',
  locationCheck: 'venue.order_rules',
  spot: 'venue.order_rules',
  radiusMetres: 'venue.order_rules',
  passMinutes: 'venue.order_rules',
  callLapseMinutes: 'venue.order_rules',
  serviceHours: 'venue.hours',
  closedDayHours: 'venue.hours',
  preOpeningCheck: 'venue.hours',
  alertRecipientUserIds: 'venue.alerts',
  telegramChatId: 'venue.telegram',
} as const satisfies Record<keyof OrderingSettings, VenueKey>

/** The permissions the ordering settings fall under. */
export type OrderingKey = (typeof KEY_OF)[keyof OrderingSettings]

const ORDERING_KEYS = [...new Set(Object.values(KEY_OF))]

/** The permissions a change needs: one for each group of settings it names. */
export function orderingKeysOf(patch: Partial<OrderingSettings>): OrderingKey[] {
  const names = Object.keys(patch) as (keyof OrderingSettings)[]
  return [...new Set(names.map((name) => KEY_OF[name]))]
}

const InputSchema = z.strictObject({
  venueId: idSchema('vn'),
  /** The settings to save, or null to go back to the defaults. */
  settings: OrderingSettingsSchema.nullable(),
})

/** What `setOrderingSettings` needs. */
export type SetOrderingSettingsInput = z.input<typeof InputSchema>

/**
 * Saves the venue's ordering settings (or removes them with `settings: null`) and returns what now
 * applies. Service hours are checked against the venue's service day. Other keys of
 * `venues.settings` are left alone. Idempotent. It replaces every setting, so it asks for all of
 * their permissions.
 */
export async function setOrderingSettings(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetOrderingSettingsInput,
): Promise<OrderingSettings> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) {
    throw new OrderingSettingsError('invalid_input', z.prettifyError(parsed.error))
  }
  const { venueId, settings: ordering } = parsed.data

  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new OrderingSettingsError(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
        venueRefusalText(venueId, locked.refused),
      )
    }
    for (const key of ORDERING_KEYS) await requireAt(tx, authority, key, venueId)
    if (ordering !== null) {
      // RR-O15: the location check turns on only once the venue has a privacy notice link; one
      // already on stays on.
      const before = readOrderingSettings(locked.venue.settings)
      if (
        ordering.locationCheck &&
        !before.locationCheck &&
        !hasPrivacyNotice(locked.venue.settings)
      ) {
        throw new OrderingSettingsError(
          'privacy_missing',
          'the location check needs the venue privacy notice link first',
        )
      }
      for (const day of WEEKDAYS) {
        const hours = ordering.serviceHours[day]
        const problem =
          hours === null ? null : serviceHoursProblem(hours, locked.venue.serviceDayEndsAt)
        if (problem !== null) throw new OrderingSettingsError('invalid_input', `${day}: ${problem}`)
      }
    }
    const { ordering: _previous, ...others } = locked.venue.settings
    const settings = ordering === null ? others : { ...others, ordering }
    await tx.update(venues).set({ settings }).where(eq(venues.id, venueId))
    return readOrderingSettings(settings)
  })
}

/**
 * Takes an account off the venue's alert recipients inside the caller's transaction (#1252:
 * somebody who left, or left this venue). True when it was on the list. It rewrites that one key
 * and checks no other, so hours saved before a check existed never keep a person's alerts going.
 * A deleted venue is left alone: it sends no alerts.
 *
 * Somebody who leaves the team leaves the lists of every venue of the organisation, so the proof
 * counts at all of them: it says that whoever took them off the team may do so at the venue they
 * acted from.
 */
export async function dropAlertRecipientIn(
  tx: WriteTx,
  can: Can<'people.remove'>,
  venueId: string,
  userId: string,
): Promise<boolean> {
  const locked = await lockLiveVenue(tx, venueId, 'update')
  if (locked.refused !== null) return false
  const actedFrom = { tenantId: locked.venue.tenantId, venueId: can.venueId ?? '' }
  requireProof(can, 'people.remove', actedFrom)
  const { settings } = locked.venue
  const before = readOrderingSettings(settings).alertRecipientUserIds
  if (!before.includes(userId)) return false
  const ordering = {
    ...(settings.ordering as Record<string, unknown>),
    alertRecipientUserIds: before.filter((id) => id !== userId),
  }
  await tx
    .update(venues)
    .set({ settings: { ...settings, ordering } })
    .where(eq(venues.id, venueId))
  return true
}

/** What `patchOrderingSettingsIn` changed. */
export interface OrderingSettingsPatched {
  /** What applied before. */
  readonly before: OrderingSettings
  /** What applies now. */
  readonly after: OrderingSettings
  /** The keys whose value changed, in the settings' key order. */
  readonly changed: readonly (keyof OrderingSettings)[]
}

/**
 * Changes some keys of the venue's ordering settings inside the caller's transaction, merging into
 * what is saved now under the venue's row lock, so two owners changing different keys never undo
 * each other. The service write path's settings commands call it (`settings.ordering_set`,
 * `settings.alerts_set`, the Telegram link) and write the Log entry beside it; nothing else does.
 * Hours are checked against the venue's service day, and the location check is turned on only once
 * the venue has a privacy notice link (`privacy_missing`). Throws `OrderingSettingsError` for a
 * merged result that does not pass its checks or a venue that is gone; nothing is written then.
 *
 * `given` holds a proof for each of `orderingKeysOf(patch)`. Of Restro's own jobs only `telegram`
 * comes here, for the group it heard of: any other setting beside it is refused.
 */
export async function patchOrderingSettingsIn(
  tx: WriteTx,
  given: { readonly can: Can<OrderingKey>; readonly more?: readonly Can<OrderingKey>[] },
  venueId: string,
  patch: Partial<OrderingSettings>,
): Promise<OrderingSettingsPatched> {
  const locked = await lockLiveVenue(tx, venueId, 'update')
  if (locked.refused !== null) {
    throw new OrderingSettingsError(
      locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
      venueRefusalText(venueId, locked.refused),
    )
  }
  const row = { tenantId: locked.venue.tenantId, venueId }
  requireProofs(given, orderingKeysOf(patch), ORDERING_KEYS, row, { telegram: 'venue.telegram' })
  const before = readOrderingSettings(locked.venue.settings)
  const merged = OrderingSettingsSchema.safeParse({ ...before, ...patch })
  if (!merged.success) {
    throw new OrderingSettingsError('invalid_input', z.prettifyError(merged.error))
  }
  const after = merged.data
  if (after.locationCheck && !before.locationCheck && !hasPrivacyNotice(locked.venue.settings)) {
    throw new OrderingSettingsError(
      'privacy_missing',
      'the location check needs the venue privacy notice link first',
    )
  }
  for (const day of WEEKDAYS) {
    const hours = after.serviceHours[day]
    const problem =
      hours === null ? null : serviceHoursProblem(hours, locked.venue.serviceDayEndsAt)
    if (problem !== null) throw new OrderingSettingsError('invalid_input', `${day}: ${problem}`)
  }
  const changed = (Object.keys(after) as (keyof OrderingSettings)[]).filter(
    (key) => JSON.stringify(after[key]) !== JSON.stringify(before[key]),
  )
  if (changed.length > 0) {
    await tx
      .update(venues)
      .set({ settings: { ...locked.venue.settings, ordering: after } })
      .where(eq(venues.id, venueId))
  }
  return { before, after, changed }
}
