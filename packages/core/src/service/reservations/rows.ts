// The row locks and the reads every reservation command shares (ticket #323; D122 §9, design §2.3).
// Each one claims its rows through `stx.rows.claim`, which checks the fixed order of
// `lock-order.ts`: the reservation ranks after the payment, so a handler that seats a party locks
// the table's sitting and its order first and the reservation after them (tickets #329, #332).
//
// Everything here locks, reads and refuses; nothing writes. The writes are in the command modules,
// after their handler has decided in memory.

import {
  floorPlans,
  guests,
  type ReadTx,
  reservationNights,
  reservationSettings,
  reservationSpots,
  reservations,
  spots,
  staffMembers,
  venueSpotKinds,
} from '@restro/db'
import { and, eq, gt, inArray, isNull, lt, max, or, sql } from 'drizzle-orm'

import type { Id } from '../../ids'
import { serviceDayBounds } from '../../service-day'
import { sortKeyBetween } from '../../sort-keys'
import type { ServiceTx } from '../definition'
import type { Permission } from '../permissions'
import { refused, type ServiceResult } from '../results'
import type { SpotHold, Stretch } from './overlap'
import type { ReservationStatus } from './status'
import { reservationVersion } from './version'

/** A reservation row. */
export type Reservation = typeof reservations.$inferSelect
/** A floor plan row. */
export type FloorPlan = typeof floorPlans.$inferSelect
/** A spot row. */
export type Spot = typeof spots.$inferSelect
/** A guest record. */
export type Guest = typeof guests.$inferSelect
/** A venue's reservation settings. */
export type ReservationSettings = typeof reservationSettings.$inferSelect
/** The record of one night. */
export type ReservationNight = typeof reservationNights.$inferSelect
/** One spot a reservation holds. */
export type ReservationSpot = typeof reservationSpots.$inferSelect

/**
 * Why a reservation command was refused, beside the machinery's codes (`results.ts`) and the two
 * rule modules' own (`RESERVATION_STATUS_REFUSALS`, `SPOT_CLAIM_REFUSALS`). Every one of them is a
 * named code the screen words: a refused command is never a silent no-op (ticket #323).
 */
export const RESERVATION_REFUSALS = [
  /** This venue has no such reservation, or it was taken out of the book. */
  'reservation_missing',
  /** This venue has no such floor plan. */
  'plan_missing',
  /** This venue has no such spot, or it was taken off its plan. */
  'spot_missing',
  /** Another spot of this venue already goes by that name. */
  'spot_name_taken',
  /** The spot's kind is not one the venue has defined. */
  'spot_kind_missing',
  /** Spots on the plan are still of this kind, so the kind stays until they are not. */
  'spot_kind_in_use',
  /** This venue has no such guest record, or he has been erased. */
  'guest_missing',
  /** A guest record with that number is already in the venue's list. */
  'guest_exists',
  /** The venue has no reservation settings yet, so it has no turn time (D135). */
  'settings_missing',
  /** The night has passed and the venue has not switched writing the past on (D135). */
  'night_passed',
  /** The night has passed and the actor may not write one that has (D141). */
  'past_night_denied',
  /**
   * A walk-in is seated now (D137 3.21), so only onto tonight: a plan showing another night does
   * not seat one there (#497), where tonight's list would never show it.
   */
  'not_tonight',
  /** The reservation is not out of the book, so there is nothing to restore. */
  'reservation_not_deleted',
  /** A party of this kind cannot do this (a block is never seated, a booking never queues). */
  'kind_not_allowed',
  /** The venue keeps no private guest notes (D140): an owner switches them on first. */
  'private_notes_off',
  /** Only a person of the venue's own staff keeps a private note: it is his, by name (D140). */
  'not_a_staff_member',
  /** The venue already keeps as many closed dates as it may (ticket #325). */
  'closed_dates_full',
  /** The venue already names as many websites as it may (#609). */
  'websites_full',
  /** The venue requires a phone on a booking and none came (D135, switch in the settings). */
  'phone_required',
  /** The number is not a phone number at all. */
  'invalid_phone',
  /** Somebody changed the booking after the form was opened; nothing was written (#328). */
  'reservation_stale',
  /**
   * The hostess was not asked, or did not answer, whether the people arriving are the ones already
   * at the table (#329). Never defaulted: the two answers do different things to the bill, so the
   * command refuses rather than choose one.
   */
  'same_guests_unanswered',
  /**
   * Somebody took one of the spots, or let it go, between the moment the arrival read the night and
   * the moment it locked the party (#329). Nothing was written: the party stays as it was, and the
   * screen reads the night again.
   */
  'spots_changed',
  /**
   * A table of the party has a payment on the way, so its sitting cannot be ended yet (#329, D125):
   * the guest is paying on his phone. Freeing the spots waits until it settles.
   */
  'payment_in_flight',
  /**
   * The table cannot be opened for phones at all (it is hidden, gone from the POS, or a payment
   * table), so there is no sitting to seat the party into (#329). The reason is in the details.
   */
  'table_not_openable',
  /**
   * The party is already sitting, so the booking form does not move it to other spots: that is
   * Change tables, which judges the move by who is on the spot now and opens the new table's code
   * (D137, #331). The form may still change everything else about the party.
   */
  'seated_use_change_tables',
  /** The venue's booking page takes no online bookings: an owner has not switched it on (#577). */
  'booking_off',
  /** The venue closed that one night (#577; D136's one-off closed dates). */
  'closed_night',
  /** The venue keeps that weekday closed, so a guest cannot ask for it online (#577). */
  'outside_hours',
  /** The night lies past how far ahead the booking page takes requests (#577). */
  'too_far',
  /** The guest named an Area or a spot, and the venue's page does not offer that choice (#580). */
  'choice_not_offered',
  /** The Area asked for is not one the page offers: hidden, gone, or holding no spot (#580). */
  'area_missing',
  /** An Area or a spot is offered only once the venue has drawn a plan with spots (#580). */
  'plan_missing',
  /** No visible Area holds a spot yet (a spot reaches its Area through its Table, #580). */
  'areas_missing',
  /** A booking confirms itself only where the guest picks his own spot (D136, #580). */
  'auto_confirm_needs_spot',
  /**
   * The guest already asked for this night, with another choice of Area or spots: the first
   * request stands, and the club writes to him (#580 review). A true repeat is answered instead.
   */
  'already_requested',
  /**
   * The guest's link opens no booking (#579): no such token, a booking taken out of the book, or a
   * link past its days. One code for all three, so a refusal says nothing about which it was.
   */
  'link_unknown',
  /** The booking's night has started (the venue's service day): the guest calls the club (#579). */
  'night_started',
  /**
   * The booking has money on it, and the cancel or delete did not say what happens to it (#584):
   * kept by the club, to be given back, or given back. The details name the amount to ask about.
   */
  'money_unanswered',
  /** The money came online: its amount and how it came are the provider's, never typed over (#584). */
  'money_online',
  /** Nobody recorded money on this booking, so there is nothing to say was given back (#584). */
  'money_missing',
  /** The guest's card holds the online prepayment: what it comes to is not known yet (#584). */
  'prepayment_open',
  /**
   * The booking's prepayment is pending (asked, or its hold lapsed): cash for it is recorded only
   * through "Paid in cash" (#583), never "Record money…" (#584).
   */
  'prepayment_pending',
  /**
   * The provider gave this online money back whole: the record reads given back, and no hand says
   * otherwise (#584).
   */
  'money_refunded',
  /**
   * "Deducted in the POS" (D180) is for a party seated tonight: this one is not (any more), so
   * there is no bill to deduct its prepayment on.
   */
  'party_not_seated',
] as const

/** One reservation refusal code. */
export type ReservationRefusal = (typeof RESERVATION_REFUSALS)[number]

/** A staff command's refusal: no action id, because a staff command carries none. */
export function refuse(code: ReservationRefusal | (string & {})): ServiceResult {
  return refused(null, code)
}

/** Locks one reservation of this venue, or null when the venue has no such line. */
export async function lockReservation(
  stx: ServiceTx,
  reservationId: string,
): Promise<Reservation | null> {
  stx.rows.claim('reservation', [reservationId])
  const [row] = await stx.tx
    .select()
    .from(reservations)
    .where(and(eq(reservations.id, reservationId), eq(reservations.venueId, stx.venueId)))
    .for('update')
  return row ?? null
}

/** Locks every reservation of a night that is still in the book, in id order. */
export async function lockNightReservations(
  stx: ServiceTx,
  serviceDate: string,
): Promise<Reservation[]> {
  const ids = await stx.tx
    .select({ id: reservations.id })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, stx.venueId),
        eq(reservations.serviceDate, serviceDate),
        isNull(reservations.deletedAt),
      ),
    )
  if (ids.length === 0) return []
  const fresh = stx.rows.claim(
    'reservation',
    ids.map((row) => row.id),
  )
  if (fresh.length === 0) return []
  return await stx.tx
    .select()
    .from(reservations)
    .where(and(inArray(reservations.id, fresh), eq(reservations.venueId, stx.venueId)))
    .orderBy(reservations.id)
    .for('update')
}

/**
 * The text `lockNightWrites` hashes: one key per venue and service date. Its own prefix, so it is
 * never the key of another advisory lock: `restro:document:` and `restro:publish:` (core/apply),
 * `restro:night-counts:` (`lockNightCounts`), the worker's `restro:barsy-pull:`, and the migrate and
 * roles scripts' 32-bit locks. `applyService` takes no advisory lock of its own.
 */
export function nightWritesLockKey(venueId: string, serviceDate: string): string {
  return `restro:reservation-night:${venueId}:${serviceDate}`
}

/**
 * Lines up every write of one venue's night, until the transaction ends (C1 of the 11-18 screen
 * sent order). The night's record cannot do it alone: it exists only once the night was closed or swept
 * (`night.ts`), so on a night ahead `SELECT … FOR UPDATE` finds no row and locks nothing, and two
 * bookings on one spot would each read the other's as not there yet (read committed) and both be
 * accepted. A transaction-scoped advisory lock exists whether the row does or not.
 *
 * Taken where the night's record is locked (`lockNight`), so it keeps that rank of `LOCK_RANKS`:
 * after the reservation a command was given, before a guest, and nights in date order. A night's
 * counts lock (`lockNightCounts`) is taken later still, by the re-roll at the end of the command.
 */
export async function lockNightWrites(
  tx: Pick<ServiceTx['tx'], 'execute'>,
  venueId: string,
  serviceDate: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${nightWritesLockKey(venueId, serviceDate)}, 0))`,
  )
}

/** The text `lockSpotWrites` hashes: one key per venue and spot, with a prefix of its own. */
export function spotWritesLockKey(venueId: string, spotId: string): string {
  return `restro:reservation-spot:${venueId}:${spotId}`
}

/**
 * Lines up every claim on these spots, whatever night it is for, until the transaction ends (#580
 * review). The night's lock serialises the claims of one night; a block with no end holds its
 * spots on every later night too, while it locks only its first night, so a block saved from
 * Tuesday and a guest's Friday request on the same spot would each read the other as not there
 * yet. Every claim goes through `claimSpots`, which takes these after every night lock it needs
 * and before it reads who holds the spots.
 *
 * Taken in spot-id order, and last of a claim's locks: after the reservation, the nights and the
 * guest a command holds. Advisory locks are re-entrant, so a command that claims for two parties
 * (Change tables' swap) takes the union first, in one call, and each claim after it waits on
 * nothing.
 */
export async function lockSpotWrites(
  tx: Pick<ServiceTx['tx'], 'execute'>,
  venueId: string,
  spotIds: readonly string[],
): Promise<void> {
  for (const spotId of [...new Set(spotIds)].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${spotWritesLockKey(venueId, spotId)}, 0))`,
    )
  }
}

/**
 * Locks the night's record, creating nothing: null when the night has none yet. The night's writes
 * are lined up first (`lockNightWrites`), so a night with no record is serialised all the same.
 */
export async function lockNight(
  stx: ServiceTx,
  serviceDate: string,
): Promise<ReservationNight | null> {
  const fresh = stx.rows.claim('reservation_night', [`${stx.venueId}:${serviceDate}`])
  if (fresh.length > 0) await lockNightWrites(stx.tx, stx.venueId, serviceDate)
  const [row] = await stx.tx
    .select()
    .from(reservationNights)
    .where(
      and(
        eq(reservationNights.venueId, stx.venueId),
        eq(reservationNights.serviceDate, serviceDate),
      ),
    )
    .for('update')
  return row ?? null
}

/** Locks one guest record of this venue, or null. An erased record is no longer one. */
export async function lockGuest(stx: ServiceTx, guestId: string): Promise<Guest | null> {
  stx.rows.claim('guest', [guestId])
  const [row] = await stx.tx
    .select()
    .from(guests)
    .where(and(eq(guests.id, guestId), eq(guests.venueId, stx.venueId)))
    .for('update')
  return row === undefined || row.erasedAt !== null ? null : row
}

/** Locks the guest record of a normalised number, or null when the venue has none. */
export async function lockGuestByPhone(stx: ServiceTx, phoneKey: string): Promise<Guest | null> {
  const [peek] = await stx.tx
    .select({ id: guests.id })
    .from(guests)
    .where(
      and(eq(guests.venueId, stx.venueId), eq(guests.phoneKey, phoneKey), isNull(guests.erasedAt)),
    )
  return peek === undefined ? null : await lockGuest(stx, peek.id)
}

/** The venue's reservation settings, or null when nobody has set them (D135: no invented default). */
export async function readSettings(stx: ServiceTx): Promise<ReservationSettings | null> {
  const [row] = await stx.tx
    .select()
    .from(reservationSettings)
    .where(eq(reservationSettings.venueId, stx.venueId))
  return row ?? null
}

/**
 * The venue's reservation settings, locked until the transaction ends: for a command that writes a
 * value back from what it read (the closed dates' list), so two at once queue instead of the later
 * one writing over the earlier (C7 of the 11-18 screen review). Not a rank of `LOCK_RANKS`: the
 * commands that take it lock no other row, so it can never be waited for the other way around.
 */
export async function lockSettings(stx: ServiceTx): Promise<ReservationSettings | null> {
  const [row] = await stx.tx
    .select()
    .from(reservationSettings)
    .where(eq(reservationSettings.venueId, stx.venueId))
    .for('update')
  return row ?? null
}

/** One floor plan of this venue that is still there, or null. */
export async function readPlan(stx: ServiceTx, planId: string): Promise<FloorPlan | null> {
  const [row] = await stx.tx
    .select()
    .from(floorPlans)
    .where(
      and(
        eq(floorPlans.id, planId),
        eq(floorPlans.venueId, stx.venueId),
        isNull(floorPlans.removedAt),
      ),
    )
  return row ?? null
}

/** One spot of this venue that is still on its plan, or null. */
export async function readSpot(stx: ServiceTx, spotId: string): Promise<Spot | null> {
  const [row] = await stx.tx
    .select()
    .from(spots)
    .where(and(eq(spots.id, spotId), eq(spots.venueId, stx.venueId), isNull(spots.removedAt)))
  return row ?? null
}

/** The spots of this venue, among the ids asked for, that are still on their plan, by id. */
export async function readSpots(
  stx: ServiceTx,
  spotIds: readonly string[],
): Promise<Map<string, Spot>> {
  if (spotIds.length === 0) return new Map()
  const rows = await stx.tx
    .select()
    .from(spots)
    .where(
      and(inArray(spots.id, [...spotIds]), eq(spots.venueId, stx.venueId), isNull(spots.removedAt)),
    )
  return new Map(rows.map((row) => [row.id, row]))
}

/** True when the venue has defined this spot kind. */
export async function hasSpotKind(stx: ServiceTx, key: string): Promise<boolean> {
  const [row] = await stx.tx
    .select({ key: venueSpotKinds.key })
    .from(venueSpotKinds)
    .where(
      and(
        eq(venueSpotKinds.venueId, stx.venueId),
        eq(venueSpotKinds.key, key),
        isNull(venueSpotKinds.removedAt),
      ),
    )
  return row !== undefined
}

/**
 * The spots held on one night, as the overlap rule reads them: a row per spot of every reservation
 * that is not released and not out of the book. Whether a hold is in the way at all is the rule's
 * own business (`holdsSpots`, `holdsSpotAt`), not this read's, so a caller sees cancellations and
 * no-shows too and lets the rule discard them.
 */
export async function heldSpotsOfNight(
  stx: ServiceTx,
  serviceDate: string,
  turnMinutes: number,
): Promise<SpotHold[]> {
  return heldSpotsOn(stx.tx, stx.venue, serviceDate, turnMinutes)
}

/**
 * The holds `heldSpotsOfNight` reads, on any transaction: the booking page's availability (#580)
 * reads them without a lock, so it judges a spot by the very rows the write will judge it by.
 */
export async function heldSpotsOn(
  tx: ReadTx,
  venue: { readonly id: string; readonly timezone: string; readonly serviceDayEndsAt: string },
  serviceDate: string,
  turnMinutes: number,
): Promise<SpotHold[]> {
  const columns = {
    reservationId: reservations.id,
    spotId: reservationSpots.spotId,
    kind: reservations.kind,
    status: reservations.status,
    endsAt: reservations.endsAt,
    turnMinutes: reservations.turnMinutes,
    heldFrom: reservationSpots.heldFrom,
    heldTo: reservationSpots.heldTo,
  } as const
  const joined = () =>
    tx
      .select(columns)
      .from(reservationSpots)
      .innerJoin(
        reservations,
        and(
          eq(reservations.tenantId, reservationSpots.tenantId),
          eq(reservations.id, reservationSpots.reservationId),
        ),
      )
  const ofThisNight = await joined().where(
    and(
      eq(reservations.venueId, venue.id),
      eq(reservations.serviceDate, serviceDate),
      isNull(reservationSpots.releasedAt),
      isNull(reservations.deletedAt),
    ),
  )
  // A block carries the night it was made on, and reaches past it: with no end it stays on until
  // somebody lifts it, and with dates it runs to the morning after its last night (D137). So the
  // blocks of the nights before this one that are still on when it begins are in the way of a
  // booking here as well; the overlap rule then reads each one's own stretch (C2 of the 11-18
  // screen review: a dated block was read on its first night only).
  const starts = nightStartsAt(venue, serviceDate)
  const openBlocks = await joined().where(
    and(
      eq(reservations.venueId, venue.id),
      lt(reservations.serviceDate, serviceDate),
      eq(reservations.kind, 'block'),
      eq(reservations.status, 'reserved'),
      or(isNull(reservations.endsAt), gt(reservations.endsAt, starts)),
      or(isNull(reservationSpots.heldTo), gt(reservationSpots.heldTo, starts)),
      isNull(reservationSpots.releasedAt),
      isNull(reservations.deletedAt),
    ),
  )
  return [...ofThisNight, ...openBlocks].map((row) => ({
    reservationId: row.reservationId as Id<'rv'>,
    spotId: row.spotId as Id<'sp'>,
    status: row.status as ReservationStatus,
    stretch: heldRowStretch(row, turnMinutes),
    openEnded: row.kind === 'block' && row.endsAt === null && row.heldTo === null,
    // Whether the stretch's end is one somebody set, or merely the turn time's guess. A seated
    // party with an end of its own leaves its spot when that hour comes; one without keeps it
    // until it is finished or the night ends (`holdsSpotAt`), so the two must be told apart.
    ownEnd: row.heldTo !== null || row.endsAt !== null,
  }))
}

/** The instant a service day begins at this venue: the end of the day before (D45). */
function nightStartsAt(
  venue: { readonly timezone: string; readonly serviceDayEndsAt: string },
  serviceDate: string,
): Date {
  return serviceDayBounds(serviceDate, venue.timezone, venue.serviceDayEndsAt.slice(0, 5)).from
}

/**
 * The stretch one held row covers: from when the spot was taken, to its own end, else the end time
 * staff set on the reservation, else the turn time in force (the reservation's own, else the
 * venue's — never a second setting, D135).
 */
export function heldRowStretch(
  row: {
    readonly endsAt: Date | null
    readonly turnMinutes: number | null
    readonly heldFrom: Date
    readonly heldTo: Date | null
  },
  turnMinutes: number,
): Stretch {
  const from = row.heldFrom
  if (row.heldTo !== null) return { from, to: row.heldTo }
  if (row.endsAt !== null) return { from, to: row.endsAt }
  return { from, to: new Date(from.getTime() + (row.turnMinutes ?? turnMinutes) * 60_000) }
}

/** The spots one reservation still holds, in spot order. */
export async function spotsOfReservation(
  stx: ServiceTx,
  reservationId: string,
): Promise<ReservationSpot[]> {
  return await stx.tx
    .select()
    .from(reservationSpots)
    .where(
      and(eq(reservationSpots.reservationId, reservationId), isNull(reservationSpots.releasedAt)),
    )
    .orderBy(reservationSpots.spotId)
}

/**
 * Whether a night may be written at all (D135, D138, D141). A night still to come or going on now
 * is open. A night that has **passed** — its service day ended (D45) — needs the venue's "editing
 * the past" switch **and** the actor's own right to write one (two different things: the venue
 * allows it, the person is trusted with it).
 *
 * **The night's end is not a refusal** (D138, log 13.9): a night whose closing hour came, or that
 * an admin ended early, stays writable until it has passed. A booking added to it is warned
 * (`readBookingChecks`), a party put back lives there, and a party seated after the hour is
 * finished by the sweep once the night has passed.
 */
export function nightWritable(
  stx: {
    readonly serviceDate: string
    readonly permissions: ReadonlySet<Permission>
  },
  serviceDate: string,
  settings: Pick<ReservationSettings, 'editPastNights'>,
): ReservationRefusal | null {
  if (serviceDate >= stx.serviceDate) return null
  if (!settings.editPastNights) return 'night_passed'
  return stx.permissions.has('reservations.edit_past') ? null : 'past_night_denied'
}

/** The settings and the night's record, with the night's own writability decided. */
export type OpenNight =
  | {
      readonly ok: true
      readonly settings: ReservationSettings
      readonly night: ReservationNight | null
    }
  | { readonly ok: false; readonly code: ReservationRefusal }

/**
 * The settings, the night's record and the check that the night may be written, in one step: what
 * every command touching a reservation needs before it decides anything. The settings come first
 * because a venue with none has no turn time at all (D135), and the night's record is locked, so
 * a close and a write of the same night queue instead of crossing.
 */
export async function openNight(stx: ServiceTx, serviceDate: string): Promise<OpenNight> {
  const settings = await readSettings(stx)
  if (settings === null) return { ok: false, code: 'settings_missing' }
  const night = await lockNight(stx, serviceDate)
  const refusal = nightWritable(stx, serviceDate, settings)
  return refusal === null ? { ok: true, settings, night } : { ok: false, code: refusal }
}

/** The next fractional queue key of a night's waiting list: after everyone already waiting. */
export async function nextQueueKey(stx: ServiceTx, serviceDate: string): Promise<string> {
  const [row] = await stx.tx
    .select({ last: sql<string | null>`max(${reservations.queueKey})` })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, stx.venueId),
        eq(reservations.serviceDate, serviceDate),
        eq(reservations.status, 'waiting'),
        isNull(reservations.deletedAt),
      ),
    )
  return sortKeyBetween(row?.last ?? null, null)
}

/**
 * The staff member the actor is, or null: a PIN on a shared device names one, a signed-in person is
 * matched to their own staff record, and Restro's own team and the worker are nobody's staff. A
 * booking's maker and the person who may delete it without managing bookings (D135) are read
 * through here, so a signed-in hostess and the same hostess at the tablet are one person.
 */
export async function staffMemberOf(stx: ServiceTx): Promise<string | null> {
  if (stx.actor.kind === 'staff') return stx.actor.staffMemberId
  if (stx.actor.kind !== 'user') return null
  const [member] = await stx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(
      and(
        eq(staffMembers.tenantId, stx.tenantId),
        eq(staffMembers.userId, stx.actor.userId),
        isNull(staffMembers.archivedAt),
      ),
    )
  return member?.id ?? null
}

/** The version of a reservation just locked (`version.ts`): its row's and its spots' newest write. */
export async function versionOf(stx: ServiceTx, reservation: Reservation): Promise<string> {
  const [spotsRow] = await stx.tx
    .select({ newest: max(reservationSpots.updatedAt) })
    .from(reservationSpots)
    .where(eq(reservationSpots.reservationId, reservation.id))
  const newest = spotsRow?.newest ?? null
  return reservationVersion(reservation.updatedAt, newest === null ? null : new Date(newest))
}
