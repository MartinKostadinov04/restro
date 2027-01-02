// A party's prepayment taken off the table's bill when guests pay in the app (D181, #682). Maria's
// party prepaid €200 at booking and orders €540: with the venue's setting on, the phone shows €540,
// then "Prepaid at booking −€200", and Maria pays €340 plus her tip. The POS's final receipt lists
// every item, then one €200 discount (Н-18 чл. 26а): the close carries the advance as a waiter
// applies it at the till (`advanceMinor`, rule 7).
//
// **When it applies** (every one of these; otherwise D180's reserve runs alone, unchanged):
// - the reservations module is on, the venue asks for a prepayment, and its setting "Take the
//   prepayment off the bill when guests pay in the app" is on (`prepaymentOffBill`, off by default);
// - the table's POS declares `advanceDiscountOnClose`;
// - exactly one reservation of the party holds a credit, its money came online, and the POS itself
//   issued that prepayment's receipt into its part-payment department (#585: `issued`), never a
//   number typed back from the till;
// - no card dispute on that prepayment is open or lost (#656): the guest's bank may take the money
//   back, so it is not spent on a bill. A won dispute, or none, changes nothing;
// - the payment's picked lines are worth at least the credit: one advance, one receipt (deducting
//   across several receipts is unknown, D181).
//
// **The claim** is the payment's own `advance_minor` and `advance_reservation_id` (migration 0069),
// written with the lines under the same locks, one per reservation
// (`payments_advance_reservation_unique`). A released or stranded payment never closed and lets it
// go, a `not_charged` one once its items are proven back (D213); every other keeps it
// (`advanceHeld`).

import { alerts, payments, type ReadTx, reservationSettings, reservations } from '@restro/db'
import { and, eq, lte, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../../ids'
import { readModules } from '../../modules'
import type { RecordedServiceCapabilities } from '../../service-capabilities-config'
import type {
  PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND,
  PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND,
} from '../alert-rules'
import { alertPermission } from '../alert-rules'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import { readVenueCapabilities } from '../table-capabilities'
import { advanceHeld } from './money'
import { type OnlineSettings, readOnlineSettings } from './online-settings'
import { prepaymentAccountOf } from './prepayment'
import { prepaymentReceiptState } from './prepayment-receipt'
import { lockSettings, refuse } from './rows'

/** The read side of a transaction: nothing here writes but the setting's command. */
type Readable = Pick<ReadTx, 'select'>

/**
 * Whether the venue's switches let a prepayment come off a bill (D181): the reservations module is
 * on, the venue asks for a prepayment, and its setting is on. Pure; the POS is the caller's.
 */
export function deductionSwitchedOn(venueSettings: unknown, online: OnlineSettings): boolean {
  return readModules(venueSettings).reservations && online.prepayment && online.prepaymentOffBill
}

/** The venue's part-2 reservation settings, read plainly: the defaults where none are stored. */
async function onlineOf(tx: Readable, venueId: string): Promise<OnlineSettings> {
  const [row] = await tx
    .select({ online: reservationSettings.online })
    .from(reservationSettings)
    .where(eq(reservationSettings.venueId, venueId))
  return readOnlineSettings(row?.online)
}

/**
 * Whether a payment at a table may take a party's prepayment off its bill at all (D181): the
 * venue's switches and the table's POS. What the party holds is {@link advanceOf}'s.
 */
export async function deductionOn(
  tx: Readable,
  input: {
    readonly venueId: string
    readonly venueSettings: unknown
    readonly capabilities: RecordedServiceCapabilities
  },
): Promise<boolean> {
  if (!input.capabilities.advanceDiscountOnClose) return false
  return deductionSwitchedOn(input.venueSettings, await onlineOf(tx, input.venueId))
}

/** The one advance a party may have taken off its bill: its reservation and its credit. */
export interface Advance {
  readonly reservationId: string
  readonly creditMinor: number
}

/**
 * The advance of a party whose credit may come off the bill (D181), or null: exactly one of its
 * reservations holds a credit, its money came online, the POS issued that prepayment's receipt
 * (`issued`, #585), and no card dispute on it is open or lost (#656). `credits` is `creditOf`'s,
 * each above 0. Plain reads.
 */
export async function advanceOf(
  tx: Readable,
  venueId: string,
  credits: readonly { readonly reservationId: string; readonly creditMinor: number }[],
): Promise<Advance | null> {
  const [only, ...more] = credits
  if (only === undefined || more.length > 0) return null
  const [row] = await tx
    .select({
      prepayMethod: reservations.prepayMethod,
      receiptNumber: payments.receiptNumber,
      receiptToBringAt: payments.receiptToBringAt,
      receiptBroughtAt: payments.receiptBroughtAt,
      dispute: payments.dispute,
    })
    .from(reservations)
    .innerJoin(
      payments,
      and(
        eq(payments.tenantId, reservations.tenantId),
        eq(payments.id, reservations.prepayPaymentId),
        eq(payments.kind, 'prepayment'),
        eq(payments.state, 'captured'),
      ),
    )
    .where(and(eq(reservations.id, only.reservationId), eq(reservations.venueId, venueId)))
  if (row === undefined || row.prepayMethod !== 'online') return null
  if (prepaymentReceiptState(row) !== 'issued') return null
  // The guest's bank may take it back: D180's reserve alone, so the party pays with the waiter.
  if (row.dispute === 'open' || row.dispute === 'lost') return null
  return { reservationId: only.reservationId, creditMinor: only.creditMinor }
}

/** What happened to a booking's prepayment while a card payment holds its credit (D181). */
export type WhileDeductedKind =
  | typeof PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND
  | typeof PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND

/**
 * A booking's prepayment refunded in the provider's dashboard (#584), or disputed by the guest's
 * bank (#656), both read by `payment.observe`, while a card payment holds its credit to take off a
 * bill (D181): the party may get the money back twice. The owners are told once per such payment
 * and kind, with its table; nothing is blocked or undone. Plain reads and one alert row; called
 * under the prepayment's own lock. `before` leaves out a payment started after it: the refund was on
 * record by then, held by the provider, and that payment took off only what was left (#1398).
 */
export async function alertWhileDeducted(
  stx: ServiceTx,
  reservationId: string,
  kind: WhileDeductedKind,
  before: Date | null = null,
): Promise<void> {
  const [holder] = await stx.tx
    .select({ id: payments.id, tableId: payments.tableId, sittingId: payments.sittingId })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        eq(payments.advanceReservationId, reservationId),
        advanceHeld(payments),
        ...(before === null ? [] : [lte(payments.createdAt, before)]),
      ),
    )
  if (holder === undefined) return
  const [told] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(eq(alerts.venueId, stx.venueId), eq(alerts.kind, kind), eq(alerts.subjectId, holder.id)),
    )
    .limit(1)
  if (told !== undefined) return
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId: holder.id,
    permission: alertPermission(kind, 'venue'),
    // The table and the booking only: no amount, no guest's data.
    details: { paymentId: holder.id, tableId: holder.tableId, reservationId },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    tableId: holder.tableId,
    sittingId: holder.sittingId,
    reason: kind,
    details: { alertId: id },
  })
}

/** `reservation_prepayment_off_bill.set`'s input: the setting on or off. */
export const PrepaymentOffBillSchema = z.strictObject({
  type: z.literal('reservation_prepayment_off_bill.set'),
  on: z.boolean(),
})
export type PrepaymentOffBillCommand = z.output<typeof PrepaymentOffBillSchema>

/**
 * "Take the prepayment off the bill when guests pay in the app" (D181), in Settings › Reservations ›
 * Prepayment. Switching it on needs the venue to ask for a prepayment (`prepayment_not_on`), its
 * account (`paying_not_set_up`), and a POS of the venue that declares `advanceDiscountOnClose`
 * (`not_supported`). Off is always taken. Writes `reservation_settings.online` whole, locked as the
 * prepayment's own settings are, and leaves a `reservation_settings.changed` Log entry.
 */
export async function setPrepaymentOffBill(
  stx: ServiceTx,
  command: PrepaymentOffBillCommand,
): Promise<ServiceResult> {
  const existing = await lockSettings(stx)
  if (existing === null) return refuse('settings_missing')
  const online = readOnlineSettings(existing.online)
  const details = { prepaymentOffBill: command.on }
  if (online.prepaymentOffBill === command.on) {
    return accepted(null, { details: { ...details, changed: false } })
  }
  if (command.on) {
    if (!online.prepayment) return refuse('prepayment_not_on')
    if ((await prepaymentAccountOf(stx.tx, stx.venueId)) === null) {
      return refuse('paying_not_set_up')
    }
    const declared = await readVenueCapabilities(stx.tx, stx.venueId)
    if (!declared.some((capabilities) => capabilities.advanceDiscountOnClose)) {
      return refuse('not_supported')
    }
  }
  const next: OnlineSettings = { ...online, prepaymentOffBill: command.on }
  await stx.tx
    .update(reservationSettings)
    .set({ online: next, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservationSettings.venueId, stx.venueId))
  await stx.log({
    kind: 'reservation_settings.changed',
    toState: command.on ? 'prepayment_off_bill_on' : 'prepayment_off_bill_off',
    details,
  })
  return accepted(null, { details: { ...details, changed: true } })
}
