'use server'

// The actions of Venue › Reservations that the browser calls: the night's list, which keeps itself
// current while the night is on, one reservation's sheet, the floor plan with one spot's history
// (#327), the two writes the plan offers — block a spot and lift a block — and the booking's own
// (#328): the form's advice, and taking, changing, calling off, taking out, bringing back and
// copying a booking, and marking a no-show, and the door's (#329): the advice before a seating, an
// arrival, a walk-in, the guest count, undoing an arrival and freeing a party's tables. Each one checks its
// input with Zod, finds who is asking (`requireTenant`: the tenant is the person's organisation,
// never the request's) and that the venue is theirs, then reads or writes as that signed-in account
// (or, on a shared device, as the person a PIN names). The service side checks the permission again:
// each action's own permission (D212). A refused read is a plain
// `{ ok: false }` and a read that broke says only that it failed: the detail is in the log, never on
// the screen.
import { addDaysToDay, idSchema, localInstant, readModules, serviceDate } from '@restro/core'
import type { ServiceActor } from '@restro/core/service'
import { guestLinkToken, guestLinkTokenHash } from '@restro/core/service'
import type { Venue } from '@restro/db'
import { z } from 'zod'

import { BLOCK_REASONS } from '@/reservations/block-reasons'
import { BOOKING_REASONS } from '@/reservations/booking-reasons'
import { READ_FAILED } from '@/service/read-attempt'

import { action, type Refusal, type RefusalDetail } from '../action'
import { serverEnv } from '../env'
import { logError } from '../log'
import { prepaymentTermsOf } from '../prepayment-terms'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { personAtSharedDevice } from '../staff/service'
import { venuePersonOf } from '../venue-viewer'
import { getVenue } from '../venues'
import {
  loadArrivalChecks,
  loadBookingChecks,
  loadFloorPlan,
  loadGuestCard,
  loadGuestList,
  loadGuestSuggestions,
  loadReservationDetail,
  loadReservationNight,
  loadSpotHistory,
  type RvScope,
} from './load'
import type {
  RvArrivalChecksView,
  RvChecksView,
  RvDetailView,
  RvFrame,
  RvGuestCardView,
  RvGuestListView,
  RvNightView,
  RvPlanView,
  RvSpotHistoryList,
} from './view'
import { performReservationWrite, type RvWriteResult } from './write'

const venueId = idSchema('vn')
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const Night = z.strictObject({ venueId, day: day.optional() })
const One = z.strictObject({ venueId, reservationId: idSchema('rv') })

/**
 * What a read answers: the data and the frame, that it was refused (which never says why), or that
 * it broke. The last two are told apart so that a screen never says "it is not here, or not for
 * you" of a read that broke (D72, #1257); `readFailed` asks which it is.
 */
export type RvAnswer<T> =
  | ({ readonly ok: true; readonly frame: RvFrame } & T)
  | { readonly ok: false }
  | typeof READ_FAILED

/** A refusal: the input, the venue or the read's own rights said no. */
const REFUSED = { ok: false } as const

/**
 * The scope of the signed-in account for one of its venues, or null: also for a venue whose
 * Reservations are off (D155, #461), whose screens and reads are refused.
 */
async function scopeOf(id: string): Promise<(RvScope & { readonly venue: Venue }) | null> {
  const tenant = await requireTenant()
  const { organization } = tenant
  const person = venuePersonOf(tenant)
  const venue = await getVenue(organization.id, id)
  if (!venue || !readModules(venue.settings).reservations) return null
  return {
    tenantId: organization.id,
    venue,
    actor: await signedInActor(person),
    facts: person.facts,
  }
}

/**
 * Runs one read: a refusal is REFUSED, a throw is READ_FAILED (logged as `event`, and nothing of
 * the error goes to the browser); control flow is rethrown.
 */
async function answer<T>(
  event: string,
  run: () => Promise<RvAnswer<T> | { readonly ok: false; readonly code: string }>,
): Promise<RvAnswer<T>> {
  try {
    const result = await run()
    return result.ok ? result : REFUSED
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError(event, error)
    return READ_FAILED
  }
}

/** The guest list takes the venue alone. */
const GuestList = z.strictObject({ venueId })

/** What a read answers where it may not run: why is never said, but a broken one is. */
function unread(why: readonly Refusal[]) {
  return why.includes('failed') ? READ_FAILED : REFUSED
}

/** What a check of a form answers where it may not run. */
const unchecked = () => REFUSED

/**
 * What a write answers where it may not run, as the service path words it: only whoever holds the
 * permission is asked to sign in again.
 */
function refused(why: readonly Refusal[], detail?: RefusalDetail): RvWriteResult {
  const first = (
    [
      'failed',
      'invalid',
      'not_shared_device',
      'pin_wrong',
      'device_waiting',
      'venue_missing',
      'sign_in_again',
      'module_off',
      'actor_unknown',
      'own_sign_in_required',
      'pin_required',
    ] as const
  ).find((code) => why.includes(code) && !(code === 'sign_in_again' && why.includes('not_allowed')))
  return {
    ok: false,
    error: first ?? 'permission_denied',
    ...(detail?.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: detail.retryAfterSeconds }),
  }
}

/** The event a broken write is logged under. */
const WRITE_FAILED = 'reservation_write_failed'

/** Who acts, as the wrapper found them. */
const acting = (
  { actor, named }: { readonly actor: ServiceActor; readonly named: string | null },
  pin?: string,
) => ({ actor, named, typed: pin !== undefined })

/** One night's list of reservations. */
export const reservationNightAction = action(
  {
    permission: 'bookings.see',
    input: Night,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'reservations_night_failed',
  },
  async ({ input }): Promise<RvAnswer<{ night: RvNightView }>> => {
    const { venueId: id, day: asked } = input
    return answer('reservations_night_failed', async () => {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      return loadReservationNight(scope, asked === undefined ? {} : { day: asked })
    })
  },
)

/** One reservation's sheet. */
export const reservationDetailAction = action(
  {
    permission: 'bookings.see',
    input: One,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'reservation_detail_failed',
  },
  async ({ input }): Promise<RvAnswer<{ detail: RvDetailView | null }>> => {
    return answer('reservation_detail_failed', async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      // On a shared device the account reads but the person its PIN named writes: their lines are
      // this reader's own, so their own write raises no "changed by" notice (S18). Only a notice
      // rides on it, so a failed lookup reads as nobody remembered rather than failing the sheet.
      const person =
        scope.actor.kind === 'user'
          ? await personAtSharedDevice({
              tenantId: scope.tenantId,
              venueId: scope.venue.id,
              sessionId: scope.actor.sessionId,
            }).catch(() => null)
          : null
      return loadReservationDetail(scope, input.reservationId, person?.staffMemberId ?? null)
    })
  },
)

// ───────────────────────────────── the floor plan (#327) ─────────────────────────────────

const Plan = z.strictObject({ venueId, day: day.optional(), planId: idSchema('fp').optional() })
const SpotHistory = z.strictObject({ venueId, spotId: idSchema('sp') })

/** One plan on one night: the spots, their states, and what holds them. */
export const floorPlanAction = action(
  {
    permission: 'bookings.see',
    input: Plan,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'reservations_plan_failed',
  },
  async ({ input }): Promise<RvAnswer<{ plan: RvPlanView }>> => {
    const { venueId: id, ...query } = input
    return answer('reservations_plan_failed', async () => {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      return loadFloorPlan(scope, query)
    })
  },
)

/** One spot's history, from the one Log (D141). */
export const spotHistoryAction = action(
  {
    permission: 'bookings.see',
    input: SpotHistory,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'spot_history_failed',
  },
  async ({ input }): Promise<RvAnswer<{ history: RvSpotHistoryList }>> => {
    return answer('spot_history_failed', async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      return loadSpotHistory(scope, input.spotId)
    })
  },
)

/** A staff member's 4-digit PIN, entered on a shared device (D141). */
const pin = z
  .string()
  .regex(/^\d{4}$/)
  .optional()

const Block = z.strictObject({
  venueId,
  spotId: idSchema('sp'),
  /** Required (D137), and one of the reasons the screen offers. */
  reason: z.enum(BLOCK_REASONS),
  /** The first night of the block; left out, it starts now. */
  from: day.optional(),
  /** The last night of the block; left out, it stays on until somebody lifts it. */
  until: day.optional(),
  pin,
})
const Unblock = z.strictObject({ venueId, reservationId: idSchema('rv'), pin })

/**
 * Takes one spot out of use (D137): a reservation of the block kind on that spot, with its reason.
 * With no dates it begins now and stays on until somebody lifts it; with dates it covers whole
 * nights of the venue's own clock (D45), the last one included. The service write path refuses it
 * where a party is already booked and names them, which the screen's toast reads.
 */
export const blockSpotAction = action(
  {
    permission: 'bookings.block',
    input: Block,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, spotId, reason, from, until } = input
    return performReservationWrite({ venueId: id, ...by }, (venue) => {
      const now = new Date()
      const today = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)
      const night = from ?? today
      return {
        type: 'block.save',
        serviceDate: night,
        startsAt: (from === undefined
          ? now
          : localInstant(night, venue.serviceDayEndsAt, venue.timezone, venue.serviceDayEndsAt)
        ).toISOString(),
        // The night a block's last day belongs to ends the morning after it (D45).
        endsAt:
          until === undefined
            ? null
            : localInstant(
                addDaysToDay(until, 1),
                venue.serviceDayEndsAt,
                venue.timezone,
                venue.serviceDayEndsAt,
              ).toISOString(),
        spotIds: [spotId],
        reason,
      }
    })
  },
)

/** Puts a blocked spot back: one tap for the same permission (#327). */
export const unblockSpotAction = action(
  {
    permission: 'bookings.block',
    input: Unblock,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId: block } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'block.remove', reservationId: block, reason: 'block_lifted' },
    )
  },
)

// ───────────────────────────── taking and changing a booking (#328) ─────────────────────────────

/** An hour on the venue's clock, `HH:mm`: the night it belongs to is the form's own. */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const spotList = z.array(idSchema('sp')).max(40)
const partyCount = z.number().int().min(1).max(500)

const Checks = z.strictObject({
  venueId,
  day,
  time: hhmm,
  until: hhmm.nullable().optional(),
  partySize: partyCount.nullable().optional(),
  name: z.string().max(80).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  spotIds: spotList,
  reservationId: idSchema('rv').optional(),
})

/**
 * What the booking form is told while it is typed: the warnings that never block a save (more
 * guests than seats, the same name or phone twice that night, an hour outside the venue's hours),
 * and the two things the write would refuse — a spot somebody holds, a night that cannot be
 * written — so she sees them before Save rather than after.
 */
export const bookingChecksAction = action(
  {
    permission: 'bookings.see',
    input: Checks,
    venue: (input) => input.venueId,
    refused: unchecked,
    event: 'reservation_checks_failed',
  },
  async ({
    input,
  }): Promise<{ readonly ok: true; readonly checks: RvChecksView } | { readonly ok: false }> => {
    const {
      venueId: id,
      day: night,
      time,
      until,
      partySize,
      name,
      phone,
      spotIds,
      reservationId,
    } = input
    try {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      const clock = (at: string) =>
        localInstant(night, at, scope.venue.timezone, scope.venue.serviceDayEndsAt)
      const result = await loadBookingChecks(scope, {
        day: night,
        startsAt: clock(time),
        endsAt: until == null ? null : clock(until),
        partySize: partySize ?? null,
        name: name ?? null,
        phone: phone ?? null,
        spotIds,
        ...(reservationId === undefined ? {} : { reservationId }),
      })
      return result.ok ? result : REFUSED
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      logError('reservation_checks_failed', error)
      return REFUSED
    }
  },
)

const Save = z.strictObject({
  venueId,
  /** Present when an existing booking is being changed. */
  reservationId: idSchema('rv').optional(),
  /** The version the form was opened on, for an existing booking. */
  version: z.iso.datetime().optional(),
  day,
  time: hhmm,
  until: hhmm.nullable().optional(),
  name: z.string().trim().min(1).max(80),
  phone: z.string().trim().max(40).nullable().optional(),
  partySize: partyCount,
  spotIds: spotList,
  note: z.string().trim().max(500).nullable().optional(),
  reason: z.enum(BOOKING_REASONS).nullable().optional(),
  /** On an edit: which of name and phone the person actually changed. Left alone, they stay. */
  changed: z.strictObject({ name: z.boolean(), phone: z.boolean() }).optional(),
  /** A new booking's "Save to the regulars" tick (#333); it needs a phone, the record's key. */
  saveAsRegular: z.boolean().optional(),
  pin,
})

const Booked = z.strictObject({ venueId, reservationId: idSchema('rv'), pin })

/** What happens to the money on a booking at a cancel or a delete (#584); absent: none on it. */
const MoneyAnswer = z.enum(['kept', 'to_give_back', 'given_back'])

/** A cancel or a delete, with its answer to the money question where the booking has money. */
const BookedWithMoney = Booked.extend({ money: MoneyAnswer.optional() })

const Copy = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  day,
  time: hhmm,
  until: hhmm.nullable().optional(),
  spotIds: spotList,
  pin,
})

/** The hours of a night as instants, on the venue's own clock and service day (D45). */
function instantsOf(
  venue: { readonly timezone: string; readonly serviceDayEndsAt: string },
  night: string,
  time: string,
  until: string | null | undefined,
) {
  const at = (hour: string) =>
    localInstant(night, hour, venue.timezone, venue.serviceDayEndsAt).toISOString()
  return { startsAt: at(time), endsAt: until == null ? null : at(until) }
}

/**
 * Takes a booking, or changes one the form was opened on. The phone and the name are the guest's
 * when there is a number (the record holds them, D140) and the booking's own when there is none;
 * the service path decides which, and refuses a missing phone where the venue requires one. Taking
 * a booking is `bookings.take` and changing one `bookings.edit`, whoever took it — checked inside
 * the transaction, never here.
 *
 * A booking with no spot chosen is a booking (#328): a real one the hostess gives a table later,
 * and #329 marks such a party present on the spots she then picks. The waiting list has its own
 * door (`waiting.add`, from the Waiting view) and is never reached from here — nor by an edit that
 * takes the last spot off a booking, which only takes a spot back and leaves the state alone.
 */
export const saveBookingAction = action(
  {
    permission: 'bookings.take',
    alternative: 'bookings.edit',
    input: Save,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    movable: (input) =>
      input.reservationId === undefined ? ('create' as const) : ('edit' as const),
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const body = input
    const phone =
      body.phone === undefined || body.phone === null || body.phone === '' ? null : body.phone
    if (body.reservationId === undefined) {
      return performReservationWrite({ venueId: body.venueId, ...by }, (venue) => ({
        type: 'reservation.create',
        serviceDate: body.day,
        ...instantsOf(venue, body.day, body.time, body.until),
        kind: 'booking',
        status: 'reserved',
        partySize: body.partySize,
        note: body.note ?? null,
        reason: body.reason ?? null,
        spotIds: body.spotIds,
        ...(phone === null ? { partyLabel: body.name } : { phone, guestName: body.name }),
        ...(body.saveAsRegular === true && phone !== null ? { saveAsRegular: true } : {}),
      }))
    }
    const reservationId = body.reservationId
    const changed = body.changed ?? { name: true, phone: true }
    return performReservationWrite({ venueId: body.venueId, ...by }, (venue) => ({
      type: 'reservation.edit',
      reservationId,
      ...(body.version === undefined ? {} : { expectedVersion: body.version }),
      ...instantsOf(venue, body.day, body.time, body.until),
      partySize: body.partySize,
      note: body.note ?? null,
      // Left out, the reason stays as it was (a stored code the form does not offer is not wiped).
      ...(body.reason === undefined ? {} : { reason: body.reason }),
      spotIds: body.spotIds,
      ...(changed.name ? { name: body.name } : {}),
      ...(changed.phone ? { phone } : {}),
    }))
  },
)

/** Calls a booking off: the guest's doing, so it stays on the night as Cancelled (D135). */
export const cancelBookingAction = action(
  {
    permission: 'bookings.cancel',
    input: BookedWithMoney,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    movable: () => 'cancel' as const,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, money } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.cancel', reservationId, ...(money === undefined ? {} : { money }) },
    )
  },
)

const Confirm = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  spotIds: spotList,
  pin,
})

/**
 * Confirms an online request with the spots the hostess chose (#578): it becomes Reserved, and a
 * spot somebody took meanwhile is refused `spot_taken`, naming the party that holds it.
 */
export const confirmRequestAction = action(
  {
    permission: 'bookings.online',
    input: Confirm,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    movable: () => 'answer' as const,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, spotIds } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.confirm', reservationId, spotIds },
    )
  },
)

/** Declines an online request (#578): it stays on the night as Declined, and the guest is told. */
export const declineRequestAction = action(
  {
    permission: 'bookings.online',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    movable: () => 'answer' as const,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.decline', reservationId },
    )
  },
)

/** Takes a booking out of the book: one that should never have existed. The Log keeps who. */
export const deleteBookingAction = action(
  {
    permission: 'bookings.take',
    alternative: 'bookings.delete_any',
    input: BookedWithMoney,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, money } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.delete', reservationId, ...(money === undefined ? {} : { money }) },
    )
  },
)

/** Brings a deleted booking back; it comes back without a spot somebody took meanwhile. */
export const restoreBookingAction = action(
  {
    permission: 'bookings.delete_any',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.restore', reservationId },
    )
  },
)

/** Copies a booking to another night, with the spots chosen for that night. */
export const copyBookingAction = action(
  {
    permission: 'bookings.take',
    input: Copy,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    movable: () => 'copy' as const,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, day: night, time, until, spotIds } = input
    return performReservationWrite({ venueId: id, ...by }, (venue) => ({
      type: 'reservation.copy',
      reservationId,
      serviceDate: night,
      ...instantsOf(venue, night, time, until),
      spotIds,
    }))
  },
)

/** Marks a party that never came: one tap, a floor tap (D141), and the Undo is putting it back. */
export const noShowAction = action(
  {
    permission: 'bookings.no_show',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.set_status', reservationId, status: 'no_show' },
    )
  },
)

/**
 * The Undo of a no-show: the party goes back to Coming. Also "Put back" on a party the night's end
 * closed (#332), one at a time: an admin's, read from the Log by the service path.
 */
export const putBackAction = action(
  {
    permission: 'bookings.no_show',
    alternative: 'bookings.put_back',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.put_back', reservationId },
    )
  },
)

/**
 * The Undo of putting back a party the night's end closed (#332): it returns to the status the
 * night's end gave it, and is refused once the party has moved since.
 */
export const undoPutBackAction = action(
  {
    permission: 'bookings.put_back',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.undo_put_back', reservationId },
    )
  },
)

// ───────────────────────────────── the door (#329) ─────────────────────────────────

const Arrive = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** The night the party's hours belong to: the row's own, so `until` lands on the right night. */
  day,
  /** The spots they are actually taking, where the hostess moved them at the door. */
  spotIds: spotList.optional(),
  /** "Seat until {time}", where she took the hour the door offered. */
  until: hhmm.nullable().optional(),
  partySize: partyCount.optional(),
  /** Her answer where a table of theirs is already open; never defaulted (#329). */
  sameGuests: z.boolean().optional(),
  pin,
})

const WalkIn = z.strictObject({
  venueId,
  day,
  spotIds: spotList.min(1),
  partySize: partyCount,
  until: hhmm.nullable().optional(),
  name: z.string().trim().max(80).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  sameGuests: z.boolean().optional(),
  pin,
})

const Waiting = z.strictObject({
  venueId,
  /** The night she is writing them down for: the list is one night's (#330). */
  day,
  partySize: partyCount,
  /** A party at the door may have given neither a name nor a number (D137). */
  name: z.string().trim().max(80).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  reason: z.enum(BOOKING_REASONS).nullable().optional(),
  pin,
})

const Guests = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  partySize: partyCount,
  pin,
})

const Free = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** Left out, every spot the party holds is freed. */
  spotIds: spotList.optional(),
  pin,
})

const Hold = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  spotIds: spotList.min(1),
  sameGuests: z.boolean().optional(),
  pin,
})

/** One party's side of a change of tables: the spots the screen saw, and the ones it saves. */
const PartySpots = z.strictObject({
  reservationId: idSchema('rv'),
  from: spotList,
  spotIds: spotList,
})

const ChangeTables = z.strictObject({
  venueId,
  ...PartySpots.shape,
  /** The other party of a swap (#331): both change tables in the one save. */
  swap: PartySpots.optional(),
  sameGuests: z.boolean().optional(),
  pin,
})

const DoorChecks = z.strictObject({
  venueId,
  day: day.optional(),
  /** Left out with a reservation, the party's own spots are read (#329). */
  spotIds: spotList.optional(),
  reservationId: idSchema('rv').optional(),
})

/**
 * What the door is told before it seats anybody: the Tables the spots belong to with their codes
 * and their bills, whoever is on a spot right now, the party holding one later tonight, and the
 * hour to offer as "Seat until {time}". A read; the write asks its own questions again.
 */
export const arrivalChecksAction = action(
  {
    permission: 'bookings.see',
    input: DoorChecks,
    venue: (input) => input.venueId,
    refused: unchecked,
    event: 'arrival_checks_failed',
  },
  async ({
    input,
  }): Promise<
    { readonly ok: true; readonly checks: RvArrivalChecksView } | { readonly ok: false }
  > => {
    const { venueId: id, day: night, spotIds, reservationId } = input
    try {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      if (spotIds === undefined && reservationId === undefined) return REFUSED
      const result = await loadArrivalChecks(scope, {
        ...(spotIds === undefined ? {} : { spotIds }),
        ...(night === undefined ? {} : { day: night }),
        ...(reservationId === undefined ? {} : { reservationId }),
      })
      return result.ok ? result : REFUSED
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      logError('arrival_checks_failed', error)
      return REFUSED
    }
  },
)

// ───────────────────────────── guests and regulars (#333) ─────────────────────────────

const guestId = idSchema('gu')
const OneGuest = z.strictObject({ venueId, guestId })
const Suggest = z.strictObject({ venueId, query: z.string().max(80) })

/** The venue's list of guests, as the person reads it (D140). */
export const guestListAction = action(
  {
    permission: 'guests.see',
    input: GuestList,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'guest_list_failed',
  },
  async ({ input }): Promise<RvAnswer<{ guests: RvGuestListView }>> => {
    return answer('guest_list_failed', async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      return loadGuestList(scope)
    })
  },
)

/** One guest's card: his details, his counts, his recent bookings, and the reader's own note. */
export const guestCardAction = action(
  {
    permission: 'guests.see',
    input: OneGuest,
    venue: (input) => input.venueId,
    refused: unread,
    event: 'guest_card_failed',
  },
  async ({ input }): Promise<RvAnswer<{ card: RvGuestCardView | null }>> => {
    return answer('guest_card_failed', async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      return loadGuestCard(scope, input.guestId)
    })
  },
)

/** The regulars three typed letters suggest in the booking form (D140). */
export const guestSuggestAction = action(
  {
    permission: 'guests.see',
    input: Suggest,
    venue: (input) => input.venueId,
    refused: unchecked,
    event: 'guest_suggest_failed',
  },
  async ({
    input,
  }): Promise<
    | {
        readonly ok: true
        readonly suggestions: readonly {
          readonly id: string
          readonly name: string | null
          readonly phone: string | null
        }[]
      }
    | { readonly ok: false }
  > => {
    try {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      const read = await loadGuestSuggestions(scope, input.query)
      return read.ok ? { ok: true, suggestions: read.suggestions } : REFUSED
    } catch (error) {
      if (error instanceof Error && 'digest' in error) throw error
      logError('guest_suggest_failed', error)
      return REFUSED
    }
  },
)

/**
 * The guests are here: the party goes to Seated and their Tables open for phones (D137). One tap
 * on a floor device (D141), and the Undo is `undoArrivalAction`. `sameGuests` is left out where no
 * table of theirs is open; where one is, leaving it out is refused rather than guessed (#329).
 */
export const arriveAction = action(
  {
    permission: 'bookings.arrive',
    input: Arrive,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const body = input
    return performReservationWrite({ venueId: body.venueId, ...by }, (venue) => ({
      type: 'reservation.arrive',
      reservationId: body.reservationId,
      ...(body.spotIds === undefined ? {} : { spotIds: body.spotIds }),
      ...(body.until === undefined
        ? {}
        : { endsAt: instantsOf(venue, body.day, '00:00', body.until).endsAt }),
      ...(body.partySize === undefined ? {} : { partySize: body.partySize }),
      ...(body.sameGuests === undefined ? {} : { sameGuests: body.sameGuests }),
    }))
  },
)

/**
 * Somebody nobody booked, put straight on a spot: a walk-in line of the night, Seated from the
 * start, with its Tables open. A name is optional (and where there is a number the guest record
 * holds both, D140); at the door the hostess usually has neither.
 */
export const seatWalkInAction = action(
  {
    permission: 'bookings.arrive',
    input: WalkIn,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const body = input
    const phone =
      body.phone === undefined || body.phone === null || body.phone === '' ? null : body.phone
    const name =
      body.name === undefined || body.name === null || body.name === '' ? null : body.name
    return performReservationWrite({ venueId: body.venueId, ...by }, (venue) => ({
      type: 'reservation.seat_walk_in',
      serviceDate: body.day,
      spotIds: body.spotIds,
      partySize: body.partySize,
      ...(body.until === undefined
        ? {}
        : { endsAt: instantsOf(venue, body.day, '00:00', body.until).endsAt }),
      note: body.note ?? null,
      ...(body.sameGuests === undefined ? {} : { sameGuests: body.sameGuests }),
      ...(phone === null
        ? name === null
          ? {}
          : { partyLabel: name }
        : { phone, ...(name === null ? {} : { guestName: name }) }),
    }))
  },
)

/**
 * A party written down on the night's waiting list (#330, D137): the one door onto the list, from
 * the Waiting view itself. No hour and no spot — a party on the list waits from the moment it is
 * written down, and is seated by being given a spot (#329's arrival). A name is optional, and so is
 * a number; where there is one the guest record holds both (D140). A booking with no spot yet is a
 * booking and is taken on the booking form (#328), never here.
 */
export const addWaitingAction = action(
  {
    permission: 'bookings.waiting',
    input: Waiting,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const body = input
    const phone =
      body.phone === undefined || body.phone === null || body.phone === '' ? null : body.phone
    const name =
      body.name === undefined || body.name === null || body.name === '' ? null : body.name
    return performReservationWrite(
      { venueId: body.venueId, ...by },
      {
        type: 'waiting.add',
        serviceDate: body.day,
        partySize: body.partySize,
        note: body.note ?? null,
        reason: body.reason ?? null,
        ...(phone === null
          ? name === null
            ? {}
            : { partyLabel: name }
          : { phone, ...(name === null ? {} : { guestName: name }) }),
      },
    )
  },
)

/**
 * More guests joined, or fewer came: the count of a party already sitting. It is the count only —
 * nothing about their table changes, and a sent order they have ordered is not touched (#329).
 */
export const setGuestsAction = action(
  {
    permission: 'bookings.arrive',
    input: Guests,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, partySize } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.set_guests', reservationId, partySize },
    )
  },
)

/**
 * The Undo of an arrival: the party goes back where it was, and the tables this very arrival opened
 * close again. Only within the floor's own undo window, and never over a bill being paid (#329).
 */
export const undoArrivalAction = action(
  {
    permission: 'bookings.arrive',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.undo_arrival', reservationId },
    )
  },
)

/**
 * They have gone: the spots go back to the plan and the codes of their Tables close. A table whose
 * payment is on the way is refused and names it, because ending that sitting would cut a card form
 * off mid-payment (#329). The bill itself is never read to decide (D134): the screen warns about an
 * open bill first, and the party keeps its status either way (D136).
 */
export const freeSpotsAction = action(
  {
    permission: 'bookings.tables',
    input: Free,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, spotIds } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.release_spots',
        reservationId,
        ...(spotIds === undefined ? {} : { spotIds }),
      },
    )
  },
)

// ───────────────────────────── the pay rule a party carries (#334) ─────────────────────────────

const PayRule = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** On the bill, pay first, or null — the club's own rule (D122 §5, D135). */
  rule: z.enum(['on_bill', 'pay_first']).nullable(),
  /** The version the sheet was read on; a save over a newer one is refused `reservation_stale`. */
  expectedVersion: z.iso.datetime().optional(),
  pin,
})

/**
 * Sets the pay rule this party carries, or takes it away so the club's own rule applies again
 * (#334, D135). It is one level of D122 §5's resolution — under a table's own setting and over the
 * bar's — and it holds for this sitting only. No amount and no payment: the reservation's money
 * record stays empty in part 1 (D136). Its own permission, `booking_money.rule`, which a venue
 * may give a hostess, is checked inside the transaction; on a shared device the PIN falls on it
 * (D141), and the Log keeps who set it and what it was.
 */
export const setPayRuleAction = action(
  {
    permission: 'booking_money.rule',
    input: PayRule,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, rule, expectedVersion } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.set_pay_rule',
        reservationId,
        rule,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      },
    )
  },
)

const PrepaymentAmount = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** What Confirm takes, minor units of the venue's currency (rule 8). */
  amountMinor: z.number().int().min(1).max(1_000_000),
  pin,
})

/**
 * Changes what a booking's prepayment takes at Confirm (#582): at most what the card holds, and at
 * least the smallest amount the venue's payment account takes, which is read here from the
 * provider's declared minimum and handed to the command (core reaches no provider).
 */
export const setPrepaymentAmountAction = action(
  {
    permission: 'booking_money.rule',
    input: PrepaymentAmount,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, amountMinor } = input
    const scope = await scopeOf(id)
    if (scope === null) return { ok: false, error: 'venue_missing' }
    const terms = await prepaymentTermsOf(scope.tenantId, scope.venue)
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.prepayment_amount',
        reservationId,
        amountMinor,
        providerMinimumMinor: terms.minimumMinor,
      },
    )
  },
)

const RecordMoney = z
  .strictObject({
    venueId,
    reservationId: idSchema('rv'),
    /** The amount, minor units of the venue's currency (rule 8). */
    amountMinor: z.number().int().min(1).max(1_000_000).optional(),
    method: z.enum(['cash', 'card', 'bank_transfer']).optional(),
    returned: z.enum(['none', 'kept', 'to_give_back', 'given_back']).optional(),
    pin,
  })
  .refine(
    (value) =>
      (value.amountMinor === undefined) === (value.method === undefined) &&
      (value.amountMinor !== undefined || value.returned !== undefined),
  )

/**
 * "Record money…" on a reservation's sheet (#584): the money on it by hand (an amount and how it
 * came), or what became of it. Money that came online keeps its amount and how it came.
 */
export const recordReservationMoneyAction = action(
  {
    permission: 'booking_money.record',
    input: RecordMoney,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, amountMinor, method, returned } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.record_money',
        reservationId,
        ...(amountMinor === undefined ? {} : { amountMinor }),
        ...(method === undefined ? {} : { method }),
        ...(returned === undefined ? {} : { returned }),
      },
    )
  },
)

/**
 * "Deducted in the POS" on Tonight's table sheet (D180): the waiter says the seated party's
 * prepayment came off its bill in the POS. Only a Log entry naming who said it; the app's reserve
 * on the party's bill stays until the bill is gone or the sitting ends. `booking_money.till`, and
 * four digits on a shared device.
 */
export const deductedAtPosAction = action(
  {
    permission: 'booking_money.till',
    input: Booked,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.deducted_at_pos', reservationId },
    )
  },
)

const SendPaymentLink = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** The guest's email, typed where the record holds none or holds another; null keeps it. */
  email: z.string().trim().max(200).pipe(z.email()).nullable(),
  pin,
})

/**
 * "Send payment link" (#583): the guest gets an email with his own booking link, where he pays the
 * prepayment as on the booking page (Turnstile first). The link's token is worked out here from the
 * guest link's key and only its hash goes to the command; without the key, the platform's gate or
 * the venue's card payments there is no link to send. `booking_money.link`, checked inside; the
 * Log names who.
 */
export const sendPaymentLinkAction = action(
  {
    permission: 'booking_money.link',
    input: SendPaymentLink,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, email } = input
    const scope = await scopeOf(id)
    if (scope === null) return { ok: false, error: 'venue_missing' }
    const key = serverEnv().GUEST_LINK_KEY
    if (key === undefined) return { ok: false, error: 'link_unavailable' }
    const terms = await prepaymentTermsOf(scope.tenantId, scope.venue)
    if (!terms.allowed) return { ok: false, error: 'prepayment_off' }
    if (!terms.payingOn) return { ok: false, error: 'paying_not_set_up' }
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.send_payment_link',
        reservationId,
        tokenHash: guestLinkTokenHash(guestLinkToken(key, reservationId)),
        email,
      },
    )
  },
)

const PaidInCash = z.strictObject({
  venueId,
  reservationId: idSchema('rv'),
  /** The amount the confirmation named, minor units (rule 8): a changed amount is refused. */
  amountMinor: z.number().int().min(1).max(1_000_000),
  pin,
})

/**
 * "Paid in cash" (#583): the prepayment is recorded as paid at the venue, the amount the
 * confirmation named; a card form still open is closed. No table's bill is touched.
 * `booking_money.cash`, checked inside; the Log names who.
 */
export const paidInCashAction = action(
  {
    permission: 'booking_money.cash',
    input: PaidInCash,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, amountMinor } = input
    return performReservationWrite(
      { venueId: id, ...by },
      { type: 'reservation.paid_in_cash', reservationId, amountMinor },
    )
  },
)

const CloseUnresolved = z.strictObject({ venueId, reservationId: idSchema('rv') })

/**
 * "Close as unresolved" (#661): a prepayment whose payment never settled, 7 days past its capture
 * deadline, is closed in Restro only; nothing is sent to the payment provider, whose dashboard
 * says how it ended. An owner's (`settings.connect_payments`) on a fresh sign-in, as disconnecting
 * the provider is: no PIN is ever taken here, and a shared device is answered
 * `own_sign_in_required`.
 */
export const closeUnresolvedPrepaymentAction = action(
  {
    permission: 'booking_money.close',
    input: CloseUnresolved,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed)
    const { venueId: id, reservationId } = input
    return ownSignInOnly(
      await performReservationWrite(
        { venueId: id, ...by },
        { type: 'reservation.prepayment_close_unresolved', reservationId },
      ),
    )
  },
)

const SaveGuest = z.strictObject({
  venueId,
  /** Present when a guest already on the list is changed. */
  guestId: guestId.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  phone: z.string().trim().min(6).max(40).optional(),
  email: z.string().trim().max(200).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  regular: z.boolean().optional(),
  archived: z.boolean().optional(),
  pin,
})

/**
 * Adds a regular, changes a guest, archives or restores one: `guest.save`, "working tonight's
 * reservations" (#333), with the PIN on a shared device because it touches a guest's details
 * (D141). A number another guest already has is refused `guest_exists` with that guest's id.
 */
export const saveGuestAction = action(
  {
    permission: 'guests.edit',
    input: SaveGuest,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, regular, ...fields } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'guest.save',
        ...fields,
        ...(regular === undefined ? {} : { isRegular: regular }),
      },
    )
  },
)

/**
 * The Undo of "Free": the party takes the same spots again, and because it is still sitting the
 * codes of their Tables open again — a new sitting, since the one its guests left was ended when
 * the table was freed (#329).
 */
export const holdSpotsAction = action(
  {
    permission: 'bookings.tables',
    input: Hold,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, spotIds, sameGuests } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.hold_spots',
        reservationId,
        spotIds,
        ...(sameGuests === undefined ? {} : { sameGuests }),
      },
    )
  },
)

/**
 * "Change tables" (#331, D137): the party's spots become the ones saved, and in a swap the other
 * party's too, in one write; a sitting party's codes follow. A bill left on a table it leaves stays
 * there (D110): the answer names those tables so the screen can say "move it at the till". Only a
 * venue with a till ever has a bill (a sent order placed to it, or the till's own reading), so a
 * hand-made venue never gets the line (#331's plan).
 */
export const changeTablesAction = action(
  {
    permission: 'bookings.tables',
    input: ChangeTables,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed, input.pin)
    const { venueId: id, reservationId, from, spotIds, swap, sameGuests } = input
    return performReservationWrite(
      { venueId: id, ...by },
      {
        type: 'reservation.change_tables',
        reservationId,
        from,
        spotIds,
        ...(swap === undefined ? {} : { swap }),
        ...(sameGuests === undefined ? {} : { sameGuests }),
      },
    )
  },
)

const PrivateNote = z.strictObject({
  venueId,
  guestId,
  /** The note on the person's own list; null takes the guest off it. */
  note: z.string().trim().min(1).max(500).nullable(),
})

/**
 * Keeps a guest on the person's own private list with a note, or takes him off it (D140). Only
 * the person's own sign-in reaches it (`settings.guests`): no PIN is ever taken here.
 */
export const privateNoteAction = action(
  {
    permission: 'guests.notes_edit',
    input: PrivateNote,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed)
    const { venueId: id, guestId: guest, note } = input
    return ownSignInOnly(
      await performReservationWrite(
        { venueId: id, ...by },
        { type: 'guest.private_note', guestId: guest, note },
      ),
    )
  },
)

/**
 * A settings-class write is never answered with the PIN pad (D141): where a shared device would ask
 * for four digits, the answer is that it needs the person's own sign-in.
 */
function ownSignInOnly(result: RvWriteResult): RvWriteResult {
  return !result.ok && result.error === 'pin_required'
    ? { ok: false, error: 'own_sign_in_required' }
    : result
}

/**
 * Erases a guest's details (D140, D83): an update through the service write path, never a
 * deletion. Settings-class and a fresh sign-in (D141): no PIN is ever taken here, and a shared
 * device is answered `own_sign_in_required`.
 */
export const eraseGuestAction = action(
  {
    permission: 'guests.erase',
    input: OneGuest,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused: refused,
    event: WRITE_FAILED,
  },
  async ({ input, ...allowed }): Promise<RvWriteResult> => {
    const by = acting(allowed)
    return ownSignInOnly(
      await performReservationWrite(
        { venueId: input.venueId, ...by },
        { type: 'guest.erase', guestId: input.guestId },
      ),
    )
  },
)
