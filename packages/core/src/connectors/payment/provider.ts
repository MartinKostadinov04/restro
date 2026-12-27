// The provider-neutral payment provider (D98, D127 §Interfaces, design §10). The integration
// layer owns it, beside the service connector; each provider package under `packages/payments/`
// implements it, and only the worker calls one (D127 1.2). The platform says "hold this amount
// for this payment", "capture it", "release it"; the route, its compare-and-sets, the recovery
// job and the Log stay in the platform.
//
// Every provider id crosses inside a `ProviderRef` (rule 3); money is whole minor units (rule 8);
// a timeout is `unknown` and is read back by our payment id (D125 3.9); a partial reading
// concludes nothing. Only `capture` and `refundLine` move money. The one refund Restro makes is
// `refundLine` (the 11-18 refund decision, 148): a line staff mark "Not served", called only by the
// worker's refund job. Every other refund or dispute is the venue's own, only read back after a
// notice (`readNoticeSubject`, #108; `readRefunds`, #261).

import type { PaymentHoldId, PaymentId } from '../../ids'
import type { EmptyResult, Reading, WriteOutcome } from '../service/schemas'
import type { PaymentCapabilities } from './capabilities'
import type { ProviderRef } from './provider-ref'
import type {
  AccountAccess,
  CaptureRequest,
  ConnectionStatus,
  CreateHoldRequest,
  CreateHoldResult,
  PaymentReading,
  PaymentRefusal,
  PlatformAccess,
  PrepareDomainRequest,
  ProviderNotice,
  ProviderPayment,
  ProviderRefund,
  RefundLineRequest,
  ReleaseRequest,
  StartConnectionRequest,
  StartConnectionResult,
} from './schemas'

/**
 * One call a paying step made as a venue's account, as whoever counts refusals hears it (#1290).
 * Only a definite answer is told: the provider took the call, or it refused Restro's access. A
 * refusal of one payment, a timeout or an outage is not told at all.
 */
export interface ProviderCall {
  readonly accountRef: ProviderRef
  /** The call in its general form, with no id in it: two payments refused on it are the same call. */
  readonly call: string
  readonly outcome: 'good' | 'refused'
  /** The provider's own code and request id, where it gave them. */
  readonly code: string | null
  readonly requestId: string | null
}
/** Hears each call a paying step makes, when the caller passes one; it never changes the step. */
export type ProviderCallListener = (call: ProviderCall) => void

/**
 * What a provider write answers: done, a definite "no", or `unknown` (read back). `requestId` is
 * the provider's own id of this one call, where it answered it and gave one (#1290); a refusal
 * carries it in its `trace`. For the worker's record of the step, never for a person.
 */
export type PaymentWriteOutcome<R> = WriteOutcome<R, PaymentRefusal> & {
  readonly requestId?: string
}

/** The steps of the interface, in the order the guard reports them. */
export const PAYMENT_PROVIDER_STEPS = [
  'startConnection',
  'readConnection',
  'readPlatform',
  'readAccess',
  'readRefundAccess',
  'prepareDomain',
  'createHold',
  'findByPaymentId',
  'readPayment',
  'readNoticeSubject',
  'readRefunds',
  'capture',
  'release',
  'refundLine',
] as const
export type PaymentProviderStep = (typeof PAYMENT_PROVIDER_STEPS)[number]

/** The steps that change something at the provider; only `capture` and `refundLine` move money. */
export const PAYMENT_WRITE_STEPS: readonly PaymentProviderStep[] = [
  'startConnection',
  'prepareDomain',
  'createHold',
  'capture',
  'release',
  'refundLine',
]

export interface PaymentProvider {
  /** The provider kind, as its package names itself (`payments.provider_kind`). */
  readonly kind: string
  readonly capabilities: PaymentCapabilities

  // Connection (D125 2.1–2.4)
  /** A new venue account, or a fresh link to finish one; the owner is sent to `redirectUrl`. */
  startConnection(
    request: StartConnectionRequest,
  ): Promise<PaymentWriteOutcome<StartConnectionResult>>
  /**
   * Whether the account can take card payments, and what is missing (D125 2.3). It may be read as
   * Restro, not as the account, so a good answer never proves that Restro may still act for the
   * account (#1290): `readAccess` does.
   */
  readConnection(accountRef: ProviderRef): Promise<PaymentReading<ConnectionStatus>>
  /**
   * The control read (#1290): Restro's own account at the provider, with the key it takes payments
   * with, naming no venue. It tells a fault of Restro's from a venue's: when it is refused, no
   * venue's account is to blame.
   */
  readPlatform(): Promise<PlatformAccess>
  /**
   * The acting read (#1290): the cheapest read made as the venue's account, with the same key as a
   * payment. Only this proves that Restro may still act for the account. It changes nothing.
   */
  readAccess(accountRef: ProviderRef): Promise<AccountAccess>
  /**
   * The control read made with the key Restro refunds with, naming no venue (#1290): whether a
   * refused refund is the key's fault. It says nothing about the key payments are taken with. With
   * no refund key set nothing is asked, and the answer is `unknown`.
   */
  readRefundAccess(): Promise<PlatformAccess>
  /** Register the guest page's host on the account, for wallets (D125 3.6). */
  prepareDomain(request: PrepareDomainRequest): Promise<PaymentWriteOutcome<EmptyResult>>

  // Paying (D127 3.1)
  /** Create a hold, idempotent by key; nothing moves. */
  createHold(
    request: CreateHoldRequest,
    heard?: ProviderCallListener,
  ): Promise<PaymentWriteOutcome<CreateHoldResult>>
  /**
   * Our payment's provider payment, or null where none was made: the read-back after a timeout.
   * With `holdId` (a group payment's hold, #543), the one provider payment made for that hold:
   * a group payment has one per hold, so each is found by its hold, never by the payment alone.
   * Without `holdId`, a provider payment carrying a hold's id is never taken for the payment's: a
   * match that carries one makes the reading incomplete, so a lost hold is never released or
   * captured as a single payment's.
   */
  findByPaymentId(
    accountRef: ProviderRef,
    paymentId: PaymentId,
    holdId?: PaymentHoldId,
    heard?: ProviderCallListener,
  ): Promise<PaymentReading<ProviderPayment | null>>
  /** The payment's status, amounts, `captureBefore`, the bank's check and its code. */
  readPayment(
    accountRef: ProviderRef,
    paymentRef: ProviderRef,
    heard?: ProviderCallListener,
  ): Promise<PaymentReading<ProviderPayment>>
  /**
   * The payment a notice is about, read back from the provider as it stands now (#108): the
   * object the notice names (a payment, a refund, a dispute) leads to its payment. Null when the
   * object is not this account's, or leads to no payment Restro made. The notice's own body is
   * never trusted: the amounts and the dispute come from this reading.
   */
  readNoticeSubject(
    accountRef: ProviderRef,
    notice: ProviderNotice,
  ): Promise<Reading<ProviderPayment | null>>
  /**
   * Every refund of a payment as the provider lists it now, oldest first, by the provider's own id
   * (#261). A read only: Restro never makes a refund. A list that could not be read to its end, or
   * a payment the account does not have, is incomplete and concludes nothing.
   */
  readRefunds(
    accountRef: ProviderRef,
    paymentRef: ProviderRef,
  ): Promise<Reading<readonly ProviderRefund[]>>
  /** Capture once, at most the hold, idempotent by key: the only step that moves money. */
  capture(
    request: CaptureRequest,
    heard?: ProviderCallListener,
  ): Promise<PaymentWriteOutcome<ProviderPayment>>
  /** Release a payment that is not captured, idempotent by key; nothing moves. */
  release(
    request: ReleaseRequest,
    heard?: ProviderCallListener,
  ): Promise<PaymentWriteOutcome<ProviderPayment>>
  /**
   * Refund part of a payment Restro captured, once, idempotent by key (the refund decision, 148):
   * the second step that moves money, and the only refund Restro makes. It refunds only a payment
   * Restro made and captured, never more than is left of it, to the card it came from. The answer
   * is the refund as the provider made it; it is "refunded" for the guest only once
   * `readRefunds` lists it (D72: no local success).
   */
  refundLine(request: RefundLineRequest): Promise<PaymentWriteOutcome<ProviderRefund>>
}

/**
 * Why the notice route refused a notice, the only thing its log line says (#108):
 *   - `unsigned`: no signature header, or none of the provider's scheme;
 *   - `bad_signature`: no signature matches the body;
 *   - `stale`: signed outside the tolerance (a replay);
 *   - `malformed`: the body is not the provider's event;
 *   - `wrong_mode`: a live event in a test environment, or a test event in production.
 */
export const NOTICE_REFUSAL_REASONS = [
  'unsigned',
  'bad_signature',
  'stale',
  'malformed',
  'wrong_mode',
] as const
export type NoticeRefusalReason = (typeof NOTICE_REFUSAL_REASONS)[number]

/**
 * The web's part of a provider (D127 1.4, design §8): checks a notice's signature by hand, with
 * no provider SDK, that its live/test flag matches this environment, and maps the provider's
 * event type to a `ProviderNoticeKind`. Implemented per provider in
 * `apps/web/src/connectors/<kind>/` (#108); the notice route records what it returns and nothing
 * else, and a worker job reads the object back from the provider.
 */
export interface ProviderNoticeVerifier {
  readonly kind: string
  verify(
    rawBody: string,
    headers: Headers,
    secret: string,
    now: Date,
    live: boolean,
  ): { ok: true; notice: ProviderNotice } | { ok: false; reason: NoticeRefusalReason }
}
