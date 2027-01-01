// Tonight's floor (ticket #323; D134, D135, D137, D138, D140, D141): the status moves, the spots a
// party holds, the waiting list and the blocks. `reservations.tonight` for the hostess's taps,
// `reservations.block` for a block — a tap, never a settings change, so a PIN on a shared device
// reaches them (D141).
//
// **The bill is still not here** (D134, log 1.44): nothing in this module reads a bill, a payment
// or a sent order, and a POS bill closing changes nothing. A party whose bill closed stays Seated
// and keeps its spots held until the night ends, unless its own end time says otherwise or staff
// free them — which is why `holdsSpotNow` and not a sitting is what the floor plan reads.
//
// What the module does now touch, through `arrive.ts` and nothing else, is the table **code**: a
// party marked finished, a no-show or called off while it sits has its tables closed, because the
// phones at a table whose party has gone must not keep ordering onto its bill (#329). The door
// itself — Arrived, a walk-in, more guests, the undo, holding and freeing spots — lives in
// `arrive.ts`, which is where the open path ordering already uses is reached from.

import { logEntries, reservations } from '@restro/db'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { sortKeyBetween } from '../../sort-keys'
import type { ServiceTx } from '../definition'
import { accepted, refused, type ServiceResult } from '../results'
import { closeTablesForEnding, tableWorkDetails } from './arrive'
import {
  cancelReservation,
  claimSpots,
  createReservation,
  openReservation,
  reclaimSpots,
  releaseHeldSpots,
  writeHeldSpots,
} from './book'
import { guestEmailOwed } from './guest-email'
import { moneyQuestion, readMoney } from './money'
import { lockReservation, nextQueueKey, type Reservation, refuse, spotsOfReservation } from './rows'
import {
  endedByNightEnd,
  isEndStatus,
  moveStatus,
  PUT_BACK_REASON,
  PUT_BACK_UNDONE_REASON,
  putBack,
  type ReservationStatus,
  type StatusEntry,
  undoPutBack as undoPutBackMove,
} from './status'

/**
 * Moves a reservation to another status (D135's machine). The move itself is the rule module's
 * (`moveStatus`), so a move the machine does not allow is refused `status_move_not_allowed` and
 * never written halfway.
 *
 * **Seating is not one of its moves**: marking a party present opens its table's codes, so it is
 * `reservation.arrive`'s own command (`arrive.ts`) and asking for Seated here is refused. An end
 * status frees the party's spots, closes the codes of the tables it was at, and stamps the end;
 * leaving the waiting list drops the queue key.
 */
export async function setReservationStatus(
  stx: ServiceTx,
  command: {
    readonly reservationId: string
    readonly status: ReservationStatus
    readonly reason?: string | null
  },
): Promise<ServiceResult> {
  // Seating has a command of its own because it opens a table; there is no second seat path here.
  if (command.status === 'seated') return refuse('invalid_command')
  // The codes close before the party is locked: a sitting's rank comes long before a
  // reservation's, so the other way around would throw `LockOrderError` (`lock-order.ts`).
  const closing = await closeTablesForEnding(stx, command.reservationId, command.status)
  if (!closing.ok) return refused(null, closing.code, closing.details)
  const open = await openReservation(stx, command.reservationId)
  if (!open.ok) return refuse(open.code)
  const { reservation } = open
  const from = reservation.status as ReservationStatus
  // Somebody moved the party between the peek and the lock, so what was closed is not what this
  // move would be ending. Nothing is written and the savepoint takes the closing back with it.
  if (closing.close.wasSeated && from !== 'seated') return refuse('spots_changed')
  if (from === command.status) {
    return accepted(null, {
      details: { reservationId: reservation.id, status: from, changed: false },
    })
  }
  // A request becomes Reserved only by Confirm, which claims its spots and emails the guest
  // (`reservation.confirm`, #578): a bare status move would do neither.
  if (from === 'requested' && command.status === 'reserved') {
    return refuse('status_move_not_allowed')
  }
  const move = moveStatus(from, command.status)
  if (!move.ok) return refuse(move.code)
  const to = move.status
  // Money on it is asked about at a cancel (#584), which this door has no answer for: the Cancel
  // button's own command asks it.
  if (to === 'cancelled') {
    const unanswered = moneyQuestion(reservation, await readMoney(stx.tx, reservation), undefined)
    if (unanswered !== null) return unanswered
  }
  // Calling a booking off is the Cancel button's act whichever door it comes through: whoever works
  // tonight's reservations may (D135 13.18, S20 of the 11-18 screen review), and on a shared device
  // it takes the PIN, because a move to Cancelled is the venue's `cancel` line, not a tap
  // (`pinFallActionOf`).
  const freed = isEndStatus(to) ? await releaseHeldSpots(stx, reservation.id) : []
  await stx.tx
    .update(reservations)
    .set({
      status: to,
      queueKey: to === 'waiting' ? reservation.queueKey : null,
      endedAt: isEndStatus(to) ? sql`now()` : null,
      reason: command.reason ?? reservation.reason,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  await stx.log({
    kind: 'reservation.status',
    reservationId: reservation.id,
    guestId: reservation.guestId ?? undefined,
    fromState: from,
    toState: to,
    reason: command.reason ?? undefined,
    details: { freed: freed.join(','), ...tableWorkDetails(closing.close.work) },
  })
  // Cancelled through this door is the Cancel button's act too (above), so the guest is told the
  // same way (#576).
  const email =
    to === 'cancelled' ? await guestEmailOwed(stx, reservation, 'reservation_cancelled') : {}
  return accepted(null, {
    details: {
      reservationId: reservation.id,
      status: to,
      changed: true,
      ...tableWorkDetails(closing.close.work),
      ...email,
    },
  })
}

/** A party's status lines in the Log, oldest first, with the spots each one freed. */
async function statusLines(
  stx: ServiceTx,
  reservationId: string,
): Promise<(StatusEntry & { readonly freed: readonly string[] })[]> {
  const rows = await stx.tx
    .select({
      fromState: logEntries.fromState,
      toState: logEntries.toState,
      reason: logEntries.reason,
      details: logEntries.details,
    })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.reservationId, reservationId),
        eq(logEntries.kind, 'reservation.status'),
      ),
    )
    .orderBy(asc(logEntries.seq))
  return rows.map((row) => {
    const freed = row.details.freed
    return {
      fromState: row.fromState,
      toState: row.toState,
      reason: row.reason,
      freed: typeof freed === 'string' && freed !== '' ? freed.split(',') : [],
    }
  })
}

/**
 * Puts one party back (D135, D138): a no-show back to Reserved, a party nobody seated back onto the
 * waiting list. A party going back to the queue joins its end, because the place he had is gone —
 * the hostess moves him up if she means to. The spots its end freed are claimed again where nobody
 * has taken them since; where somebody has, the party comes back without them and the result says
 * so (`spotsLost`), as a restore does.
 *
 * Who may put it back depends on who ended it, read from the Log (D141): a hostess's own No-show
 * is her tap to undo, but a party **the night's end** marked is an admin's, one at a time (D138:
 * "put back one at a time by an admin") — the booking book's key, `reservations.manage`. There is
 * no bulk form of this command. It touches no table: a party still at its table keeps its code.
 */
export async function putBackReservation(
  stx: ServiceTx,
  command: { readonly reservationId: string },
): Promise<ServiceResult> {
  const open = await openReservation(stx, command.reservationId)
  if (!open.ok) return refuse(open.code)
  const { reservation, night } = open
  const from = reservation.status as ReservationStatus
  const move = putBack(from)
  if (!move.ok) return refuse(move.code)
  const lines = await statusLines(stx, reservation.id)
  const byNightEnd = endedByNightEnd(lines, from)
  if (!stx.may(byNightEnd ? 'bookings.put_back' : 'bookings.no_show')) {
    return refuse('permission_denied')
  }
  const to = move.status
  const spots = await reclaimSpots(
    stx,
    reservation,
    lines.at(-1)?.freed ?? [],
    night.settings.turnMinutes,
  )
  await stx.tx
    .update(reservations)
    .set({
      status: to,
      endedAt: null,
      endedByNight: false,
      queueKey: to === 'waiting' ? await nextQueueKey(stx, reservation.serviceDate) : null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  await stx.log({
    kind: 'reservation.status',
    reservationId: reservation.id,
    guestId: reservation.guestId ?? undefined,
    fromState: from,
    toState: to,
    reason: PUT_BACK_REASON,
    details: {
      spots: spots.back.join(','),
      spotsLost: spots.lost,
      spotsWhy: spots.why,
      nightEnd: byNightEnd,
    },
  })
  return accepted(null, {
    details: {
      reservationId: reservation.id,
      status: to,
      spots: spots.back.join(','),
      spotsLost: spots.lost,
      spotsWhy: spots.why,
    },
  })
}

/**
 * The Undo of one "Put back" of a party the night's end marked (#332): the toast's button, never a
 * bulk form. The party goes back to the status the night's end gave it, read from the Log
 * (`undoPutBack`), and the spots the put back claimed are freed again. A hostess's own No-show put
 * back is refused here: its undo is her own tap again.
 */
export async function undoPutBack(
  stx: ServiceTx,
  command: { readonly reservationId: string },
): Promise<ServiceResult> {
  const open = await openReservation(stx, command.reservationId)
  if (!open.ok) return refuse(open.code)
  const { reservation } = open
  const from = reservation.status as ReservationStatus
  const lines = await statusLines(stx, reservation.id)
  const move = undoPutBackMove(from, lines)
  if (!move.ok) return refuse(move.code)
  const to = move.status
  const freed = await releaseHeldSpots(stx, reservation.id)
  await stx.tx
    .update(reservations)
    .set({
      status: to,
      queueKey: null,
      endedAt: sql`now()`,
      // The undo returns the party to the status the night's end gave it: it is the night's again.
      endedByNight: true,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  await stx.log({
    kind: 'reservation.status',
    reservationId: reservation.id,
    guestId: reservation.guestId ?? undefined,
    fromState: from,
    toState: to,
    reason: PUT_BACK_UNDONE_REASON,
    details: { freed: freed.join(',') },
  })
  return accepted(null, { details: { reservationId: reservation.id, status: to } })
}

/**
 * Puts a walk-in on the waiting list (D137: the list is a queue, not a table of its own). The party
 * is a reservation of the walk-in kind with the Waiting status and a fractional queue key, so a
 * reorder touches one row and the statuses and the overlap rule are the same ones as everywhere.
 */
export async function addToWaitingList(
  stx: ServiceTx,
  command: {
    readonly serviceDate: string
    readonly partySize: number
    readonly partyLabel?: string
    readonly phone?: string
    readonly guestName?: string
    readonly guestId?: string
    readonly note?: string | null
    readonly reason?: string | null
  },
): Promise<ServiceResult> {
  return await createReservation(stx, {
    serviceDate: command.serviceDate,
    // A walk-in waits from the moment he is written down, so his hour is now.
    startsAt: stx.now.toISOString(),
    kind: 'walk_in',
    status: 'waiting',
    partySize: command.partySize,
    partyLabel: command.partyLabel,
    phone: command.phone,
    guestName: command.guestName,
    guestId: command.guestId,
    note: command.note ?? null,
    // The occasion, where the booking form it came from asked for one (#330): a party put on the
    // list instead of onto a spot keeps what she typed.
    reason: command.reason ?? null,
    queueKey: await nextQueueKey(stx, command.serviceDate),
  })
}

/**
 * Moves a waiting party in the queue, between the two it is dropped between. One row changes: the
 * fractional key is what the queue is ordered by, in the same byte order the database sorts it in.
 */
export async function reorderWaitingList(
  stx: ServiceTx,
  command: {
    readonly reservationId: string
    readonly afterId?: string | null
    readonly beforeId?: string | null
  },
): Promise<ServiceResult> {
  const open = await openReservation(stx, command.reservationId)
  if (!open.ok) return refuse(open.code)
  const { reservation } = open
  if (reservation.status !== 'waiting') return refuse('status_move_not_allowed')
  const after = await neighbourKey(stx, command.afterId ?? null)
  const before = await neighbourKey(stx, command.beforeId ?? null)
  if (after === 'missing' || before === 'missing') return refuse('reservation_missing')
  // The two neighbours as the queue has them: a pair named the wrong way around is a mistake on the
  // caller's side, not a key to invent, so it is refused rather than squeezed in somewhere.
  if (after !== null && before !== null && !(after < before)) return refuse('invalid_command')
  const queueKey = sortKeyBetween(after, before)
  await stx.tx
    .update(reservations)
    .set({ queueKey, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  await stx.log({
    kind: 'reservation.changed',
    reservationId: reservation.id,
    toState: 'waiting',
    reason: 'reordered',
    details: { queueKey },
  })
  return accepted(null, {
    details: { reservationId: reservation.id, queueKey },
  })
}

/** The queue key of a neighbour the reorder names, null for the list's edge, 'missing' for a typo. */
async function neighbourKey(
  stx: ServiceTx,
  reservationId: string | null,
): Promise<string | null | 'missing'> {
  if (reservationId === null) return null
  const [row] = await stx.tx
    .select({ queueKey: reservations.queueKey })
    .from(reservations)
    .where(
      and(
        eq(reservations.id, reservationId),
        eq(reservations.venueId, stx.venueId),
        eq(reservations.status, 'waiting'),
        isNull(reservations.deletedAt),
      ),
    )
  if (row === undefined) return 'missing'
  return row.queueKey
}

/** What a block is saved with (D137: a block is a reservation of its own kind). */
export interface BlockSaveCommand {
  readonly reservationId?: string
  readonly serviceDate: string
  readonly startsAt: string
  readonly endsAt?: string | null
  readonly spotIds: readonly string[]
  readonly reason?: string | null
  readonly note?: string | null
}

/**
 * Blocks spots for a stretch of a night, or changes a block already there: a reservation of the
 * block kind, with nobody coming, which the overlap rule keeps everything else off. A block is
 * never seated and never counted as a no-show (its status check in the schema says so).
 *
 * A block is checked against every night it covers, not only its first (`claimSpots`' `block`).
 * Changing one still on from a past night is tonight's work, as lifting it is (`blockNight`).
 */
export async function saveBlock(stx: ServiceTx, command: BlockSaveCommand): Promise<ServiceResult> {
  if (command.reservationId === undefined) {
    return await createReservation(stx, {
      serviceDate: command.serviceDate,
      startsAt: command.startsAt,
      endsAt: command.endsAt ?? null,
      kind: 'block',
      status: 'reserved',
      spotIds: command.spotIds,
      reason: command.reason ?? null,
      note: command.note ?? null,
    })
  }
  const existing = await lockReservation(stx, command.reservationId)
  if (existing === null || existing.deletedAt !== null) return refuse('reservation_missing')
  if (existing.kind !== 'block') return refuse('kind_not_allowed')
  const nightDate = blockNight(stx, existing)
  const open = await openReservation(stx, existing.id, { night: () => nightDate })
  if (!open.ok) return refuse(open.code)
  const { reservation, night } = open
  const startsAt = new Date(command.startsAt)
  const endsAt = command.endsAt == null ? null : new Date(command.endsAt)
  const kept = new Set(command.spotIds)
  const dropped = (await spotsOfReservation(stx, reservation.id))
    .map((row) => row.spotId)
    .filter((spotId) => !kept.has(spotId))
  if (dropped.length > 0) await releaseHeldSpots(stx, reservation.id, dropped)
  const grant = await claimSpots(
    stx,
    {
      reservationId: reservation.id,
      spotIds: command.spotIds,
      // The night the change is checked from, and locked: later nights' locks then follow it in
      // date order.
      serviceDate: nightDate,
      startsAt,
      endsAt,
      turnMinutes: reservation.turnMinutes,
    },
    night.settings.turnMinutes,
    { block: true },
  )
  if (!grant.ok) return refused(null, grant.code, { ...grant.details })
  await writeHeldSpots(stx, reservation.id, command.spotIds, grant.stretch, endsAt !== null)
  await stx.tx
    .update(reservations)
    .set({
      startsAt,
      endsAt,
      reason: command.reason ?? reservation.reason,
      note: command.note === undefined ? reservation.note : command.note,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  await stx.log({
    kind: 'reservation.changed',
    reservationId: reservation.id,
    toState: 'reserved',
    reason: 'block_changed',
    details: { spots: command.spotIds.join(','), dropped: dropped.join(',') },
  })
  return accepted(null, { details: { reservationId: reservation.id } })
}

/**
 * Lifts a block: the spots are free again, and the line ends as a cancellation of the block.
 *
 * A block still on outlives the night it was made on (D137: "on until removed"), so lifting it is
 * work on tonight's floor, and the night whose writability is checked is tonight's — not the
 * block's own first night, which has passed and would refuse `night_passed` for ever (C3 of the
 * 11-18 screen review). A block whose dates ran out on a past night is that night's record and
 * stays as the past is kept (D135).
 */
export async function removeBlock(
  stx: ServiceTx,
  command: { readonly reservationId: string; readonly reason?: string | null },
): Promise<ServiceResult> {
  const existing = await lockReservation(stx, command.reservationId)
  if (existing === null || existing.deletedAt !== null) return refuse('reservation_missing')
  if (existing.kind !== 'block') return refuse('kind_not_allowed')
  return await cancelReservation(
    stx,
    { reservationId: existing.id, reason: command.reason ?? 'block_lifted' },
    { block: true, night: (line) => blockNight(stx, line) },
  )
}

/**
 * The night a change to a block is checked against: tonight's for a block still on from a past
 * night (C3), its own night otherwise. Shared by changing (`saveBlock`) and lifting (`removeBlock`).
 */
function blockNight(stx: ServiceTx, line: Reservation): string {
  return line.serviceDate < stx.serviceDate && blockStillOn(line, stx.now)
    ? stx.serviceDate
    : line.serviceDate
}

/** A block that still keeps its spots at `now`: not lifted, and with no end or one still ahead. */
function blockStillOn(line: Reservation, now: Date): boolean {
  return line.status === 'reserved' && (line.endsAt === null || line.endsAt > now)
}
