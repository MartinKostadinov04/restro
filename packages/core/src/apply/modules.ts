// setModules(): the writer of a venue's modules (D155, #461), `venues.settings.modules` =
// {ordering, reservations, song_requests}. Shaped like `setGuestFeatures`: rule 1 keeps every write
// of the venue's data in core/apply, and the admin's Venue › Settings › Modules card calls this and
// nothing else. Never published (rules 3, 4): the switch is the admin's, and a guest sees only what
// the guest features and the published menu offer.
//
// Switching a module off deletes nothing; it hides the module's screens and refuses its pages,
// actions and staff and guest commands (the page guard, the service engine). Three refusals keep a
// switch from leaving something behind that nobody can reach (K12):
// - ordering off while the guest features or the live menu still offer ordering, the bill, paying
//   or a waiter call: guests would keep a service whose screens are gone;
// - reservations off while bookings are to come (tonight's included): they would vanish from the
//   screens with guests still coming;
// - ordering on where the venue's source cannot take orders onto a bill: a hand-made venue has no
//   bill. The integration layer answers that (`venueTakesOrdersOntoBill`), never a POS's name.

import {
  type DbPool,
  publishPointers,
  reservations,
  snapshots,
  venues,
  withTenant,
} from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, eq, gte, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'

import { venueTakesOrdersOntoBill } from '../connectors/till-venues'
import { idSchema } from '../ids'
import {
  MODULES_SETTINGS_KEY,
  readModules,
  type VenueModules,
  VenueModulesSchema,
} from '../modules'
import { serviceDate } from '../service-day'
import { readGuestFeatures } from '../theme'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why `setModules` refused. */
export type ModulesErrorCode =
  /** The input does not pass its checks; nothing was written. */
  | 'invalid_input'
  /** The tenant has no such venue. */
  | 'venue_not_found'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /**
   * Ordering was being switched off while the guest features, or the menu guests see now, still
   * offer ordering, the bill, paying or a waiter call: turn them off and publish first.
   */
  | 'guest_features_on'
  /** Reservations were being switched off while bookings are to come (tonight's or later). */
  | 'bookings_to_come'
  /**
   * Ordering was being switched on where the venue's source cannot take orders onto a bill (a
   * hand-made venue). Ordering already on stays on, so a venue can still switch it off.
   */
  | 'no_bill'

/** Thrown by `setModules`. */
export class ModulesError extends Error {
  override name = 'ModulesError'
  readonly code: ModulesErrorCode

  constructor(code: ModulesErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const InputSchema = z.strictObject({
  venueId: idSchema('vn'),
  modules: VenueModulesSchema,
  /** The moment "to come" is counted from (tests); now by default. */
  now: z.date().optional(),
})

/** What `setModules` needs. */
export type SetModulesInput = z.input<typeof InputSchema>

/**
 * Saves the venue's modules and returns what now applies. Other keys of `venues.settings` are left
 * alone. Idempotent: saving what is stored writes it again and refuses nothing (only a module that
 * changes is checked).
 */
export async function setModules(
  pool: DbPool,
  tenantId: string,
  input: SetModulesInput,
): Promise<VenueModules> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) throw new ModulesError('invalid_input', z.prettifyError(parsed.error))
  const { venueId, modules } = parsed.data
  const now = parsed.data.now ?? new Date()

  return withTenantWrite(pool, tenantId, async (tx) => {
    // `update`: the settings are rewritten, and a command of a module (reservation.create) holds
    // the row `FOR SHARE`, so a booking made at the same moment is either seen here or waits.
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new ModulesError(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
        venueRefusalText(venueId, locked.refused),
      )
    }
    const venue = locked.venue
    const previous = readModules(venue.settings)

    if (previous.ordering && !modules.ordering) {
      if (
        offersService(readGuestFeatures(venue.settings)) ||
        (await liveMenuOffersService(tx, venueId))
      ) {
        throw new ModulesError(
          'guest_features_on',
          'turn the guest features off and publish before switching ordering off',
        )
      }
    }
    if (previous.reservations && !modules.reservations) {
      const today = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)
      if (await bookingsToCome(tx, venueId, today)) {
        throw new ModulesError('bookings_to_come', 'the venue has reservations for nights to come')
      }
    }
    if (!previous.ordering && modules.ordering && !(await venueTakesOrdersOntoBill(tx, venueId))) {
      throw new ModulesError('no_bill', 'the venue source cannot take orders onto a bill')
    }

    const settings = { ...venue.settings, [MODULES_SETTINGS_KEY]: modules }
    await tx.update(venues).set({ settings }).where(eq(venues.id, venueId))
    return readModules(settings)
  })
}

/** What the Modules card draws: the switch, and whether Ordering can be switched on at all. */
export interface ModulesView {
  readonly modules: VenueModules
  /** The venue's source can take orders onto a bill (`venueTakesOrdersOntoBill`). */
  readonly takesOrders: boolean
}

/** The venue's modules and what its source allows, read in one tenant transaction. */
export async function readModulesView(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<ModulesView | null> {
  const id = idSchema('vn').safeParse(venueId)
  if (!id.success) return null
  return withTenant(pool, tenantId, async (tx) => {
    const [venue] = await tx
      .select({ settings: venues.settings })
      .from(venues)
      .where(eq(venues.id, id.data))
    if (venue === undefined) return null
    return {
      modules: readModules(venue.settings),
      takesOrders: await venueTakesOrdersOntoBill(tx, id.data),
    }
  })
}

/** The guest services that belong to ordering: everything but the menu's filters. */
interface OrderingServices {
  readonly ordering?: unknown
  readonly bill?: unknown
  readonly pay?: unknown
  readonly call_waiter?: { readonly enabled?: unknown } | undefined
}

function offersService(features: OrderingServices): boolean {
  return (
    features.ordering === true ||
    features.bill === true ||
    features.pay === true ||
    features.call_waiter?.enabled === true
  )
}

/** The part of a published body this reads: its features, whatever else it holds. */
const PublishedFeaturesSchema = z.object({
  features: z
    .object({
      ordering: z.unknown(),
      bill: z.unknown(),
      pay: z.unknown(),
      call_waiter: z.object({ enabled: z.unknown() }).partial().optional(),
    })
    .partial()
    .optional(),
})

/**
 * Whether a menu guests see now at the venue (any menu with a current snapshot: the live one and
 * those an area shows instead, D88) offers a service of ordering. A rollback's row has no body of
 * its own: the snapshot it restored is read. A body that does not read counts as offering one, the
 * cautious answer.
 */
async function liveMenuOffersService(tx: WriteTx, venueId: string): Promise<boolean> {
  const current = await tx
    .select({ body: snapshots.body, restores: snapshots.restoresSnapshotId })
    .from(publishPointers)
    .innerJoin(snapshots, eq(snapshots.id, publishPointers.currentSnapshotId))
    .where(eq(publishPointers.venueId, venueId))
  const restored = current.flatMap((row) =>
    row.body === null && row.restores !== null ? [row.restores] : [],
  )
  const restoredBodies =
    restored.length === 0
      ? []
      : await tx
          .select({ body: snapshots.body })
          .from(snapshots)
          .where(inArray(snapshots.id, restored))
  const bodies = [...current.map((row) => row.body), ...restoredBodies.map((row) => row.body)]
  return bodies.some((body) => {
    if (body === null) return false
    const parsed = PublishedFeaturesSchema.safeParse(body)
    if (!parsed.success) return true
    return parsed.data.features !== undefined && offersService(parsed.data.features)
  })
}

/** The statuses of a party still to come or still here: not ended, not declined. */
const STILL_TO_COME = ['requested', 'reserved', 'waiting', 'seated'] as const

/**
 * Whether the venue has a party (a booking or a walk-in, not a block) on tonight's service day or
 * a later one that has not ended, and was not taken out of the book.
 */
async function bookingsToCome(tx: WriteTx, venueId: string, today: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: reservations.id })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, venueId),
        gte(reservations.serviceDate, today),
        ne(reservations.kind, 'block'),
        inArray(reservations.status, [...STILL_TO_COME]),
        isNull(reservations.deletedAt),
      ),
    )
    .limit(1)
  return row !== undefined
}
