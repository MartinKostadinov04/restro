// A booking's prepayment's receipt (#585; D175): the fiscal receipt is due when the money is taken,
// so every capture recorded (`recordCaptured` in `./prepayment.ts`, whoever took it: Confirm, the
// check job, a provider notice) owes the worker this step. Where the venue's POS declares
// `prepaymentReceipt`, the worker asks it for the receipt as a sale of its own and records what
// came of it here (`prepayment.receipt`); everywhere else, or when the POS refused or never
// answered, the receipt is due at the till: a to-do in Tonight › Needs you, raised at once and
// never batched for the night, that staff close by typing the receipt's number
// (`prepayment.receipt_number`).
//
// The payment row carries it, as a table payment's does (#200): `receipt_number` once there is
// one, `receipt_to_bring_at` while the till owes it, `receipt_brought_at/by` once staff typed the
// number. A prepayment has no table, so none of the table's receipt reads ever counts it.
//
// Its Log entries are a kind of their own (`prepayment.receipt`), never `reservation.prepayment`:
// the "Prepayment taken" email checks that the entry it was owed for is still that kind's latest.
// The guest's wish to get the receipt by email rides as a boolean in the `asked` entry's details
// (`RECEIPT_EMAIL_DETAIL`), never the address: not on the payment row, not in the Log. The address
// is read from the guest's record when the receipt is issued, so a guest erased in between gets
// none and the receipt is due at the till (D140).

import { guests, logEntries, payments, type ReadTx, reservations } from '@restro/db'
import { and, asc, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../../ids'
import { defineCommand, type ServiceTx } from '../definition'
import { accepted, refused, type ServiceResult } from '../results'
import { readVenueCapabilities } from '../table-capabilities'

/** The `asked` entry's detail that says the guest asked for the receipt by email (a boolean). */
export const RECEIPT_EMAIL_DETAIL = 'receiptEmail'

/** How the receipt reached the guest, as the `prepayment.receipt` entry records it. */
export const PREPAYMENT_RECEIPT_METHODS = [
  // The POS issued it with no email asked.
  'printed',
  // The POS sent the electronic receipt itself.
  'pos_sent',
  // The POS returned the file and Restro sent it unchanged.
  'file_sent',
  // An email was asked and none went out (the POS issued none, or the file could not be sent):
  // the receipt exists at the POS, and the guest asks for it at the venue.
  'not_sent',
] as const

/**
 * Why the till owes the receipt: the POS declares no such sale (or the venue has no POS), it
 * refused, it never answered, it closed with no receipt, the guest asked for it by email and his
 * record has no address any more, or the worker could not reach the POS for it in time
 * (`PREPAYMENT_RECEIPT_REACH_MS`: no turn, a failed write of its own, a lost job).
 */
export const PREPAYMENT_RECEIPT_DUE_REASONS = [
  'not_offered',
  'refused',
  'unknown',
  'no_receipt',
  'no_email',
  'not_reached',
] as const

/**
 * The reasons after which the POS may already hold the sale: it was asked for and its answer never
 * came back (`unknown`), or it closed with no receipt (`no_receipt`). Staff find that sale and type
 * its number; ringing it up again would be a second receipt. After the others no sale was made.
 */
export const PREPAYMENT_RECEIPT_SALE_MAYBE_MADE: readonly (typeof PREPAYMENT_RECEIPT_DUE_REASONS)[number][] =
  ['unknown', 'no_receipt']

/**
 * How long a captured prepayment's receipt may stay with neither a number nor a to-do: past it, a
 * run that cannot reach the POS hands the receipt to the till (`not_reached`), and the payment
 * recovery queues the receipt step again for one still pending. Two minutes: the receipt is due
 * when the money is taken (Наредба Н-18), the prepare job's own five retries take about a minute,
 * and one recovery pass (every 30 s) after them still lands the to-do within three minutes.
 */
export const PREPAYMENT_RECEIPT_REACH_MS = 2 * 60_000

const paymentId = idSchema('py')

/**
 * The POS's receipt number, as the POS answers it or staff type it: 1 to 64 characters (the
 * column's limit), letters, digits and the few marks a receipt number carries.
 */
export const ReceiptNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ./_-]*$/u)

/** The prepayment row, locked (`payment` rank), or null where this venue has none by that id. */
async function lockPrepayment(stx: ServiceTx, id: string) {
  stx.rows.claim('payment', [id])
  const [row] = await stx.tx
    .select({
      id: payments.id,
      state: payments.state,
      reservationId: payments.reservationId,
      receiptNumber: payments.receiptNumber,
      receiptToBringAt: payments.receiptToBringAt,
      receiptBroughtAt: payments.receiptBroughtAt,
    })
    .from(payments)
    .where(
      and(eq(payments.id, id), eq(payments.venueId, stx.venueId), eq(payments.kind, 'prepayment')),
    )
    .for('update')
  if (row === undefined || row.reservationId === null) return null
  return { ...row, reservationId: row.reservationId }
}

/** Logs one move of the receipt, on the reservation and the payment (never the guest's details). */
async function logReceipt(
  stx: ServiceTx,
  payment: { readonly id: string; readonly reservationId: string },
  fromState: string | null,
  toState: string,
  details: Readonly<Record<string, string | null>>,
): Promise<void> {
  const [reservation] = await stx.tx
    .select({ guestId: reservations.guestId })
    .from(reservations)
    .where(eq(reservations.id, payment.reservationId))
  await stx.log({
    kind: 'prepayment.receipt',
    reservationId: payment.reservationId,
    paymentId: payment.id,
    ...(reservation?.guestId == null ? {} : { guestId: reservation.guestId }),
    ...(fromState === null ? {} : { fromState }),
    toState,
    details: { ...details },
  })
}

function answer(id: string, state: string, changed: boolean): ServiceResult {
  return accepted(null, { details: { paymentId: id, state, changed } })
}

/** Where the receipt stands: issued, due at the till, entered by staff, or still pending. */
export function prepaymentReceiptState(payment: {
  readonly receiptNumber: string | null
  readonly receiptToBringAt: Date | null
  readonly receiptBroughtAt: Date | null
}): 'pending' | 'issued' | 'due' | 'entered' {
  if (payment.receiptBroughtAt !== null) return 'entered'
  if (payment.receiptToBringAt !== null) return 'due'
  return payment.receiptNumber === null ? 'pending' : 'issued'
}

// ---------------------------------------------------------------------------------------------
// The worker's step

/**
 * `prepayment.receipt`: what came of the receipt, once. `issued`: the POS issued it, and its number
 * is recorded with how it reached the guest. `due`: the till owes it, and the to-do is raised at
 * once. A repeat, or an answer after either, changes nothing (`by_state`).
 */
export const PrepaymentReceiptSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    type: z.literal('prepayment.receipt'),
    paymentId,
    outcome: z.literal('issued'),
    receiptNumber: ReceiptNumberSchema,
    method: z.enum(PREPAYMENT_RECEIPT_METHODS),
  }),
  z.strictObject({
    type: z.literal('prepayment.receipt'),
    paymentId,
    outcome: z.literal('due'),
    reason: z.enum(PREPAYMENT_RECEIPT_DUE_REASONS),
  }),
])

export async function prepaymentReceipt(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentReceiptSchema>,
): Promise<ServiceResult> {
  const payment = await lockPrepayment(stx, command.paymentId)
  if (payment === null) return refused(null, 'payment_missing')
  if (payment.state !== 'captured') return refused(null, 'not_captured')
  const state = prepaymentReceiptState(payment)
  if (state !== 'pending') return answer(payment.id, state, false)
  const now = await stx.dbNow()
  if (command.outcome === 'issued') {
    await stx.tx
      .update(payments)
      .set({ receiptNumber: command.receiptNumber, ...stx.provenance, updatedAt: now })
      .where(eq(payments.id, payment.id))
    await logReceipt(stx, payment, null, 'issued', {
      method: command.method,
      receiptNumber: command.receiptNumber,
    })
    return answer(payment.id, 'issued', true)
  }
  await stx.tx
    .update(payments)
    .set({ receiptToBringAt: now, ...stx.provenance, updatedAt: now })
    .where(eq(payments.id, payment.id))
  await logReceipt(stx, payment, null, 'due', { reason: command.reason })
  return answer(payment.id, 'due', true)
}

// ---------------------------------------------------------------------------------------------
// Staff close the to-do

/**
 * `prepayment.receipt_number`: staff issued the receipt at the till and type its number. The
 * to-do closes and the number goes on the reservation's prepayment. The same number again changes
 * nothing; a different one after it is refused (`receipt_entered`), never overwritten.
 */
export const PrepaymentReceiptNumberSchema = z.strictObject({
  type: z.literal('prepayment.receipt_number'),
  paymentId,
  receiptNumber: ReceiptNumberSchema,
})

export async function prepaymentReceiptNumber(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentReceiptNumberSchema>,
): Promise<ServiceResult> {
  const payment = await lockPrepayment(stx, command.paymentId)
  if (payment === null) return refused(null, 'payment_missing')
  const state = prepaymentReceiptState(payment)
  if (state === 'entered') {
    return payment.receiptNumber === command.receiptNumber
      ? answer(payment.id, 'entered', false)
      : refused(null, 'receipt_entered')
  }
  if (state !== 'due') return refused(null, 'no_receipt_to_bring')
  const now = await stx.dbNow()
  await stx.tx
    .update(payments)
    .set({
      receiptNumber: command.receiptNumber,
      receiptBroughtAt: now,
      receiptBroughtBy: stx.provenance.actor,
      ...stx.provenance,
      updatedAt: now,
    })
    .where(eq(payments.id, payment.id))
  await logReceipt(stx, payment, 'due', 'entered', { receiptNumber: command.receiptNumber })
  return answer(payment.id, 'entered', true)
}

/** The two commands, as the service engine sees them. */
export const PREPAYMENT_RECEIPT_COMMANDS = {
  'prepayment.receipt': defineCommand({
    schema: PrepaymentReceiptSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentReceipt,
  }),
  // The same key and the same tap as "Brought" on a table's receipt (#200): no PIN on a shared
  // device, the Log names the device's account.
  'prepayment.receipt_number': defineCommand({
    schema: PrepaymentReceiptNumberSchema,
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.receipt_number',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: prepaymentReceiptNumber,
  }),
}

// ---------------------------------------------------------------------------------------------
// Reads

/** What the worker needs to issue the receipt: the guest's wish and, where he asked, his address. */
export interface PrepaymentReceiptAsk {
  /** The guest ticked "Email me the receipt" (the `asked` entry's boolean). */
  readonly wantsEmail: boolean
  /** The guest record's address, read now; null without one (or once he is erased). */
  readonly email: string | null
}

/**
 * The guest's wish for this prepayment's receipt by email, from the `asked` Log entry that
 * recorded the booking's prepayment, and his address from his record as it is now. The address is
 * never stored anywhere else.
 */
export async function prepaymentReceiptAsk(
  tx: Pick<ServiceTx['tx'], 'select'>,
  payment: { readonly id: string; readonly reservationId: string },
): Promise<PrepaymentReceiptAsk> {
  const [taken] = await tx
    .select({ details: logEntries.details })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.paymentId, payment.id),
        eq(logEntries.reservationId, payment.reservationId),
        eq(logEntries.kind, 'reservation.prepayment'),
        eq(logEntries.toState, 'asked'),
      ),
    )
    .orderBy(desc(logEntries.seq))
    .limit(1)
  const details = (taken?.details ?? {}) as Record<string, unknown>
  const wantsEmail = details[RECEIPT_EMAIL_DETAIL] === true
  if (!wantsEmail) return { wantsEmail, email: null }
  const [guest] = await tx
    .select({ email: guests.email })
    .from(reservations)
    .innerJoin(guests, eq(guests.id, reservations.guestId))
    .where(and(eq(reservations.id, payment.reservationId), isNull(guests.erasedAt)))
  const email = guest?.email?.trim() ?? ''
  return { wantsEmail, email: email === '' ? null : email }
}

/** One open receipt to-do: the prepayment, its guest's name, the amount and when it fell due. */
export interface PrepaymentReceiptTodo {
  readonly paymentId: string
  readonly reservationId: string
  /** The guest record's name; null without a record, or once he is erased. */
  readonly guestName: string | null
  readonly partyLabel: string | null
  readonly amountMinor: number
  readonly currency: string
  /** When the money was taken: the receipt is due from then. */
  readonly dueAt: Date
  /** When the to-do was raised. */
  readonly raisedAt: Date
  /** Why the till owes it (the `due` entry's reason); null where the entry is gone. */
  readonly reason: (typeof PREPAYMENT_RECEIPT_DUE_REASONS)[number] | null
  /**
   * The POS may already hold the sale (`PREPAYMENT_RECEIPT_SALE_MAYBE_MADE`): staff find it and
   * type its number, never ring it up again. A missing reason counts as one, the cautious reading.
   */
  readonly saleMaybeMade: boolean
}

/**
 * Every receipt the till still owes for a prepayment of the venue, oldest first. Not by night: a
 * prepayment is taken when the booking is confirmed, any day before its night, and its to-do
 * stays until staff type the number.
 */
export async function prepaymentReceiptTodos(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
): Promise<PrepaymentReceiptTodo[]> {
  const rows = await tx
    .select({
      paymentId: payments.id,
      reservationId: reservations.id,
      guestName: guests.name,
      erasedAt: guests.erasedAt,
      partyLabel: reservations.partyLabel,
      capturedMinor: payments.capturedMinor,
      amountMinor: payments.amountMinor,
      currency: payments.currency,
      settledAt: payments.settledAt,
      raisedAt: payments.receiptToBringAt,
      // The latest `due` entry's reason: the one the to-do was raised with.
      reason: sql<string | null>`(select l.details ->> 'reason' from restro.log_entries l
        where l.venue_id = ${payments.venueId} and l.payment_id = ${payments.id}
          and l.kind = 'prepayment.receipt' and l.to_state = 'due'
        order by l.seq desc limit 1)`,
    })
    .from(payments)
    .innerJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(payments.venueId, venueId),
        eq(payments.kind, 'prepayment'),
        eq(payments.state, 'captured'),
        isNotNull(payments.receiptToBringAt),
        isNull(payments.receiptBroughtAt),
      ),
    )
    .orderBy(asc(payments.receiptToBringAt), asc(payments.id))
  return rows.flatMap((row) => {
    const amountMinor = row.capturedMinor ?? row.amountMinor
    if (amountMinor === null || row.raisedAt === null) return []
    return [
      {
        paymentId: row.paymentId,
        reservationId: row.reservationId,
        guestName: row.erasedAt === null ? row.guestName : null,
        partyLabel: row.partyLabel,
        amountMinor,
        ...reasonOf(row.reason),
        currency: row.currency,
        dueAt: row.settledAt ?? row.raisedAt,
        raisedAt: row.raisedAt,
      },
    ]
  })
}

function reasonOf(stored: string | null): Pick<PrepaymentReceiptTodo, 'reason' | 'saleMaybeMade'> {
  const reason = PREPAYMENT_RECEIPT_DUE_REASONS.find((known) => known === stored) ?? null
  return {
    reason,
    saleMaybeMade: reason === null || PREPAYMENT_RECEIPT_SALE_MAYBE_MADE.includes(reason),
  }
}

/**
 * Whether the venue can send a prepayment's receipt by email (#585): one of its POS instances
 * issues the receipt as a sale of its own and can make it electronic. Only then does the booking
 * page offer "Email me the receipt", and only then is the tick kept.
 */
export async function venueEmailsPrepaymentReceipt(tx: ReadTx, venueId: string): Promise<boolean> {
  const pos = await readVenueCapabilities(tx, venueId)
  return pos.some(
    (capabilities) => capabilities.prepaymentReceipt && capabilities.electronicReceipt,
  )
}

/**
 * Whether the booking's prepayment keeps the guest's wish for its receipt by email: he ticked
 * "Email me the receipt" and the venue can send one. Only this boolean is kept (the `asked`
 * entry); the address stays on the guest's record, which an erase empties (D140).
 */
export async function prepaymentReceiptWanted(stx: ServiceTx, wanted: boolean): Promise<boolean> {
  return wanted && (await venueEmailsPrepaymentReceipt(stx.tx, stx.venueId))
}
