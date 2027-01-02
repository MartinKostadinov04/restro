// The simulated provider's engine (#103): venue accounts, payments, an idempotency store and a
// ledger of money moved, in memory, with an injected clock and no I/O. It claims nothing about
// any real provider: what a careful provider does is built in, each choice the platform could
// lean on starts on its cautious answer (`SimPaySwitches`), and faults are scripted one call at a
// time (`SimPayFaults`).
//
// The rules it keeps:
//   - only `capture` and `refundLine` move money; a capture once, never above the hold, and a
//     smaller capture releases the rest; a refund only of a captured payment of ours, never above
//     what is left of it (the 11-18 refund decision, 148);
//   - the same idempotency key with the same request answers the stored answer again (a stored
//     server error included); with another request it is refused (`key_reused`);
//   - a hold not captured by its `captureBefore` is dropped (read as released);
//   - two payments carrying one payment id make the read-back incomplete: it concludes nothing;
//   - a group payment's hold (#543) is its own payment carrying the hold's id beside the payment's,
//     and is read back by its hold; the payment's id alone concludes nothing about a group payment;
//   - a refund or a dispute happens outside Restro (`venue`, `bank`, test controls), leaves a
//     notice in the outbox (`takeNotices`), and reads back as it stands now (#108);
//   - the guest's card held or declined at the form leaves a `payment.*` notice too (#110); a
//     declined card leaves the form open, so the guest may try another card (#597), as a real
//     provider's form does.

import {
  type AccessRefusalReason,
  type AccountAccess,
  addMinor,
  type CaptureRequest,
  type ConnectionStatus,
  type CreateHoldRequest,
  type CreateHoldResult,
  type Currency,
  type EmptyResult,
  type PaymentDisputeState,
  type PaymentHoldId,
  type PaymentId,
  type PaymentReading,
  type PaymentRefusal,
  type PaymentRefusalCode,
  type PaymentWallet,
  type PaymentWriteOutcome,
  type PlatformAccess,
  type PrepareDomainRequest,
  type ProviderFormValues,
  ProviderFormValuesSchema,
  type ProviderNotice,
  type ProviderPayment,
  type ProviderRef,
  type ProviderRefund,
  providerRef,
  type Reading,
  type RefundLineRequest,
  type ReleaseRequest,
  type StartConnectionRequest,
  type StartConnectionResult,
  subtractMinor,
  type ThreeDsResult,
} from '@restro/core'

import type { Clock } from './clock'
import type { SimPayEvent } from './notices'

const DAY_MS = 86_400_000

/** How long the simulated bank gives the venue to answer a dispute (#222). */
const DISPUTE_DAYS = 14

/** What the simulated provider declares; each starts on the cautious answer. */
export interface SimPaySwitches {
  /** The hold window, in days. */
  readonly holdDays: number
  /** A smaller capture takes that much and releases the rest. */
  readonly partialCapture: boolean
  /** Wallets in the card form: none, so a feature that needs one stays off. */
  readonly wallets: readonly PaymentWallet[]
  /** No refund notices, so the platform's fallback (the daily list) is exercised. */
  readonly refundNotices: boolean
  /**
   * Restro may refund a line itself (`refundLine`): the simulated provider stands for one with a
   * refund key set, so the refund route can be built and walked. A test turns it off to see the
   * route without it.
   */
  readonly lineRefund: boolean
  /** The smallest amount, in minor units, per currency. */
  readonly minimumMinor: { readonly [C in Currency]: number }
  /**
   * A card the bank accepts the moment the hold is made, as if the guest had already entered one.
   * Off everywhere a test plays the guest itself (`engine.guest`); the demo club's walk-through
   * turns it on, because nothing outside this process can reach `engine.guest` and a demo would
   * otherwise stop at the form for ever. It changes only who presses the card, never what a hold,
   * a capture or a release then does.
   */
  readonly guestCardAccepted: boolean
}

export const CAUTIOUS_SWITCHES: SimPaySwitches = Object.freeze({
  holdDays: 7,
  partialCapture: true,
  wallets: [],
  refundNotices: false,
  lineRefund: true,
  minimumMinor: Object.freeze({ EUR: 50 }),
  guestCardAccepted: false,
})

/** The writes a fault can hit. */
export type SimPayStep = 'createHold' | 'capture' | 'release'

/** What a scripted fault does to the next call of its step. */
export type SimPayFault =
  | { readonly kind: 'land_then_timeout' }
  | { readonly kind: 'timeout_before' }
  | { readonly kind: 'refuse'; readonly code?: PaymentRefusalCode }
  | { readonly kind: 'server_error' }

interface SimAccount {
  readonly ref: ProviderRef
  canTakePayments: boolean
  /** The account's name as the provider shows it; null until the owner gave one. */
  displayName: string | null
  missing: string[]
  readonly domains: Set<string>
  /**
   * Money Restro moved on the account, in minor units: the sum of its captures. A refund or a
   * dispute, which happen outside Restro, is not in it.
   */
  movedMinor: number
}

interface SimPayment {
  readonly ref: ProviderRef
  readonly account: string
  readonly paymentId: PaymentId
  /** The group payment's hold it was made for (#543); null on any other payment. */
  readonly holdId: PaymentHoldId | null
  readonly currency: Currency
  readonly amountMinor: number
  status: ProviderPayment['status']
  needsGuestAction: boolean
  /** The bank asks the guest for a step when the guest pays. */
  readonly needsStep: boolean
  heldMinor: number
  capturedMinor: number
  /** What the venue refunded in its dashboard, in total. */
  refundedMinor: number
  /** Each refund the venue made, oldest first. */
  readonly refunds: {
    readonly ref: string
    readonly amountMinor: number
    failed: boolean
    /** The provider holds it: asked for, not made yet. */
    pending: boolean
    /** Our refund row, stamped by `refundLine`; none on a dashboard refund. */
    readonly restroRefundId?: RefundLineRequest['refundId']
  }[]
  /** The latest dispute's ref, once the guest's bank opened one. */
  disputeRef: string | null
  /** The hold ran out uncaptured (`captureBefore` passed). */
  expired: boolean
  captureBefore: Date | null
  threeDs: ThreeDsResult | null
  authorisationCode: string | null
  /** The card the guest named at the form (`guest.pay`'s `card`); null until he has paid. */
  card: string | null
  /** The card's key at the provider: set once the card is held, never before (#747). */
  cardKey: string | null
  /**
   * The address the create call asked a receipt to be sent to, or null where it asked for none
   * (#883, D189 point 2). The simulator sends no email of any kind: it records the address so a
   * test can see what the platform passed, and what it did not pass on every other payment.
   */
  readonly receiptEmail: string | null
}

interface Stored {
  readonly step: string
  readonly request: string
  readonly answer: PaymentWriteOutcome<unknown>
}

/**
 * The account-level steps an account that cannot take payments still answers. Releasing a hold is
 * the cautious step, so the guest's money is not left held until the hold runs out; capture stays
 * refused. A choice of the simulator: it claims nothing about what a real provider does.
 * (`startConnection` never reaches the account check: it names no account to `#write`.)
 */
const RESTRICTED_ALLOWS: ReadonlySet<string> = new Set(['prepareDomain', 'release'])

/** What a payment read answers about an account Restro has no access to (`revokeAccess`). */
const NO_ACCESS = {
  complete: false,
  reason: 'no access to this account',
  refusal: { code: 'access_lost', scope: 'account', detail: null },
} as const

/** The simulator's own names of the two access reads, and Restro's account at it (#1290). */
const PLATFORM_CALL = 'read the platform'
const ACCOUNT_CALL = 'read as the account'
const PLATFORM_ACCOUNT = 'simplatform_restro'

/** Why the simulator refuses an access read, or `unknown` when it does not answer one (#1290). */
export type SimAccessAnswer = AccessRefusalReason | 'unknown'

/** The simulator's own code for each refusal: what a provider's package would map from its own. */
const ACCESS_CODES: Record<AccessRefusalReason, string> = {
  access: 'no_access',
  permission: 'missing_permission',
  restricted: 'charges_disabled',
}

export class SimPayEngine {
  readonly switches: SimPaySwitches
  readonly #clock: Clock
  readonly #accounts = new Map<string, SimAccount>()
  readonly #payments = new Map<string, SimPayment>()
  readonly #stored = new Map<string, Stored>()
  readonly #faults = new Map<SimPayStep, SimPayFault>()
  /** A refund or a dispute's ref to its payment's (and a dispute's state). */
  readonly #refunds = new Map<string, { readonly payment: string }>()
  readonly #disputes = new Map<
    string,
    { readonly payment: string; state: PaymentDisputeState; readonly dueAt: Date }
  >()
  /** The notices the provider sent and nobody took yet. */
  #outbox: SimPayEvent[] = []
  #failReads = false
  /** Accounts that refuse Restro without having told it (`refuseAccess`). */
  readonly #refusing = new Map<string, { why: SimAccessAnswer; unread: boolean }>()
  /** Accounts closed for good (`closeAccount`). */
  readonly #closed = new Set<string>()
  #platform: { ref: string; refuses: SimAccessAnswer | null } = {
    ref: PLATFORM_ACCOUNT,
    refuses: null,
  }
  /** What the refund key's reading answers where it is refused or not answered (`refuseRefundKey`). */
  #refundKeyRefuses: SimAccessAnswer | null = null
  /** Refunds asked for from now on are held (`holdRefunds`). */
  #holdsRefunds = false
  #requests = 0
  #nextHoldNeedsStep = false
  #nextCardDeclined = false
  #counter = 0
  /** Put inside every ref this engine makes, so a restarted engine never reuses a stored one. */
  readonly #run: string

  constructor(options: {
    readonly clock: Clock
    readonly switches?: Partial<SimPaySwitches>
    /**
     * Letters and digits put in every ref (`simpay_<run>_1`). An engine that outlives one database
     * (the e2e harness, a demo) passes a fresh one per start; tests leave it out (`simpay_1`).
     */
    readonly run?: string
  }) {
    this.#clock = options.clock
    this.switches = Object.freeze({ ...CAUTIOUS_SWITCHES, ...options.switches })
    if (options.run !== undefined && !/^[A-Za-z0-9]{1,32}$/.test(options.run)) {
      throw new Error('a run is 1 to 32 letters or digits')
    }
    this.#run = options.run === undefined ? '' : `${options.run}_`
  }

  // -------------------------------------------------------------------------------------------
  // Set-up and inspection (tests, the harness)

  /** A venue account that has finished connecting and can take payments. */
  addAccount(): ProviderRef {
    const account = this.#newAccount()
    account.canTakePayments = true
    account.missing = []
    return account.ref
  }

  /**
   * An account that has finished connecting under a reference the caller names, rather than one
   * this engine mints: the demo club's account (`apps/web/scripts/seed-demo.ts`). The engine keeps
   * its accounts in memory, so a worker restarted under a database that already records an account
   * would otherwise refuse every call about it (`access_lost`) and the demo's paying would read as
   * paused. Naming the same reference at every start keeps the two in step. Only a development
   * environment reaches this: the simulator is refused in production.
   */
  addNamedAccount(ref: string, displayName: string | null = null): ProviderRef {
    const existing = this.#accounts.get(ref)
    const account: SimAccount = existing ?? {
      ref: providerRef(ref),
      canTakePayments: true,
      displayName,
      missing: [],
      domains: new Set(),
      movedMinor: 0,
    }
    account.canTakePayments = true
    account.displayName = displayName
    account.missing = []
    this.#accounts.set(ref, account)
    return account.ref
  }

  /** The owner finishes the hosted form: the account can take payments. */
  finishConnecting(accountRef: ProviderRef, displayName: string | null = null): void {
    const account = this.#account(accountRef)
    if (account === undefined) throw new Error(`no account ${accountRef.provider}`)
    account.canTakePayments = true
    account.displayName = displayName
    account.missing = []
  }

  /** The provider restricts the account (it needs more from the owner): it takes no payments. */
  restrictAccount(accountRef: ProviderRef, missing: readonly string[]): void {
    const account = this.#account(accountRef)
    if (account === undefined) throw new Error(`no account ${accountRef.provider}`)
    account.canTakePayments = false
    account.missing = [...missing]
  }

  /** The provider tells Restro the account changed (the owner went on with the hosted form). */
  announceAccountUpdated(accountRef: ProviderRef): SimPayEvent {
    return this.#send('account.updated', accountRef.provider, accountRef.provider, true)
  }

  /**
   * The owner takes Restro's access away on the provider's side: the provider tells Restro, and
   * every later call about the account is refused `access_lost` (account scope).
   */
  revokeAccess(accountRef: ProviderRef): SimPayEvent {
    this.#accounts.delete(accountRef.provider)
    return this.#send('account.access_revoked', accountRef.provider, accountRef.provider, true)
  }

  /**
   * The account refuses Restro and nobody told it (#1290): every payment step is refused
   * `access_lost`, and the acting read answers `why`. The account's own reading goes on as before,
   * or, with `unread`, is refused as one the provider does not find (a removed account's).
   */
  refuseAccess(
    accountRef: ProviderRef,
    why: SimAccessAnswer = 'access',
    options: { readonly unread?: boolean } = {},
  ): void {
    this.#refusing.set(accountRef.provider, { why, unread: options.unread === true })
  }

  /** The account answers Restro again. */
  allowAccess(accountRef: ProviderRef): void {
    this.#refusing.delete(accountRef.provider)
  }

  /**
   * The account is closed for good: its reading says so, and every step and the acting read are
   * refused. The provider also sends the message that the access is gone, which may come late.
   */
  closeAccount(accountRef: ProviderRef): SimPayEvent {
    this.#closed.add(accountRef.provider)
    this.refuseAccess(accountRef)
    return this.#send('account.access_revoked', accountRef.provider, accountRef.provider, true)
  }

  /** Restro's own key is refused, or its read is not answered; null: it answers again. */
  refusePlatform(why: SimAccessAnswer | null): void {
    this.#platform.refuses = why
  }

  /**
   * The key Restro refunds with is refused, or its read is not answered; null: it answers again.
   * Refused, no refund is made either. The key payments are taken with is another one.
   */
  refuseRefundKey(why: SimAccessAnswer | null): void {
    this.#refundKeyRefuses = why
  }

  /**
   * The accounts hold too little for a refund: each one asked for from now on, by Restro or in the
   * dashboard, is held (`pending`) until `venue.heldRefundIsMade` or `venue.refundFails`.
   */
  holdRefunds(held: boolean): void {
    this.#holdsRefunds = held
  }

  /** The key belongs to another of Restro's accounts from now on. */
  changePlatform(ref: string = `${PLATFORM_ACCOUNT}_other`): void {
    this.#platform.ref = ref
  }

  /** The hosts registered for wallets on the account (`prepareDomain`), oldest first. */
  domainsOf(accountRef: ProviderRef): string[] {
    return [...(this.#account(accountRef)?.domains ?? [])]
  }

  /** Money moved on the account so far, in minor units. */
  movedMinor(accountRef: ProviderRef): number {
    return this.#account(accountRef)?.movedMinor ?? 0
  }

  /**
   * The address this payment's create call carried, or null where it carried none (#883). The
   * simulator never emails anything: this is how a test reads back what the platform passed.
   */
  receiptEmailOf(paymentRef: ProviderRef): string | null {
    return this.#payments.get(paymentRef.provider)?.receiptEmail ?? null
  }

  /** Every payment carrying `paymentId` on the account (the property test counts them). */
  paymentsOf(accountRef: ProviderRef, paymentId: PaymentId): ProviderPayment[] {
    return [...this.#payments.values()]
      .filter((p) => p.account === accountRef.provider && p.paymentId === paymentId)
      .map((p) => this.#view(p))
  }

  // -------------------------------------------------------------------------------------------
  // Faults

  /** The next call of `step` meets `fault`. */
  fault(step: SimPayStep, fault: SimPayFault): void {
    this.#faults.set(step, fault)
  }

  /** Every read from now on fails part-way, until `clearFaults`. */
  failReads(): void {
    this.#failReads = true
  }

  /** The next hold's bank asks the guest for a step (3-D Secure). */
  nextHoldNeedsStep(): void {
    this.#nextHoldNeedsStep = true
  }

  /**
   * The next card the guest presents at the form is declined by the bank (#597): `guest.pay`, or the
   * card `guestCardAccepted` presents as the hold is made. Once, like a scripted fault.
   */
  declineNextCard(): void {
    this.#nextCardDeclined = true
  }

  clearFaults(): void {
    this.#faults.clear()
    this.#failReads = false
    this.#nextHoldNeedsStep = false
    this.#nextCardDeclined = false
  }

  /** The notices sent since the last call, oldest first; the outbox is emptied. */
  takeNotices(): SimPayEvent[] {
    const notices = this.#outbox
    this.#outbox = []
    return notices
  }

  // -------------------------------------------------------------------------------------------
  // The venue and the guest's bank, outside Restro (tests and the harness only, #108). Restro
  // never refunds (D125 3.5): these stand for what the venue does in its own dashboard and what
  // the guest's bank does, and each sends the provider's notice about it.

  readonly venue = {
    /** The venue refunds part or all of a captured payment in its dashboard. */
    refundsInDashboard: (
      accountRef: ProviderRef,
      paymentRef: ProviderRef,
      amountMinor: number,
    ): SimPayEvent => {
      const payment = this.#capturedPayment(accountRef, paymentRef)
      const left = subtractMinor(payment.capturedMinor, payment.refundedMinor)
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > left) {
        throw new Error(`a refund of ${amountMinor} where ${left} is left to refund`)
      }
      payment.refundedMinor = addMinor(payment.refundedMinor, amountMinor)
      const ref = `simrefund_${this.#tag()}`
      this.#refunds.set(ref, { payment: payment.ref.provider })
      payment.refunds.push({ ref, amountMinor, failed: false, pending: this.#holdsRefunds })
      return this.#send('refund.made', payment.account, ref, this.switches.refundNotices)
    },
    /** The newest held refund of that amount is made, and the provider sends its notice about it. */
    heldRefundIsMade: (
      accountRef: ProviderRef,
      paymentRef: ProviderRef,
      amountMinor: number,
    ): SimPayEvent => {
      const payment = this.#capturedPayment(accountRef, paymentRef)
      const refund = payment.refunds.findLast(
        (held) => held.pending && held.amountMinor === amountMinor,
      )
      if (refund === undefined) throw new Error(`the payment has no held refund of ${amountMinor}`)
      refund.pending = false
      return this.#send('refund.made', payment.account, refund.ref, this.switches.refundNotices)
    },
    /**
     * A refund the venue made does not go through at the provider (#222): the newest refund of that
     * amount reads failed, the refund total falls back by it, and the provider sends its notice
     * about that refund. A choice of the simulator: whether a real provider lowers the total on a
     * failed refund is for its documentation; Restro goes by the list (#261).
     */
    refundFails: (
      accountRef: ProviderRef,
      paymentRef: ProviderRef,
      amountMinor: number,
    ): SimPayEvent => {
      const payment = this.#capturedPayment(accountRef, paymentRef)
      const refund = payment.refunds.findLast(
        (made) => !made.failed && made.amountMinor === amountMinor,
      )
      if (refund === undefined) {
        throw new Error(`a refund of ${amountMinor} failed where the payment has none of it`)
      }
      refund.failed = true
      refund.pending = false
      payment.refundedMinor = subtractMinor(payment.refundedMinor, amountMinor)
      return this.#send('refund.failed', payment.account, refund.ref, this.switches.refundNotices)
    },
  }

  readonly bank = {
    /** The guest's bank disputes a captured payment. */
    opensDispute: (accountRef: ProviderRef, paymentRef: ProviderRef): SimPayEvent => {
      const payment = this.#capturedPayment(accountRef, paymentRef)
      const ref = `simdispute_${this.#tag()}`
      this.#disputes.set(ref, {
        payment: payment.ref.provider,
        state: 'open',
        dueAt: new Date(this.#clock.now().getTime() + DISPUTE_DAYS * DAY_MS),
      })
      payment.disputeRef = ref
      return this.#send('dispute.opened', payment.account, ref, true)
    },
    /** The dispute closes: won, the venue keeps the money; lost, the money goes back. */
    closesDispute: (
      accountRef: ProviderRef,
      disputeRef: ProviderRef,
      outcome: 'won' | 'lost',
    ): SimPayEvent => {
      const dispute = this.#disputes.get(disputeRef.provider)
      const payment = dispute === undefined ? undefined : this.#payments.get(dispute.payment)
      if (dispute === undefined || payment?.account !== accountRef.provider) {
        throw new Error(`no dispute ${disputeRef.provider} on this account`)
      }
      if (dispute.state !== 'open') throw new Error(`the dispute is ${dispute.state} already`)
      dispute.state = outcome
      return this.#send('dispute.closed', payment.account, disputeRef.provider, true)
    },
  }

  // -------------------------------------------------------------------------------------------
  // The guest at the card form

  readonly guest = {
    /**
     * A card the bank accepts: held, unless the bank asks for a step first. `card` names the card
     * (#747): payments made with the same name share one `cardKey`, as two taps with one real card
     * share a fingerprint. Left out, each payment is a card of its own.
     */
    pay: (paymentRef: ProviderRef, card?: string): void => {
      const payment = this.#guestPayment(paymentRef)
      if (this.#takeNextCardDeclined()) {
        this.#decline(payment)
        return
      }
      payment.card = card ?? null
      if (payment.needsStep) {
        payment.needsGuestAction = true
        return
      }
      this.#hold(payment, 'authenticated')
    },
    /** The guest finishes the bank's step. */
    completeStep: (paymentRef: ProviderRef): void => {
      const payment = this.#guestPayment(paymentRef)
      if (!payment.needsGuestAction) throw new Error('the bank asked for no step')
      this.#hold(payment, 'authenticated')
    },
    /** A card the bank declines: the form stays open for another card. */
    decline: (paymentRef: ProviderRef): void => {
      this.#decline(this.#guestPayment(paymentRef))
    },
  }

  // -------------------------------------------------------------------------------------------
  // The provider's steps

  startConnection(request: StartConnectionRequest): PaymentWriteOutcome<StartConnectionResult> {
    return this.#write(null, 'startConnection', request, () => {
      const account =
        request.accountRef === null ? this.#newAccount() : this.#account(request.accountRef)
      if (account === undefined) return refused('not_found', 'account')
      return done({
        accountRef: account.ref,
        redirectUrl: `https://connect.sim-pay.test/onboard/${account.ref.provider}`,
      })
    })
  }

  readConnection(accountRef: ProviderRef): PaymentReading<ConnectionStatus> {
    if (this.#failReads) return { complete: false, reason: 'the account read failed part-way' }
    if (this.#refusing.get(accountRef.provider)?.unread === true) {
      return {
        complete: false,
        reason: 'no such account',
        refusal: {
          code: 'not_found',
          scope: 'payment',
          detail: null,
          trace: { type: null, status: 404, code: 'not_found', requestId: this.#requestId() },
        },
      }
    }
    if (this.#closed.has(accountRef.provider)) {
      return complete({ canTakePayments: false, displayName: null, missing: [], closed: true })
    }
    const account = this.#account(accountRef)
    if (account === undefined) {
      return complete({ canTakePayments: false, displayName: null, missing: ['account'] })
    }
    return complete({
      canTakePayments: account.canTakePayments,
      displayName: account.displayName,
      missing: [...account.missing],
    })
  }

  readPlatform(): PlatformAccess {
    const { ref, refuses } = this.#platform
    return refuses === null
      ? { ...this.#goodAccess(PLATFORM_CALL), platformRef: providerRef(ref) }
      : this.#badAccess(PLATFORM_CALL, refuses)
  }

  readRefundAccess(): PlatformAccess {
    if (!this.switches.lineRefund) return this.#badAccess(PLATFORM_CALL, 'unknown')
    return this.#refundKeyRefuses === null
      ? { ...this.#goodAccess(PLATFORM_CALL), platformRef: providerRef(this.#platform.ref) }
      : this.#badAccess(PLATFORM_CALL, this.#refundKeyRefuses)
  }

  readAccess(accountRef: ProviderRef): AccountAccess {
    const refusing = this.#refusing.get(accountRef.provider)
    if (refusing !== undefined) return this.#badAccess(ACCOUNT_CALL, refusing.why)
    if (this.#account(accountRef) === undefined) return this.#badAccess(ACCOUNT_CALL, 'access')
    return this.#goodAccess(ACCOUNT_CALL)
  }

  prepareDomain(request: PrepareDomainRequest): PaymentWriteOutcome<EmptyResult> {
    return this.#accountWrite(request.accountRef, 'prepareDomain', request, (account) => {
      if (this.switches.wallets.length === 0) return refused('not_supported', 'account')
      account.domains.add(request.host)
      return done({})
    })
  }

  createHold(request: CreateHoldRequest): PaymentWriteOutcome<CreateHoldResult> {
    return this.#accountWrite(request.accountRef, 'createHold', request, (account) => {
      if (request.amountMinor < this.switches.minimumMinor[request.currency]) {
        return refused('amount_too_small', 'payment')
      }
      const ref = providerRef(`simpay_${this.#tag()}`)
      this.#payments.set(ref.provider, {
        ref,
        account: account.ref.provider,
        paymentId: request.paymentId,
        holdId: request.holdId ?? null,
        currency: request.currency,
        amountMinor: request.amountMinor,
        status: 'awaiting_guest',
        needsGuestAction: false,
        needsStep: this.#takeNextHoldNeedsStep(),
        heldMinor: 0,
        capturedMinor: 0,
        refundedMinor: 0,
        refunds: [],
        disputeRef: null,
        expired: false,
        captureBefore: null,
        threeDs: null,
        authorisationCode: null,
        card: null,
        cardKey: null,
        receiptEmail: request.receiptEmail ?? null,
      })
      // `guestCardAccepted`: nobody outside this process can play the guest at the form, so the
      // bank accepts a card at once. The payment goes on through the same `held` state as always.
      // A card declined by a scripted fault (`declineNextCard`) is declined here instead.
      if (this.switches.guestCardAccepted) {
        const made = this.#payments.get(ref.provider)
        if (made !== undefined && this.#takeNextCardDeclined()) this.#decline(made)
        else if (made !== undefined && !made.needsStep) this.#hold(made, 'authenticated')
      }
      return done({ paymentRef: ref, form: formValues(account.ref, ref) })
    })
  }

  /**
   * The read-back by our payment id, or, with `holdId`, the one payment made for that hold of a
   * group payment (#543). Without a hold, a payment id that any hold's payment carries concludes
   * nothing: a group payment has one payment per hold, each read back by its own hold, so none of
   * them is the payment's alone (and a create without a hold must never be retried over them).
   */
  findByPaymentId(
    accountRef: ProviderRef,
    paymentId: PaymentId,
    holdId?: PaymentHoldId,
  ): PaymentReading<ProviderPayment | null> {
    if (this.#failReads) return { complete: false, reason: 'the search failed part-way' }
    if (!this.#reaches(accountRef)) return NO_ACCESS
    const carrying = [...this.#payments.values()].filter(
      (p) => p.account === accountRef.provider && p.paymentId === paymentId,
    )
    if (holdId === undefined && carrying.some((p) => p.holdId !== null)) {
      return { complete: false, reason: "a group payment's payments are read back by their holds" }
    }
    const found = holdId === undefined ? carrying : carrying.filter((p) => p.holdId === holdId)
    if (found.length > 1) {
      return {
        complete: false,
        reason:
          holdId === undefined
            ? 'more than one payment carries this payment id'
            : 'more than one payment carries this hold id',
      }
    }
    const [payment] = found
    return complete(payment === undefined ? null : this.#view(payment))
  }

  readPayment(accountRef: ProviderRef, paymentRef: ProviderRef): PaymentReading<ProviderPayment> {
    if (this.#failReads) return { complete: false, reason: 'the payment read failed part-way' }
    if (!this.#reaches(accountRef)) return NO_ACCESS
    const payment = this.#payments.get(paymentRef.provider)
    if (payment === undefined || payment.account !== accountRef.provider) {
      return { complete: false, reason: 'no such payment on this account' }
    }
    return complete(this.#view(payment))
  }

  /**
   * The payment a notice is about, as it stands now: the notice's object (a payment, a refund or a
   * dispute) leads to its payment. Null for an object of another account or one it never made.
   */
  readNoticeSubject(
    accountRef: ProviderRef,
    notice: ProviderNotice,
  ): Reading<ProviderPayment | null> {
    if (this.#failReads) return { complete: false, reason: 'the notice read failed part-way' }
    if (notice.objectRef === null) return complete(null)
    const ref = notice.objectRef.provider
    const paymentRef = this.#refunds.get(ref)?.payment ?? this.#disputes.get(ref)?.payment ?? ref
    const payment = this.#payments.get(paymentRef)
    if (payment === undefined || payment.account !== accountRef.provider) return complete(null)
    return complete(this.#view(payment))
  }

  /** A payment's refunds as they stand now, oldest first. A read only: nothing moves. */
  readRefunds(
    accountRef: ProviderRef,
    paymentRef: ProviderRef,
  ): Reading<readonly ProviderRefund[]> {
    if (this.#failReads) return { complete: false, reason: 'the refunds read failed part-way' }
    const payment = this.#payments.get(paymentRef.provider)
    if (payment === undefined || payment.account !== accountRef.provider) {
      return { complete: false, reason: 'no such payment on this account' }
    }
    return {
      complete: true,
      value: payment.refunds.map((refund) => ({
        ref: providerRef(refund.ref),
        amountMinor: refund.amountMinor,
        failed: refund.failed,
        pending: refund.pending,
        ...(refund.restroRefundId === undefined ? {} : { restroRefundId: refund.restroRefundId }),
      })),
    }
  }

  capture(request: CaptureRequest): PaymentWriteOutcome<ProviderPayment> {
    return this.#accountWrite(request.accountRef, 'capture', request, (account) => {
      const payment = this.#paymentOf(account, request.paymentRef)
      if (payment === undefined) return refused('not_found', 'payment')
      if (payment.status === 'captured') return refused('already_captured', 'payment')
      if (payment.status !== 'held') {
        return refused(payment.expired ? 'hold_expired' : 'not_held', 'payment')
      }
      if (request.amountMinor > payment.heldMinor) return refused('amount_above_hold', 'payment')
      if (request.amountMinor < payment.heldMinor && !this.switches.partialCapture) {
        return refused('partial_not_supported', 'payment')
      }
      payment.status = 'captured'
      payment.capturedMinor = request.amountMinor
      payment.heldMinor = 0
      account.movedMinor = addMinor(account.movedMinor, request.amountMinor)
      return done(this.#view(payment))
    })
  }

  release(request: ReleaseRequest): PaymentWriteOutcome<ProviderPayment> {
    return this.#accountWrite(request.accountRef, 'release', request, (account) => {
      const payment = this.#paymentOf(account, request.paymentRef)
      if (payment === undefined) return refused('not_found', 'payment')
      if (payment.status === 'captured') return refused('already_captured', 'payment')
      payment.status = 'released'
      payment.needsGuestAction = false
      payment.heldMinor = 0
      return done(this.#view(payment))
    })
  }

  /**
   * Refund part of a captured payment of ours, once by key (the 11-18 refund decision, 148): never
   * above what is left of it, never a payment another id names, never one not captured.
   */
  giveBackLine(request: RefundLineRequest): PaymentWriteOutcome<ProviderRefund> {
    // Refused before anything is kept for the key: the same refund may be asked for again.
    if (this.#refundKeyRefuses === 'access') return refused('access_lost', 'account')
    return this.#accountWrite(request.accountRef, 'refundLine', request, (account) => {
      const payment = this.#paymentOf(account, request.paymentRef)
      if (payment === undefined) return refused('not_found', 'payment')
      if (payment.paymentId !== request.paymentId || payment.status !== 'captured') {
        return refused('not_eligible', 'payment')
      }
      const left = subtractMinor(payment.capturedMinor, payment.refundedMinor)
      if (request.amountMinor > left) return refused('amount_above_remaining', 'payment')
      const ref = `simrefund_${this.#tag()}`
      this.#refunds.set(ref, { payment: payment.ref.provider })
      payment.refunds.push({
        ref,
        amountMinor: request.amountMinor,
        failed: false,
        pending: this.#holdsRefunds,
        restroRefundId: request.refundId,
      })
      payment.refundedMinor = addMinor(payment.refundedMinor, request.amountMinor)
      this.#send('refund.made', payment.account, ref, this.switches.refundNotices)
      return done({
        ref: providerRef(ref),
        amountMinor: request.amountMinor,
        failed: false,
        pending: this.#holdsRefunds,
        restroRefundId: request.refundId,
      })
    })
  }

  // -------------------------------------------------------------------------------------------
  // Inside

  /**
   * One write: the idempotency store first, then the scripted fault, then the step. Every
   * answer that started executing (done, refused, a server error) is stored for its key.
   */
  #write<R>(
    accountRef: ProviderRef | null,
    step: string,
    request: { readonly idempotencyKey: string },
    run: (account: SimAccount | null) => PaymentWriteOutcome<R>,
  ): PaymentWriteOutcome<R> {
    const account = accountRef === null ? null : this.#account(accountRef)
    if (account === undefined || (account !== null && !this.#reaches(account.ref))) {
      return refused('access_lost', 'account')
    }
    const storeKey = `${accountRef?.provider ?? '-'}|${request.idempotencyKey}`
    const { idempotencyKey: _key, ...rest } = request
    const digest = `${step}:${JSON.stringify(rest)}`
    const stored = this.#stored.get(storeKey)
    if (stored !== undefined) {
      if (stored.request !== digest) return refused('key_reused', 'payment')
      return stored.answer as PaymentWriteOutcome<R>
    }
    const fault = this.#takeFault(step)
    if (fault?.kind === 'timeout_before') return timedOut()
    let answer: PaymentWriteOutcome<R>
    if (fault?.kind === 'server_error') {
      answer = {
        kind: 'unknown',
        reason: 'the provider answered a server error, stored for this key',
      }
    } else if (fault?.kind === 'refuse') {
      answer = refused(
        fault.code ?? defaultRefusal(step),
        scopeOf(fault.code ?? defaultRefusal(step)),
      )
    } else if (account !== null && !account.canTakePayments && !RESTRICTED_ALLOWS.has(step)) {
      answer = refused('account_restricted', 'account')
    } else {
      answer = run(account)
    }
    this.#stored.set(storeKey, { step, request: digest, answer })
    return fault?.kind === 'land_then_timeout' ? timedOut() : answer
  }

  /** A write about one account: the account is known (`#write` refused an unknown one). */
  #accountWrite<R>(
    accountRef: ProviderRef,
    step: SimPayStep | 'prepareDomain' | 'refundLine',
    request: { readonly idempotencyKey: string },
    run: (account: SimAccount) => PaymentWriteOutcome<R>,
  ): PaymentWriteOutcome<R> {
    return this.#write(accountRef, step, request, (account) =>
      account === null ? refused('access_lost', 'account') : run(account),
    )
  }

  #takeFault(step: string): SimPayFault | undefined {
    if (step !== 'createHold' && step !== 'capture' && step !== 'release') return undefined
    const fault = this.#faults.get(step)
    this.#faults.delete(step)
    return fault
  }

  #takeNextHoldNeedsStep(): boolean {
    const needs = this.#nextHoldNeedsStep
    this.#nextHoldNeedsStep = false
    return needs
  }

  #takeNextCardDeclined(): boolean {
    const declined = this.#nextCardDeclined
    this.#nextCardDeclined = false
    return declined
  }

  #newAccount(): SimAccount {
    const account: SimAccount = {
      ref: providerRef(`simacct_${this.#tag()}`),
      canTakePayments: false,
      displayName: null,
      missing: ['business details', 'bank account'],
      domains: new Set(),
      movedMinor: 0,
    }
    this.#accounts.set(account.ref.provider, account)
    return account
  }

  #account(ref: ProviderRef): SimAccount | undefined {
    return this.#accounts.get(ref.provider)
  }

  /** Whether Restro may act for the account now: it is there, and does not refuse. */
  #reaches(ref: ProviderRef): boolean {
    return this.#accounts.has(ref.provider) && !this.#refusing.has(ref.provider)
  }

  #requestId(): string {
    this.#requests += 1
    return `req_sim${this.#requests}`
  }

  #goodAccess(call: string) {
    return { answer: 'good', call, status: 200, requestId: this.#requestId() } as const
  }

  #badAccess(call: string, why: SimAccessAnswer) {
    if (why === 'unknown') {
      return { answer: 'unknown', call, status: null, code: null, requestId: null } as const
    }
    return {
      answer: 'refused',
      why,
      call,
      status: 403,
      code: ACCESS_CODES[why],
      requestId: this.#requestId(),
    } as const
  }

  #paymentOf(account: SimAccount, ref: ProviderRef): SimPayment | undefined {
    const payment = this.#payments.get(ref.provider)
    if (payment?.account !== account.ref.provider) return undefined
    this.#expire(payment)
    return payment
  }

  #capturedPayment(accountRef: ProviderRef, ref: ProviderRef): SimPayment {
    const payment = this.#payments.get(ref.provider)
    if (payment === undefined || payment.account !== accountRef.provider) {
      throw new Error(`no payment ${ref.provider} on this account`)
    }
    if (payment.status !== 'captured') throw new Error(`the payment is ${payment.status}`)
    return payment
  }

  /** The provider's notice about an object of the account; `sent` puts it in the outbox. */
  #send(type: SimPayEvent['type'], account: string, object: string, sent: boolean): SimPayEvent {
    const event: SimPayEvent = {
      id: `simevt_${this.#tag()}`,
      type,
      account,
      object,
      livemode: false,
    }
    if (sent) this.#outbox.push(event)
    return event
  }

  /**
   * A payment the guest can act on at the form: one waiting for a card, or one whose card the bank
   * declined, which waits for another (#597), as a real provider's form takes another card after a
   * decline.
   */
  #guestPayment(ref: ProviderRef): SimPayment {
    const payment = this.#payments.get(ref.provider)
    if (payment === undefined) throw new Error(`no payment ${ref.provider}`)
    this.#expire(payment)
    if (payment.status !== 'awaiting_guest' && payment.status !== 'failed') {
      throw new Error(`the guest cannot pay a payment that is ${payment.status}`)
    }
    return payment
  }

  /** The bank declines the card: the payment reads `failed` and the provider says so. */
  #decline(payment: SimPayment): void {
    payment.status = 'failed'
    payment.needsGuestAction = false
    payment.threeDs = 'failed'
    this.#send('payment.failed', payment.account, payment.ref.provider, true)
  }

  #hold(payment: SimPayment, threeDs: ThreeDsResult): void {
    payment.status = 'held'
    payment.needsGuestAction = false
    payment.heldMinor = payment.amountMinor
    payment.captureBefore = new Date(this.#clock.now().getTime() + this.switches.holdDays * DAY_MS)
    payment.threeDs = threeDs
    payment.authorisationCode = `SIM${String(this.#next()).padStart(3, '0')}`
    payment.cardKey = `simcard_${payment.card ?? payment.ref.provider}`
    this.#send('payment.held', payment.account, payment.ref.provider, true)
  }

  /** A hold past its `captureBefore` is dropped, as the provider would drop it. */
  #expire(payment: SimPayment): void {
    if (
      payment.status === 'held' &&
      payment.captureBefore !== null &&
      this.#clock.now().getTime() >= payment.captureBefore.getTime()
    ) {
      payment.status = 'released'
      payment.heldMinor = 0
      payment.expired = true
    }
  }

  #view(payment: SimPayment): ProviderPayment {
    this.#expire(payment)
    return {
      ref: payment.ref,
      paymentId: payment.paymentId,
      ...(payment.holdId === null ? {} : { holdId: payment.holdId }),
      status: payment.status,
      needsGuestAction: payment.needsGuestAction,
      currency: payment.currency,
      amountMinor: payment.amountMinor,
      heldMinor: payment.heldMinor,
      capturedMinor: payment.capturedMinor,
      refundedMinor: payment.refundedMinor,
      dispute:
        payment.disputeRef === null
          ? null
          : (this.#disputes.get(payment.disputeRef)?.state ?? null),
      disputeDueAt:
        payment.disputeRef === null
          ? null
          : (this.#disputes.get(payment.disputeRef)?.dueAt.toISOString() ?? null),
      captureBefore: payment.captureBefore?.toISOString() ?? null,
      threeDs: payment.threeDs,
      authorisationCode: payment.authorisationCode,
      cardKey: payment.cardKey,
    }
  }

  #next(): number {
    this.#counter += 1
    return this.#counter
  }

  /** The next ref's tail: the run, then the counter. */
  #tag(): string {
    return `${this.#run}${this.#next()}`
  }
}

function done<R>(result: R): PaymentWriteOutcome<R> {
  return { kind: 'done', result }
}

function refused<R>(
  code: PaymentRefusalCode,
  scope: PaymentRefusal['scope'],
): PaymentWriteOutcome<R> {
  return { kind: 'refused', refusal: { code, scope, detail: null } }
}

function timedOut<R>(): PaymentWriteOutcome<R> {
  return { kind: 'unknown', reason: 'the call timed out' }
}

function complete<T>(value: T): Reading<T> {
  return { complete: true, value }
}

/** A capture refused after the venue's close (D127 3.14); any other step loses its access. */
function defaultRefusal(step: string): PaymentRefusalCode {
  return step === 'capture' ? 'capture_refused' : 'access_lost'
}

function scopeOf(code: PaymentRefusalCode): PaymentRefusal['scope'] {
  return code === 'access_lost' || code === 'account_restricted' ? 'account' : 'payment'
}

/** What the page's card form for the simulator needs (#108 mounts it). */
function formValues(account: ProviderRef, payment: ProviderRef): ProviderFormValues {
  return ProviderFormValuesSchema.parse({ account: account.provider, payment: payment.provider })
}
