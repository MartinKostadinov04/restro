// The shapes that cross the payment provider seam (D127 §Interfaces, design §10). Zod at the
// boundary: a provider's answer is parsed with these before the platform acts on it, and the
// conformance suite parses every answer.
//
// The service connector's two rules hold here too, through its own `WriteOutcome` and `Reading`:
//   - a timeout is always `unknown`: never `refused`; the platform reads the payment back by its
//     id before anything else (D125 3.9);
//   - a reading with any failed part is `complete: false` and concludes nothing.
//
// Restro refunds in one case only (the 11-18 refund decision, 148): a line staff mark "Not served"
// on a payment Restro captured, through the one step `refundLine`. Any other refund is the venue's,
// in its own dashboard, and Restro only observes it through notices, by reading the payment back
// (`readNoticeSubject`).

import { z } from 'zod'

import { idSchema } from '../../ids'
import { CurrencySchema } from '../../money'
import { RefusalRequestIdSchema } from '../../provider-request-id'
import {
  EmptyResultSchema,
  InstantSchema,
  MinorSchema,
  readingSchema,
  writeOutcomeSchema,
} from '../service/schemas'
import { ProviderRefSchema } from './provider-ref'

// ---------------------------------------------------------------------------------------------
// Values

/** Our payment's id (`py_`), which the provider keeps on its payment for the read-back. */
export const PaymentIdSchema = idSchema('py')

/**
 * One guest's hold in a group payment (`ph_`, D160 §3, #543): a payment shared by amount has one
 * provider payment per hold, each carrying the hold's id beside the payment's, so each is read back
 * by the hold alone (several provider payments share the payment's id).
 */
export const PaymentHoldIdSchema = idSchema('ph')

/**
 * An idempotency key: the same key with the same request makes the provider do the step once and
 * answer the same again (D125 3.9). The platform derives it from the payment and its step. The
 * pattern is the database's (`payment_steps.idempotency_key`, `PROVIDER_REF_PATTERN`: the first
 * character alphanumeric), capped at 200, so every key the seam accepts can be stored.
 */
export const IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/)

/** An amount the provider is asked to hold or capture: whole minor units above zero (rule 8). */
export const PositiveMinorSchema = z.int().positive().max(Number.MAX_SAFE_INTEGER)

// ---------------------------------------------------------------------------------------------
// Refusals and outcomes

/**
 * How far a refusal reaches: this payment, or the venue's whole provider account. The first
 * `account` refusal pauses paying at once (D125 2.4: access removed, or the account can't take
 * payments).
 */
export const PAYMENT_REFUSAL_SCOPES = ['payment', 'account'] as const
export type PaymentRefusalScope = (typeof PAYMENT_REFUSAL_SCOPES)[number]

/**
 * Why the provider said a definite "no". A provider package maps its provider's answer to one of
 * these only where the provider's docs say so; anything else that is not a clear yes (a timeout,
 * a server error) is `unknown`.
 */
export const PAYMENT_REFUSAL_CODES = [
  /** Below the provider's minimum for the currency (`capabilities.minimumMinor`). */
  'amount_too_small',
  /** A capture above the amount held (a partial capture never goes above the hold). */
  'amount_above_hold',
  /** A partial capture where the provider takes none (`capabilities.partialCapture`). */
  'partial_not_supported',
  /** The payment is not held: the guest has not finished, or it failed or was released. */
  'not_held',
  /** The payment is captured already: only one capture (a second key is refused). */
  'already_captured',
  /** The hold ran out (`captureBefore` passed) and the provider dropped it. */
  'hold_expired',
  /** The provider refused the capture of a live hold for a reason it names (D127 3.14). */
  'capture_refused',
  /** The same idempotency key came with a different request. */
  'key_reused',
  /** No such payment or account at the provider. */
  'not_found',
  /** The venue's access was removed, or the credentials are refused (account scope). */
  'access_lost',
  /** The venue's account cannot take payments now (account scope). */
  'account_restricted',
  /** The provider does not offer this step for this account (wallet domains, say). */
  'not_supported',
  /**
   * The provider refused a field of the request as invalid, and its answer names the field: a value
   * Restro built wrong, or a value from the guest it would not take. The refusal's `detail` may
   * carry the refused value (a guest's email, say): strip it before anything logs or stores it.
   */
  'request_invalid',
  /** A refund above what is left of the payment to refund (`refundLine`). */
  'amount_above_remaining',
  /** The payment cannot be refunded now: not captured, not made by Restro, or past the provider's window. */
  'not_eligible',
] as const
export type PaymentRefusalCode = (typeof PAYMENT_REFUSAL_CODES)[number]

/**
 * A short lower-case token of the provider's (an error type or code). It cannot hold a space, an
 * address or a digit-led value, and never starts like a key or a secret.
 */
export const RefusalTokenSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .refine((token) => !/^(?:sk|rk|pk|whsec|pi|seti)_|_secret_/.test(token))

/** An error type: a token, or a client library's class name in plain letters. */
export const RefusalTypeSchema = z.union([RefusalTokenSchema, z.string().regex(/^[A-Za-z]{1,64}$/)])

export { RefusalRequestIdSchema }

/**
 * What the provider said about a refusal, in shapes that cannot carry free text: for the worker's
 * log only. Each part is null when the provider gave none or one outside its shape.
 */
export const PaymentRefusalTraceSchema = z.strictObject({
  type: RefusalTypeSchema.nullable(),
  status: z.number().int().min(100).max(599).nullable(),
  code: RefusalTokenSchema.nullable(),
  requestId: RefusalRequestIdSchema.nullable(),
})
export type PaymentRefusalTrace = z.output<typeof PaymentRefusalTraceSchema>

/** A definite "no", with its reach. */
export const PaymentRefusalSchema = z.strictObject({
  code: z.enum(PAYMENT_REFUSAL_CODES),
  scope: z.enum(PAYMENT_REFUSAL_SCOPES),
  /** The provider's own words, for the Restro team's Log only: never shown to a guest. */
  detail: z.string().max(500).nullable(),
  /** The provider's answer in safe shapes, for the worker's log only; absent on a refusal Restro makes itself. */
  trace: PaymentRefusalTraceSchema.optional(),
})
export type PaymentRefusal = z.output<typeof PaymentRefusalSchema>

/**
 * `readingSchema` for the readings about a venue's account and its payments (#1290): an incomplete
 * one says when the provider refused it, so the platform can tell a lost access from an outage. The
 * refusal never carries the provider's words (`detail` is null): its message may name a key.
 */
function paymentReadingSchema<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('complete', [
    z.strictObject({
      complete: z.literal(true),
      value,
      requestId: RefusalRequestIdSchema.optional(),
    }),
    z.strictObject({
      complete: z.literal(false),
      reason: z.string().max(500),
      busy: z.literal(true).optional(),
      refusal: PaymentRefusalSchema.extend({ detail: z.null() }).optional(),
    }),
  ])
}
/** A `Reading` that also says who refused it, when the provider did (`paymentReadingSchema`). */
export type PaymentReading<T> =
  | {
      readonly complete: true
      readonly value: T
      /** The provider's id of the answer, for the Restro team's Log only. */
      readonly requestId?: string
    }
  | {
      readonly complete: false
      readonly reason: string
      readonly busy?: true
      /** The provider's definite "no", when that is why nothing was read. */
      readonly refusal?: PaymentRefusal
    }

/**
 * Why a provider refused a read of Restro's own account or of a venue's (#1290), in our words: only
 * the provider's package knows which of its codes mean which.
 *   - `access`: this key may not read this account at all (removed, closed, a key it does not take);
 *   - `permission`: the key is good, and may not make this one call;
 *   - `restricted`: the account is there and may not take card payments.
 */
export const ACCESS_REFUSAL_REASONS = ['access', 'permission', 'restricted'] as const
export type AccessRefusalReason = (typeof ACCESS_REFUSAL_REASONS)[number]

const accessTrace = {
  /** The provider's own name of the call, for the Restro team only. */
  call: z.string().min(1).max(80),
  status: z.number().int().min(100).max(599).nullable(),
  requestId: RefusalRequestIdSchema.nullable(),
}
const AccessRefusedSchema = z.strictObject({
  answer: z.literal('refused'),
  why: z.enum(ACCESS_REFUSAL_REASONS),
  code: RefusalTokenSchema.nullable(),
  ...accessTrace,
})
/** No answer, or one that says nothing about access: it concludes nothing. */
const AccessUnknownSchema = z.strictObject({
  answer: z.literal('unknown'),
  code: RefusalTokenSchema.nullable(),
  ...accessTrace,
})

/** The acting read's answer (`readAccess`). */
export const AccountAccessSchema = z.discriminatedUnion('answer', [
  z.strictObject({ answer: z.literal('good'), ...accessTrace }),
  AccessRefusedSchema,
  AccessUnknownSchema,
])
export type AccountAccess = z.output<typeof AccountAccessSchema>

/** The control read's answer (`readPlatform`): a good one names Restro's own account. */
export const PlatformAccessSchema = z.discriminatedUnion('answer', [
  z.strictObject({ answer: z.literal('good'), platformRef: ProviderRefSchema, ...accessTrace }),
  AccessRefusedSchema,
  AccessUnknownSchema,
])
export type PlatformAccess = z.output<typeof PlatformAccessSchema>

/**
 * What a provider write answers: the service seam's outcome with the payment refusal, and the
 * provider's id of the call where it gave one (#1290); a refusal has it in its `trace`.
 */
export function paymentWriteOutcomeSchema<R extends z.ZodType>(result: R) {
  const [done, refused, unknown] = writeOutcomeSchema(result, PaymentRefusalSchema).options
  const requestId = RefusalRequestIdSchema.optional()
  return z.discriminatedUnion('kind', [
    done.extend({ requestId }),
    refused,
    unknown.extend({ requestId }),
  ])
}

// ---------------------------------------------------------------------------------------------
// The payment as the provider holds it

/**
 * The platform's own statuses of a provider payment (design §10), whatever the provider calls
 * them:
 *   - `awaiting_guest`: created, the guest has not finished the card form (`needsGuestAction`
 *     while the guest's bank asks for a step);
 *   - `held`: the card is authorised for the amount, nothing has moved;
 *   - `captured`: the money moved (once; a partial capture released the rest);
 *   - `released`: the hold was cancelled or ran out, nothing moved;
 *   - `failed`: the card was declined or the bank's check failed, nothing is held.
 */
export const PROVIDER_PAYMENT_STATUSES = [
  'awaiting_guest',
  'held',
  'captured',
  'released',
  'failed',
] as const
export type ProviderPaymentStatus = (typeof PROVIDER_PAYMENT_STATUSES)[number]

/**
 * The result of the bank's check (3-D Secure, D127 6.9), kept as dispute evidence; null while
 * none ran or the provider does not say.
 */
export const THREE_DS_RESULTS = [
  'authenticated',
  'attempted',
  'exempted',
  'not_supported',
  'failed',
  'error',
] as const
export type ThreeDsResult = (typeof THREE_DS_RESULTS)[number]

/**
 * Where a dispute on a payment stands, in the platform's words (#108), whatever the provider
 * calls its states: `open` while the guest's bank asks or reviews (an early warning included),
 * `won` once it closed with the venue keeping the money, `lost` once the money went back. The
 * same words as `payments.dispute` (`PAYMENT_DISPUTE_STATES` in `@restro/db`).
 */
export const PAYMENT_DISPUTE_STATES = ['open', 'won', 'lost'] as const
export type PaymentDisputeState = (typeof PAYMENT_DISPUTE_STATES)[number]

/** A provider payment, read back (`readPayment`, `findByPaymentId`) or answered by a write. */
export const ProviderPaymentSchema = z
  .strictObject({
    ref: ProviderRefSchema,
    /** Our payment, as the provider keeps it. */
    paymentId: PaymentIdSchema,
    /** The hold of a group payment it was made for (#543); absent on any other payment. */
    holdId: PaymentHoldIdSchema.optional(),
    status: z.enum(PROVIDER_PAYMENT_STATUSES),
    /** The guest's bank asks for a step (3-D Secure); only while `awaiting_guest`. */
    needsGuestAction: z.boolean(),
    currency: CurrencySchema,
    /** The amount the hold was created for: the most that can ever be captured. */
    amountMinor: PositiveMinorSchema,
    /** What is held now and can still be captured: above zero while `held`, else zero. */
    heldMinor: MinorSchema,
    /** What was captured: above zero once `captured`, else zero; never above `amountMinor`. */
    capturedMinor: MinorSchema,
    /**
     * What the venue refunded in its own dashboard, in total so far (#108): an absolute amount,
     * never a change; zero for none; never above `capturedMinor`.
     */
    refundedMinor: MinorSchema,
    /** The latest dispute on the payment, as it stands now; null for none. Only once captured. */
    dispute: z.enum(PAYMENT_DISPUTE_STATES).nullable(),
    /**
     * Until when the venue may answer the dispute, as the provider says (#222; Stripe:
     * `evidence_details.due_by`); null for no dispute, and where the provider gives no date (a
     * closed dispute, or a bank that allows no answer).
     */
    disputeDueAt: InstantSchema.nullable(),
    /** When the provider drops the hold uncaptured, once it is held and the provider says. */
    captureBefore: InstantSchema.nullable(),
    threeDs: z.enum(THREE_DS_RESULTS).nullable(),
    /** The bank's authorisation code, dispute evidence; null where none (yet). */
    authorisationCode: z.string().min(1).max(64).nullable(),
    /**
     * An opaque, stable key for the card behind this payment (#747): the same card gives the same
     * key, another card another. Null before the guest has paid (no charge yet) and where the
     * provider does not say. A null key never equals anything. Backend only: it is never shown,
     * logged or stored as it is (`songs.hold_checked` keeps a hash of it, and only for the night).
     */
    cardKey: z.string().min(1).max(200).nullable(),
  })
  .superRefine((payment, ctx) => {
    const problem = (message: string, path: string) =>
      ctx.addIssue({ code: 'custom', message, path: [path] })
    if (payment.needsGuestAction && payment.status !== 'awaiting_guest') {
      problem('only a payment awaiting the guest needs the guest', 'needsGuestAction')
    }
    if ((payment.status === 'held') !== payment.heldMinor > 0) {
      problem('an amount is held exactly while the payment is held', 'heldMinor')
    }
    if ((payment.status === 'captured') !== payment.capturedMinor > 0) {
      problem('an amount is captured exactly once the payment is captured', 'capturedMinor')
    }
    if (payment.heldMinor > payment.amountMinor) {
      problem('more is held than the hold was created for', 'heldMinor')
    }
    if (payment.capturedMinor > payment.amountMinor) {
      problem('more is captured than the hold was created for', 'capturedMinor')
    }
    if (payment.refundedMinor > payment.capturedMinor) {
      problem('more is refunded than was captured', 'refundedMinor')
    }
    if (payment.dispute !== null && payment.status !== 'captured') {
      problem('only a captured payment can be disputed', 'dispute')
    }
    if (payment.disputeDueAt !== null && payment.dispute === null) {
      problem('an answer-by date needs a dispute', 'disputeDueAt')
    }
  })
export type ProviderPayment = z.output<typeof ProviderPaymentSchema>

/**
 * One refund of a payment, as the provider lists it (#261; `readRefunds`) or answers the call that
 * makes it. Its ref is what a refund row is matched by: two refunds of one amount stay two. `failed`
 * is the provider saying it did not go through: a refund that was made and came back, or was
 * cancelled. `pending` is the provider saying it holds the refund: it was asked for and is not made
 * yet (#1398). Never both.
 */
export const ProviderRefundSchema = z.strictObject({
  ref: ProviderRefSchema,
  amountMinor: PositiveMinorSchema,
  failed: z.boolean(),
  pending: z.boolean(),
  /**
   * Our refund row (`rf_`) that Restro stamped on the refund when it made it (`refundLine`); absent
   * on a refund made in the provider's dashboard. A refund that carries one and has no row of ours
   * was made with Restro's key without Restro's own code: the tripwire (the refund decision, 148).
   */
  restroRefundId: idSchema('rf').optional(),
})
export type ProviderRefund = z.output<typeof ProviderRefundSchema>

// ---------------------------------------------------------------------------------------------
// Notices (D127 1.4, design §8; ticket #108)

/**
 * What a provider's notice is about, in the platform's words: the provider's web part maps its own
 * event types to these, so no provider event name picks platform behaviour. `payment` is a change
 * to a payment's hold (the guest paid, declined or the bank asked): the worker checks that
 * payment (#110). `account` is a change to a venue's account (the worker re-reads the connection),
 * `access_lost` the venue taking Restro's access away (#109). `other` has no handler: the worker
 * marks it handled and does nothing. The same
 * words as `provider_notices.kind` (`PROVIDER_NOTICE_KINDS` in `@restro/db`).
 */
export const PROVIDER_NOTICE_KINDS = [
  'payment',
  'refund',
  'dispute',
  'account',
  'access_lost',
  'other',
] as const
export type ProviderNoticeKind = (typeof PROVIDER_NOTICE_KINDS)[number]

/**
 * A provider notice, verified: which event, of what type, about which object of which account.
 * It is a pointer, never the facts: the worker reads the object back from the provider before it
 * records anything, so a forged, stale or out-of-order body changes nothing (D125 3.8).
 */
export const ProviderNoticeSchema = z.strictObject({
  /** The provider's event id: the notice is stored once by it. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/),
  /** The provider's event type, as it names it: stored for the Restro team's Log, never acted on. */
  type: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  kind: z.enum(PROVIDER_NOTICE_KINDS),
  /** The venue's account the event came from; null for a platform-level event. */
  accountRef: ProviderRefSchema.nullable(),
  /** The object the event is about (a payment, a refund, a dispute), read back before acting. */
  objectRef: ProviderRefSchema.nullable(),
  /** When it happened by the provider's own clock (#1290), or null when the provider gives no time. */
  providerAt: z.date().nullable(),
})
export type ProviderNotice = z.output<typeof ProviderNoticeSchema>

/**
 * What the page's card form needs to mount (design §10), e.g. a client secret: opaque to the
 * platform, which never reads a key of it. A provider package fills it. It is stored only in
 * `payments.form_values` and only while the payment is `awaiting_guest`: set in the step that
 * enters that state, cleared (NULL) in the same update that leaves it, whatever the next state,
 * and served only by `GET /api/guest/payment` to the phone holding that payment's handle. It is
 * never written to `payment_steps`, events, the Log, a job's data or output, or a log line: the
 * `createHold` step records the payment reference only (#110).
 */
export const ProviderFormValuesSchema = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().min(1).max(2000))
  .refine((values) => Object.keys(values).length <= 16, 'at most 16 form values')
  .brand<'ProviderFormValues'>()
export type ProviderFormValues = z.output<typeof ProviderFormValuesSchema>

// ---------------------------------------------------------------------------------------------
// Connection (D125 2.1–2.4; #61 designs the screens)

/**
 * Start or continue connecting a venue's provider account: a new account (`accountRef` null),
 * or a fresh link to finish one already started. The provider's hosted form returns the owner
 * to `returnUrl`, or to `refreshUrl` when the link ran out.
 */
export const StartConnectionRequestSchema = z.strictObject({
  venueId: idSchema('vn'),
  accountRef: ProviderRefSchema.nullable(),
  returnUrl: z.url({ protocol: /^https?$/ }),
  refreshUrl: z.url({ protocol: /^https?$/ }),
  idempotencyKey: IdempotencyKeySchema,
})
export type StartConnectionRequest = z.output<typeof StartConnectionRequestSchema>

export const StartConnectionResultSchema = z.strictObject({
  /** The provider's hosted form; the owner's browser goes there. Never stored. */
  redirectUrl: z.url({ protocol: /^https$/ }),
  accountRef: ProviderRefSchema,
})
export type StartConnectionResult = z.output<typeof StartConnectionResultSchema>

/** Whether the account can take card payments now, and what the provider still asks for. */
export const ConnectionStatusSchema = z.strictObject({
  canTakePayments: z.boolean(),
  /**
   * The account's own name as the provider shows it, for "Connected" in the settings (D125 2.1);
   * null when the provider has none, and the screen falls back.
   */
  displayName: z.string().min(1).max(200).nullable(),
  /** The provider's own names of what is missing, for the settings screen; empty when none. */
  missing: z.array(z.string().min(1).max(200)).max(100),
  /**
   * Set only on the provider's own definite answer that the account is closed for good (#1290).
   * Never read off a refusal, a timeout or an outage.
   */
  closed: z.literal(true).optional(),
})
export type ConnectionStatus = z.output<typeof ConnectionStatusSchema>

/** Register the guest page's host on the account, for wallets (D125 3.6). */
export const PrepareDomainRequestSchema = z.strictObject({
  accountRef: ProviderRefSchema,
  host: z.hostname(),
  idempotencyKey: IdempotencyKeySchema,
})
export type PrepareDomainRequest = z.output<typeof PrepareDomainRequestSchema>

// ---------------------------------------------------------------------------------------------
// Paying

/**
 * Create a hold for our payment (D127 3.1): nothing moves until `capture`. The amount is the
 * POS's own line amounts plus the tip, priced by the platform. `description` is the venue's
 * name and table label, never a guest's data (D125 3.7). The one piece of a guest's data this
 * request may carry is `receiptEmail`, and only where the payment carries one (D189).
 */
export const CreateHoldRequestSchema = z.strictObject({
  paymentId: PaymentIdSchema,
  /**
   * A group payment's hold (#543): the provider payment is one guest's card, one of several for
   * the payment, and carries the hold's id for the read-back (`findByPaymentId` with the hold).
   */
  holdId: PaymentHoldIdSchema.optional(),
  accountRef: ProviderRefSchema,
  amountMinor: PositiveMinorSchema,
  currency: CurrencySchema,
  idempotencyKey: IdempotencyKeySchema,
  description: z.string().min(1).max(200),
  /**
   * An address the provider sends **its own** receipt for this payment to, where the payment
   * carries one (#883, D189 point 2). Absent on a payment that carries none, which is every payment
   * but a song request's: D125 3.7 stands whole for a bill payment, a group payment and a booking's
   * prepayment, which pass no address and get no Customer.
   *
   * It is plain data on the request, exactly like `description`: a provider package sets its own
   * field from it and **never learns which kind of payment this is**. Nothing about a song may
   * reach a provider package — no kind, no branch on one.
   */
  receiptEmail: z.email().max(254).optional(),
})
export type CreateHoldRequest = z.output<typeof CreateHoldRequestSchema>

export const CreateHoldResultSchema = z.strictObject({
  paymentRef: ProviderRefSchema,
  form: ProviderFormValuesSchema,
})
export type CreateHoldResult = z.output<typeof CreateHoldResultSchema>

/** Capture a held payment, once, for at most the hold (a smaller amount releases the rest). */
export const CaptureRequestSchema = z.strictObject({
  accountRef: ProviderRefSchema,
  paymentRef: ProviderRefSchema,
  amountMinor: PositiveMinorSchema,
  idempotencyKey: IdempotencyKeySchema,
})
export type CaptureRequest = z.output<typeof CaptureRequestSchema>

/** Release a payment that is not captured: nothing moves. */
export const ReleaseRequestSchema = z.strictObject({
  accountRef: ProviderRefSchema,
  paymentRef: ProviderRefSchema,
  idempotencyKey: IdempotencyKeySchema,
})
export type ReleaseRequest = z.output<typeof ReleaseRequestSchema>

/**
 * Refund part of a payment Restro captured, once (the refund decision, 148): `refundId` is our
 * refund row, and also the idempotency key, so a retry of the same row can never pay twice. The
 * bounds (only a payment Restro captured, only the amount the POS closed the line for, once per
 * line) are Restro's own and are checked before this is called (`refundBoundsProblem`); the
 * provider checks them against what it holds again.
 */
export const RefundLineRequestSchema = z.strictObject({
  accountRef: ProviderRefSchema,
  paymentRef: ProviderRefSchema,
  /** Our payment, which the provider keeps on its payment: the provider refuses any other. */
  paymentId: PaymentIdSchema,
  refundId: idSchema('rf'),
  amountMinor: PositiveMinorSchema,
  idempotencyKey: IdempotencyKeySchema,
})
export type RefundLineRequest = z.output<typeof RefundLineRequestSchema>

// ---------------------------------------------------------------------------------------------
// Answer schemas, one per step, for the platform and the conformance suite

export const PAYMENT_ANSWER_SCHEMAS = {
  startConnection: paymentWriteOutcomeSchema(StartConnectionResultSchema),
  readConnection: paymentReadingSchema(ConnectionStatusSchema),
  readPlatform: PlatformAccessSchema,
  readAccess: AccountAccessSchema,
  readRefundAccess: PlatformAccessSchema,
  prepareDomain: paymentWriteOutcomeSchema(EmptyResultSchema),
  createHold: paymentWriteOutcomeSchema(CreateHoldResultSchema),
  findByPaymentId: paymentReadingSchema(ProviderPaymentSchema.nullable()),
  readPayment: paymentReadingSchema(ProviderPaymentSchema),
  readNoticeSubject: readingSchema(ProviderPaymentSchema.nullable()),
  readRefunds: readingSchema(z.array(ProviderRefundSchema)),
  capture: paymentWriteOutcomeSchema(ProviderPaymentSchema),
  release: paymentWriteOutcomeSchema(ProviderPaymentSchema),
  refundLine: paymentWriteOutcomeSchema(ProviderRefundSchema),
} as const
