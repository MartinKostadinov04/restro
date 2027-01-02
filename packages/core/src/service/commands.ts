// The service commands (design §2.1; spec #64 Implementation Decisions 3): one Zod-checked union,
// each command with the origins it may come from, the permission it needs and how a repeat is
// recognised. A command is a stub, refused `not_built`, until its ticket gives it a handler and
// the rest of its payload: the machinery around them (origins, permissions, provenance, locks,
// idempotency, the Log, the version) is real and runs for each of them. Built so far: the
// table-code commands (#70), the floor reading's worker steps (#71), the roles, staff, PINs and
// shared devices (#72), tables open for phones with their sittings (#73), the readings of a
// table's bill with the sitting's end by a reading (#74), the table's shared order (#75), Send and
// a sent order's way to the POS (#77), a payment's refund and dispute as read back after a
// provider's notice (#108), the waiter call with its Handled and its lapse (#81), the notice of an
// item out of stock in the POS (#80), paying on the bill up to a held card (#110), the alerts'
// lifecycle: Done, what was sent to whom, the pauses kept as alerts and the staff devices for Web
// Push (#83), the closing hour and the pre-opening check (#82), and the end of a service day
// (#84), staff's answer to an Unconfirmed sent order (#85), and connecting a venue's payment
// account (#109).
//
// A guest command's `tableId` is never the phone's word: the guest API resolves the table code
// and puts the table it found into the command (D121).

import { logEntries, TABLE_TAGS } from '@restro/db'
import { inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { VenueKey } from '../access'
import { orderingKeysOf } from '../apply/ordering-settings'
import { payFirstKeyOf } from '../apply/pay-first-settings'
import { payingKeysOf } from '../apply/paying-settings'

import { idSchema } from '../ids'
import { ORDER_EDIT_MAX_AGE_MS, ORDER_LIMITS } from '../table-order'
import { CALL_WAITER_KINDS } from '../theme'
import { payingCallRefused, payingRefundKey } from './access-alerts'
import { ACCESS_WAIT_COMMANDS } from './access-wait'
import {
  AlertDeliveredSchema,
  AlertSuppressedSchema,
  alertDelivered,
  alertDone,
  alertSuppressed,
  PushExpireSchema,
  PushRevokeSchema,
  PushSubscribeSchema,
  pushExpire,
  pushRevoke,
  pushSubscribe,
  syncPauseAlerts,
} from './alerts'
import { CAPTURE_STOPPED_COMMANDS } from './capture-stopped'
import { billCloseEnded, paymentBillLeft } from './close-empty-bill'
import { closeAtClosingHour } from './closing-hour'
import {
  type CommandDefinition,
  type CommandHandler,
  defineCommand,
  type ServiceTx,
} from './definition'
import { DEVICE_PAIRING_COMMANDS } from './device-pairing'
import { floorTablesGone, floorTablesNew } from './floor-alerts'
import { tableReturned, tableVanished } from './floor-pause'
import { archiveGoneTables, linkPosTable, removeGoneTables } from './gone-tables'
import { SHARE_COMMANDS } from './group-payment'
import { menuChangedALot } from './menu-change'
import { markNightReportSent } from './night-report-sent'
import { editOrder, type OrderEditCommand, tidyTableOrder } from './order'
import { endOutgrownPhonesAfter } from './own-phones'
import {
  AlertChangesSchema,
  OrderingChangesSchema,
  setAlertSettings,
  setOrderingRules,
  TelegramLinkSchema,
  telegramLink,
} from './owner-settings'
import { connectionsPausedTogether } from './pause-group-alert'
import {
  liftOrdering,
  pauseConnection,
  pauseOrdering,
  resumeTable,
  sweepPauses,
  transitionPause,
  undoPause,
} from './pauses'
import {
  payCancel,
  paymentCheck,
  paymentHoldCreated,
  paymentHoldUnknown,
  paymentPrice,
  paymentSettle,
  paymentStep,
  payReturned,
  payStart,
  shareStart,
  TipSchema,
} from './pay'
import { PAY_FIRST_COMMANDS } from './pay-first'
import {
  payFirstPermissionOf,
  payFirstProofOf,
  SetPayFirstSchema,
  setPayFirst,
} from './pay-first-settings'
import { PAY_ROUTE_COMMANDS } from './pay-route'
import { payingBreaker, payingPermissionMissing } from './paying-pause'
import { SetPayingSchema, setPayingChoices } from './paying-settings'
import { ACCOUNT_GONE_COMMANDS } from './payment-account-gone'
import {
  accountLost,
  accountObserved,
  accountStarted,
  accountWatched,
  CONNECT_PERMISSION,
  ConnectSchema,
  connectAccount,
  DisconnectSchema,
  DomainSchema,
  disconnectAccount,
  domainRegistered,
  LostSchema,
  ObservedSchema,
  PlatformSchema,
  platformRecorded,
  ReturnSchema,
  returnFromProvider,
  StartedSchema,
  TickCheckSchema,
  tickCheck,
  WatchedSchema,
} from './payment-connection'
import { LINES_BACK_COMMANDS } from './payment-lines-back'
import { paymentObserve } from './payment-observe'
import { PAYMENT_RECOVERY_ALERT_COMMANDS } from './payment-recovery-alert'
import {
  paymentRefundFailedSeen,
  paymentRefundFailedSeenUndo,
  paymentStornoDone,
  paymentStornoUndo,
} from './payment-refunds'
import { OWN_PHONE_COMMANDS } from './phone-codes'
import { preOpeningAlert } from './pre-opening'
import { recordReading } from './readings'
import { receiptBrought, receiptUnbrought } from './receipt-brought'
import { REFUND_ANSWER_COMMANDS } from './refund-answers'
import { paymentRefundLine, paymentRefundRouteOn, paymentRefundSent } from './refund-line'
import { RESERVATION_COMMANDS } from './reservations/commands'
import { PREPAYMENT_RECEIPT_COMMANDS } from './reservations/prepayment-receipt'
import { refused } from './results'
import { sendOrder } from './send'
import { SENT_ORDER_COMMANDS } from './sent-order'
import { sentOrderAnswer } from './sent-order-answer'
import { closeServiceDay } from './service-day-close'
import {
  closeAllTables,
  closeTableUndoing,
  markPaymentTable,
  newGuests,
  openAllTables,
  openTable,
  setTableTag,
  undoOpenAll,
} from './sittings'
import { soldOutMark } from './sold-out-mark'
import { SONG_COMMANDS } from './songs/commands'
import {
  addStaff,
  archiveRole,
  archiveStaff,
  assignStaff,
  copyRole,
  DeviceNameSchema,
  DisplayNameSchema,
  linkStaffAccount,
  linkStaffTelegram,
  MAX_REVEALED_PINS,
  markSharedDevice,
  PermissionListSchema,
  RoleNameSchema,
  RoleRefSchema,
  renameStaff,
  resetPin,
  resetPins,
  resetRole,
  revealPins,
  revokeSharedDevice,
  unassignStaff,
  updateRole,
} from './staff'
import { stockNotice } from './stock'
import { MAX_REVEALED_CODES, reissueTableCode, revealTableCodes } from './table-codes'
import { duplicateRole, endRole, giveRole, ROLE_SAVE_FIELDS, saveRole, WhereSchema } from './team'
import { changedSince, type UndoToken, UndoTokenSchema } from './undo'
import { callWaiter, lapseWaiterCall, waiterCallDone, waiterCallUndone } from './waiter-call'

const tableId = idSchema('tb')
const actionId = z.uuid()
const staffMemberId = idSchema('sm')

/** Milliseconds since the guest's tap (D121): the guest API copies it from the request. */
const ageMs = z
  .int()
  .nonnegative()
  .max(24 * 60 * 60_000)
const lineId = idSchema('ol')

/** One line of a Send as the phone saw it. */
const SendLineSchema = z.strictObject({
  itemId: idSchema('nd'),
  optionIds: z.array(idSchema('nd')).max(ORDER_LIMITS.options),
  qty: z.int().min(1).max(ORDER_LIMITS.quantity),
  note: z.string().max(ORDER_LIMITS.note),
  /**
   * The price of one the phone showed, options included (D222): only ever compared, never charged
   * or stored. Optional here so that a page from before it is refused by name (`page_outdated`).
   */
  seenUnitMinor: z.int().nonnegative().optional(),
})

/** A guest edit of the table's order (the guest API's, #75): remembered in the ring, 30 s old at most. */
function orderEdit<T extends string, F extends z.ZodRawShape>(type: T, fields: F) {
  return defineCommand({
    schema: z.strictObject({ type: z.literal(type), tableId, actionId, ageMs, ...fields }),
    origins: ['guest'],
    permission: null,
    idempotency: 'order_ring',
    maxAgeMs: ORDER_EDIT_MAX_AGE_MS,
    // The generic shape loses each edit's fields; the schema above is the edit's own.
    handle: (stx, command) => editOrder(stx, command as unknown as OrderEditCommand),
  })
}

/** A staff action on one table. */
function staffOnTable<T extends string>(
  type: T,
  permission: 'tables.resume',
  asks: VenueKey,
  handle: CommandHandler<{ readonly type: T; readonly tableId: string }>,
) {
  return defineCommand({
    schema: z.strictObject({ type: z.literal(type), tableId }),
    origins: ['staff'],
    permission,
    asks,
    idempotency: 'by_nature',
    handle,
  })
}

/**
 * A person confirmed that the table (Open all: the tables) is opened outside the venue's opening
 * hours (#1338). Without it such an opening is refused `outside_hours`; while the venue is open it
 * says nothing.
 */
const confirmedOutsideHours = z.literal(true).optional()

/**
 * Open and close, each the other's Undo in Tonight (#219): the write answers with an undo token (the
 * Log entry that says the table opened, or its sitting ended), and the inverse takes it back.
 * - The Undo of a close (`table.open` with a token) is refused `undo_stale` when the table's
 *   sitting began or ended again since, by anyone.
 * - The Undo of an open (`table.close` with a token) is `closeTableUndoing`: it also checks guests.
 */
function openOrClose(
  type: 'table.open' | 'table.close',
  handle: CommandHandler<{
    readonly type: 'table.open' | 'table.close'
    readonly tableId: string
    readonly undo?: UndoToken | undefined
    readonly confirmedOutsideHours?: true | undefined
  }>,
) {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal(type),
      tableId,
      undo: UndoTokenSchema.optional(),
      // Closing asks nothing about the hours, so only an open may say it was confirmed.
      confirmedOutsideHours:
        type === 'table.open' ? confirmedOutsideHours : z.undefined().optional(),
    }),
    origins: ['staff'],
    permission: 'tables.open_close',
    asks: 'tonight.table_open',
    idempotency: 'by_nature',
    quickOnSharedDevice: true,
    undoable: { kinds: [type === 'table.open' ? 'sitting.opened' : 'sitting.ended'] },
    ...(type === 'table.open'
      ? {
          undoStale: (stx: ServiceTx, command: { readonly tableId: string }, entry: number) =>
            changedSince(
              stx,
              entry,
              sql`${logEntries.tableId} = ${command.tableId}
                and ${inArray(logEntries.kind, ['sitting.opened', 'sitting.ended'])}`,
            ),
        }
      : {}),
    handle,
  })
}

/** A staff action on the whole venue. */
function staffOnVenue<T extends string>(
  type: T,
  permission: 'tables.open_close',
  asks: VenueKey,
  handle: CommandHandler<{ readonly type: T }>,
) {
  return defineCommand({
    schema: z.strictObject({ type: z.literal(type) }),
    origins: ['staff'],
    permission,
    asks,
    idempotency: 'by_nature',
    handle,
  })
}

/**
 * A change to the venue's roles, staff, PINs or shared devices (#72): `settings.roles`, with the
 * password entered within the last 15 minutes (D122 §7). A repeat makes the change again, or finds
 * it made and changes nothing. The organisation is locked with it, so who holds what stands still
 * while `power.ts` compares.
 */
function rolesChange<T extends string, F extends z.ZodRawShape>(
  type: T,
  fields: F,
  handle: CommandHandler<z.infer<z.ZodObject<F & { type: z.ZodLiteral<T> }>>>,
  more: Pick<CommandDefinition, 'venueLock' | 'organizationLock' | 'proves' | 'asks' | 'asksOf'>,
) {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal(type),
      ...fields,
      /** How many phones whoever asks has agreed to end with it (`phones_would_end`). */
      endsPhones: z.int().nonnegative().optional(),
    }),
    origins: ['staff'],
    permission: 'settings.roles',
    venueLock: 'share',
    organizationLock: 'share',
    ...more,
    freshSignIn: true,
    idempotency: 'by_nature',
    // Asked after every one of them, so that no change of who holds what can forget it. A phone can't
    // be brought back, so the change is refused with their number, and nothing of it stays, until it
    // comes with the number somebody was shown.
    handle: async (stx, command) => {
      const result = await handle(stx, command as Parameters<typeof handle>[1])
      if (result.status === 'refused') return result
      const ownPhonesEnded = await endOutgrownPhonesAfter(stx)
      if (ownPhonesEnded === 0) return result
      if (ownPhonesEnded > ((command as { endsPhones?: number }).endsPhones ?? 0)) {
        return refused(null, 'phones_would_end', { phones: ownPhonesEnded })
      }
      return { ...result, details: { ...result.details, ownPhonesEnded } }
    },
  })
}

/** The keys a change asks for; one that changes nothing asks for `otherwise`, never for nothing. */
const atLeast = <K>(keys: readonly K[], otherwise: K): readonly K[] =>
  keys.length === 0 ? [otherwise] : keys

/**
 * For a command that may end with somebody off the team: it also takes them off the alerts in
 * `venues.settings` (#1252), so it queues on the row and hands that writer its proof.
 */
const LEAVING = { venueLock: 'update', proves: { key: 'people.remove' } } as const
/** The same where they may leave more venues than this one. */
const LEAVING_ALL = { ...LEAVING, organizationLock: 'update' } as const

/** Every service command by type, with the ticket that builds it. */
export const SERVICE_COMMANDS = {
  // Guest (the guest API, D121).
  // #75: the table's shared order. Identical lines merge; a change below 1 removes the line, with
  // Undo for a few seconds; Restore brings the earlier order back, merged.
  'order.add': orderEdit('order.add', {
    itemId: idSchema('nd'),
    optionIds: z.array(idSchema('nd')).max(ORDER_LIMITS.options),
    qty: z.int().min(1).max(ORDER_LIMITS.quantity),
    note: z.string().max(ORDER_LIMITS.note),
  }),
  'order.change': orderEdit('order.change', {
    lineId,
    delta: z
      .int()
      .min(-ORDER_LIMITS.quantity)
      .max(ORDER_LIMITS.quantity)
      .refine((delta) => delta !== 0),
  }),
  'order.remove': orderEdit('order.remove', { lineId }),
  'order.undo': orderEdit('order.undo', { lineId }),
  'order.restore': orderEdit('order.restore', { setAsideAt: z.int().nonnegative() }),
  // #75: what time alone changes (an Undo closing, an idle order set aside), run by the guest API
  // before it answers a read past the order's next change, and by the worker's minute tick.
  // What time alone changes (an Undo closing, an idle order set aside): the worker's minute tick,
  // and the guest API before it answers a read past the order's next change. Never a guest's own
  // command (it has no action id): both run it as the system.
  'order.tidy': defineCommand({
    schema: z.strictObject({ type: z.literal('order.tidy'), tableId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: tidyTableOrder,
  }),
  // #77: Send. The lines are the order's as the guest saw them; a repeat gets the sent order the
  // action made. A deliberate repeat after the duplicate warning is a new action naming the sent
  // order it repeats (#78).
  'order.send': defineCommand({
    schema: z
      .strictObject({
        type: z.literal('order.send'),
        tableId,
        actionId,
        ageMs,
        confirmDuplicateOf: idSchema('so').optional(),
        /** The lines for the bill; empty when the Send has pay-first lines only. */
        lines: z.array(SendLineSchema).max(ORDER_LIMITS.lines),
        /**
         * The lines the guest pays for first (#113), with the tip; the guest API adds the hash of
         * the payment handle it hands the phone.
         */
        payFirst: z
          .strictObject({
            lines: z.array(SendLineSchema).min(1).max(ORDER_LIMITS.lines),
            tip: TipSchema,
            handleHash: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .optional(),
      })
      .refine((command) => command.lines.length > 0 || command.payFirst !== undefined),
    origins: ['guest'],
    permission: null,
    idempotency: 'sent_order',
    maxAgeMs: ORDER_EDIT_MAX_AGE_MS,
    handle: sendOrder,
  }),
  // #110: paying on the bill, from Pay to a held card. The phone names its payment by the handle's
  // hash, which the guest API makes; the handle itself never reaches the engine.
  'pay.start': payStart(),
  'pay.returned': payReturned(),
  'pay.cancel': payCancel(),
  // #543: sharing the bill by amount (D160 §3). A group payment for the ticked lines, and each
  // guest's hold on their own card; the phone names its hold by the handle's hash, as a Pay does.
  'share.start': shareStart(),
  // #81, #180: one open call per table: a later request is added to it. Not located; no text, no
  // identity.
  'waiter.call': defineCommand({
    schema: z.strictObject({
      type: z.literal('waiter.call'),
      tableId,
      actionId,
      kind: z.enum(CALL_WAITER_KINDS),
      ageMs,
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    maxAgeMs: ORDER_EDIT_MAX_AGE_MS,
    handle: callWaiter,
  }),

  // Staff (Tonight, D122 §7).
  // #73: open for phones, the sitting and its end by staff. "Open" on an open table says who
  // opened it; "New guests" names the sitting it ends, so a repeat after the new group sat down
  // changes nothing.
  'table.open': openOrClose('table.open', openTable),
  'table.close': openOrClose('table.close', closeTableUndoing),
  'table.new_guests': defineCommand({
    schema: z.strictObject({
      type: z.literal('table.new_guests'),
      tableId,
      sittingId: idSchema('st').optional(),
      confirmedOutsideHours,
    }),
    origins: ['staff'],
    permission: 'tables.open_close',
    asks: 'tonight.new_guests',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: newGuests,
  }),
  // Open all answers with an undo token too: its Undo is `table.close` per table (#219).
  'tables.open_all': defineCommand({
    schema: z.strictObject({ type: z.literal('tables.open_all'), confirmedOutsideHours }),
    origins: ['staff'],
    permission: 'tables.open_close',
    asks: 'tonight.table_all',
    idempotency: 'by_nature',
    undoable: { kinds: ['sitting.opened'] },
    handle: openAllTables,
  }),
  // #219: the Undo of Open all, in one transaction: ends the sittings that Open all opened, if none
  // has seen a guest, else none. The token is required, and must be Open all's.
  'tables.undo_open_all': defineCommand({
    schema: z.strictObject({ type: z.literal('tables.undo_open_all'), undo: UndoTokenSchema }),
    origins: ['staff'],
    permission: 'tables.open_close',
    asks: 'tonight.table_all',
    idempotency: 'by_nature',
    handle: undoOpenAll,
  }),
  'tables.close_all': staffOnVenue(
    'tables.close_all',
    'tables.open_close',
    'tonight.table_all',
    closeAllTables,
  ),
  // #73: a payment table (D122 §7, §8) is a menu-side mark (core/apply hides the table and retires
  // its code), run here for the permission and the `record` Log entry. A settings change: the
  // person's own sign-in of the last 15 minutes.
  'table.mark_payment': defineCommand({
    schema: z.strictObject({
      type: z.literal('table.mark_payment'),
      tableId,
      isPaymentTable: z.boolean(),
    }),
    origins: ['staff'],
    permission: 'settings.payment_tables',
    asks: 'tables.payment_table',
    proves: { key: 'tables.payment_table' },
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: markPaymentTable,
  }),
  // #959: the Table manager's tag (D194 §2): the owner tags a POS venue's table Not assigned,
  // Guest (its first code) or Payment, with the payment mark's right and fresh sign-in.
  'table.set_tag': defineCommand({
    schema: z.strictObject({
      type: z.literal('table.set_tag'),
      tableId,
      tag: z.enum(TABLE_TAGS),
    }),
    origins: ['staff'],
    permission: 'settings.payment_tables',
    asks: 'tables.payment_table',
    proves: { key: 'tables.payment_table' },
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setTableTag,
  }),
  // #960: the owner's Remove now of the tables gone from the POS (D195 §2), and the link of a
  // listed Guest table to another POS table (D194 §9), with the tag's right and fresh sign-in.
  'tables.remove_gone': removeGoneTables(),
  'table.link': linkPosTable(),
  // #79: staff lift a table's Unconfirmed or guard pause; pause all bars or one; a manager lifts.
  'table.resume': staffOnTable(
    'table.resume',
    'tables.resume',
    'tonight.table_resume',
    resumeTable,
  ),
  'ordering.pause': pauseOrdering(),
  'ordering.lift': liftOrdering(),
  'ordering.undo_pause': undoPause(),
  // #85: staff settle an Unconfirmed sent order: "Found on the bill" or "Not on the bill".
  'sent_order.answer': sentOrderAnswer(),
  // #437: the night’s Log line of an item marked sold out where orders are reviewed, or put
  // back on sale (D147). The mark itself is a menu change, through apply().
  'sold_out.mark': soldOutMark(),
  // #83: Done in Tonight or from the venue's Telegram group (`via`), and what the worker sends.
  'alert.done': defineCommand({
    schema: z.strictObject({ type: z.literal('alert.done'), alertId: idSchema('al') }),
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.alert_done',
    idempotency: 'by_nature',
    handle: alertDone,
  }),
  'alert.delivered': defineCommand({
    schema: AlertDeliveredSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: alertDelivered,
  }),
  'alert.suppressed': defineCommand({
    schema: AlertSuppressedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: alertSuppressed,
  }),
  'alerts.sync_pauses': defineCommand({
    schema: z.strictObject({ type: z.literal('alerts.sync_pauses') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: syncPauseAlerts,
  }),
  // #83: a signed-in account's installed device for Web Push (D122 §7).
  // D120 names the bar's tablet for push (RR-86): its account subscribes this device with no PIN.
  // `push.revoke` is not quick: one tap with no name would silence the tablet's money alerts.
  'push.subscribe': defineCommand({
    schema: PushSubscribeSchema,
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.push',
    idempotency: 'by_nature',
    quickOnSharedDevice: true,
    handle: pushSubscribe,
  }),
  'push.revoke': defineCommand({
    schema: PushRevokeSchema,
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.push',
    idempotency: 'by_nature',
    handle: pushRevoke,
  }),
  // The push service said the device is gone (404 or 410): the worker ends it.
  'push.expire': defineCommand({
    schema: PushExpireSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: pushExpire,
  }),
  'waiter_call.done': defineCommand({
    // #81
    schema: z.strictObject({ type: z.literal('waiter_call.done'), waiterCallId: idSchema('wc') }),
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.answer',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    undoable: { kinds: ['waiter_call.done'] },
    handle: waiterCallDone,
  }),
  // RR-58: the Undo of "Handled", on a shared device as "Handled" itself is.
  'waiter_call.undone': defineCommand({
    schema: z.strictObject({
      type: z.literal('waiter_call.undone'),
      waiterCallId: idSchema('wc'),
      undo: UndoTokenSchema,
    }),
    origins: ['staff'],
    permission: 'alerts.answer',
    asks: 'calls.answer',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    undoStale: (stx, command, entry) =>
      changedSince(
        stx,
        entry,
        sql`${logEntries.kind} = 'waiter_call.done'
          and ${logEntries.details} ->> 'waiterCallId' = ${command.waiterCallId}`,
      ),
    handle: waiterCallUndone,
  }),
  // #200: staff mark a captured payment's paper receipt Brought (no PIN on a shared device), and
  // Undo it.
  'receipt.brought': receiptBrought(),
  'receipt.unbrought': receiptUnbrought(),
  // #585: a prepayment's receipt, as the POS issued it or as the till owes it, and its number
  // typed by staff to close the to-do.
  ...PREPAYMENT_RECEIPT_COMMANDS,
  // #70: the one writer of `tables.code_generation`. A repeat issues yet another code, which is
  // what a manager pressing "new code" twice asks for.
  'table_code.reissue': defineCommand({
    schema: z.strictObject({ type: z.literal('table_code.reissue'), tableId }),
    origins: ['staff'],
    permission: 'settings.codes',
    asks: 'codes.replace',
    proves: { key: 'codes.replace' },
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: reissueTableCode,
  }),
  // #70: the admin sees its tables' codes again (a page of thumbnails, a sticker); the worker's
  // reveal endpoint opens the sealed copies once this is accepted.
  'table_code.reveal': defineCommand({
    schema: z.strictObject({
      type: z.literal('table_code.reveal'),
      tableIds: z.array(tableId).min(1).max(MAX_REVEALED_CODES),
    }),
    origins: ['staff'],
    permission: 'settings.codes',
    asks: 'codes.see',
    idempotency: 'by_nature',
    handle: revealTableCodes,
  }),
  // #87: the owner's hours and ordering rules, and who gets alerts: each a settings change (own
  // sign-in of the last 15 minutes) that merges into the venue's ordering settings and is one
  // `record` Log entry. An empty `changes` changes nothing: it only checks the right.
  'settings.ordering_set': defineCommand({
    schema: z.strictObject({
      type: z.literal('settings.ordering_set'),
      changes: OrderingChangesSchema,
    }),
    origins: ['staff'],
    permission: 'settings.guards',
    // No change only checks the right.
    asksOf: ({ changes }) => atLeast(orderingKeysOf(changes), 'venue.order_rules'),
    proves: { key: 'venue.order_rules', also: ['venue.hours'] },
    // Rewrites `venues.settings` read-modify-write: queue on the row instead of upgrading a shared lock.
    venueLock: 'update',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setOrderingRules,
  }),
  'settings.alerts_set': defineCommand({
    schema: z.strictObject({
      type: z.literal('settings.alerts_set'),
      changes: AlertChangesSchema,
    }),
    origins: ['staff'],
    permission: 'settings.alerts',
    asksOf: ({ changes }) => atLeast(orderingKeysOf(changes), 'venue.telegram'),
    proves: { key: 'venue.alerts', also: ['venue.telegram'] },
    // Rewrites `venues.settings` read-modify-write: queue on the row instead of upgrading a shared lock.
    venueLock: 'update',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setAlertSettings,
  }),
  // #109: connecting the venue's payment account (D125 2.2): a permission of its own and a sign-in of
  // the last 15 minutes. The return reads the account back, which needs the right but no new
  // sign-in (the provider's hosted form can take longer than 15 minutes).
  'payment_account.connect': defineCommand({
    payingState: true,
    schema: ConnectSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asks: 'account.connect',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: connectAccount,
  }),
  'payment_account.return': defineCommand({
    payingState: true,
    schema: ReturnSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asks: { action: 'account.return' },
    idempotency: 'by_nature',
    handle: returnFromProvider,
  }),
  'payment_account.disconnect': defineCommand({
    payingState: true,
    schema: DisconnectSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asks: 'account.connect',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: disconnectAccount,
  }),
  // #116: the smallest card payment and the venue's legal details (#198), by the same right.
  'settings.paying_set': defineCommand({
    payingState: true,
    schema: SetPayingSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asksOf: ({ changes }) => atLeast(payingKeysOf(changes), 'account.minimum'),
    proves: { key: 'account.minimum', also: ['account.legal'] },
    // Rewrites `venues.settings` read-modify-write: queue on the row instead of upgrading a shared lock.
    venueLock: 'update',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setPayingChoices,
  }),
  // #216: pay first. The venue's choices (Paying) need the right to connect payments, an area's or a
  // table's (the Table manager) the right to mark payment tables. A settings change, serialised on the
  // venue's row: two saves of different tables both stay.
  'pay_first.set': defineCommand({
    payingState: true,
    schema: SetPayFirstSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asksOf: ({ change }) => [payFirstKeyOf(change)],
    permissionOf: payFirstPermissionOf,
    proves: { key: 'account.pay_first' },
    provesOf: payFirstProofOf,
    // Rewrites `venues.settings` read-modify-write: queue on the row instead of upgrading a shared lock.
    venueLock: 'update',

    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setPayFirst,
  }),
  'payment_account.tick': defineCommand({
    payingState: true,
    schema: TickCheckSchema,
    origins: ['staff'],
    permission: CONNECT_PERMISSION,
    asks: 'account.connect',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: tickCheck,
  }),
  // #72: roles. A default role is named by its kind (`staff`, `manager`, `owner`).
  'role.copy': rolesChange(
    'role.copy',
    { fromRoleId: RoleRefSchema, name: RoleNameSchema },
    copyRole,
    { asks: 'roles.edit' },
  ),
  // A default role below the owner's is ticked and unticked here too (#366), named by its kind
  // when the venue has no row for it yet; its name stays as Restro ships it.
  'role.update': rolesChange(
    'role.update',
    {
      roleId: RoleRefSchema,
      name: RoleNameSchema.optional(),
      permissions: PermissionListSchema.optional(),
    },
    updateRole,
    { asks: 'roles.edit' },
  ),
  /** Puts a default role back as Restro ships it (#366). */
  'role.reset': rolesChange('role.reset', { roleId: RoleRefSchema }, resetRole, {
    asks: 'roles.edit',
  }),
  'role.archive': rolesChange('role.archive', { roleId: idSchema('rl') }, archiveRole, {
    asks: 'roles.edit',
  }),
  // #1278: a role in single permissions, for the roles page. `role.copy` and `role.update` are the
  // people page's until that page is there.
  'role.save': rolesChange('role.save', ROLE_SAVE_FIELDS, saveRole, { asks: 'roles.edit' }),
  'role.duplicate': rolesChange(
    'role.duplicate',
    { fromRoleId: RoleRefSchema, name: RoleNameSchema },
    duplicateRole,
    { asks: 'roles.edit' },
  ),
  // #72: staff members and their assignment at this venue.
  'staff.add': rolesChange(
    'staff.add',
    { displayName: DisplayNameSchema, roleId: RoleRefSchema },
    addStaff,
    { asksOf: () => ['people.edit', 'people.give_role'] },
  ),
  'staff.rename': rolesChange(
    'staff.rename',
    { staffMemberId, displayName: DisplayNameSchema },
    renameStaff,
    { asks: 'people.edit' },
  ),
  'staff.assign': rolesChange(
    'staff.assign',
    { staffMemberId, roleId: RoleRefSchema },
    assignStaff,
    { asks: 'people.give_role' },
  ),
  // #1252: these two and `staff.link_account` also rewrite the alert recipients in
  // `venues.settings`, so they queue on the row.
  'staff.unassign': rolesChange('staff.unassign', { staffMemberId }, unassignStaff, {
    ...LEAVING,
    asks: 'people.remove',
  }),
  'staff.archive': rolesChange('staff.archive', { staffMemberId }, archiveStaff, {
    ...LEAVING_ALL,
    asks: 'people.remove',
  }),
  'staff.link_account': rolesChange(
    'staff.link_account',
    {
      staffMemberId,
      userId: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
        .nullable(),
    },
    linkStaffAccount,
    { ...LEAVING_ALL, asks: 'people.phone' },
  ),
  // #1278: one more or one less role for a person, at chosen venues or for the whole organisation.
  // The engine asks for what opens the page, and the handler for the permission at each place.
  'staff.give_role': rolesChange(
    'staff.give_role',
    { staffMemberId, roleId: RoleRefSchema, where: WhereSchema },
    giveRole,
    { asks: 'people.see' },
  ),
  'staff.end_role': rolesChange(
    'staff.end_role',
    { staffMemberId, roleId: idSchema('rl'), where: WhereSchema },
    endRole,
    { ...LEAVING_ALL, asks: 'people.see' },
  ),
  // #87: a person's Telegram id (who may press Done in the venue's group); the owner can only
  // unlink here (`null`). Only the worker's `telegram.link` sets an id, once the person pressed Start
  // on the signed link the owner made for them.
  'staff.link_telegram': rolesChange(
    'staff.link_telegram',
    { staffMemberId, telegramUserId: z.null() },
    linkStaffTelegram,
    { asks: 'people.edit' },
  ),
  // #72: PINs. "New PIN" draws another; seeing PINs again is the worker's reveal endpoint, which
  // opens the sealed copies once this is accepted. Both need a fresh sign-in.
  'pin.reset': rolesChange('pin.reset', { staffMemberId }, resetPin, { asks: 'people.pin' }),
  // The people whose PIN somebody with fewer permissions has seen (#1278): new ones in one go.
  'pin.reset_many': rolesChange(
    'pin.reset_many',
    { staffMemberIds: z.array(staffMemberId).min(1).max(MAX_REVEALED_PINS) },
    resetPins,
    { asks: 'people.pin' },
  ),
  'pin.reveal': rolesChange(
    'pin.reveal',
    { staffMemberIds: z.array(staffMemberId).min(1).max(MAX_REVEALED_PINS) },
    revealPins,
    { asks: 'people.pin' },
  ),
  // #72: shared devices (the signed-in session marks itself; revoking is done from another). A
  // staff-only account marks its own browser the bar tablet (RR-O35, Martin 11-06): it holds no
  // `settings.roles`, so marking needs `night.view` (which the Staff role holds), the handler
  // refuses every account that holds more than staff, and the password of the last 15 minutes
  // stays. Stopping one stays the owner's, in Settings.
  'device.mark_shared': defineCommand({
    schema: z.strictObject({ type: z.literal('device.mark_shared'), name: DeviceNameSchema }),
    origins: ['staff'],
    permission: 'night.view',
    organizationLock: 'share',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: markSharedDevice,
  }),
  'device.revoke': rolesChange('device.revoke', { deviceId: idSchema('dv') }, revokeSharedDevice, {
    asks: 'devices.remove',
  }),
  // #311 (D153): a bar tablet paired with a one-time code from Settings › Team.
  ...DEVICE_PAIRING_COMMANDS,
  // #1280 (D212): a person's own phone, set up with a one-time code.
  ...OWN_PHONE_COMMANDS,

  // Worker (D122 §9: readings, sent orders, pauses, sittings, notices, sweeps, the day's end).
  // The floor reading (#71): a vanished table pauses its sitting, a returned one lifts the pause.
  'floor.table_vanished': tableVanished(),
  'floor.table_returned': tableReturned(),
  // #960: the automatic archive of gone tables (D195 §4), and the owner's notifications of new and
  // gone tables (counts only).
  'floor.archive_gone': archiveGoneTables(),
  'floor.tables_new': floorTablesNew(),
  'floor.tables_gone': floorTablesGone(),
  // #74: a reading of the table's bill, which ends the sitting when it shows the bill closed.
  'reading.record': recordReading(),
  'bill.close_ended': billCloseEnded(),
  'payment.bill_left': paymentBillLeft(),
  // #77: a sent order's way to the POS: the slot, each state, and the sweep of a dead worker's.
  ...SENT_ORDER_COMMANDS,
  // #79: the breaker pauses a POS connection, probes it and lifts it.
  'connection.pause': pauseConnection(),
  'pause.transition': transitionPause(),
  // #80: Tonight's notice of an item the POS says ran out, and its end when the item is back.
  'notice.record': stockNotice(),
  // #108: a refund or a dispute, read back from the provider after its notice.
  'payment.observe': paymentObserve(),
  // #222: a refund's storno, said done by a manager or owner (Undo within the window).
  'payment.storno_done': paymentStornoDone(),
  'payment.storno_undo': paymentStornoUndo(),
  // #234: a refund that did not go through, seen by a manager or owner (Undo within the window).
  'payment.refund_failed_seen': paymentRefundFailedSeen(),
  'payment.refund_failed_seen_undo': paymentRefundFailedSeenUndo(),
  // The 11-18 refund decision (148): "Not served" on a paid line writes the refund row first, the
  // worker records what the provider answered, an owner switches the route back on.
  'payment.refund_line': paymentRefundLine(),
  'payment.refund_sent': paymentRefundSent(),
  'payment_account.refund_route_on': paymentRefundRouteOn(),
  // #110: the worker's steps from `requested` to `held`, each a compare-and-set on the payment.
  'payment.price': paymentPrice(),
  'payment.hold_created': paymentHoldCreated(),
  'payment.check': paymentCheck(),
  'payment.settle': paymentSettle(),
  // #112: a hold whose outcome is unknown is released, never sent again with its key.
  'payment.hold_unknown': paymentHoldUnknown(),
  // #112: the payment provider's breaker pauses paying in the app at a venue, never ordering.
  'paying.breaker': payingBreaker(),
  'paying.permission_missing': payingPermissionMissing(),
  'paying.call_refused': payingCallRefused(),
  'paying.refund_key': payingRefundKey(),
  'payment.step': paymentStep(),
  // #111: the route after the hold: the queue, the turn, the move, the last check, the close, the
  // capture, the undo, and a manager's answer to an unconfirmed close.
  ...PAY_ROUTE_COMMANDS,
  ...ACCOUNT_GONE_COMMANDS,
  // #1290: the items a stopped payment left on its payment table, once a reading shows them back.
  ...LINES_BACK_COMMANDS,
  ...CAPTURE_STOPPED_COMMANDS,
  // #1290: what waits for the provider's access, and whom Restro tells after 30 minutes.
  ...ACCESS_WAIT_COMMANDS,
  // #1290: what a person records about a refund nobody knew the end of, and that no receipt was
  // printed for money that went back (each with its Undo within the window).
  ...REFUND_ANSWER_COMMANDS,
  // #113: a pay-first sent order entered on a payment table, and its check before the close.
  ...PAY_FIRST_COMMANDS,
  // #543: a group payment's holds (the guests' and staff's commands, and the worker's steps).
  ...SHARE_COMMANDS,
  // #109: what the provider answered about a venue's account: its account, a reading, the access
  // lost, the guest domain registered. A provider notice only nudges the worker to read.
  'payment_account.started': defineCommand({
    payingState: true,
    schema: StartedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: accountStarted,
  }),
  'payment_account.observed': defineCommand({
    payingState: true,
    schema: ObservedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: accountObserved,
  }),
  'payment_account.lost': defineCommand({
    payingState: true,
    schema: LostSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: accountLost,
  }),
  'payment_account.domain': defineCommand({
    payingState: true,
    schema: DomainSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: domainRegistered,
  }),
  'payment_account.platform': defineCommand({
    schema: PlatformSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: platformRecorded,
  }),
  // #1290: the daily look at a quiet account, or the last good call that made one needless.
  'payment_account.watched': defineCommand({
    schema: WatchedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: accountWatched,
  }),
  // #87: the Telegram poller heard the bot added to a group by the owner's link, removed from it,
  // or a person pressing Start on theirs. The signed link is the authority, checked by the worker.
  'telegram.link': defineCommand({
    schema: TelegramLinkSchema,
    origins: ['worker'],
    permission: null,
    // The permission of whoever made the link: they were asked before it was signed.
    proves: { key: 'venue.telegram', reason: 'telegram' },
    // Rewrites `venues.settings` read-modify-write: queue on the row instead of upgrading a shared lock.
    venueLock: 'update',
    idempotency: 'by_state',
    handle: telegramLink,
  }),
  // #81: a call nobody answered in the venue's time, or whose sitting ended, lapses.
  'waiter_call.lapse': defineCommand({
    schema: z.strictObject({ type: z.literal('waiter_call.lapse'), waiterCallId: idSchema('wc') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: lapseWaiterCall,
  }),
  // #79: the minute tick lifts the Unconfirmed table pauses older than 15 minutes.
  sweep: sweepPauses(),
  // #82: at the venue's closing hour the minute tick closes every table for phones.
  'hours.close_tables': defineCommand({
    schema: z.strictObject({ type: z.literal('hours.close_tables') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: closeAtClosingHour,
  }),
  // #82: a failed pre-opening check alerts the venue's staff and Restro's admin team, once a night.
  'hours.pre_opening_alert': preOpeningAlert(),
  // D191 (#922): a complete menu read, or its automatic publish, that changed the menu a lot.
  'menu.changed_a_lot': menuChangedALot(),
  // #920: venues on one POS that paused together: one alert to Restro's team.
  'connections.paused_together': connectionsPausedTogether(),
  // #1050: a phase of the payment recovery failing for an organisation, and its first good pass.
  ...PAYMENT_RECOVERY_ALERT_COMMANDS,
  // #84: an ended service day's retention, its cleared action ids and its totals.
  'service_day.close': defineCommand({
    schema: z.strictObject({ type: z.literal('service_day.close'), serviceDate: z.iso.date() }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: closeServiceDay,
  }),
  // #179: Telegram accepted a closed day's end-of-night message; the hourly tick stops sending it.
  'service_day.report_sent': defineCommand({
    schema: z.strictObject({
      type: z.literal('service_day.report_sent'),
      serviceDate: z.iso.date(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: markNightReportSent,
  }),
  // #323: the reservations side — the plan and its spots, the venue's spot kinds and settings, the
  // guest records and their erasure, the booking book, tonight's statuses and spots, the waiting
  // list, the blocks, and the night's record with the sweep that marks who was never seated.
  ...RESERVATION_COMMANDS,
  // #521: the song-request side — a guest's ask, their second ask on somebody else's and their
  // withdrawal, the DJ's play-marks and their sixty-second undo, his answers to a greeting and the
  // size of his set, the door to new requests, the venue's settings and prices, and the worker's
  // automatic stop, ninety-minute release, night sweep and the two it writes down about the money.
  ...SONG_COMMANDS,
} as const satisfies Record<string, CommandDefinition>

/** One command type. */
export type ServiceCommandType = keyof typeof SERVICE_COMMANDS

/** One service command, as its schema parses it. */
export type ServiceCommand = {
  [K in ServiceCommandType]: z.infer<(typeof SERVICE_COMMANDS)[K]['schema']>
}[ServiceCommandType]

const schemas = Object.values(SERVICE_COMMANDS).map((definition) => definition.schema)

/** The whole union, for callers that check a command before they pass it on. */
export const ServiceCommandSchema = z.discriminatedUnion(
  'type',
  schemas as unknown as [(typeof schemas)[number], ...(typeof schemas)[number][]],
)
