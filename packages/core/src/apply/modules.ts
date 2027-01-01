// The writers of a venue's modules (D155, #461; D210, #1026), two keys of `venues.settings`:
// `setModules` switches modules on and off (`modules`), `setOpenedModules` gives and removes the
// venue's access to them (`modules_opened`). Shaped like `setGuestFeatures`: rule 1 keeps every
// write of the venue's data in core/apply. Switching asks `venue.modules`; the access asks
// `restro.module_open`, which Restro's team alone holds. Never published (rules 3, 4): both are the
// admin's, and a guest sees only what the guest features and the published menu offer.
//
// Both lock the venue row and merge what they were given into what applies under the lock. A save
// that moves none of it writes nothing: neither the row nor the change's record. A change by either
// leaves `modules_opened` stored, so a venue that had no such key keeps access to a module it
// switches off.
//
// Switching a module off deletes nothing; it hides the module's screens and refuses its pages,
// actions and staff and guest commands (the page guard, the service engine). It is never refused
// for the venue's access. These refusals keep a switch from leaving something behind that nobody
// can reach (K12):
// - ordering off while the guest features or the live menu still offer ordering, the bill, paying
//   or a waiter call: guests would keep a service whose screens are gone;
// - ordering off while a table is open or a sent order waits for its answer: Tonight's screens and
//   commands would be gone with the night's work still on them;
// - reservations off while the booking page takes requests: guests would fill in a form that is
//   then refused;
// - reservations off while bookings are to come (tonight's included): they would vanish from the
//   screens with guests still coming.
// And these keep a module from being on where it cannot be:
// - ordering on where the venue's source cannot take orders onto a bill: a hand-made venue has no
//   bill. The integration layer answers that (`venueTakesOrdersOntoBill`), never a POS's name;
// - any module on that the venue has no access to;
// - access removed from a module that is on.

import { isDeepStrictEqual } from 'node:util'

import { type DbPool, publishPointers, snapshots, type Venue, venues, withTenant } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { eq, inArray } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority, Can } from '../access'
import { venueTakesOrdersOntoBill } from '../connectors/till-venues'
import { idSchema } from '../ids'
import { bookingPageTakesRequests, bookingsToCome, tonightsWorkOpen } from '../module-switch-checks'
import {
  MODULES_OPENED_SETTINGS_KEY,
  MODULES_SETTINGS_KEY,
  readModules,
  readOpenedModules,
  VENUE_MODULES,
  type VenueModules,
  VenueModulesSchema,
} from '../modules'
import { serviceDate } from '../service-day'
import { readGuestFeatures } from '../theme'
import type { ChangeTrace } from './change-trace'
import { placeOf, requireAt } from './place-check'
import { type QueueExecutor, queueExecutorOf } from './queue-executor'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why `setModules` or `setOpenedModules` refused. */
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
  /**
   * Ordering was being switched off while a table is open or a sent order waits for its answer:
   * close them first.
   */
  | 'tables_open'
  /** Reservations were being switched off while the booking page takes requests: turn it off first. */
  | 'booking_page_on'
  /** Reservations were being switched off while bookings are to come (tonight's or later). */
  | 'bookings_to_come'
  /**
   * Ordering was being switched on where the venue's source cannot take orders onto a bill (a
   * hand-made venue). Ordering already on stays on, so a venue can still switch it off.
   */
  | 'no_bill'
  /** A module was being switched on that the venue has no access to (D210). */
  | 'module_not_opened'
  /** Access was being removed from a module that is on: switch it off first (D210). */
  | 'module_on'

/** Thrown by `setModules` and `setOpenedModules`. */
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
  /**
   * The modules to set; one left out keeps its stored value. Merged with the row read under the
   * lock, so two people switching different modules at once both keep their change.
   */
  modules: VenueModulesSchema.partial(),
  /** The moment "to come" is counted from (tests); now by default. */
  now: z.date().optional(),
})

/** What `setModules` needs. */
export type SetModulesInput = z.input<typeof InputSchema>

/**
 * What a switch owes beyond the venue's row, queued in its own transaction (the outbox pattern,
 * #592), as `TablesOwedJobs` does for the tables: the caller's job inserts, on `queue`. A throw
 * rolls the switch back.
 */
export type ModulesOwedJobs = (queue: QueueExecutor) => Promise<void>

/**
 * Saves the venue's modules (those named; the rest keep their stored value) and returns what now
 * applies. Where a switch moved, the row is updated and `trace` is called; the access that applied
 * before the change is stored beside the switches, and other keys of `venues.settings` are left
 * alone. A save of what already applies writes nothing, for a venue with neither key stored too.
 * `owed` is called with every accepted save, moved or not, so that saving again repairs a file that
 * is missing: what it queues can be done again.
 */
export async function setModules(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetModulesInput,
  trace?: ChangeTrace,
  owed?: ModulesOwedJobs,
): Promise<VenueModules> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) throw new ModulesError('invalid_input', z.prettifyError(parsed.error))
  const { venueId } = parsed.data
  const now = parsed.data.now ?? new Date()

  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const venue = await lockedVenue(tx, venueId)
    await requireAt(tx, authority, 'venue.modules', venueId)
    const previous = readModules(venue.settings)
    const modules: VenueModules = { ...previous, ...parsed.data.modules }
    const opened = readOpenedModules(venue.settings)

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
      if (await tonightsWorkOpen(tx, venueId)) {
        throw new ModulesError('tables_open', 'close the open tables before switching ordering off')
      }
    }
    if (previous.reservations && !modules.reservations) {
      if (await bookingPageTakesRequests(tx, venueId)) {
        throw new ModulesError(
          'booking_page_on',
          'turn the booking page off before switching reservations off',
        )
      }
      const today = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)
      if (await bookingsToCome(tx, venueId, today)) {
        throw new ModulesError('bookings_to_come', 'the venue has reservations for nights to come')
      }
    }
    if (!previous.ordering && modules.ordering && !(await venueTakesOrdersOntoBill(tx, venueId))) {
      throw new ModulesError('no_bill', 'the venue source cannot take orders onto a bill')
    }
    if (VENUE_MODULES.some((module) => modules[module] && !opened[module])) {
      throw new ModulesError('module_not_opened', 'the venue has no access to the module')
    }

    if (!isDeepStrictEqual(modules, previous)) {
      const settings = {
        ...venue.settings,
        [MODULES_SETTINGS_KEY]: modules,
        [MODULES_OPENED_SETTINGS_KEY]: opened,
      }
      await tx.update(venues).set({ settings }).where(eq(venues.id, venueId))
      await trace?.(tx, { venueId, what: 'modules' })
    }
    await owed?.(queueExecutorOf(tx))
    return modules
  })
}

const OpenedInputSchema = z.strictObject({
  venueId: idSchema('vn'),
  /** The access to set; a module left out keeps its own, merged under the lock as in `setModules`. */
  opened: VenueModulesSchema.partial(),
})

/** What `setOpenedModules` needs. */
export type SetOpenedModulesInput = z.input<typeof OpenedInputSchema>

/**
 * Gives a venue access to modules, or removes it (D210), and returns the access that now applies.
 * It switches nothing on or off, and refuses to remove the access to a module that is on. Where the
 * access moved, the row is updated and `trace` is called; otherwise nothing is written. Asks
 * `restro.module_open`, which Restro's team alone holds.
 */
export async function setOpenedModules(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetOpenedModulesInput,
  trace?: ChangeTrace,
): Promise<VenueModules> {
  const parsed = OpenedInputSchema.safeParse(input)
  if (!parsed.success) throw new ModulesError('invalid_input', z.prettifyError(parsed.error))
  const { venueId } = parsed.data

  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const venue = await lockedVenue(tx, venueId)
    await requireAt(tx, authority, 'restro.module_open', venueId)
    const previous = readOpenedModules(venue.settings)
    const opened: VenueModules = { ...previous, ...parsed.data.opened }
    const on = readModules(venue.settings)
    if (VENUE_MODULES.some((module) => on[module] && !opened[module])) {
      throw new ModulesError('module_on', 'switch the module off before removing its access')
    }
    if (!isDeepStrictEqual(opened, previous)) {
      const settings = { ...venue.settings, [MODULES_OPENED_SETTINGS_KEY]: opened }
      await tx.update(venues).set({ settings }).where(eq(venues.id, venueId))
      await trace?.(tx, { venueId, what: 'modules' })
    }
    return opened
  })
}

/**
 * The venue row, locked for `update`: the settings are rewritten, and a command of a module
 * (reservation.create) holds the row `FOR SHARE`, so a booking made at the same moment is either
 * seen by the refusals or waits. Two changes of the modules at once run one after the other.
 */
async function lockedVenue(tx: WriteTx, venueId: string): Promise<Venue> {
  const locked = await lockLiveVenue(tx, venueId, 'update')
  if (locked.refused !== null) {
    throw new ModulesError(
      locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
      venueRefusalText(venueId, locked.refused),
    )
  }
  return locked.venue
}

/** What the Modules card draws: the switches, the access, and whether Ordering can be on at all. */
export interface ModulesView {
  readonly modules: VenueModules
  /** The modules the venue has access to (`readOpenedModules`). */
  readonly opened: VenueModules
  /** The venue's source can take orders onto a bill (`venueTakesOrdersOntoBill`). */
  readonly takesOrders: boolean
}

/** The venue's modules and what its source allows, read in one tenant transaction. */
export async function readModulesView(
  pool: DbPool,
  can: Can<'venue.see'>,
): Promise<ModulesView | null> {
  const { tenantId, venueId } = placeOf(can, 'venue.see')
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
      opened: readOpenedModules(venue.settings),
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
