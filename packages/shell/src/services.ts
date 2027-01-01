// The services contract (D71, D72): what a face and its host say to each other about the guest's
// bag, the table bill, waiter requests and payment. Pure types and Zod, no I/O.
//
//   host → face:  `ServiceState`, the host's own record of the bill, the requests, this phone's
//                 payment. The face draws it and nothing else.
//   face → host:  `GuestCommand`, one guest action with an `actionId` (a uuid made once per
//                 action and reused on a retry, so the host can answer a repeat with the first
//                 answer: idempotency). The host answers `CommandResult`.
//
// A face never succeeds on its own (D72). After a command it shows "pending", and only a result
// of `accepted` or `rejected` from the host, or the host's state, changes what the guest sees:
// it adds no sent order on the bill, confirms no waiter and reports no payment by itself. Every amount a
// face shows comes from the host as `ViewMoney`, except the bag estimate (bag.ts).
//
// The table's shared order (D117, D121; #75): every phone at a table edits one order. The face
// sends `order.add`, `order.change`, `order.remove`, `order.undo` and `order.restore`; the host
// may draw an edit at once (optimistic) and takes it back when the server refuses it, and the
// server's next state is always the truth. A Send is never drawn before the server answers.
//
// The location check (D118, D121, D122 §4; #76): where the venue checks, only phones at the table
// may add or change on-the-bill lines, send them, or see the order and the bill. The face never
// sees a position, a pass or a Turnstile token: the host answers an edit `location_needed`, the
// face draws the consent screen (`state.location.prompt`), and the guest's "Allow" goes through
// `binding.location`, which locates the phone and carries the waiting edit on. A failed check
// offers "Call a waiter" and "Cancel".
//
/// Paying (#110, #114, D127): the face sends `pay.start` (lines of `tableBill` and a tip),
// `pay.returned` and `pay.cancel`; the host holds the payment handle and the provider's form
// values, answers `state.payment`, and fills the form slot (`ServiceBinding.payForm`) the face
// places. `paying` says whether paying is on, paused or off here. The screens are worded by
// `strings.pay` and chosen by `payScreen` (paying.ts); the tip and the totals come from
// `choosePay` (paying.ts). The face shows no success of its own: "Paid" is `payment.state`
// `captured`.
//
// The shapes fit the Stage 4 design (docs/reviews/connector-architecture/A5-guest-outbound.md
// 5.1): commands carry our own ids (`nd_` for items and options) and never a barsy id or a table
// token, and the guest's view of an order is "received / sent / problem". The one price a command
// carries is the unit price a Send's line showed the guest (D222): the host compares it with its
// own and charges its own.

import {
  type Currency,
  DecimalQuantitySchema,
  idSchema,
  type LocalizedText,
  type NodeId,
} from '@restro/core'
import { z } from 'zod'

import { SERVICE_KINDS, type ServiceKind } from './features'
import type { ViewMoney } from './money'
import type {
  BillLineStatus,
  PaymentState,
  PaymentStop,
  PriceStopCard,
  RequestStatus,
  ShareHoldState,
  ShareHoldStop,
  ShareStop,
} from './service-vocabulary'
import type { ViewText } from './text'

export {
  BILL_LINE_STATUSES,
  type BillLineStatus,
  GUEST_REFUSAL_CODES,
  type GuestRefusalCode,
  PAYMENT_STATES,
  type PaymentState,
  REQUEST_STATUSES,
  type RequestStatus,
  SHARE_ENDS,
  SHARE_HOLD_STATES,
  type ShareEnd,
  type ShareHoldState,
} from './service-vocabulary'

/** The limits of a command: the schema, the bag reducer and the screens all read these. */
export const SERVICE_LIMITS = {
  /** Lines in one order. */
  lines: 50,
  /** Quantity of one line. */
  quantity: 50,
  /** Chosen options on one line. */
  options: 32,
  /** A note, in characters. */
  note: 200,
  /** A promo code, in characters. */
  promo: 32,
  /** Bill lines one payment picks. */
  payLines: 200,
  /** A tip in whole percent. */
  tipPercentMax: 30,
} as const

/* ---------------------------------------------------------------------------------------------
 * Commands (face → host)
 * ------------------------------------------------------------------------------------------- */

/** One order line of an `order.send` command: our ids, a quantity, a note and the price shown. */
export interface OrderLine {
  readonly itemId: NodeId
  readonly optionIds: readonly NodeId[]
  readonly qty: number
  readonly note: string
  /**
   * The price of one the guest saw, options included, in minor units (D222). The host only
   * compares it with its own newest price, and refuses the Send (`price_changed`) when they differ.
   */
  readonly seenUnitMinor: number
}

/** One item of a refused Send whose price is no longer the one the guest saw (D222). */
export interface PriceChangeView {
  readonly itemId: NodeId
  readonly optionIds: readonly NodeId[]
  /** The price of one with these options that the phone showed. */
  readonly oldMinor: number
  /** The price of one with these options now. */
  readonly newMinor: number
}

/**
 * One guest action. `actionId` is a uuid made once per user action and reused on a retry
 * (idempotency): the host answers a repeated `actionId` with the answer it gave the first time.
 */
export type GuestCommand =
  | {
      /** Puts an item on the table's order (merged into an identical line). */
      readonly kind: 'order.add'
      readonly actionId: string
      readonly itemId: NodeId
      readonly optionIds: readonly NodeId[]
      readonly qty: number
      readonly note: string
    }
  | {
      /** Changes a line's quantity by `delta`; down to nothing removes it. */
      readonly kind: 'order.change'
      readonly actionId: string
      readonly lineId: string
      readonly delta: number
    }
  | { readonly kind: 'order.remove'; readonly actionId: string; readonly lineId: string }
  /** Brings back a removed line while its Undo lasts. */
  | { readonly kind: 'order.undo'; readonly actionId: string; readonly lineId: string }
  /** Brings back the earlier order set aside at `setAsideAt` (milliseconds since the epoch). */
  | { readonly kind: 'order.restore'; readonly actionId: string; readonly setAsideAt: number }
  /** The guest's own "Allow location": locates the phone to see the order and the bill (#76). */
  | { readonly kind: 'location.check'; readonly actionId: string }
  | {
      readonly kind: 'order.send'
      readonly actionId: string
      /** The on-the-bill lines; empty when the Send has only pay-first lines. */
      readonly lines: readonly OrderLine[]
      /** The sent order a duplicate check named, when the guest chose "Send another" (#78). */
      readonly confirmDuplicateOf?: string
      /**
       * The pay-first lines the guest pays for at this Send (#113, D113), with the tip (at most one
       * of the two; neither is no tip). They become one payment; the host answers its handle.
       */
      readonly payFirst?: {
        readonly lines: readonly OrderLine[]
        readonly tipMinor: number | null
        readonly tipPercent: number | null
      }
    }
  | {
      readonly kind: 'service.request'
      readonly actionId: string
      readonly request: ServiceKind
      readonly note: string
    }
  | {
      readonly kind: 'service.cancel'
      readonly actionId: string
      readonly requestId: string
    }
  /**
   * Pay (#110, #114, D127): picks whole lines of the table's bill or the whole bill, with every
   * picked line as the phone saw it (the knock, D111) and an optional tip: at most one of
   * `tipMinor` and `tipPercent`, neither is no tip (it starts at zero). The host adds Turnstile's
   * token and keeps the payment's handle; the face sees only `payment`.
   */
  | {
      readonly kind: 'pay.start'
      readonly actionId: string
      readonly pick: PayPick
      readonly seen: readonly PaySeenLine[]
      readonly tipMinor: number | null
      readonly tipPercent: number | null
      /**
       * The guest's email for the venue's electronic receipt (#186), only where
       * `paying.electronicReceipt` is true: one valid address. Absent: the waiter brings paper.
       */
      readonly receiptEmail?: string
    }
  /** The phone is back from the card form (a nudge: Restro reads the hold from the provider). */
  | { readonly kind: 'pay.returned'; readonly actionId: string }
  /** "Pay later": only before the hold; after it the answer is `too_late`. */
  | { readonly kind: 'pay.cancel'; readonly actionId: string }
  /**
   * "Split the amount" (D160 §3, #544): the picked lines become one group payment the table
   * settles together. It picks exactly as a Pay does and carries no tip and no receipt address of
   * its own — each guest's tip rides on their own part, and a group payment emails no receipt.
   */
  | {
      readonly kind: 'share.start'
      readonly actionId: string
      readonly pick: PayPick
      readonly seen: readonly PaySeenLine[]
    }
  /**
   * This phone's own part of the group payment, with its own tip (at most one of `tipMinor` and
   * `tipPercent`; neither is no tip). `rest` is "The rest" as one tap, which the server reads
   * against the holds of the moment. The host keeps the part's handle; the face sees only `share`.
   */
  | {
      readonly kind: 'share.hold'
      readonly actionId: string
      readonly paymentId: string
      readonly part: { readonly kind: 'amount'; readonly minor: number } | { readonly kind: 'rest' }
      readonly tipMinor: number | null
      readonly tipPercent: number | null
    }
  /** "Take my part back", until the shared amount is covered (D160 2.5). */
  | { readonly kind: 'share.withdraw'; readonly actionId: string }
  /** The phone is back from the card form of its own part (a nudge, as `pay.returned` is). */
  | { readonly kind: 'share.returned'; readonly actionId: string }

/** What a `pay.start` or a `share.start` picks: lines of the bill, each with a quantity, or all. */
export type PayPick =
  | {
      readonly kind: 'lines'
      readonly lines: readonly { readonly lineId: string; readonly quantity: string }[]
    }
  | { readonly kind: 'whole' }

/** One bill line as the phone saw it when it paid: the line, its quantity and its amount. */
export interface PaySeenLine {
  readonly lineId: string
  readonly quantity: string
  readonly amountMinor: number
}

const ActionIdSchema = z.uuid()
const HostIdSchema = z.string().min(1).max(64)
const OrderLineIdSchema = idSchema('ol')

const OrderLineSchema = z.strictObject({
  itemId: idSchema('nd'),
  optionIds: z.array(idSchema('nd')).max(SERVICE_LIMITS.options),
  qty: z.int().min(1).max(SERVICE_LIMITS.quantity),
  note: z.string().max(SERVICE_LIMITS.note),
  // Optional on the wire only: a page opened before D222 sends none, and is refused by name
  // (`page_outdated`) rather than as a malformed request.
  seenUnitMinor: z.int().nonnegative().optional(),
})

const BillLineIdSchema = idSchema('bn')

/** A guest's email for the venue's electronic receipt: one valid address, nothing else (#186). */
export const ReceiptEmailSchema = z.email().max(254)

/** What a `pay.start` or a `share.start` picks: whole lines of the bill, or the whole bill. */
const PickSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('lines'),
    lines: z
      .array(z.strictObject({ lineId: BillLineIdSchema, quantity: DecimalQuantitySchema }))
      .min(1)
      .max(SERVICE_LIMITS.payLines),
  }),
  z.strictObject({ kind: z.literal('whole') }),
])

/** The knock (D111): every picked line as the phone saw it when it picked. */
const SeenSchema = z
  .array(
    z.strictObject({
      lineId: BillLineIdSchema,
      quantity: DecimalQuantitySchema,
      amountMinor: z.int(),
    }),
  )
  .min(1)
  .max(SERVICE_LIMITS.payLines)

/** At most one of `tipMinor` and `tipPercent`; neither is no tip (it starts at zero, D127). */
const TipFields = {
  tipMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  tipPercent: z.int().min(1).max(SERVICE_LIMITS.tipPercentMax).nullable(),
} as const

const oneTip = { message: 'set either tipMinor or tipPercent, not both', path: ['tipPercent'] }

/**
 * The party's prepaid credit as the phone was shown it (D180, `TableBillView.prepaidMinor`): the
 * host adds it to a Pay and to Split the amount, never the face. A credit that changed since is
 * `bill_changed`, as a changed line is. Absent is none.
 */
const SeenPrepaidSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional()

/**
 * Whether the phone showed the party's prepayment taken off the picked lines (D181,
 * `prepaidOffOf`): the host adds it beside `prepaidMinor`, never the face. Absent is not.
 */
const SeenDeductsSchema = z.boolean().optional()

/** `pay.start`: whole lines of the bill (a line's whole quantity) or the whole bill (D127). */
export const PayStartSchema = z
  .strictObject({
    kind: z.literal('pay.start'),
    actionId: ActionIdSchema,
    pick: PickSchema,
    seen: SeenSchema,
    ...TipFields,
    receiptEmail: ReceiptEmailSchema.optional(),
    prepaidMinor: SeenPrepaidSchema,
    prepaidDeducts: SeenDeductsSchema,
  })
  .refine((command) => command.tipMinor === null || command.tipPercent === null, oneTip)

/**
 * `share.start`: the guest shares the picked lines by amount, so the table settles together (a
 * group payment, D160 §3; "Split the amount" is the button's wording only). It picks exactly as a
 * Pay does and carries no tip and no receipt address of its own: each guest's tip rides on their
 * own hold (2.6), and a group payment sends no emailed receipt (2.19).
 */
export const ShareStartSchema = z.strictObject({
  kind: z.literal('share.start'),
  actionId: ActionIdSchema,
  pick: PickSchema,
  seen: SeenSchema,
  prepaidMinor: SeenPrepaidSchema,
  prepaidDeducts: SeenDeductsSchema,
})

/**
 * `share.hold`: this phone's own part of a share, with its own tip. `rest` is "The rest" as one
 * tap (D160 2.11); an amount is minor units. The host answers the hold's handle, which only this
 * phone holds.
 */
export const ShareHoldSchema = z
  .strictObject({
    kind: z.literal('share.hold'),
    actionId: ActionIdSchema,
    paymentId: idSchema('py'),
    part: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('amount'),
        minor: z.int().positive().max(Number.MAX_SAFE_INTEGER),
      }),
      z.strictObject({ kind: z.literal('rest') }),
    ]),
    ...TipFields,
  })
  .refine((command) => command.tipMinor === null || command.tipPercent === null, oneTip)

/** `share.withdraw`: "Take my part back", until the shared amount is covered (D160 2.5). */
export const ShareWithdrawSchema = z.strictObject({
  kind: z.literal('share.withdraw'),
  actionId: ActionIdSchema,
})

/** `share.returned`: this phone is back from the card form of its own hold (a nudge). */
export const ShareReturnedSchema = z.strictObject({
  kind: z.literal('share.returned'),
  actionId: ActionIdSchema,
})

/** `pay.returned`: the payment is named by the handle in `X-Restro-Payment`. */
export const PayReturnedSchema = z.strictObject({
  kind: z.literal('pay.returned'),
  actionId: ActionIdSchema,
})

/** `pay.cancel`: before the hold only. */
export const PayCancelSchema = z.strictObject({
  kind: z.literal('pay.cancel'),
  actionId: ActionIdSchema,
})

/**
 * The strict schema of a command, for the host to parse what a face sent: unknown keys are
 * refused, and so are a quantity outside 1–50, more than 50 lines or 32 options, a note over 200
 * characters and a tip percent outside 1–30. A `pay.start` names at most one of `tipPercent` and
 * `tipMinor`.
 */
export const GuestCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('order.add'),
    actionId: ActionIdSchema,
    itemId: idSchema('nd'),
    optionIds: z.array(idSchema('nd')).max(SERVICE_LIMITS.options),
    qty: z.int().min(1).max(SERVICE_LIMITS.quantity),
    note: z.string().max(SERVICE_LIMITS.note),
  }),
  z.strictObject({
    kind: z.literal('order.change'),
    actionId: ActionIdSchema,
    lineId: OrderLineIdSchema,
    delta: z
      .int()
      .min(-SERVICE_LIMITS.quantity)
      .max(SERVICE_LIMITS.quantity)
      .refine((delta) => delta !== 0, 'a change of nothing'),
  }),
  z.strictObject({
    kind: z.literal('order.remove'),
    actionId: ActionIdSchema,
    lineId: OrderLineIdSchema,
  }),
  z.strictObject({
    kind: z.literal('order.undo'),
    actionId: ActionIdSchema,
    lineId: OrderLineIdSchema,
  }),
  z.strictObject({
    kind: z.literal('order.restore'),
    actionId: ActionIdSchema,
    setAsideAt: z.int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('location.check'),
    actionId: ActionIdSchema,
  }),
  z
    .strictObject({
      kind: z.literal('order.send'),
      actionId: ActionIdSchema,
      lines: z.array(OrderLineSchema).max(SERVICE_LIMITS.lines),
      confirmDuplicateOf: idSchema('so').optional(),
      payFirst: z
        .strictObject({
          lines: z.array(OrderLineSchema).min(1).max(SERVICE_LIMITS.lines),
          tipMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
          tipPercent: z.int().min(1).max(SERVICE_LIMITS.tipPercentMax).nullable(),
        })
        .refine((part) => part.tipMinor === null || part.tipPercent === null, {
          message: 'set either tipMinor or tipPercent, not both',
          path: ['tipPercent'],
        })
        .optional(),
    })
    .refine((command) => command.lines.length > 0 || command.payFirst !== undefined, {
      message: 'a Send names at least one line',
      path: ['lines'],
    }),
  z.strictObject({
    kind: z.literal('service.request'),
    actionId: ActionIdSchema,
    request: z.enum(SERVICE_KINDS),
    note: z.string().max(SERVICE_LIMITS.note),
  }),
  z.strictObject({
    kind: z.literal('service.cancel'),
    actionId: ActionIdSchema,
    requestId: HostIdSchema,
  }),
  PayStartSchema,
  PayReturnedSchema,
  PayCancelSchema,
  ShareStartSchema,
  ShareHoldSchema,
  ShareWithdrawSchema,
  ShareReturnedSchema,
])

/** What the host answers to a command. */
export interface CommandResult {
  /** The `actionId` of the command this answers. */
  readonly actionId: string
  /** `pending`: received, the outcome is not known yet. Only the host's state or a repeat of the command settles it. */
  readonly status: 'pending' | 'accepted' | 'rejected'
  /** What to tell the guest (a rejection reason, "ask your waiter"), in a language. */
  readonly message: ViewText | null
  /** A short reference to show the guest (for example to quote to staff), or null. */
  readonly ref: string | null
  /** Why the host said no (`GUEST_REFUSAL_CODES`), for the face to word; null or absent otherwise. */
  readonly code?: string | null
  /**
   * What the command made or acted on (the order line an `order.add` made, the sent order a Send
   * made, the item an `item_unavailable` names), or null.
   */
  readonly subjectId?: string | null
  /**
   * An accepted Send whose pay-first part alone was refused (#293, DA-1): the on-the-bill lines
   * went, the pay-first lines stayed in the bag, and this code says why they did ("below_minimum",
   * "rate_limited"). Null or absent for every other answer.
   */
  readonly payFirstRefused?: string | null
  /**
   * A part of a group payment refused against the shared amount (`above_share`,
   * `rest_below_minimum`): what was left to claim when the server read the holds, so the face
   * words the amount as it is now, not as it saw it before the race (#987 item 7). Absent or null
   * for every other answer.
   */
  readonly leftMinor?: number | null
  /**
   * A Send refused because prices changed (`price_changed`, D222): every item whose price is no
   * longer the one the guest saw, for the face to ask about at once. Absent for every other answer.
   */
  readonly priceChanges?: readonly PriceChangeView[] | null
}

/* ---------------------------------------------------------------------------------------------
 * State (host → face)
 * ------------------------------------------------------------------------------------------- */

/** One line of a sent order on the bill. */
export interface BillLineView {
  readonly id: string
  readonly name: ViewText
  readonly qty: number
  readonly total: ViewMoney
  readonly status: BillLineStatus
  readonly options: readonly ViewText[]
}

/** One sent order of the table bill: what the guests sent together, or what staff entered. */
export interface BillSentOrderView {
  readonly id: string
  readonly origin: 'guest' | 'staff'
  /** The time of the sent order as the host wants it shown ("19:42"). */
  readonly time: string
  /** The `actionId` of the `order.send` this sent order answers, or null for a staff sent order. */
  readonly actionId: string | null
  readonly lines: readonly BillLineView[]
}

/** The table bill as the host has it. The face draws it and never adds to it. */
export interface BillView {
  readonly revision: number
  readonly sentOrders: readonly BillSentOrderView[]
  readonly total: ViewMoney
  readonly updatedAt: string
}

/** One line of the table's bill for paying: the POS's own amount, never a price × quantity. */
export interface TableBillLineView {
  /** Our id for the line (`bn_`): what a `pay.start` names. */
  readonly id: string
  /** Our item's name; null is "Other item", worded by the shell. */
  readonly name: LocalizedText | null
  /** The quantity as the POS gives it, decimal text ("2", "0.5"). */
  readonly quantity: string
  /** The line's signed amount in minor units: a discount is negative, a free line 0. */
  readonly amountMinor: number
  /** In a payment that isn't final (D127): greyed, no payer, amount or timer. */
  readonly beingPaid: boolean
}

/**
 * One line paid in the app in this sitting (D127 1.2, "Paid in the app"): the name the guest saw,
 * the quantity and the amount. It names no payer and carries no id (rule 3); it stays on the bill
 * until the sitting ends.
 */
export interface PaidLineView {
  /**
   * Restro's own refund of the line (the 11-18 refund decision, 148): `sending` until the provider
   * says it is made, `refunded` then (D72: no local success), `failed` when it did not go through.
   */
  readonly refund?: 'sending' | 'refunded' | 'failed'
  /** The line's name per language; null is "Other item", worded by the shell. */
  readonly name: LocalizedText | null
  /** The quantity as decimal text ("2", "0.5"). */
  readonly quantity: string
  readonly amountMinor: number
}

/** One bill of the table (a table may hold several on the POS). */
export interface TableBillPartView {
  readonly id: string
  /** The whole bill is in a payment that isn't final. */
  readonly beingPaid: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  readonly lines: readonly TableBillLineView[]
}

/** The table's bill as the host read it from the POS (#74). */
export interface TableBillView {
  /** Seconds since the reading: "Updated 12 s ago". */
  readonly readAgoSeconds: number
  /**
   * When the reading was made, in milliseconds by the phone's clock (the clock of a sent order's
   * `sentAt`, so the two compare). Absent where the host does not say.
   */
  readonly readAt?: number
  /**
   * The same moment on the server's clock (milliseconds), the one a payment's `paidAt` is on:
   * the two compare without the phone's clock (#586). Absent from an older server.
   */
  readonly serverReadAt?: number
  /** False when the latest reading failed: the last good bill is drawn marked not up to date. */
  readonly complete: boolean
  readonly currency: Currency
  readonly totalMinor: number
  readonly paidMinor: number
  /** "Left to pay". */
  readonly owedMinor: number
  readonly parts: readonly TableBillPartView[]
  /** The lines paid in the app in this sitting, greyed under "Paid in the app" on every phone. */
  readonly paidLines: readonly PaidLineView[]
  /**
   * What the party prepaid and the venue still holds (D180), minor units: paying in the app leaves
   * at least this much of the party's open lines for the waiter's bill, and a Pay or a split that
   * would leave less is refused `prepayment_reserved`. Only the amount, never whose. Absent is none.
   */
  readonly prepaidMinor?: number
  /**
   * The prepayment comes off the bill instead (D181): ticked lines worth at least it show "Prepaid
   * at booking" taken off, and the card pays the rest plus the tip (`prepaidOffOf`). Absent is not.
   */
  readonly prepaidOffBill?: true
}

/** One member table of a linked group's bill, under its own heading. Nothing names a person. */
export interface GroupTableView {
  /** The table's name. */
  readonly label: string
  /** The table this phone is at. */
  readonly own: boolean
  /**
   * False when the table's latest reading failed or none was made yet (rule 6): its last lines
   * are drawn marked as updating.
   */
  readonly complete: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  /** "Left to pay" at this table. */
  readonly owedMinor: number
  readonly parts: readonly TableBillPartView[]
  readonly paidLines: readonly PaidLineView[]
}

/** A linked group's bill: grouped by table, one total (D139: nothing attributed to a person). */
export interface GroupBillView {
  /** False while a member table's bill is not known well: the total is drawn as not final. */
  readonly complete: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  /** "Left to pay" for the whole party. */
  readonly owedMinor: number
  /**
   * One payment may cover lines of several member tables (#542): "The whole bill" takes every
   * member's free lines, each table's heading has a "Whole table" tick, and the lines of any
   * tables can be paid together. False or absent: each table pays its own (the POS takes one
   * table's payment at a time), and the pay screen says so in one line.
   */
  readonly paysAcross?: boolean
  /** Every member table, this one included, in the order of their names. */
  readonly tables: readonly GroupTableView[]
}

/**
 * The venue's legal details as the pay screen shows them (#198, D127 log 1.6): who the payment is
 * processed for, and what the two links open. Public fields only.
 */
export interface PayingLegal {
  /** The legal name: "Payment processed by Stripe for [legal name]". */
  readonly name: string
  /** The company's ЕИК (9 digits, 13 for a branch). */
  readonly eik: string
  /** The registered address. */
  readonly address: string
  /** The privacy notice, a full `https://` link. */
  readonly privacyUrl: string
}

/** Paying on the bill as the host says it (#114). */
export interface PayingView {
  readonly state: 'on' | 'paused' | 'off'
  /** The smallest card payment, in minor units (D127): Pay is greyed below it. */
  readonly minCardMinor: number
  /** Who processes the payment, as the page names it ("Payment processed by … for …"), or null. */
  readonly processor: string | null
  /**
   * The venue's name for that line: always sent with the table's state, even where the location
   * check is off. The processor line names `legal.name` instead where the venue gave it.
   */
  readonly venueName: string
  /**
   * The venue's legal details (#198, D127 log 1.6), or null where paying is off: the processor line
   * names the legal name, and the screen links to the legal details (name, ЕИК, address) and to
   * the privacy notice.
   */
  readonly legal: PayingLegal | null
  /**
   * True when the pay screen offers the optional receipt email (#186, D127): the table's POS can
   * issue the venue's electronic receipt, and where it returns a file, Restro has a way to send
   * it. False: no field, and the waiter brings paper.
   */
  readonly electronicReceipt: boolean
  /**
   * The last payment this phone made, for "Same amount as 4 minutes ago. Pay again?" (D127): its
   * amount and how long ago it was made, or null. Kept by the host in the tab, never stored.
   */
  readonly recent: {
    readonly amountMinor: number
    readonly agoSeconds: number
    /** When a whole-bill payment was confirmed (ms, from the server's `paidAt`); absent for a pay-first one (#586). */
    readonly billPaidAt?: number
  } | null
}

/** One line of this phone's payment. */
export interface PaymentLineView {
  /** The line's name per language; null is "Other item", worded by the shell. */
  readonly name: LocalizedText | null
  readonly quantity: string
  readonly amountMinor: number
}

/**
 * This phone's payment as the host reads it (`GET /api/guest/payment`, #110): where it stands, the
 * priced lines and the amounts once known. The provider's form values never reach the face: the
 * page keeps them and fills the form slot (`ServiceBinding.payForm`).
 */
export interface PaymentView {
  readonly id: string
  /** `pay_first`: a sent order paid at Send; `bill`: lines of the table's bill. */
  readonly mode: 'bill' | 'pay_first'
  /** The short number the guest shows the waiter. */
  readonly number: string
  readonly state: PaymentState
  /** Why it ended or is ending (`busy`, `bill_changed`, `cancelled`, `expired`…), or null. */
  readonly reason: string | null
  readonly currency: Currency
  /** The hold: the lines plus the tip, once priced; null before. */
  readonly amountMinor: number | null
  readonly tipMinor: number
  readonly lines: readonly PaymentLineView[]
  /**
   * The money is the venue's: `captured`, or taken before a close the POS did not confirm (D202),
   * `unconfirmed` while staff close it on the till. Either is drawn as paid.
   */
  readonly taken: boolean
  /** When it reached its final state (an ISO instant), or null: the confirmation's time. */
  readonly paidAt: string | null
  /**
   * The guest's electronic receipt once paid (#186): `sent` where Restro sent the POS's file,
   * `requested` where the POS sends it itself; null where none went out (the waiter brings paper).
   */
  readonly receiptEmailed: 'sent' | 'requested' | null
  /**
   * The address this phone gave for the receipt, kept by the host in the browser with the payment's
   * handle (the server erases its copy at the close), or null. Never sent to the server again.
   */
  readonly receiptEmail: string | null
  /** The venue's time zone (IANA): the Payment confirmation shows the time there (D127 1.4). */
  readonly timeZone: string
  /** The card form is ready for the guest (the state is `awaiting_guest`); the slot is filled. */
  readonly form: { readonly confirmSeconds: number } | null
  /** Card payments stopped before it was settled: how its money stands (#1290). */
  readonly stopped?: PaymentStop
  /** All of what was taken is refunded (#1388): it no longer reads paid. */
  readonly refundedInFull?: true
  /** The bill was also paid another way, and the venue has still to refund this card (D221). */
  readonly paidTwice?: true
  /**
   * It ended because a price had changed (`price_changed`, D222): every changed item of its order,
   * old and new, and how far the card had come (#1479). Only on the phone that paid.
   */
  readonly priceChanged?: {
    readonly changes: readonly PriceChangeView[]
    readonly card: PriceStopCard
  }
}

/** One line of the shared amount of a group payment: what the table is settling together. */
export interface ShareLineView {
  /** The line's name per language; null is "Other item", worded by the shell. */
  readonly name: LocalizedText | null
  readonly quantity: string
  readonly amountMinor: number
}

/**
 * This phone's own part of a group payment (its hold), as the host reads it. The provider's form
 * values never reach the face: the page keeps them and fills the form slot, exactly as for a
 * payment of this phone's own.
 */
export interface ShareHoldView {
  /** Where the hold stands; `captured` once the bill closed and the hold was taken (D160 2.15). */
  readonly state: ShareHoldState
  /**
   * Why it ended or is ending (`expired`, `withdrawn`, `bill_changed`…), or null. `refund_failed`
   * while this phone's card is charged and could not be refunded, `refund_unknown` while nobody
   * knows whether it was (#1290).
   */
  readonly reason: string | null
  /** What this phone's card is asked for: its part with the tip already in it. */
  readonly amountMinor: number
  readonly tipMinor: number
  /** The card form is ready for this guest; the slot is filled. */
  readonly form: { readonly confirmSeconds: number } | null
  /** Card payments stopped before the bill was paid: how this guest's money stands (#1290). */
  readonly stopped?: ShareHoldStop
  /** What this guest's card was charged, tip included: only while `stopped` is `charged`. */
  readonly chargedMinor?: number
  /** This guest's card was charged, and all of it is refunded, bill paid or not (#1388). */
  readonly refundedInFull?: true
  /** The bill was also paid another way, and the venue has still to refund this card (D221). */
  readonly paidTwice?: true
}

/**
 * A group payment of the table as the host reads it (`GET /api/guest/share`, D160 §3): the shared
 * amount, how much of it is claimed and held, and this phone's own part. Every phone of the table
 * sees the same share; only `mine` is this phone's, from the hold's handle only it holds.
 *
 * It names no payer and carries no id of a person (rule 3): `holds` is how many parts there are,
 * not who they belong to.
 */
export interface ShareView {
  readonly id: string
  /** The short number the guest shows the waiter. */
  readonly number: string
  /**
   * Where the share stands: `awaiting_guest` while the parts are being taken, then the states a
   * payment passes through as the bill closes, and `captured` once the table has paid.
   */
  readonly state: PaymentState
  /** Why it ended (`expired`, `cancelled`, `withdrawn`, `bill_changed`), or null. */
  readonly reason: string | null
  readonly currency: Currency
  /** The amount the table is settling together. */
  readonly sharedMinor: number
  /** The parts whose cards are held: covered for sure. */
  readonly heldMinor: number
  /** The parts claimed, held or on their way to the card form. */
  readonly claimedMinor: number
  /** What is still to be claimed (`sharedMinor − claimedMinor`). */
  readonly leftMinor: number
  /** The smallest card payment: a part below it is refused. */
  readonly minimumMinor: number
  /** When the share runs out (an ISO instant), or null once it has ended. */
  readonly endsAt: string | null
  /** How many parts there are, never whose. */
  readonly holds: number
  /** The lines of the shared amount. */
  readonly lines: readonly ShareLineView[]
  /** This phone's own part, or null while it has taken none. */
  readonly mine: ShareHoldView | null
  /** Card payments stopped before the bill was paid: how it stands for the whole table (#1290). */
  readonly stopped?: ShareStop
  /** The venue's time zone (IANA). */
  readonly timeZone: string
}

/** One waiter request as the host has it. */
export interface RequestView {
  readonly id: string
  readonly actionId: string
  readonly kind: ServiceKind
  readonly status: RequestStatus
  readonly note: string
}

/** One line of the table's shared order: our ids, never a price or a name (the face looks them up). */
export interface OrderLineView {
  readonly id: string
  readonly itemId: NodeId
  readonly optionIds: readonly NodeId[]
  readonly qty: number
  readonly note: string
  /** `pay_first`: the item is ordered from the waiter ("Order this from your waiter"). */
  readonly mode: 'on_bill' | 'pay_first'
  /** Held by a payment: no change, no removal. */
  readonly held: boolean
  /** Drawn before the server answered (an optimistic edit), taken back if it is refused. */
  readonly pending: boolean
}

/** The table's shared order as the host has it. */
export interface TableOrderView {
  readonly lines: readonly OrderLineView[]
  /** Lines removed in the last seconds, each with its Undo. */
  readonly removed: readonly (Omit<OrderLineView, 'held' | 'pending'> & {
    /** Seconds the Undo still lasts. */
    readonly undoSeconds: number
  })[]
  /** The order set aside when it went idle ("Earlier order · Restore"), or null. */
  readonly earlier: {
    readonly setAsideAt: number
    readonly lines: readonly Omit<OrderLineView, 'held' | 'pending'>[]
  } | null
}

/**
 * One sent order of the table (#77, D116, D122 §5): what a Send made, shown on every phone while it
 * is in flight and for 15 minutes after it ends. Its lines are no longer on the order.
 */
export interface SentOrderView {
  readonly id: string
  /**
   * `sending` until the POS has it or certainly not; `awaiting_approval` only where the POS
   * approves orders at the bar; `unconfirmed` when Restro could not tell (the table pauses).
   */
  readonly state: 'sending' | 'awaiting_approval' | 'added' | 'not_sent' | 'unconfirmed'
  /** Why it ended Not sent or Unconfirmed (`ordering_paused`, `check_timed_out`…), or null. */
  readonly reason: string | null
  /** The short reference a waiter reads (K7Q). */
  readonly ref: string
  readonly lines: readonly {
    readonly itemId: NodeId
    readonly optionIds: readonly NodeId[]
    readonly qty: number
    /**
     * The POS said this item ran out, so the order ended Not sent (`item_unavailable`, #80): the
     * face greys the line on the order ("Mojito is out of stock") and sends the rest.
     */
    readonly outOfStock?: true
  }[]
  /** When it was sent, in milliseconds since the epoch by the phone's clock: for counting only. */
  readonly sentAt: number
  /**
   * When the sent order settled (the POS took it, or it ended), by the phone's clock like `sentAt`;
   * null while it is in flight. The bill reading is compared with this, not with `sentAt` (P15).
   */
  readonly settledAt?: number | null
  /** When it was sent on the venue's clock ("19:42"): the time a guest shows a waiter. */
  readonly sentClock: string
  /** Sent from this phone: only this phone shows "Sending…" (D122 §5). */
  readonly mine: boolean
  /**
   * A pay-first sent order on the POS whose payment a manager ended "No receipt": ordered, the card not
   * charged. The phone says so instead of "Added to your bill" (#114, Martin 10-29).
   */
  readonly unpaid?: true
  /**
   * The prices the POS gave right before the order went in, where they were not the ones the guest
   * saw (#1482, D222): the order ended Not sent, and its phone asks about them (`newPricesToAsk`).
   */
  readonly priceChanges?: readonly PriceChangeView[]
}

/** Where the phone stands with the location check (#76), and what the face shows for it. */
export interface LocationView {
  /**
   * `off`: the venue doesn't check. `held`: this phone was located for the table's sitting.
   * `needed`: not yet, so the host has no order and no bill to draw.
   */
  readonly state: 'off' | 'needed' | 'held'
  /**
   * What the face shows now: nothing; the consent screen (`locationConsent`, Allow / Not now);
   * "Checking your location…"; or the failed check (`locationFailed`, Call a waiter / Cancel).
   */
  readonly prompt: 'none' | 'consent' | 'checking' | 'failed'
  /** The guest's answer to the consent screen this service day. */
  readonly consent: 'unknown' | 'allowed' | 'declined'
  /** The venue's name, for the consent text. */
  readonly venueName: string
  /**
   * The venue's privacy notice, a full `https://` link: the consent text ends with it (D119,
   * D121), whatever paying is. Absent or null: no link is drawn.
   */
  readonly privacyUrl?: string | null
}

/** The guest's answers to the location screens; the host does the rest. */
export interface LocationControls {
  /**
   * "Allow" on the consent screen: the host records the consent for the service day, locates the
   * phone and carries on with the edit that was waiting (or only gets the pass). The answer is
   * that edit's, or null when nothing was waiting.
   */
  readonly allow: () => Promise<CommandResult | null>
  /** "Not now": remembered for the service day; the waiting edit is dropped. */
  readonly decline: () => void
  /** The guest's own "Allow location" tap after "Not now": shows the consent screen again. */
  readonly reopen: () => void
  /** "Cancel" on the failed check: back to the order. */
  readonly dismiss: () => void
  /**
   * "Stop location check" (D119; the consent text promises "You can stop anytime"): the phone drops
   * its location pass and remembers the choice for the service day, as "Not now" does. After it,
   * an on-the-bill edit takes the refused path (the order and the bill are hidden, and the guest's
   * own "Allow location" tap reopens consent). Absent where the host cannot stop the check: the
   * face then draws no stop control.
   */
  readonly stop?: () => void
}

/** Everything the host knows that a face may draw. */
export interface ServiceState {
  readonly revision: number
  /** True in the admin's preview with demo data: the face shows a small "Preview" marker. */
  readonly preview: boolean
  readonly bill: BillView | null
  readonly requests: readonly RequestView[]
  /**
   * The table's bill as the POS reads it, for paying (#74, #114): its lines with the POS's own
   * amounts and which are in a payment that isn't final; absent where the host has none or the
   * phone has no location pass (`location.state` `needed`).
   */
  readonly tableBill?: TableBillView | null
  /**
   * The linked group's bill where the table is in one (#319, D160 §1): every member table's lines
   * under its own heading and one total for the party, drawn in the bill in place of this table's
   * lines alone. It shows even while this table has no reading of its own (`tableBill` null);
   * `tableBill` stays this table's own. Where `paysAcross` is set, Pay reads every member table
   * (`payableBill`, #542); elsewhere each table pays its own. Absent or null where the table is in
   * no group or the phone has no location pass.
   */
  readonly tableGroup?: GroupBillView | null
  /**
   * Paying on the bill here (#114): `state` is on, paused or off (no ids), `minCardMinor` the
   * smallest card payment. `electronicReceipt` (#186) is true where the pay screen offers the
   * optional receipt email: the table's POS can issue the venue's electronic receipt.
   */
  readonly paying?: PayingView | null
  /**
   * This phone's payment (#110, #114), kept by the host from the handle only this phone holds, or
   * null when this phone has none. A closed or reloaded page comes back to it.
   */
  readonly payment?: PaymentView | null
  /**
   * The table's group payment (D160 §3), while one is on: the shared amount, what is claimed and
   * held, and this phone's own part under `mine`. Every phone of the table sees it; absent or null
   * where none is on. Nothing in it says who paid what.
   */
  readonly share?: ShareView | null
  /** The table's shared order (#75); absent where the host has none. */
  readonly order?: TableOrderView | null
  /**
   * Whether the table takes orders from phones now: `paused` by staff, `closed` when the table
   * is not open. Absent where the host does not say. `notesAndOptions` (#78): true where notes
   * and options reach the POS's ticket; false or absent, the template draws no note field (it
   * shows `notesAtStaff` instead) and an item that must have options says "Order this from your
   * waiter" instead of an add control.
   */
  readonly ordering?: {
    readonly state: 'on' | 'paused' | 'closed'
    /**
     * The table's code is no longer in use (D121): `closed` for good, until the guest scans the
     * code on the table. The face's words for `closed` come from `orderingClosedText`.
     */
    readonly retired?: true
    /**
     * Staff moved this table's party to another table (P22): the sitting here ended, and the bill
     * stayed at this table. The page says where the bill is and shows no amount.
     */
    readonly movedAway?: true
    readonly notesAndOptions?: boolean
    /**
     * Pay-first at this table (#113): `on`, a pay-first line goes with the Send and is paid there;
     * `paused` (paying paused) or `off` (not offered here), it says "Order this from your waiter"
     * and stays on the order. Absent where the host does not say: treated as `off`.
     */
    readonly payFirst?: 'on' | 'paused' | 'off'
    /**
     * A tip can be given when paying here (D127: the POS records it on the fiscal receipt); false,
     * paying offers no tip. Absent where the host does not say: treated as false.
     */
    readonly tips?: boolean
    /**
     * The bill can be shared by amount here (D160 2.8): the table's POS closes one bill with
     * several card payments, and guests here don't pay before they order. False or absent: the pay
     * screen offers Pay alone, and the server refuses a `share.start` either way.
     */
    readonly sharing?: boolean
    /**
     * The venue's night (#82): `last_orders` shows "Last orders at {at}", `closed` (after last
     * orders) "Ordering from phones has closed for tonight", `opens_later` the opening time and
     * `not_open` (a closed weekday, or no opening hours; #1338) that ordering is closed right now;
     * the last three take the send control away. Absent where the host does not say.
     */
    readonly night?: {
      readonly state: 'open' | 'last_orders' | 'opens_later' | 'closed' | 'not_open'
      readonly at: string | null
    }
  } | null
  /** True when the host has not reached the server for a while: what is drawn may be old. */
  readonly offline?: boolean
  /** The location check (#76); absent where the host does not check. */
  readonly location?: LocationView | null
  /** The table's sent orders (#77), newest first; absent where the host has none. */
  readonly sentOrders?: readonly SentOrderView[]
  /**
   * A Send of this phone whose answer was lost (D120): the order may already be in the POS. While
   * it is set the face says `strings.sendLost` (with the reference when `ref` is not null) instead
   * of the general weak-signal line, and offers no re-send. The host clears it after a few minutes
   * and an answer since: the table's sent orders can't tell this phone's order from another's.
   */
  readonly sendLost?: { readonly ref: string | null } | null
}

/** The guest's own controls over this phone's payment screen. */
export interface PayControls {
  /**
   * "Back to the bill": the payment's screen goes away. Once the payment is final a reload no longer
   * returns to it; an unconfirmed one keeps its handle, so a reload does come back to it.
   */
  readonly dismiss: () => void
}

/** What a face gives the form slot besides the element. */
export interface PayFormProps {
  /** The form's pay button text, in the guest's language ("Pay 27,50 EUR"). */
  readonly label: string
  /** The class the face wants on that button, so it looks like the face's own. */
  readonly buttonClass: string
  /** The guest's language for the form's own text (`payFormLocale`: "bg", "en"). */
  readonly locale: string
  /** What the form says when it cannot load (a placeholder word until Martin's is in). */
  readonly failedText: string
}

/** What the host returns for a mounted form. */
export interface PayFormHandle {
  /** The label changed (the tip, the lines). */
  readonly update: (props: PayFormProps) => void
  /** Takes the form away (the payment ended, or the face left the screen). */
  readonly unmount: () => void
}

/**
 * The form slot the page fills (#114): `mount` puts the provider's card form into `target`. The
 * form shows the provider's own text for card errors, reports the return to the host (which sends
 * `pay.returned`) and decides no outcome: the face's screen follows `state.payment`.
 */
export interface PayFormSlot {
  /** The empty element the face provides (an `HTMLElement`; the shell has no DOM types). */
  readonly mount: (target: object, props: PayFormProps) => PayFormHandle
}

/**
 * The screen a face has open, for the host's polling (D121): the bag and the bill are asked for
 * every 2 seconds and the menu every 10, and opening the bill asks for a fresh reading of it.
 */
export type GuestScreen = 'menu' | 'bag' | 'bill'

/**
 * The code of a command whose answer was lost (the request threw, timed out or came back unusable):
 * `status` is `pending`. For a Send the order may already be in the POS, so the face says
 * `strings.sendLost` and never "Try again" (D120).
 */
export const ANSWER_LOST_CODE = 'answer_lost'

/**
 * How long a lost Send keeps the phone from sending again (D120: "in a few minutes"). After it the
 * guest may send again (the host's duplicate check, D117, still asks if the first one did land).
 */
export const LOST_SEND_HOLD_MS = 180_000

/**
 * How long a host waits for the server before it gives up on one command and answers `pending`
 * with `ANSWER_LOST_CODE`. A face that waits for the host as well must wait longer than this, so
 * the host's own answer always arrives first and the face never has to guess for it (DA-2).
 */
export const HOST_ANSWER_TIMEOUT_MS = 10_000

/**
 * The code of a Send or Pay the host did not make because the phone is offline (D121: "Send and Pay
 * are blocked, never queued"): `status` is `rejected` and nothing was sent.
 */
export const OFFLINE_CODE = 'offline'

/** What a host binds to a face: the state to draw and the way to send a command. */
export interface ServiceBinding {
  readonly state: ServiceState
  readonly dispatch: (command: GuestCommand) => Promise<CommandResult>
  /**
   * The form slot (#114, D127): the face puts an empty element where the card form belongs while
   * `payment.form` is set and gives it to `mount`, and the page fills it with the provider's card
   * form (the face is React; the slot is a plain element, so no framework or provider library is
   * the contract's). The face never loads a provider library (D72). Absent where the host has no
   * form (the admin's preview, a test): the face then shows the paying screen without one.
   */
  readonly payForm?: PayFormSlot
  /** "Back to the bill" from a payment's last screen (#114): forgets the payment on this phone. */
  readonly payControls?: PayControls
  /**
   * "Back to the bill" and "Start again" from a group payment's last screen (D160 §3): the host
   * forgets the share on this phone, as `payControls` forgets a payment, so the bill screen comes
   * back. Absent where the host has none: the face then closes the sheet instead.
   */
  readonly shareControls?: PayControls
  /**
   * How the other phones at the table reach a group payment (D160 2.10): the table's own address,
   * and that address as a QR code the face draws in an `<img>` (`qrImage` is a `data:` URL, so no
   * request leaves the phone for it). The host makes both — the face draws no code of its own and
   * loads no library for one. Absent where the host has none (the admin's preview, a test), and
   * `qrImage` null where the code could not be drawn: the face then shows the link alone.
   */
  readonly shareInvite?: { readonly url: string; readonly qrImage: string | null } | null
  /** The answers to the location screens (#76); absent where the host does not check. */
  readonly location?: LocationControls
  /**
   * The venue's public code (#1136): the links to Restro's privacy notice name it, so that page can
   * link the venue's own notice. Absent (the admin's preview, a test): the links name no venue.
   */
  readonly venue?: string
  /**
   * Tells the host which screen the face has open (RR-52, D121). A face calls it when the screen
   * changes (and once at mount); a face that never does keeps the host's default cadence (the bag
   * while the order has lines, else the menu). Absent where the host does not poll.
   */
  readonly setScreen?: (screen: GuestScreen) => void
  /**
   * "Try again" on a table whose bill could not be read (#542, log 1.8): the host asks for the
   * state now, which on the bill queues a fresh reading of every table older than core's
   * `FRESH_READING_MS`. Nothing is shown as read until a reading says so (D72). Absent where the
   * host does not poll: the face then draws no "Try again".
   */
  readonly refresh?: () => void
}

/** A state with nothing in it: no bill, no request, no payment. */
export const EMPTY_SERVICE_STATE: ServiceState = {
  revision: 0,
  preview: false,
  bill: null,
  requests: [],
}
