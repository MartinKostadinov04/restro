// A prepaid party's credit, and the reserve that keeps it covered (D180, ticket #648). Maria's party
// prepaid €200 and orders €540: without the reserve the app would let the party pay all €540 on
// their phones, €740 in all. The guard is always on, and it is ours alone: the POS sees nothing of it
// (rule 7), and it only ever refuses a payment (rule 5's direction).
//
// **The credit** is what the club holds of the party's money and has not yet deducted: the money
// record of the reservation (#584), read through `readMoney`, so money taken online and money
// recorded by hand are one record and never counted twice. The provider's refunds come off
// (`moneyHeldMinor`); money given back is no credit; a held prepayment Confirm made due counts,
// because it is taken whatever happens. What was deducted comes off too: the advance a payment took
// off the bill through the app (D181, `deductedMinorOf`), while that payment holds it. Never
// negative, integer minor units (rule 8).
//
// **The party** is every reservation seated at the phone's table in its open sitting, and every
// table those parties hold in theirs (`partyHoldsAt`, the linked group's own boundary), widened
// until it closes: a table two parties share joins both, so one party's credit is never covered
// twice by the same lines. A table with no open sitting holds nobody.
//
// **The reserve** refuses a payment that would leave the party's open lines worth less than the
// credit (`prepayment_reserved`). On amounts, never on which lines: ticking lines one by one meets
// the same refusal, and guests may pay their own items while enough remains. A line another payment
// claims, or one a captured payment of the party's sittings paid, is not open; a bill being paid
// whole leaves nothing; a table whose bill was not read in its sitting adds nothing (rule 6: an
// unread bill concludes nothing, so it can never let a payment through).
//
// Reads only. `startPayment` locks the parties' reservations `FOR SHARE` after its own locks (the
// ledger's order: payment, then reservation), so a money write cannot land between the check and
// the payment. The reserve ends by itself when the party's bill is gone or the sitting ends.

import {
  billReadings,
  guests,
  paymentLines,
  payments,
  type ReadTx,
  reservationSpots,
  reservations,
  sittings,
  spots,
} from '@restro/db'
import { and, asc, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm'

import { addMinor, sumSignedMinor } from '../../money'
import { parseStoredBills, type StoredBill } from '../bill'
import { partyHoldsAt, tablesOfParty } from './linked-group'
import { deductedMinorOf, prepaidCreditMinor, readMoney } from './money'

export {
  ADVANCE_FREEING_STATES,
  deductedMinorOf,
  NOTHING_DEDUCTED_MINOR,
  prepaidCreditMinor,
} from './money'

/** The read side of a transaction: nothing here writes. */
type Readable = Pick<ReadTx, 'select'>

/** One line of a bill as the reserve weighs it. */
export interface ReserveLine {
  /** The POS's own amount for the line, signed (a discount line is negative). */
  readonly amountMinor: number
  /** Another payment claims it, or a captured payment of the party's sittings paid it. */
  readonly claimed: boolean
  /** The payment being started picks it. */
  readonly picked: boolean
}

/** One POS bill of a party's table, as the reserve weighs it. */
export interface ReserveBill {
  readonly totalMinor: number
  readonly paidMinor: number
  /** A payment isolated the whole bill: nothing of it stays. */
  readonly inFlight: boolean
  readonly lines: readonly ReserveLine[]
}

/**
 * What of one bill stays open once the picked lines are paid: the lines nobody claims or picks,
 * and never more than the bill's total less what was paid and picked (a bill-level discount, a
 * part payment). Never negative. Pure.
 */
export function billLeftMinor(bill: ReserveBill): number {
  if (bill.inFlight) return 0
  const staying = sumSignedMinor(
    bill.lines.filter((line) => !line.claimed && !line.picked).map((line) => line.amountMinor),
  )
  const picked = sumSignedMinor(
    bill.lines.filter((line) => line.picked).map((line) => line.amountMinor),
  )
  const owed = sumSignedMinor([bill.totalMinor, -bill.paidMinor, -picked])
  return Math.max(0, Math.min(staying, owed))
}

/** What stays open on all the party's bills once the picked lines are paid. Pure. */
export function openLeftMinor(bills: readonly ReserveBill[]): number {
  return bills.reduce((sum, bill) => addMinor(sum, billLeftMinor(bill)), 0)
}

/** True when the payment leaves the party's open lines worth at least the credit. Pure. */
export function reserveHolds(creditMinor: number, bills: readonly ReserveBill[]): boolean {
  return creditMinor <= 0 || openLeftMinor(bills) >= creditMinor
}

/** The prepaid parties a table belongs to: the parties, their tables, and their credit. */
export interface PrepaidParties {
  /** The parties' reservation ids, sorted. Backend; never sent to a phone (rule 3). */
  readonly reservationIds: readonly string[]
  /** Every table those parties hold in its open sitting, sorted. */
  readonly tableIds: readonly string[]
  /** Each table's open sitting, by table id. */
  readonly sittingIds: ReadonlyMap<string, string>
  /** The parties' credit together, minor units. */
  readonly creditMinor: number
  readonly currency: string | null
  /** Each reservation with a credit above 0, by id (D181's `advanceOf`). Backend only (rule 3). */
  readonly credits: readonly { readonly reservationId: string; readonly creditMinor: number }[]
}

/** How far the widening goes before it stops: a night's parties never chain further than this. */
const MAX_WIDENING = 8

/**
 * The parties seated at the table in its open sitting, widened over every table they hold and every
 * party holding those (a shared table joins two parties), with no credit read. Empty where nobody
 * is seated at the table. Plain reads.
 */
export async function partiesAt(
  tx: Readable,
  tableId: string,
): Promise<{ reservationIds: string[]; sittingIds: Map<string, string> }> {
  const parties = new Set<string>()
  const sittingIds = new Map<string, string>()
  let tables = [tableId]
  for (let step = 0; step < MAX_WIDENING && tables.length > 0; step += 1) {
    const holds = await partyHoldsAt(tx, tables)
    const fresh: string[] = []
    for (const hold of holds) {
      sittingIds.set(hold.tableId, hold.sittingId)
      if (!parties.has(hold.reservationId)) {
        parties.add(hold.reservationId)
        fresh.push(hold.reservationId)
      }
    }
    const reach = new Set<string>()
    for (const party of fresh) {
      for (const table of await tablesOfParty(tx, party)) {
        if (!sittingIds.has(table)) reach.add(table)
      }
    }
    tables = [...reach].sort()
  }
  return { reservationIds: [...parties].sort(), sittingIds }
}

/**
 * The credit of these reservations of the venue together, from their money records. A line of
 * another venue counts nothing. The caller locks the rows where it acts on the answer.
 */
export async function creditOf(
  tx: Readable,
  venueId: string,
  reservationIds: readonly string[],
): Promise<{
  creditMinor: number
  currency: string | null
  /** Each reservation with a credit above 0, by id; the rest are left out. */
  credits: { reservationId: string; creditMinor: number }[]
}> {
  if (reservationIds.length === 0) return { creditMinor: 0, currency: null, credits: [] }
  const rows = await tx
    .select({
      id: reservations.id,
      prepayMinor: reservations.prepayMinor,
      prepayCurrency: reservations.prepayCurrency,
      prepayMethod: reservations.prepayMethod,
      prepayReturn: reservations.prepayReturn,
      prepayState: reservations.prepayState,
      prepayPaymentId: reservations.prepayPaymentId,
    })
    .from(reservations)
    .where(and(inArray(reservations.id, [...reservationIds]), eq(reservations.venueId, venueId)))
  let creditMinor = 0
  let currency: string | null = null
  const credits: { reservationId: string; creditMinor: number }[] = []
  for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const money = await readMoney(tx, row)
    const credit = prepaidCreditMinor(money, await deductedMinorOf(tx, row.id))
    if (credit === 0) continue
    creditMinor = addMinor(creditMinor, credit)
    currency ??= money?.currency ?? null
    credits.push({ reservationId: row.id, creditMinor: credit })
  }
  return { creditMinor, currency, credits }
}

/** The prepaid parties at a table and their credit; an empty answer where nobody is seated. */
export async function prepaidPartiesAt(
  tx: Readable,
  input: { readonly venueId: string; readonly tableId: string },
): Promise<PrepaidParties> {
  const { reservationIds, sittingIds } = await partiesAt(tx, input.tableId)
  const { creditMinor, currency, credits } = await creditOf(tx, input.venueId, reservationIds)
  return {
    reservationIds,
    tableIds: [...sittingIds.keys()].sort(),
    sittingIds,
    creditMinor,
    currency,
    credits,
  }
}

/** One bill of a party's table with its lines' POS references, for the reserve. */
export interface PartyBill {
  readonly tableId: string
  readonly bill: StoredBill
  /** The POS references of its lines another payment claims or a captured payment paid. */
  readonly claimed: ReadonlySet<string>
}

/**
 * The bills of the parties' tables, each read in its table's open sitting, with the lines already
 * claimed or paid through us. A table not read in its sitting adds no bill (rule 6). Plain reads.
 */
export async function partyBills(
  tx: Readable,
  input: { readonly venueId: string; readonly sittingIds: ReadonlyMap<string, string> },
): Promise<PartyBill[]> {
  const tableIds = [...input.sittingIds.keys()]
  if (tableIds.length === 0) return []
  const open = await tx
    .select({ id: sittings.id, tableId: sittings.tableId, openedAt: sittings.openedAt })
    .from(sittings)
    .where(
      and(
        inArray(sittings.tableId, tableIds),
        eq(sittings.venueId, input.venueId),
        isNull(sittings.endedAt),
      ),
    )
  const openedAt = new Map(
    open
      .filter((row) => input.sittingIds.get(row.tableId) === row.id)
      .map((row) => [row.tableId, row.openedAt]),
  )
  const readings = await tx
    .select({
      tableId: billReadings.tableId,
      readAt: billReadings.readAt,
      bills: billReadings.bills,
    })
    .from(billReadings)
    .where(inArray(billReadings.tableId, [...openedAt.keys()]))
  const bills: { tableId: string; bill: StoredBill }[] = []
  for (const reading of readings) {
    const since = openedAt.get(reading.tableId)
    if (since === undefined || reading.readAt < since) continue
    for (const bill of parseStoredBills(reading.bills))
      bills.push({ tableId: reading.tableId, bill })
  }
  const refs = bills.flatMap(({ bill }) => bill.lines.map((line) => line.pos))
  const claimedRows =
    refs.length === 0
      ? []
      : await tx
          .select({ ref: paymentLines.posLineRef })
          .from(paymentLines)
          .innerJoin(
            payments,
            and(
              eq(payments.tenantId, paymentLines.tenantId),
              eq(payments.id, paymentLines.paymentId),
            ),
          )
          .where(
            and(
              eq(paymentLines.venueId, input.venueId),
              inArray(paymentLines.posLineRef, refs),
              or(
                eq(paymentLines.open, true),
                and(
                  eq(payments.state, 'captured'),
                  inArray(payments.sittingId, [...input.sittingIds.values()]),
                ),
              ),
            ),
          )
  const claimed = new Set(claimedRows.flatMap((row) => (row.ref === null ? [] : [row.ref])))
  return bills.map(({ tableId, bill }) => ({ tableId, bill, claimed }))
}

/** The party's bills as the reserve weighs them, with the payment's picked lines. Pure. */
export function reserveBillsOf(
  bills: readonly PartyBill[],
  picked: ReadonlySet<string>,
): ReserveBill[] {
  return bills.map(({ bill, claimed }) => ({
    totalMinor: bill.totalMinor,
    paidMinor: bill.paidMinor,
    inFlight: bill.paymentInFlight,
    lines: bill.lines.map((line) => ({
      amountMinor: line.amountMinor,
      claimed: claimed.has(line.pos),
      picked: picked.has(line.pos),
    })),
  }))
}

/** A booking with a prepaid credit whose table is open, but nobody tapped Arrived for it (D180). */
export interface PrepaidNotArrived {
  readonly reservationId: string
  /** The name on the book, or the guest's; null where nobody named it. */
  readonly name: string | null
  readonly amountMinor: number
  readonly currency: string
}

/**
 * The prepaid bookings of the night whose table has an open sitting while the booking was never
 * marked Arrived, by table id (D180). Such a party may be sitting there: the reserve only knows a
 * party once it is seated (D137), so Tonight flags it for the hostess to tap Arrived. A booking of
 * the night still `requested` or `reserved`, not a block and not deleted, holding an unreleased
 * spot of a table with an open sitting, with a credit above zero. Plain reads, for the one screen
 * that works tonight's reservations.
 */
export async function prepaidNotArrivedAtTables(
  tx: Readable,
  input: { readonly venueId: string; readonly serviceDate: string },
): Promise<Map<string, PrepaidNotArrived[]>> {
  const rows = await tx
    .select({
      tableId: sittings.tableId,
      id: reservations.id,
      partyLabel: reservations.partyLabel,
      guestName: guests.name,
      prepayMinor: reservations.prepayMinor,
      prepayCurrency: reservations.prepayCurrency,
      prepayMethod: reservations.prepayMethod,
      prepayReturn: reservations.prepayReturn,
      prepayState: reservations.prepayState,
      prepayPaymentId: reservations.prepayPaymentId,
    })
    .from(reservations)
    .innerJoin(
      reservationSpots,
      and(
        eq(reservationSpots.tenantId, reservations.tenantId),
        eq(reservationSpots.reservationId, reservations.id),
        isNull(reservationSpots.releasedAt),
      ),
    )
    .innerJoin(
      spots,
      and(
        eq(spots.tenantId, reservationSpots.tenantId),
        eq(spots.id, reservationSpots.spotId),
        eq(spots.venueId, input.venueId),
      ),
    )
    .innerJoin(
      sittings,
      and(
        eq(sittings.tenantId, spots.tenantId),
        eq(sittings.venueId, input.venueId),
        eq(sittings.tableId, spots.tableId),
        isNull(sittings.endedAt),
      ),
    )
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(reservations.venueId, input.venueId),
        eq(reservations.serviceDate, input.serviceDate),
        inArray(reservations.status, ['requested', 'reserved']),
        ne(reservations.kind, 'block'),
        isNull(reservations.deletedAt),
        isNotNull(reservations.prepayMinor),
      ),
    )
    .orderBy(asc(reservations.id))
  const byTable = new Map<string, PrepaidNotArrived[]>()
  for (const row of rows) {
    const list = byTable.get(row.tableId) ?? []
    if (list.some((party) => party.reservationId === row.id)) continue
    const money = await readMoney(tx, row)
    const credit = prepaidCreditMinor(money, await deductedMinorOf(tx, row.id))
    if (money === null || credit === 0) continue
    list.push({
      reservationId: row.id,
      name: row.partyLabel ?? row.guestName,
      amountMinor: credit,
      currency: money.currency,
    })
    byTable.set(row.tableId, list)
  }
  return byTable
}
