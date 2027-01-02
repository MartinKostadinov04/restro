// The guest API's wire shapes (D121; design `2026-10-20-guest-api-design.md` §3–§5; ticket #75):
// what `GET /api/guest/state` and `POST /api/guest/actions` answer and what the POST takes. Strict
// both ways: the route parses the request with these and checks its own answer with them before
// it sends it, and the host's client parses every answer with them. Pure: no I/O.
//
// The table's code travels in the `Authorization: Table <code>` header, never in a body or an
// address. Every id is ours (`ol_`, `nd_`, `tb_`…); nothing here can carry a POS id or an internal
// name (rule 3); a bill line's amount is the bill's own. A Send's line carries the unit price the
// phone showed, and a Send refused for a changed price answers with the new one (D222).
//
// Paying (#110, D127): `pay.start`, `pay.returned` and `pay.cancel` go through the same POST. The
// paying phone gets a payment handle in the answer to its `pay.start` and sends it back in
// `X-Restro-Payment`, never in an address or a body; `GET /api/guest/payment` answers that phone
// alone, with its payment and, while the card is being collected, the provider's form values.

import {
  GROUP_LABEL_MAX,
  GROUP_TABLES_MAX,
  GuestPositionSchema,
  idSchema,
  LocaleSchema,
  LocalizedTextSchema,
  PAID_LINES_MAX,
} from '@restro/core'
import { z } from 'zod'
import { SERVICE_KINDS } from './features'
import {
  GUEST_REFUSAL_CODES,
  PAYMENT_STATES,
  PAYMENT_STOPS,
  PRICE_STOP_CARDS,
  SHARE_HOLD_STATES,
  SHARE_HOLD_STOPS,
  SHARE_STOPS,
} from './service-vocabulary'
import {
  GuestCommandSchema,
  PayCancelSchema,
  PayReturnedSchema,
  PayStartSchema,
  SERVICE_LIMITS,
  ShareHoldSchema,
  ShareReturnedSchema,
  ShareStartSchema,
  ShareWithdrawSchema,
} from './services'

/** The largest request body the API reads, in bytes. */
export const GUEST_API_MAX_BYTES = 8 * 1024

/** The screen a phone polls from: the menu polls slower than the order and the bill. */
export const GUEST_API_VIEWS = ['menu', 'order', 'bill'] as const

/** One screen. */
export type GuestApiView = (typeof GUEST_API_VIEWS)[number]

/** The header scheme of the table's code: `Authorization: Table <code>`. */
export const TABLE_AUTH_SCHEME = 'Table'

/**
 * The header of the random value a page makes at load (#76, D122 §4): the key of the per-phone
 * limits, kept in the server's memory for minutes and never stored. Required on a command.
 */
export const GUEST_PHONE_HEADER = 'X-Restro-Phone'

/** A phone value: 16 random bytes, base64url. */
export const GUEST_PHONE_PATTERN = /^[A-Za-z0-9_-]{22}$/

/** The header of the location pass the phone holds (#76): never in an address or a body. */
export const GUEST_PASS_HEADER = 'X-Restro-Pass'

/** The Turnstile action a Send's widget names, and siteverify's answer must name (#76). */
export const TURNSTILE_SEND_ACTION = 'order_send'

/** The Turnstile action a `pay.start`'s widget names (#110, D127 §Limits). */
export const TURNSTILE_PAY_ACTION = 'pay_start'

/** The Turnstile action a booking request's widget names (#577). */
export const TURNSTILE_BOOKING_ACTION = 'booking_request'

/** The Turnstile action the Cancel of a guest's own booking link names (#579). */
export const TURNSTILE_BOOKING_CANCEL_ACTION = 'booking_cancel'

/**
 * The header of the payment handle (D127 2.2): the secret only the paying phone holds, kept in
 * `sessionStorage`. Never in an address or a body, never logged; only its hash is stored.
 */
export const GUEST_PAYMENT_HEADER = 'X-Restro-Payment'

/**
 * The header a page sends once it knows every one of today's `NIGHT_STATES`, with this value
 * (#1338). A page loaded before `not_open` existed refuses an answer that names it, so without the
 * header the server says `closed`, which that page already draws.
 */
export const GUEST_NIGHT_HEADER = 'X-Restro-Night'
export const GUEST_NIGHT_KNOWN = 'not_open'

/**
 * The header a page sends once it knows the facts about a payment whose venue's card payments
 * stopped (#1290), with this value. A page loaded before them refuses an answer that carries one,
 * so without the header the server leaves them out and that page reads as it always did. `1` is a
 * page that knows the stops; `2` also knows that a payment was refunded in full (#1388),
 * `3` that a bill was paid twice (D221), `4` the new prices that ended a payment (#1479), and `5`
 * that a prepayment was charged after it had ended (#1290).
 */
export const GUEST_STOPS_HEADER = 'X-Restro-Stops'
export const GUEST_STOPS_KNOWN = '5'

/** A payment handle: 16 random bytes (128 bits), base64url. */
export const PAYMENT_HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/

/** Where the phone stands with the location check: none at the venue, a pass, or none yet. */
export const GUEST_LOCATION_STATES = ['off', 'needed', 'held'] as const

/**
 * Where the venue's night stands for a phone (#82, D122 §4): open, in the last-orders notice,
 * not open yet, closed after tonight's last orders, or not open at all: a closed weekday, or a venue
 * with no opening hours (#1338). A public reason only: never the hours, nor that staff opened the
 * table outside them.
 */
export const NIGHT_STATES = ['open', 'last_orders', 'opens_later', 'closed', 'not_open'] as const

/** The oldest tap the API takes, in milliseconds (a day; an order edit is refused past 30 s). */
const MAX_AGE_MS = 24 * 60 * 60_000

const seconds = z.int().nonnegative()
const minor = z.int()
const NodeIdSchema = idSchema('nd')
const LineIdSchema = idSchema('ol')
const ModeSchema = z.enum(['on_bill', 'pay_first'])

const OrderLineFields = {
  id: LineIdSchema,
  itemId: NodeIdSchema,
  optionIds: z.array(NodeIdSchema).max(SERVICE_LIMITS.options),
  qty: z.int().min(1).max(SERVICE_LIMITS.quantity),
  note: z.string().max(SERVICE_LIMITS.note),
}

/** A table's POS bills as a phone sees them. */
const BillPartsSchema = z
  .array(
    z.strictObject({
      id: z.string().min(1).max(64),
      beingPaid: z.boolean(),
      totalMinor: minor,
      paidMinor: minor,
      lines: z
        .array(
          z.strictObject({
            id: z.string().min(1).max(64),
            /** Our item's name; null is "Other item", worded by the shell. */
            name: LocalizedTextSchema.nullable(),
            quantity: z.string().max(32),
            amountMinor: minor,
            /** In a payment that isn't final (D127 2.4): no payer, amount or timer. */
            beingPaid: z.boolean(),
          }),
        )
        .max(500),
    }),
  )
  .max(50)

/** The lines paid in the app in a sitting (D127 1.2): never who paid. */
const PaidLinesSchema = z
  .array(
    z.strictObject({
      /** The line's name per language; null is "Other item", worded by the shell. */
      name: LocalizedTextSchema.nullable(),
      quantity: z.string().max(32),
      amountMinor: minor,
      /** Restro's own refund of the line (148): being sent, refunded, or did not go through. */
      refund: z.enum(['sending', 'refunded', 'failed']).optional(),
    }),
  )
  .max(PAID_LINES_MAX)

/**
 * The table's share of the bill by amount (D160 §3, #544) as any of its phones sees it: the shared
 * amount, what is claimed and held of it, the shared lines, and — for a phone that sent the handle
 * of its own part in `X-Restro-Payment` — that part under `mine`, with the provider's form values
 * while its card is being collected. Nothing names a payer: `holds` is how many parts there are
 * (rule 3).
 */
const ShareFields = {
  id: idSchema('py'),
  /** The short number the guest shows the waiter (five letters). */
  number: z.string().regex(/^[A-Z0-9]{5}$/),
  /** `awaiting_guest` while the parts are being taken, then the states of the closing payment. */
  state: z.enum(PAYMENT_STATES),
  /** Why the share ended (`expired`, `cancelled`, `withdrawn`, `bill_changed`), or null. */
  reason: z.string().max(64).nullable(),
  currency: z.string().length(3),
  /** The amount the table is settling together. */
  sharedMinor: minor,
  /** The parts whose cards are held: covered for sure. */
  heldMinor: minor,
  /** The parts claimed, held or on their way to a card form. */
  claimedMinor: minor,
  /** What is still to be claimed. */
  leftMinor: minor,
  /** The smallest card payment here: a part below it is refused. */
  minimumMinor: minor,
  /** When the share runs out (an ISO instant), or null once it has ended. */
  endsAt: z.iso.datetime().nullable(),
  /** How many parts there are, never whose. */
  holds: z.int().nonnegative(),
  lines: z
    .array(
      z.strictObject({
        name: LocalizedTextSchema.nullable(),
        quantity: z.string().max(32),
        amountMinor: minor,
      }),
    )
    .max(SERVICE_LIMITS.payLines),
  /** This phone's own part, or null while it has taken none. */
  mine: z
    .strictObject({
      state: z.enum(SHARE_HOLD_STATES),
      reason: z.string().max(64).nullable(),
      /** What the card is asked for: the part with its tip already in it. */
      amountMinor: minor,
      tipMinor: minor,
      form: z
        .strictObject({
          provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
          values: z.record(z.string().max(64), z.string().max(2_000)),
          confirmSeconds: seconds,
        })
        .nullable(),
      /** Card payments stopped before the bill was paid: how this guest's money stands (#1290). */
      stopped: z.enum(SHARE_HOLD_STOPS).optional(),
      /** What this guest's card was charged, tip included: only while `stopped` is `charged`. */
      chargedMinor: minor.optional(),
      /** This guest's card was charged, and all of it is refunded, bill paid or not (#1388). */
      refundedInFull: z.literal(true).optional(),
      /** The bill was also paid another way, and this card is still to be refunded (D221). */
      paidTwice: z.literal(true).optional(),
    })
    .nullable(),
  /** Card payments stopped before the bill was paid: how it stands for the whole table (#1290). */
  stopped: z.enum(SHARE_STOPS).optional(),
  /** The venue's time zone (IANA). */
  timeZone: z.string().min(1).max(64),
}

/** The share inside the state answer: the state's own `next` paces it (#596). */
export const GuestTableShareSchema = z.strictObject(ShareFields)

/** The share inside the state answer. */
export type GuestTableShare = z.output<typeof GuestTableShareSchema>

/** One item whose price is not the one the guest saw (D222): public ids and the two prices of one. */
const PriceChangeSchema = z.strictObject({
  itemId: idSchema('nd'),
  optionIds: z.array(idSchema('nd')).max(SERVICE_LIMITS.options),
  oldMinor: z.int().nonnegative(),
  newMinor: z.int().nonnegative(),
})

/** The table's state as a phone may see it. */
export const GuestTableStateSchema = z.strictObject({
  unchanged: z.literal(false),
  /** The table's version: only rises; the phone sends it back as `since`. */
  version: z.int().nonnegative(),
  /** Milliseconds to the next poll. */
  next: z.int().positive(),
  table: z.strictObject({ label: z.string().max(64) }),
  /**
   * The table's open sitting (our own `st_` id), or null while it is closed or the location check
   * is `needed`. A phone holding a payment of another sitting lets it go (#569). Absent from an
   * older server.
   */
  sitting: idSchema('st').nullable().optional(),
  /**
   * The table's share of the bill (#596), where there is one: still open, or ended in the last ten
   * minutes. Absent otherwise, never null, so a phone without a share gets the same answer as before.
   */
  share: GuestTableShareSchema.optional(),
  /** `notesAndOptions`: notes and options reach the POS's ticket (#78). */
  ordering: z.strictObject({
    state: z.enum(['on', 'paused', 'closed']),
    /** Staff moved the party away from this table (P22): the bill stayed here. Absent otherwise. */
    movedAway: z.literal(true).optional(),
    /** The bill here was paid by a payment made at another table of the party (#545). */
    paidTogether: z.literal(true).optional(),
    notesAndOptions: z.boolean(),
    /**
     * Pay-first at this table (#113): `on` where the POS opens a bill with a first sent order, pay-first
     * applies here and paying is on; `paused` while paying is paused; else `off`. No ids.
     */
    payFirst: z.enum(['on', 'paused', 'off']),
    /**
     * Paying on the bill (#114): `on`, `paused` (card payments paused, ordering goes on) or `off`
     * (not offered here). No ids. The server refuses a Pay in either of the last two.
     */
    paying: z.enum(['on', 'paused', 'off']),
    /** The provider's kind (a public word, no id) when paying is offered: the screen names it. */
    payingProvider: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .nullable(),
    /**
     * The venue's legal details while paying is offered (#198, D127 log 1.6), for "Payment processed
     * by … for [legal name]" and its links: public fields only.
     */
    payingLegal: z
      .strictObject({
        name: z.string().min(1).max(200),
        eik: z.string().regex(/^(\d{9}|\d{13})$/),
        address: z.string().min(1).max(300),
        privacyUrl: z.string().max(500).startsWith('https://'),
      })
      .nullable(),
    /** The smallest card payment here in minor units: Pay is greyed below it. */
    minCardMinor: z.int().positive(),
    /** A tip can be given when paying here (D127: the POS records it on the receipt). */
    tips: z.boolean(),
    /**
     * The bill can be shared by amount here (D160 2.8): the table's POS closes one bill with
     * several card payments, and guests here don't pay before they order. The phone offers "Split
     * the amount" only then; the server refuses a `share.start` either way.
     */
    sharing: z.boolean(),
    /** An email for the venue's electronic receipt can be given when paying here (D127, #186). */
    receiptEmail: z.boolean(),
    /** The venue's night (#82): `at` is the wall-clock time the words name, `HH:MM`. */
    night: z.strictObject({
      state: z.enum(NIGHT_STATES),
      at: z
        .string()
        .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
        .nullable(),
    }),
  }),
  /**
   * The location check (#76): `needed` leaves out the order, the sent orders and the bill until
   * the phone holds a pass of the table's current sitting.
   */
  location: z.strictObject({
    state: z.enum(GUEST_LOCATION_STATES),
    passSeconds: seconds.nullable(),
    /** How long the phone remembers the guest's consent or refusal: to the service day's end. */
    dayEndsInSeconds: seconds,
    /** The venue's name, which the consent text names. */
    venueName: z.string().max(200),
    /** The venue's privacy notice (the consent text ends with the link); null without one. */
    privacyUrl: z.string().max(500).startsWith('https://').nullable(),
  }),
  /** The table's order; null while the location check is `needed`. */
  order: z
    .strictObject({
      lines: z
        .array(
          z.strictObject({
            ...OrderLineFields,
            rev: z.int().nonnegative(),
            mode: ModeSchema,
            held: idSchema('py').nullable(),
          }),
        )
        .max(SERVICE_LIMITS.lines),
      removed: z
        .array(z.strictObject({ ...OrderLineFields, undoSeconds: seconds }))
        .max(SERVICE_LIMITS.lines),
      earlier: z
        .strictObject({
          setAsideAt: z.int().nonnegative(),
          setAsideAgoSeconds: seconds,
          lines: z
            .array(z.strictObject({ ...OrderLineFields, mode: ModeSchema }))
            .max(SERVICE_LIMITS.lines),
        })
        .nullable(),
    })
    .nullable(),
  sentOrders: z
    .array(
      z.strictObject({
        id: idSchema('so'),
        state: z.enum(['sending', 'awaiting_approval', 'added', 'not_sent', 'unconfirmed']),
        reason: z.string().max(64).nullable(),
        ref: z.string().max(32),
        lines: z
          .array(
            z.strictObject({
              itemId: idSchema('nd'),
              optionIds: z.array(idSchema('nd')).max(SERVICE_LIMITS.options),
              qty: z.int().min(1).max(SERVICE_LIMITS.quantity),
              /** The POS said this item ran out, so the order ended Not sent (#80). */
              outOfStock: z.literal(true).optional(),
            }),
          )
          .max(SERVICE_LIMITS.lines),
        sentAgoSeconds: seconds,
        /** Seconds since the POS took the sent order or it ended; null while it is in flight (P15). */
        settledAgoSeconds: seconds.nullable().optional(),
        /** When it was sent on the venue's clock ("19:42"), never the phone's. */
        sentClock: z.string().regex(/^\d{2}:\d{2}$/),
        /** A pay-first sent order on the POS whose card was not charged ("No receipt", #114). */
        unpaid: z.literal(true).optional(),
        /**
         * The prices the POS gave right before the order went in, where they were not the ones the
         * guest saw (#1482, D222): the order ended Not sent and the phone asks about them.
         */
        priceChanges: z.array(PriceChangeSchema).max(SERVICE_LIMITS.lines).optional(),
      }),
    )
    .max(50),
  /** The table's latest waiter call while open, and for a few minutes after it ended (#81). */
  waiterCall: z
    .strictObject({
      id: idSchema('wc'),
      state: z.enum(['open', 'done', 'lapsed']),
      /** What the table asked for (#180), in the venue's list order. */
      kinds: z.array(z.enum(SERVICE_KINDS)).min(1).max(SERVICE_KINDS.length),
      calledAgoSeconds: seconds,
    })
    .nullable(),
  /**
   * The key of the table's linked group (#319): it changes whenever the group's bill may have, and
   * is 0 where the table is in no group. A phone holding another key asks for the whole state.
   */
  groupKey: z.int().nonnegative(),
  bill: z
    .strictObject({
      readAgoSeconds: seconds,
      /** When the reading was made, on the server's clock: compared with a payment's `paidAt` (#586). */
      readAt: z.iso.datetime().optional(),
      complete: z.boolean(),
      currency: z.string().length(3).nullable(),
      totalMinor: minor,
      paidMinor: minor,
      owedMinor: minor,
      parts: BillPartsSchema,
      /** The lines paid in the app in this sitting (D127 1.2): never who paid. */
      paidLines: PaidLinesSchema,
      /** The party's prepaid credit (D180): only the amount, never whose. Absent is none. */
      prepaidMinor: minor.nonnegative().optional(),
      /** The prepayment comes off the bill when the picked lines cover it (D181). Absent is not. */
      prepaidOffBill: z.literal(true).optional(),
    })
    .nullable(),
  /**
   * The linked group's bill where the table is in one (#319, D160 §1): every member table's lines
   * under its own heading and one total. Beside `bill`, not in it: it shows even while this table
   * has no reading of its own, and `bill` stays this table's own, what its Pay reads. Null where
   * the table is in no group, and wherever `bill` is hidden for want of a location pass.
   */
  group: z
    .strictObject({
      /** False while a member table's bill is not known well, or the group has more tables than
       * it carries: the total is not final. */
      complete: z.boolean(),
      totalMinor: minor,
      paidMinor: minor,
      owedMinor: minor,
      /**
       * One payment may cover lines of several member tables (#542): the venue's POS moves lines
       * to a payment table. False: each table pays its own, one at a time.
       */
      paysAcross: z.boolean(),
      tables: z
        .array(
          z.strictObject({
            label: z.string().max(GROUP_LABEL_MAX),
            /** The table this phone is at. */
            own: z.boolean(),
            /** False when its latest reading failed or none was made: shown as updating. */
            complete: z.boolean(),
            totalMinor: minor,
            paidMinor: minor,
            owedMinor: minor,
            parts: BillPartsSchema,
            paidLines: PaidLinesSchema,
          }),
        )
        .min(2)
        .max(GROUP_TABLES_MAX),
    })
    .nullable(),
})

/** The table's state as a phone may see it. */
export type GuestTableState = z.output<typeof GuestTableStateSchema>

/** "Nothing changed since your version." */
export const GuestUnchangedSchema = z.strictObject({
  unchanged: z.literal(true),
  version: z.int().nonnegative(),
  next: z.int().positive(),
  /** When it differs from the state the phone holds, the phone asks for the whole state again. */
  location: z.enum(GUEST_LOCATION_STATES),
  /** Likewise for the night: time alone changes it (#82). */
  night: z.enum(NIGHT_STATES),
  /** Likewise for the linked group (#319): another member table's change leaves this version. */
  groupKey: z.int().nonnegative(),
  /** The table's share as it stands now (#596): its parts move under an unchanged version. */
  share: GuestTableShareSchema.optional(),
})

/** What `GET /api/guest/state` answers with 200. */
export const GuestStateAnswerSchema = z.discriminatedUnion('unchanged', [
  GuestTableStateSchema,
  GuestUnchangedSchema,
])

/** What `GET /api/guest/state` answers with 200. */
export type GuestStateAnswer = z.output<typeof GuestStateAnswerSchema>

/** The query of `GET /api/guest/state`. */
export const GuestStateQuerySchema = z.strictObject({
  since: z.coerce.number().int().nonnegative().optional(),
  view: z.enum(GUEST_API_VIEWS).default('menu'),
})

/** The longest Turnstile token (Cloudflare's siteverify: 2048 characters). */
const HUMAN_TOKEN_MAX = 2_048

/**
 * What the page (never the face) adds to a command (#76, design §5): the phone's position with
 * the consent version the guest allowed, and Turnstile's token at Send. The server checks the
 * position in memory and drops it; nothing logs it, and a parse error names paths only.
 */
export const GuestCheckSchema = z.strictObject({
  location: GuestPositionSchema.optional(),
  consentVersion: z.string().min(1).max(16).optional(),
  humanToken: z.string().min(1).max(HUMAN_TOKEN_MAX).optional(),
})

/** What the page adds to a command. */
export type GuestCheck = z.output<typeof GuestCheckSchema>

/**
 * The guest's pay commands (#110, D127; design §3), defined with the face contract's commands
 * (services.ts): `pay.start` picks whole lines of the bill or the whole bill and sends each line as
 * the phone saw it (the knock, D111); `pay.returned` and `pay.cancel` name the payment by the
 * handle in `X-Restro-Payment`. The share commands (D160 §3) sit beside them: `share.start` picks
 * as a Pay does, `share.hold` takes this phone's own part, and `share.withdraw` and
 * `share.returned` name that part by the handle in the same header.
 */
export const GuestPayCommandSchema = z.discriminatedUnion('kind', [
  PayStartSchema,
  PayReturnedSchema,
  PayCancelSchema,
  ShareStartSchema,
  ShareHoldSchema,
  ShareWithdrawSchema,
  ShareReturnedSchema,
])

/** A guest pay command. */
export type GuestPayCommand = z.input<typeof GuestPayCommandSchema>

/** The body of `POST /api/guest/actions`. */
export const GuestActionRequestSchema = z.strictObject({
  /** A face's command: the pay commands are the contract's own (services.ts). */
  command: GuestCommandSchema,
  /** Milliseconds since the guest's tap (a retry sends the same tap's age, grown). */
  ageMs: z.int().nonnegative().max(MAX_AGE_MS),
  view: z.enum(GUEST_API_VIEWS).default('order'),
  check: GuestCheckSchema.optional(),
})

/** The body of `POST /api/guest/actions`. */
export type GuestActionRequest = z.input<typeof GuestActionRequestSchema>

/**
 * The guest events a phone reports itself (D142): the three things that happen wholly on the phone
 * and leave no service row of ours. Everything else a night is measured by — a Send, a payment, a
 * waiter call — is recorded by the write that decided it, so a tampered phone can invent none of
 * them. The venue, the table, the sitting and the service day come from the table's code, never
 * from the body, and nothing here can carry personal data.
 *
 * Restated here because the shell may not import `@restro/core/events` (it is pure); core checks
 * every batch again against its own closed union before it writes.
 */
export const GuestEventReportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('menu.opened'), ageMs: z.int().nonnegative().max(MAX_AGE_MS) }),
  z.strictObject({
    kind: z.literal('item.opened'),
    /** Our own node id of the item a guest opened: never a POS id and never a name (rule 3). */
    itemId: idSchema('nd'),
    ageMs: z.int().nonnegative().max(MAX_AGE_MS),
  }),
  z.strictObject({
    kind: z.literal('language.chosen'),
    locale: LocaleSchema,
    ageMs: z.int().nonnegative().max(MAX_AGE_MS),
  }),
])

/** One event a phone reports. */
export type GuestEventReport = z.input<typeof GuestEventReportSchema>

/** The most events one request may report; the body cap (8 KB) bites first. */
export const GUEST_EVENT_REPORT_MAX = 20

/** The body of `POST /api/guest/events`. */
export const GuestEventsRequestSchema = z.strictObject({
  events: z.array(GuestEventReportSchema).min(1).max(GUEST_EVENT_REPORT_MAX),
})

/** The body of `POST /api/guest/events`. */
export type GuestEventsRequest = z.input<typeof GuestEventsRequestSchema>

/** What `POST /api/guest/events` answers: how many of the batch were recorded. */
export const GuestEventsAnswerSchema = z.strictObject({ recorded: z.int().nonnegative() })

/** What `POST /api/guest/events` answers. */
export type GuestEventsAnswer = z.output<typeof GuestEventsAnswerSchema>

/** A command's answer. */
export const GuestCommandResultSchema = z.strictObject({
  actionId: z.uuid().nullable(),
  status: z.enum(['accepted', 'rejected']),
  code: z.string().max(64).nullable(),
  subjectId: z.string().max(64).nullable(),
  ref: z.string().max(32).nullable(),
  /**
   * An accepted "Send and pay" whose pay-first part alone was refused (#293, DA-1): the bill lines
   * went, the pay-first lines stayed, and this is the code the face words. Null otherwise.
   */
  payFirstRefused: z.string().max(64).nullable().default(null),
  /**
   * A part of a group payment refused against the shared amount (`above_share`,
   * `rest_below_minimum`): what was left to claim when the server read the holds, so the phone
   * words the amount as it is now (#987 item 7). Absent on every other answer.
   */
  leftMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  /**
   * A Send refused because prices changed (`price_changed`, D222): every item whose price is no
   * longer the one the phone showed, old and new, options included. Absent on every other answer.
   */
  priceChanges: z.array(PriceChangeSchema).optional(),
})

/** What `POST /api/guest/actions` answers with 200: the result and the table's fresh state. */
export const GuestActionAnswerSchema = z.strictObject({
  result: GuestCommandResultSchema,
  state: GuestTableStateSchema.nullable(),
  /** A fresh location pass for the phone to send back in `X-Restro-Pass`, or null. */
  pass: z.string().min(1).max(1_024).nullable(),
  /**
   * The payment handle, only in the answer to the `pay.start` that made (or repeats) the payment:
   * the page keeps it in `sessionStorage` and sends it in `X-Restro-Payment`. Null otherwise.
   */
  handle: z.string().regex(PAYMENT_HANDLE_PATTERN).nullable(),
})

/** What `POST /api/guest/actions` answers with 200. */
export type GuestActionAnswer = z.output<typeof GuestActionAnswerSchema>

/** The states of a payment a paying phone sees (the database's, D127; design §4). */
export const GUEST_PAYMENT_STATES = PAYMENT_STATES

/**
 * What `GET /api/guest/payment` answers the paying phone with 200 (#110): where its payment stands,
 * the lines and the amounts once priced, and the provider's form values while the card is being
 * collected (`awaiting_guest`). The form's values are the one provider value a guest answer
 * carries, and only this one (rule 3, D127).
 */
export const GuestPaymentAnswerSchema = z.strictObject({
  id: idSchema('py'),
  /** `pay_first`: a sent order paid at Send; `bill`: lines of the table's bill. */
  mode: z.enum(['bill', 'pay_first']),
  /** The short number the guest shows the waiter (five letters), the same for the same payment. */
  number: z.string().regex(/^[A-Z0-9]{5}$/),
  /** The sitting the payment was made in (our own `st_` id): see `GuestTableState.sitting` (#569). */
  sitting: idSchema('st').optional(),
  state: z.enum(GUEST_PAYMENT_STATES),
  /** Why the payment ended or is ending (`bill_changed`, `cancelled`, `expired`...), or null. */
  reason: z.string().max(64).nullable(),
  currency: z.string().length(3),
  /** The hold: the lines plus the tip, once priced; null before. */
  amountMinor: minor.nullable(),
  tipMinor: minor,
  lines: z
    .array(
      z.strictObject({
        /** The line's name per language; null is "Other item", worded by the shell. */
        name: LocalizedTextSchema.nullable(),
        quantity: z.string().max(32),
        amountMinor: minor,
      }),
    )
    .max(SERVICE_LIMITS.payLines),
  /** The money is the venue's: captured, or taken before a close not confirmed (D202). */
  taken: z.boolean(),
  /** When the payment reached its final state (an ISO instant), or null: the confirmation's time. */
  paidAt: z.iso.datetime().nullable(),
  /**
   * The guest's electronic receipt once paid (D127, #186): `sent` where Restro sent the POS's file,
   * `requested` where the POS sends it itself; null where none went out (paper).
   */
  receiptEmailed: z.enum(['sent', 'requested']).nullable(),
  /** The venue's time zone (IANA): the Payment confirmation shows the time there (D127 1.4). */
  timeZone: z.string().min(1).max(64),
  /** The card form: which provider's, and the values it needs. Only while `awaiting_guest`. */
  form: z
    .strictObject({
      provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
      values: z.record(z.string().max(64), z.string().max(2_000)),
      /** Seconds the guest has to confirm. */
      confirmSeconds: seconds,
    })
    .nullable(),
  /** Card payments stopped before it was settled: how its money stands (#1290). */
  stopped: z.enum(PAYMENT_STOPS).optional(),
  /** All of what was taken is refunded (#1388): it no longer reads paid. */
  refundedInFull: z.literal(true).optional(),
  /** The bill was also paid another way, and this card is still to be refunded (D221). */
  paidTwice: z.literal(true).optional(),
  /** It ended for a new price (D222, #1479): what its guest is asked, and how far the card had come. */
  priceChanged: z
    .strictObject({
      changes: z.array(PriceChangeSchema).min(1).max(SERVICE_LIMITS.lines),
      card: z.enum(PRICE_STOP_CARDS),
    })
    .optional(),
  /** Milliseconds to the next poll. */
  next: z.int().positive(),
})

/** What `GET /api/guest/payment` answers with 200. */
export type GuestPaymentAnswer = z.output<typeof GuestPaymentAnswerSchema>

/**
 * What `GET /api/guest/share` answers a phone of the table with 200 (D160 §3, #544), or null where
 * the table has no group payment. The state answer carries the same share (#596); this route stays
 * for one release, for the pages loaded before it.
 */
export const GuestShareAnswerSchema = z.strictObject({
  ...ShareFields,
  /** Milliseconds to the next poll. */
  next: z.int().positive(),
})

/** What `GET /api/guest/share` answers with 200. */
export type GuestShareAnswer = z.output<typeof GuestShareAnswerSchema>

/** The answer of a request the API refused before any command ran (401, 400, 404, 413, 429). */
export const GuestApiErrorSchema = z.strictObject({
  code: z.enum(['code_retired', 'invalid_request', 'too_large', 'rate_limited', 'unknown_payment']),
})

/** The answer of a request the API refused before any command ran. */
export type GuestApiError = z.output<typeof GuestApiErrorSchema>

/** True if `code` is one the shell words. */
export function isGuestRefusalCode(code: string): code is (typeof GUEST_REFUSAL_CODES)[number] {
  return (GUEST_REFUSAL_CODES as readonly string[]).includes(code)
}
