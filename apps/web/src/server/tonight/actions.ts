'use server'

// Tonight's actions (#73; the screen is #85), each made with `action()` and the permission it asks
// (D212). The wrapper checks the input, finds who is asking (the tenant is the person's
// organisation, never the request's) and that the venue is theirs: on a shared device the person
// whose PIN came with the action or, with no PIN, the one whose own short session is still on the
// device (D141 12.11, #324). Then tables.ts runs the command, and the service write path asks the
// permission again under its locks. The mark of a payment table is a settings change: it takes no
// PIN, only the person's own sign-in.
import { idSchema, type PermissionKey } from '@restro/core'
import {
  endpointHashOf,
  PushSubscribeSchema,
  paymentWorkerJob,
  REFUND_ANSWERS,
  ReceiptNumberSchema,
  readNightEndPreview,
  readTablesTonight,
} from '@restro/core/service'
import { z } from 'zod'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { type Allowed, action, type Refusal } from '../action'
import { getPool } from '../db'
import { queuePaymentStep } from '../guest-api'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { logError, logWarn } from '../log'
import { personRecord } from '../restro-record'
import { loadTableSheet, type TableSheetBill, type TableSheetGroup } from './load'
import { clockIn } from './night-view'
import { refusedWrite as refused } from './refused'
import {
  endNight,
  markItemSoldOut,
  markPaymentTable,
  runTableCommand,
  type TableCommand,
  type TonightResult,
  type TonightScope,
} from './tables'

const venueId = idSchema('vn')
const tableId = idSchema('tb')
/** A staff member's 4-digit PIN, entered on a shared device. */
const pin = z
  .string()
  .regex(/^\d{4}$/)
  .optional()

/** The token a write answered with, sent back by its Undo (#219). */
const undo = z.strictObject({ entry: z.int().positive() }).optional()

/** Said by whoever answered yes to opening outside opening hours (#1338). */
const confirmedOutsideHours = z.literal(true).optional()

const OnTable = z.strictObject({ venueId, tableId, pin })
const OnTableUndo = OnTable.extend({ undo })
const OpenTable = OnTableUndo.extend({ confirmedOutsideHours })
const NewGuests = OnTable.extend({
  sittingId: idSchema('st').optional(),
  confirmedOutsideHours,
})
const OnVenue = z.strictObject({ venueId, pin })
const OpenAll = OnVenue.extend({ confirmedOutsideHours })
const MarkPayment = z.strictObject({ venueId, tableId, isPaymentTable: z.boolean() })

const PushDevice = PushSubscribeSchema.omit({ type: true }).extend({ venueId })
/** The same, telling of an address at a push service core doesn't know. */
const PushSubscription = z.unknown().transform((input, context) => {
  const parsed = PushDevice.safeParse(input)
  if (parsed.success) return parsed.data
  logRefusedPushHost(input)
  context.addIssue({ code: 'custom', message: 'not a push subscription' })
  return z.NEVER
})
const PushEnd = PushDevice.pick({ venueId: true, endpoint: true })

/** The event a broken write is logged under. */
const WRITE_FAILED = 'tonight_table_action_failed'

/** A PIN typed with the action, where its input has one. */
const pinOf = (input: { readonly venueId: string; readonly pin?: string | undefined }) => input.pin
const venueOf = (input: { readonly venueId: string }) => input.venueId

/** Whom the check let through, as a write needs them. */
type Passed = Pick<
  Allowed<PermissionKey, { readonly venueId: string; readonly pin?: string | undefined }>,
  'input' | 'person' | 'actor' | 'named'
>

/** Runs one write as whoever the check let through, then refreshes the venue's pages. */
async function perform(
  { input, person, actor, named }: Passed,
  act: (scope: TonightScope) => Promise<TonightResult>,
): Promise<TonightResult> {
  const tenantId = person.organization.id
  const { sessionId, signedInAt } = person
  // A menu change's actor can only be the account, whoever tapped (#437).
  const { actor: account } = await personRecord({ tenantId, userId: person.user.id, sessionId })
  const { venueId } = input
  const result = await act({ pool: getPool(), tenantId, venueId, actor, account, signedInAt })
  if (result.ok) revalidateVenueScreens(venueId)
  // The person the device remembers may not do this one: the sheet asks for a PIN, so whoever
  // may can type theirs, instead of the tablet saying no to somebody who never asked. A PIN typed
  // for this very action keeps its own refusal.
  if (
    !result.ok &&
    named !== null &&
    input.pin === undefined &&
    result.error === 'permission_denied'
  ) {
    return { ok: false, error: 'pin_required' }
  }
  // The toast names whom the PIN named (plan §5: "· {who}").
  return result.ok && named !== null
    ? { ...result, details: { ...result.details, who: named } }
    : result
}

/** Runs one command as whoever the check let through. */
const send = (allowed: Passed, value: TableCommand): Promise<TonightResult> =>
  perform(allowed, (scope) => runTableCommand(scope, value))

/**
 * Opens a table for phones; on an open table, says who opened it. Outside opening hours it answers
 * `outside_hours` and opens nothing until the person confirms (#1338).
 */
export const openTableAction = action(
  {
    permission: 'tonight.table_open',
    input: OpenTable,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { tableId: table, undo: token, confirmedOutsideHours } = allowed.input
    return send(allowed, {
      type: 'table.open',
      tableId: table,
      ...(token === undefined ? {} : { undo: token }),
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    })
  },
)

/** Closes a table for phones: its sitting ends, its unsent order goes. */
export const closeTableAction = action(
  {
    permission: 'tonight.table_open',
    input: OnTableUndo,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { tableId: table, undo: token } = allowed.input
    return send(allowed, {
      type: 'table.close',
      tableId: table,
      ...(token === undefined ? {} : { undo: token }),
    })
  },
)

/** Ends the sitting shown (`sittingId`) and starts the next group's. */
export const newGuestsAction = action(
  {
    permission: 'tonight.new_guests',
    input: NewGuests,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { tableId: table, sittingId, confirmedOutsideHours } = allowed.input
    return send(allowed, {
      type: 'table.new_guests',
      tableId: table,
      ...(sittingId === undefined ? {} : { sittingId }),
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    })
  },
)

/** Opens every table phones may use; outside opening hours, once the person confirms. */
export const openAllTablesAction = action(
  {
    permission: 'tonight.table_all',
    input: OpenAll,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { confirmedOutsideHours } = allowed.input
    return send(allowed, {
      type: 'tables.open_all',
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    })
  },
)

/** Closes every table open for phones. */
export const closeAllTablesAction = action(
  {
    permission: 'tonight.table_all',
    input: OnVenue,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'tables.close_all' }),
)

/** The early end's preview as the dialog draws it (#332): counts, and times in the venue's zone. */
export interface NightEndPreviewView {
  readonly ended: boolean
  readonly finished: number
  readonly noShow: number
  readonly notSeated: number
  /** Online requests nobody answered, which the night's end declines (#578). */
  readonly declined: number
  readonly codesClose: number
  readonly codesKept: number
  readonly openBills: number
  /** Before the club's closing hour: its hour and the hour now, `HH:mm`; null otherwise. */
  readonly early: { readonly closes: string; readonly now: string } | null
}

type NightEndPreviewAnswer =
  | { readonly ok: true; readonly preview: NightEndPreviewView }
  | { readonly ok: false; readonly error: string }

const OnVenueRead = z.strictObject({ venueId })

/**
 * What ending the night now would change (#332; RS-48): the dialog's preview, read before she
 * confirms. Read as the account itself: on a shared device the action is present and its write
 * asks for the PIN (D141), so the device's own account, which only sees Tonight, reads the preview,
 * whoever typed a PIN last. Core refuses anybody else who may not end the night. Nothing is written.
 */
export const nightEndPreviewAction = action(
  {
    permission: 'bookings.end_night',
    alternative: 'tonight.see',
    input: OnVenueRead,
    venue: venueOf,
    refused: (why): NightEndPreviewAnswer => {
      const said = refused(why)
      return { ok: false, error: said.ok ? 'failed' : said.error }
    },
    event: 'tonight_night_end_preview_failed',
  },
  async ({ input, person, actor }): Promise<NightEndPreviewAnswer> => {
    const now = new Date()
    const read = await readNightEndPreview(getPool(), {
      tenantId: person.organization.id,
      venueId: input.venueId,
      actor,
      now,
    })
    if (!read.ok) return { ok: false, error: read.code }
    const { preview } = read
    const clock = clockIn(read.timezone)
    return {
      ok: true,
      preview: {
        ended: preview.ended,
        finished: preview.finished,
        noShow: preview.noShow,
        notSeated: preview.notSeated,
        declined: preview.declined,
        codesClose: preview.codesClose,
        codesKept: preview.codesKept,
        openBills: preview.openBills,
        early:
          preview.early && preview.closesAt !== null
            ? { closes: clock(preview.closesAt) ?? '', now: clock(now) ?? '' }
            : null,
      },
    }
  },
)

/**
 * Ends the night now (#332; D138): every table code closes but one a card keeps until its payment
 * ends, and the night's parties are swept. Early when the club's closing hour has not come yet.
 */
export const endNightAction = action(
  {
    permission: 'bookings.end_night',
    input: OnVenue,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) =>
    perform(allowed, (scope) =>
      endNight(scope, { enqueueIn: (queue, name, data) => enqueueJobIn(queue, name, data) }),
    ),
)

/** Marks a table as a payment table, or takes the mark away (the person's own sign-in). */
export const markPaymentTableAction = action(
  {
    permission: 'tables.payment_table',
    input: MarkPayment,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { tableId: table, isPaymentTable } = allowed.input
    return perform(allowed, (scope) =>
      markPaymentTable(
        scope,
        { enqueue: (name, data) => enqueueJob(name, data) },
        { tableId: table, isPaymentTable },
      ),
    )
  },
)

const OnCall = z.strictObject({ venueId, waiterCallId: idSchema('wc'), pin })
const OnPause = z.strictObject({ venueId, pauseId: idSchema('pa'), pin })
const OnBar = z.strictObject({ venueId, barId: idSchema('br').nullable(), pin, undo })
const OnSentOrder = z.strictObject({
  venueId,
  sentOrderId: idSchema('so'),
  answer: z.enum(['found', 'not_found']),
  pin,
})
const OnItemSoldOut = z.strictObject({ venueId, itemId: idSchema('nd'), soldOut: z.boolean(), pin })
const UndoOpenAll = z.strictObject({ venueId, pin, undo: undo.unwrap() })
const OnTableRead = z.strictObject({ venueId, tableId })
type TableBillAnswer =
  | {
      readonly ok: true
      readonly bill: TableSheetBill | null
      readonly group?: TableSheetGroup
    }
  | { readonly ok: false }

/** Marks a waiter call handled: no PIN, the device's account is named in the Log (D122 §7). */
export const handleWaiterCallAction = action(
  {
    permission: 'calls.answer',
    input: OnCall,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) =>
    send(allowed, { type: 'waiter_call.done', waiterCallId: allowed.input.waiterCallId }),
)

const UndoCall = z.strictObject({ venueId, waiterCallId: idSchema('wc'), undo: undo.unwrap() })

/** The Undo of "Handled" (RR-58): no PIN, as "Handled" itself. */
export const undoWaiterCallAction = action(
  {
    permission: 'calls.answer',
    input: UndoCall,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { waiterCallId, undo: token } = allowed.input
    return send(allowed, { type: 'waiter_call.undone', waiterCallId, undo: token })
  },
)

const OnReceipt = z.strictObject({ venueId, paymentId: idSchema('py'), undo })

/**
 * Marks a payment's paper receipt Brought (#200): no PIN, even on a shared device; the Log names
 * the device's account (D122 §7). A repeat changes nothing (`changed: false`).
 */
export const receiptBroughtAction = action(
  {
    permission: 'calls.receipt',
    input: OnReceipt,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'receipt.brought', paymentId: allowed.input.paymentId }),
)

const OnPrepaymentReceipt = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  receiptNumber: ReceiptNumberSchema,
})

/**
 * The number of a prepayment's receipt issued at the till (#585, D175): the to-do in Needs you
 * closes and the number goes on the prepayment. Whoever may answer Needs you types it; as with
 * "Brought", no PIN even on a shared device, and the Log names the device's account. The same
 * number again changes nothing; another one after it is refused (`receipt_entered`).
 */
export const prepaymentReceiptNumberAction = action(
  {
    permission: 'calls.receipt_number',
    input: OnPrepaymentReceipt,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { paymentId, receiptNumber } = allowed.input
    return send(allowed, { type: 'prepayment.receipt_number', paymentId, receiptNumber })
  },
)

const OnShare = z.strictObject({ venueId, tableId, paymentId: idSchema('py'), pin })

/**
 * "Cancel sharing" (#545; D160 §3, decision log 2.16): lets every hold of the table's share go, so
 * the guests can pay another way, cash included. The same class of write as closing a table: the
 * right to open and close tables decides, on a shared tablet as on a phone, with no PIN of its own
 * (nothing is charged and nothing is lost but the holds the guests chose to give). The holds are
 * released by the worker, which is queued at once, as for a payment's answer. A repeat, or a share
 * that was covered meanwhile, is the engine's: its refusal comes back and the sheet shows what the
 * share became.
 */
export const cancelShareAction = action(
  {
    permission: 'tonight.share_cancel',
    input: OnShare,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { tableId: table, paymentId } = allowed.input
    return perform(allowed, async (scope) => {
      const result = await runTableCommand(scope, {
        type: 'share.cancel',
        tableId: table,
        paymentId,
      })
      if (result.ok) await queueNextStep(scope, paymentId, result.details.state, null)
      return result
    })
  },
)

/** Undo of "Brought": the receipt is to be brought again. */
export const receiptUnbroughtAction = action(
  {
    permission: 'calls.receipt',
    input: OnReceipt,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { paymentId, undo: token } = allowed.input
    return send(allowed, {
      type: 'receipt.unbrought',
      paymentId,
      ...(token === undefined ? {} : { undo: token }),
    })
  },
)

/** Pauses ordering at every bar (`barId` null) or one. Only makes the menu more cautious. */
export const pauseOrderingAction = action(
  {
    permission: 'tonight.pause',
    input: OnBar,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { barId, undo: token } = allowed.input
    return send(allowed, {
      type: 'ordering.pause',
      barId,
      ...(token === undefined ? {} : { undo: token }),
    })
  },
)

/** Lifts a pause staff started: a manager's PIN on a shared device. */
export const liftOrderingAction = action(
  {
    permission: 'tonight.pause_lift',
    input: OnPause,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'ordering.lift', pauseId: allowed.input.pauseId }),
)

const RestroPause = z.strictObject({ venueId, pauseId: idSchema('pa') })

/** What is Restro's team's alone says so, to whoever else tries it. */
const restroOnly =
  (error: 'restro_pause' | 'restro_only') =>
  (why: readonly Refusal[]): TonightResult => {
    const said = refused(why)
    return ['failed', 'invalid', 'venue_missing', 'actor_unknown'].includes(said.error)
      ? said
      : { ok: false, error }
  }

/**
 * Lifts a pause Restro started: Restro's admin team only (D120, D122 §6). Anyone else stays the
 * account they are and is refused `restro_pause`.
 */
export const liftRestroPauseAction = action(
  {
    permission: 'restro.pause_lift',
    input: RestroPause,
    venue: venueOf,
    refused: restroOnly('restro_pause'),
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'ordering.lift', pauseId: allowed.input.pauseId }),
)

const RestroRefunds = z.strictObject({ venueId })

/**
 * Switches refunds from Restro back on at a venue after a stray refund stopped them: Restro's admin
 * team only, once it has checked (#503, Martin 11-28). Like a Restro pause, anyone else stays the
 * account they are, an owner included, and is refused `restro_only`; a PIN is no way in.
 */
export const switchRefundsOnAction = action(
  {
    permission: 'restro.refunds_on',
    input: RestroRefunds,
    venue: venueOf,
    refused: restroOnly('restro_only'),
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'payment_account.refund_route_on' }),
)

const UndoPause = z.strictObject({ venueId, pauseId: idSchema('pa'), undo: undo.unwrap() })

/** The Undo of the person's own pause (RR-58): no PIN and no manager, inside its 30 seconds. */
export const undoPauseAction = action(
  {
    permission: 'tonight.pause',
    input: UndoPause,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { pauseId, undo: token } = allowed.input
    return send(allowed, { type: 'ordering.undo_pause', pauseId, undo: token })
  },
)

/** Resumes a table whose guard paused it. */
export const resumeTableAction = action(
  {
    permission: 'tonight.table_resume',
    input: OnTable,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'table.resume', tableId: allowed.input.tableId }),
)

/**
 * Staff's answer to a sent order the POS never confirmed, after looking at the bill: "Found on the
 * bill" or "Not on the bill". One command settles the order, lifts the table's pause and closes the
 * alert; on a shared device it names the person by their own PIN.
 */
export const answerSentOrderAction = action(
  {
    permission: 'calls.order_found',
    input: OnSentOrder,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { sentOrderId, answer } = allowed.input
    return send(allowed, { type: 'sent_order.answer', sentOrderId, answer })
  },
)

/**
 * Marks one item sold out for the night, or puts it back on sale, from the sheet of a sent order
 * (D147, #437). Whoever may review orders may mark: on a shared device the tablet’s own account
 * does it without a PIN, as it answers an Unconfirmed order. The menu change is queued for the
 * guest pages at once; the Log keeps who tapped.
 */
export const markSoldOutAction = action(
  {
    permission: 'menu.item_sold_out',
    input: OnItemSoldOut,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { itemId, soldOut } = allowed.input
    return perform(allowed, (scope) =>
      markItemSoldOut(
        scope,
        { enqueue: (name, data) => enqueueJob(name, data) },
        { itemId, soldOut },
      ),
    )
  },
)

/**
 * Undoes "Open all" with its token (#219): one command ends the sittings Open all began, all or
 * none. If a guest has used one of them it ends none and answers `undo_stale`; a table closed or
 * opened again by someone else is left alone.
 */
export const undoOpenAllAction = action(
  {
    permission: 'tonight.table_all',
    input: UndoOpenAll,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'tables.undo_open_all', undo: allowed.input.undo }),
)

/**
 * The bill of a table as last read, and its linked group where it is in one (#540), for its sheet
 * (read-only). `group` is left out, not null, for a table in no group. Another venue's
 * tablet reads nothing here (RR-84), and neither does a DJ's sign-in or a member with no role there.
 */
export const tableBillAction = action(
  {
    permission: 'tonight.bill_see',
    input: OnTableRead,
    venue: venueOf,
    refused: (): TableBillAnswer => ({ ok: false }),
    event: 'tonight_table_bill_failed',
  },
  async ({ input, person }): Promise<TableBillAnswer> => {
    const sheet = await loadTableSheet({ tenantId: person.organization.id, ...input })
    return { ok: true, bill: sheet.bill, ...(sheet.group === null ? {} : { group: sheet.group }) }
  },
)

/** What the warning says before a waiter opens a table that is held later tonight (#329). */
export interface TableBookedLater {
  /** The party holding it; null for a block, which is nobody's booking. */
  readonly name: string | null
  /** Whether it is a block the venue put on, so the sentence says that instead of a name. */
  readonly block: boolean
  /** The hour they hold it from, on the venue's clock. */
  readonly time: string
}

type BookedLaterAnswer =
  | { readonly ok: true; readonly booked: TableBookedLater | null }
  | { readonly ok: false }

/**
 * Whether this table is reserved later tonight, or blocked (#329): the one case where opening a
 * table nobody was seated at is worth a question first. Every other table opens in silence, and a
 * read that does not get through opens it in silence too — the warning is advice, never a gate.
 */
export const tableBookedLaterAction = action(
  {
    permission: 'tonight.table_open',
    alternative: 'bookings.see',
    input: OnTableRead,
    venue: venueOf,
    refused: (): BookedLaterAnswer => ({ ok: false }),
    event: 'tonight_table_booked_later_failed',
  },
  async ({ input, person, actor }): Promise<BookedLaterAnswer> => {
    const read = await readTablesTonight(getPool(), {
      tenantId: person.organization.id,
      venueId: input.venueId,
      actor,
      tableIds: [input.tableId],
    })
    if (!read.ok) return { ok: false }
    const clock = clockIn(read.timezone)
    const [held] = read.tables
    return {
      ok: true,
      booked:
        held === undefined
          ? null
          : { name: held.name, block: held.kind === 'block', time: clock(held.from) ?? '' },
    }
  },
)

const OnNotServed = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  /** The line's place in the payment. */
  position: z.int().min(1).max(10_000),
  /** For part of a line (1 of 2): the quantity not served, a decimal text; all of it when left out. */
  quantity: z
    .string()
    .regex(/^\d{1,12}(?:\.\d{1,6})?$/)
    .optional(),
  pin,
})

/**
 * "Not served" on a paid line (the 11-18 refund decision, 148): a person who may give money back says
 * the guest paid for a line that was never served. The refund row is written first and the worker
 * sends it (the payment's refund job); nothing here calls the provider. A shared device asks the
 * person's own PIN, so the Log and the end of the night name who tapped. No Undo: the money is on
 * its way.
 */
export const notServedAction = action(
  {
    permission: 'payments.refund_line',
    input: OnNotServed,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { paymentId, position, quantity } = allowed.input
    return send(allowed, {
      type: 'payment.refund_line',
      paymentId,
      position,
      ...(quantity === undefined ? {} : { quantity }),
    })
  },
)

const OnRefund = z.strictObject({ venueId, refundId: idSchema('rf'), pin })
const OnRefundUndo = OnRefund.extend({ undo: z.strictObject({ entry: z.int().positive() }) })

/**
 * "Storno done" (#222): a manager or owner says the storno of a refund was made at the till. A
 * manager's PIN on a shared device; the Log names who. A second answer is refused
 * (`storno_answered`). Restro never checks the POS.
 */
export const stornoDoneAction = action(
  {
    permission: 'payments.storno',
    input: OnRefund,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'payment.storno_done', refundId: allowed.input.refundId }),
)

/**
 * Undo of "Storno done": the refund waits for its storno again. It needs the token the answer was
 * given with, so nobody can wipe someone else's answer.
 */
export const stornoUndoAction = action(
  {
    permission: 'payments.storno',
    input: OnRefundUndo,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { refundId, undo: token } = allowed.input
    return send(allowed, { type: 'payment.storno_undo', refundId, undo: token })
  },
)

/**
 * "Got it" on a refund that did not go through (#234): a manager or owner says they saw it, and
 * Tonight stops showing it. A manager's PIN on a shared device; the Log names who.
 */
export const refundFailedSeenAction = action(
  {
    permission: 'payments.storno',
    input: OnRefund,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) =>
    send(allowed, { type: 'payment.refund_failed_seen', refundId: allowed.input.refundId }),
)

/** Undo of "Got it": the refund shows again. It needs the token the answer was given with. */
export const refundFailedUnseenAction = action(
  {
    permission: 'payments.storno',
    input: OnRefundUndo,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { refundId, undo: token } = allowed.input
    return send(allowed, { type: 'payment.refund_failed_seen_undo', refundId, undo: token })
  },
)

const AnswerRefund = OnRefund.extend({ answer: z.enum(REFUND_ANSWERS) })
const REFUND_ANSWER_FAILED = 'tonight_refund_answer_failed'

/**
 * "It was refunded" or "It wasn't refunded" (#1290, D214): what a person found at the provider about
 * a refund Restro lost sight of. It never sends or repeats a refund, and it is not the provider's own
 * confirmation. A second answer is refused with the first (`refund_answered`).
 */
export const answerRefundAction = action(
  {
    permission: 'payments.answer',
    input: AnswerRefund,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    send(allowed, {
      type: 'payment.refund_answer',
      refundId: allowed.input.refundId,
      answer: allowed.input.answer,
    }),
)

/** Undo of the answer: nobody knows again. It needs the token the answer was given with. */
export const answerRefundUndoAction = action(
  {
    permission: 'payments.answer',
    input: OnRefundUndo,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    send(allowed, {
      type: 'payment.refund_answer_undo',
      refundId: allowed.input.refundId,
      undo: allowed.input.undo,
    }),
)

/**
 * "No receipt was printed" (#1290, D214): money went back before anybody knew whether the till had
 * printed a receipt, and a person says none was. No storno is asked for, unless a receipt turns up.
 */
export const noReceiptAction = action(
  {
    permission: 'payments.answer',
    input: OnRefund,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) => send(allowed, { type: 'payment.no_receipt', refundId: allowed.input.refundId }),
)

/** Undo of "No receipt was printed": the storno is asked about again. */
export const noReceiptUndoAction = action(
  {
    permission: 'payments.answer',
    input: OnRefundUndo,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    send(allowed, {
      type: 'payment.no_receipt_undo',
      refundId: allowed.input.refundId,
      undo: allowed.input.undo,
    }),
)

const OnAlert = z.strictObject({ venueId, alertId: idSchema('al'), pin })
const OnPayment = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  answering: z.enum(['close', 'lines_not_back']),
  answer: z.enum([
    'receipt_printed',
    'no_receipt',
    'on_till',
    'not_on_till',
    'close_on_till',
    'paid_twice',
  ]),
  pin,
})

/**
 * Marks an alert done: the acknowledgement of a card payment's items that may not be back on the
 * guests' table, of a payment stopped before closing and of the owners' money alerts (#115). The service path refuses a payment
 * question (`alert_needs_answer`), so a hidden button is not the only guard, and whoever doesn't hold
 * the permission the alert itself is for, or `payments.answer` while a stopped payment's alert says
 * that the card was charged after all (#1529).
 */
export const doneAlertAction = action(
  {
    permission: 'calls.alert_done',
    input: OnAlert,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => send(allowed, { type: 'alert.done', alertId: allowed.input.alertId }),
)

/** Queues the worker's next step of a payment a person's answer moved on. */
async function queueNextStep(
  scope: TonightScope,
  paymentId: string,
  state: unknown,
  reason: unknown,
): Promise<void> {
  if (typeof state !== 'string') return
  const step = paymentWorkerJob({ state, reason: typeof reason === 'string' ? reason : null })
  if (step === null) return
  try {
    await queuePaymentStep({ tenantId: scope.tenantId, venueId: scope.venueId, paymentId }, step)
  } catch (error) {
    // What the person said is saved; the recovery tick picks the payment up within a minute.
    logError('payment_worker_not_queued', error)
  }
}

/**
 * The answer to a payment question (#115): "Receipt printed" / "No receipt", or
 * for a pay-first sent order "On the till" / "Not on the till". The answer moves the payment on, so the
 * worker is queued at once (`paymentWorkerJob`, #113) and does not wait for the recovery tick.
 */
export const answerPaymentAction = action(
  {
    permission: 'payments.answer',
    input: OnPayment,
    venue: venueOf,
    pinPerson: true,
    pin: pinOf,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { paymentId, answering, answer } = allowed.input
    return perform(allowed, async (scope) => {
      const result = await runTableCommand(scope, {
        type: 'payment.answer',
        paymentId,
        answering,
        answer,
      })
      if (result.ok)
        await queueNextStep(scope, paymentId, result.details.state, result.details.answer)
      return result
    })
  },
)

/**
 * A browser's real push service missing from core's list would otherwise refuse phones with no trace.
 * The host alone: the endpoint's path is the device's secret.
 */
function logRefusedPushHost(input: unknown): void {
  const endpoint = (input as { endpoint?: unknown } | null)?.endpoint
  if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) return
  logWarn('push_endpoint_refused', { host: new URL(endpoint).hostname.slice(0, 253) })
}

/**
 * Registers this browser for the signed-in account's alerts (RR-86, D120), or says it again so a
 * rotated endpoint doesn't silently stop. On a shared device that is the device's own account, with
 * no PIN, at the device's own venue: core refuses any other.
 */
export const subscribePushAction = action(
  {
    permission: 'calls.push',
    input: PushSubscription,
    venue: venueOf,
    // The device's account, never the person it remembers after a PIN (screen review 11-18, C1):
    // core takes a push address only from an account, so that person would turn the alerts off.
    refused,
    event: WRITE_FAILED,
  },
  (allowed) => {
    const { endpoint, p256dh, auth } = allowed.input
    return send(allowed, { type: 'push.subscribe', endpoint, p256dh, auth })
  },
)

/** Ends this browser's alerts on a person's own sign-in. A shared device needs a PIN: refused. */
export const revokePushAction = action(
  {
    permission: 'calls.push',
    input: PushEnd,
    venue: venueOf,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  (allowed) =>
    send(allowed, { type: 'push.revoke', endpointHash: endpointHashOf(allowed.input.endpoint) }),
)
