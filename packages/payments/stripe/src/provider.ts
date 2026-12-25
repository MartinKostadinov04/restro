// The Stripe payment provider (#107; D126, D127 §Interfaces, design §10): direct charges on the
// venue's own Stripe account (`Stripe-Account`), a manual-capture PaymentIntent per payment (per hold,
// for a group payment: #543), Accounts v2 with Stripe's hosted onboarding for connecting. Only apps/worker builds it (D127 1.2).
//
// Every request is parsed with the seam's schemas first: a malformed request is a bug in the
// platform and throws. Every Stripe answer is parsed with this package's schemas (`api.ts`)
// before it is mapped. A timeout, a 5xx, a 409 or a rate limit is `unknown` (`errors.ts`), and
// stripe-node never retries on its own (`maxNetworkRetries: 0`): the platform decides. Restro
// refunds in one case only, `refundLine` (refund-line.ts, the 11-18 refund decision, 148), with its
// own refund-only key; any other refund or a dispute is only read back.
// No key, client secret or Stripe message reaches a log or an error unredacted (`withoutSecrets`).

import {
  type AccountAccess,
  CaptureRequestSchema,
  type ConnectionStatus,
  CreateHoldRequestSchema,
  type CreateHoldResult,
  type Currency,
  type PaymentCapabilities,
  type PaymentDisputeState,
  type PaymentHoldId,
  PaymentHoldIdSchema,
  type PaymentId,
  PaymentIdSchema,
  type PaymentProvider,
  type PaymentReading,
  type PaymentWriteOutcome,
  type PlatformAccess,
  PrepareDomainRequestSchema,
  type ProviderCallListener,
  type ProviderFormValues,
  ProviderFormValuesSchema,
  type ProviderNotice,
  ProviderNoticeSchema,
  type ProviderPayment,
  type ProviderRef,
  ProviderRefSchema,
  type ProviderRefund,
  providerRef,
  type Reading,
  RefusalRequestIdSchema,
  ReleaseRequestSchema,
  StartConnectionRequestSchema,
  type StartConnectionResult,
} from '@restro/core'
import Stripe from 'stripe'
import type { z } from 'zod'

import {
  AccountIdSchema,
  AccountLinkSchema,
  AccountSchema,
  ChargeSchema,
  DisputeSchema,
  listSchema,
  PaymentIntentSchema,
  PaymentMethodDomainSchema,
  RefundSchema,
  SearchResultSchema,
  type StripeCharge,
  type StripePaymentIntent,
} from './api'
import { checkStripePlatformKey, checkStripeRefundKey, withoutSecrets } from './config'
import {
  accessRefusal,
  accessRefusalReason,
  classify,
  detailOf,
  failedWrite,
  isMissing,
  readRefusal,
  traceOf,
  type WriteStep,
} from './errors'
import {
  connectionStatus,
  disputeDueAt,
  disputeState,
  HOLD_METADATA_KEY,
  type Mapped,
  PAYMENT_METADATA_KEY,
  providerPayment,
  providerRefund,
} from './mapping'
import { refundLine as refundLineStep } from './refund-line'

/** The provider kind (`payments.provider_kind`, `apps/web/src/connectors/stripe/`). */
export const STRIPE_KIND = 'stripe'

/**
 * The API version every request names. stripe-node 23.0.1 pins it; the API reference of v2
 * accounts and account links sends it too (https://docs.stripe.com/api/versioning.md,
 * https://docs.stripe.com/api/v2/core/account-links/create.md).
 */
export const STRIPE_API_VERSION = '2026-09-30.endive'

/**
 * The smallest charge per currency (https://docs.stripe.com/currencies.md#minimum-and-maximum-charge-amounts:
 * EUR 0.50). Stripe accepts a smaller PaymentIntent at creation (the sandbox, 10-26), so the
 * provider refuses it itself.
 */
const MINIMUM_MINOR: { readonly [C in Currency]: number } = { EUR: 50 }

/**
 * What Stripe offers a venue's account (D126; design §10):
 *   - a hold on a card the guest pays online (customer-initiated) lasts 7 days on every brand
 *     (https://docs.stripe.com/payments/place-a-hold-on-a-payment-method.md); each payment's own
 *     `captureBefore` is the exact moment;
 *   - a capture may take less than the hold, and the rest is released (same page);
 *   - Apple Pay and Google Pay are cards in the card form, once the domain is registered;
 *   - a refund in the Dashboard sends an event (#108).
 */
export const STRIPE_CAPABILITIES: PaymentCapabilities = {
  holdDays: 7,
  partialCapture: true,
  wallets: ['apple_pay', 'google_pay'],
  refundNotices: true,
  // True only for a provider built with a refund key (`createStripeProvider`).
  lineRefund: false,
  minimumMinor: (currency) => MINIMUM_MINOR[currency],
}

/**
 * The country of a venue's new account: Restro's pilot venues are Bulgarian clubs. Stripe
 * needs it before it takes a merchant configuration (`identity_country_required`,
 * https://docs.stripe.com/api/v2/core/accounts/create.md; the sandbox, 10-26), and the hosted
 * form then asks for Bulgaria's details.
 */
const ACCOUNT_COUNTRY = 'bg'

/** Payments made in this window are found by listing; older ones by search (see `findByPaymentId`). */
const RECENT_WINDOW_S = 2 * 60 * 60

/** At most this many pages of 100 are listed; past that the read-back is incomplete. */
const RECENT_PAGES = 10

/** At most this many pages of 100 refunds are listed; past that the reading is incomplete. */
const REFUND_PAGES = 10

/** A request with no answer by then is `unknown`. */
const DEFAULT_TIMEOUT_MS = 20_000

export interface StripeProviderOptions {
  /** The deployment's environment (`PAYMENTS_ENV`): checked against the key (`checkStripePlatformKey`). */
  readonly env: string
  /** The platform's key: restricted (`rk_`) in staging and production, #503. Never logged. */
  readonly key: string
  /**
   * The refund-only restricted key (the 11-18 refund decision, 148), used by `refundLine` alone;
   * IP-restricted to the worker's addresses where the host allows it. Without it the provider
   * declares no line refund and refuses the step. Never logged.
   */
  readonly refundKey?: string
  /** The fetch every request goes through (tests: recordings and faults). Default: global fetch. */
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  /** The clock of the read-back's window. Default: the system's. */
  readonly now?: () => Date
}

/**
 * A read that worked, or why not: `missing` when Stripe said there is no such object here, `error`
 * what the call threw, for a step that must tell one failure from another (`refundLine`).
 */
type Got<T> =
  | { ok: true; value: T }
  | { ok: false; missing: boolean; reason: string; error?: unknown }

/** What several reads came to; `error` as in `Got`, of the one that failed. */
type Pieced<T> = Mapped<T> | { ok: false; reason: string; error: unknown }

/** Stripe's id of a request that worked (`lastResponse` of stripe-node), when it has the shape. */
function requestIdOf(answer: unknown): string | null {
  const last = (answer as { lastResponse?: { requestId?: unknown } } | null)?.lastResponse
  const id = RefusalRequestIdSchema.safeParse(last?.requestId)
  return id.success ? id.data : null
}

/** The Stripe provider. Throws `StripeConfigError` when the key does not fit the environment. */
export function createStripeProvider(options: StripeProviderOptions): PaymentProvider {
  const { key } = checkStripePlatformKey(options.env, options.key)
  const fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const now = options.now ?? (() => new Date())
  const stripe = new Stripe(key, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 0,
    telemetry: false,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    httpClient: Stripe.createFetchHttpClient(fetchFn),
  })
  // The refund-only key's own client: the platform's key never refunds, and this one does nothing
  // else (`refundLine` is the only step that uses it).
  const refundClient =
    options.refundKey === undefined
      ? null
      : new Stripe(checkStripeRefundKey(options.env, options.refundKey, key), {
          apiVersion: STRIPE_API_VERSION,
          maxNetworkRetries: 0,
          telemetry: false,
          timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          httpClient: Stripe.createFetchHttpClient(fetchFn),
        })
  const clients: StripeClients = { stripe, refundClient, now }
  const provider = stripeProvider(clients, null)
  const hearing = (heard?: ProviderCallListener) =>
    heard === undefined ? provider : stripeProvider(clients, heard)
  return {
    ...provider,
    createHold: (request, heard) => hearing(heard).createHold(request),
    findByPaymentId: (accountRef, paymentId, holdId, heard) =>
      hearing(heard).findByPaymentId(accountRef, paymentId, holdId),
    readPayment: (accountRef, paymentRef, heard) =>
      hearing(heard).readPayment(accountRef, paymentRef),
    capture: (request, heard) => hearing(heard).capture(request),
    release: (request, heard) => hearing(heard).release(request),
  }
}

interface StripeClients {
  readonly stripe: Stripe
  readonly refundClient: Stripe | null
  readonly now: () => Date
}

/** The provider over its clients; `listener` hears each call of a paying step. */
function stripeProvider(
  clients: StripeClients,
  listener: ProviderCallListener | null,
): PaymentProvider {
  const { stripe, refundClient, now } = clients

  const on = (accountRef: ProviderRef) => ({ stripeAccount: accountRef.provider })
  const keyed = (accountRef: ProviderRef, idempotencyKey: string) => ({
    stripeAccount: accountRef.provider,
    idempotencyKey,
  })

  /**
   * Makes a paying step's call and tells the listener how Stripe answered it. `call` is the general
   * form Stripe's reference gives the endpoint, so no id stands in it.
   */
  async function asked<T>(
    accountRef: ProviderRef,
    call: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (listener === null) return run()
    let answer: T
    try {
      answer = await run()
    } catch (error) {
      if (readRefusal(error)?.scope === 'account') {
        const { code, requestId } = traceOf(error)
        listener({ accountRef, call, outcome: 'refused', code, requestId })
      }
      throw error
    }
    const requestId = requestIdOf(answer)
    listener({ accountRef, call, outcome: 'good', code: null, requestId })
    return answer
  }

  /** Runs a read and parses its answer; a failure is a reason, never a throw. */
  async function get<S extends z.ZodType>(
    schema: S,
    call: () => Promise<unknown>,
  ): Promise<Got<z.output<S>>> {
    let answer: unknown
    try {
      answer = await call()
    } catch (error) {
      return { ok: false, missing: isMissing(error), reason: detailOf(error), error }
    }
    const parsed = schema.safeParse(answer)
    if (!parsed.success) {
      return {
        ok: false,
        missing: false,
        reason: 'Stripe answered an object this package cannot read',
      }
    }
    return { ok: true, value: parsed.data }
  }

  function incomplete(reason: string): { complete: false; reason: string } {
    return { complete: false, reason: withoutSecrets(reason).slice(0, 500) }
  }

  /** An incomplete reading of an account or its payments, with the refusal when Stripe gave one (#1290). */
  function unread(
    what: string,
    read: { readonly reason: string; readonly error?: unknown },
  ): PaymentReading<never> {
    const refusal = read.error === undefined ? null : readRefusal(read.error)
    if (refusal === null) return incomplete(`${what}: ${read.reason}`)
    // An access refusal's message names the key's ending: the reason keeps only the code.
    const why = refusal.scope === 'account' ? 'Stripe refused access' : read.reason
    return { ...incomplete(`${what}: ${why}`), refusal }
  }

  /** `GET /v1/account` (https://docs.stripe.com/api/accounts/retrieve.md) as an access read. */
  const ACCESS_CALL = 'GET /v1/account'
  async function accessRead(
    client: Stripe,
    options: Stripe.RequestOptions,
  ): Promise<
    | { readonly good: true; readonly id: string; readonly requestId: string | null }
    | { readonly good: false; readonly answer: Exclude<AccountAccess, { answer: 'good' }> }
  > {
    let requestId: string | null = null
    const read = await get(AccountIdSchema, async () => {
      const account = await client.accounts.retrieveCurrent({}, options)
      requestId = requestIdOf(account)
      return account
    })
    if (read.ok) return { good: true, id: read.value.id, requestId }
    const none = { status: null, code: null, requestId } as const
    const trace = read.error === undefined ? none : traceOf(read.error)
    const facts = {
      call: ACCESS_CALL,
      status: trace.status,
      code: trace.code,
      requestId: trace.requestId,
    }
    const why = read.error === undefined ? null : accessRefusalReason(read.error)
    return {
      good: false,
      answer: why === null ? { answer: 'unknown', ...facts } : { answer: 'refused', why, ...facts },
    }
  }

  /** The control read's good answer: whose key it is. */
  function goodPlatform(read: { readonly id: string; readonly requestId: string | null }) {
    return {
      answer: 'good' as const,
      platformRef: providerRef(read.id),
      call: ACCESS_CALL,
      status: 200,
      requestId: read.requestId,
    }
  }

  /** A read `refundLine` makes first: without access any of them is refused before the refund is asked for. */
  function unreadForRefund(read: { readonly reason: string; readonly error?: unknown }) {
    const refusal = accessRefusal('refundLine', read.error)
    return refusal === null
      ? incomplete(read.reason)
      : { ...incomplete(read.reason), accessRefusal: refusal }
  }

  /** The latest dispute on a captured payment, as it stands now. */
  async function latestDispute(
    accountRef: ProviderRef,
    intentId: string,
  ): Promise<
    Pieced<{ readonly state: PaymentDisputeState; readonly dueAt: string | null } | null>
  > {
    // GET /v1/disputes?payment_intent=…: newest first (https://docs.stripe.com/api/disputes/list.md).
    const disputes = await get(listSchema(DisputeSchema), () =>
      asked(accountRef, 'GET /v1/disputes', () =>
        stripe.disputes.list({ payment_intent: intentId, limit: 10 }, on(accountRef)),
      ),
    )
    if (!disputes.ok) {
      return {
        ok: false,
        reason: `the disputes were not read: ${disputes.reason}`,
        error: disputes.error,
      }
    }
    const latest = [...disputes.value.data].sort((a, b) => b.created - a.created)[0]
    if (latest === undefined) return { ok: true, value: null }
    const state = disputeState(latest.status)
    if (state === 'unknown') return { ok: false, reason: `unknown dispute status ${latest.status}` }
    return { ok: true, value: state === null ? null : { state, dueAt: disputeDueAt(latest) } }
  }

  /** The payment from an intent: its latest charge read too where it was not expanded. */
  async function paymentOf(
    accountRef: ProviderRef,
    intent: StripePaymentIntent,
  ): Promise<Pieced<ProviderPayment>> {
    let charge: StripeCharge | null = null
    if (typeof intent.latest_charge === 'string') {
      // GET /v1/charges/:id (https://docs.stripe.com/api/charges/retrieve.md)
      const read = await get(ChargeSchema, () =>
        asked(accountRef, 'GET /v1/charges/:id', () =>
          stripe.charges.retrieve(intent.latest_charge as string, {}, on(accountRef)),
        ),
      )
      if (!read.ok) {
        return {
          ok: false,
          reason: `the charge was not read: ${read.reason}`,
          error: read.error,
        }
      }
      charge = read.value
    } else {
      charge = intent.latest_charge ?? null
    }
    let dispute: PaymentDisputeState | null = null
    let dueAt: string | null = null
    if (intent.status === 'succeeded') {
      const latest = await latestDispute(accountRef, intent.id)
      if (!latest.ok) return latest
      dispute = latest.value?.state ?? null
      dueAt = latest.value?.dueAt ?? null
    }
    return providerPayment(intent, charge, dispute, dueAt)
  }

  /** Reads an intent by id with its latest charge. */
  async function readIntent(
    accountRef: ProviderRef,
    intentId: string,
  ): Promise<Got<ProviderPayment>> {
    // GET /v1/payment_intents/:id?expand[]=latest_charge
    // (https://docs.stripe.com/api/payment_intents/retrieve.md, https://docs.stripe.com/api/expanding_objects.md)
    const read = await get(PaymentIntentSchema, () =>
      asked(accountRef, 'GET /v1/payment_intents/:id', () =>
        stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] }, on(accountRef)),
      ),
    )
    if (!read.ok) return read
    const payment = await paymentOf(accountRef, read.value)
    if (payment.ok) return payment
    const error = 'error' in payment ? payment.error : undefined
    return { ok: false, missing: false, reason: payment.reason, error }
  }

  /** A write's answer: the payment it left, mapped (a write that landed but cannot be read is unknown). */
  async function written(
    accountRef: ProviderRef,
    answer: unknown,
  ): Promise<PaymentWriteOutcome<ProviderPayment>> {
    const intent = PaymentIntentSchema.safeParse(answer)
    if (!intent.success) return { kind: 'unknown', reason: 'Stripe answered an unreadable payment' }
    const payment = await paymentOf(accountRef, intent.data)
    if (!payment.ok) {
      return {
        kind: 'unknown',
        reason: withoutSecrets(`done, but ${payment.reason}`).slice(0, 500),
      }
    }
    return { kind: 'done', result: payment.value }
  }

  /** A failed write of a payment step, as an outcome. */
  async function failed(
    step: WriteStep,
    accountRef: ProviderRef,
    error: unknown,
  ): Promise<PaymentWriteOutcome<ProviderPayment>> {
    const classified = classify(step, error)
    if (classified.kind !== 'already_released') return failedWrite(classified)
    // Releasing an intent that is already cancelled reaches the goal: answer it as it is now.
    const read = await readIntent(accountRef, classified.intent.id)
    if (!read.ok) return { kind: 'unknown', reason: `released, but ${read.reason}`.slice(0, 500) }
    return { kind: 'done', result: read.value }
  }

  /**
   * The intents this account has for our payment id (and, with `holdId`, for that hold of a group
   * payment, #543): recent ones listed, older ones searched.
   */
  async function intentsFor(
    accountRef: ProviderRef,
    paymentId: PaymentId,
    holdId: PaymentHoldId | undefined,
  ): Promise<Got<Set<string>>> {
    const found = new Set<string>()
    const ours = (intent: StripePaymentIntent) =>
      intent.metadata?.[PAYMENT_METADATA_KEY] === paymentId &&
      (holdId === undefined || intent.metadata?.[HOLD_METADATA_KEY] === holdId)
    // Search is not for read-after-write: data is searchable "in less than a minute", and "can be
    // up to an hour behind during outages" (https://docs.stripe.com/api/payment_intents/search.md,
    // https://docs.stripe.com/search.md#data-freshness). So a payment made in the last two hours
    // is found by listing (https://docs.stripe.com/api/payment_intents/list.md), an older one by
    // search, and the two together miss none.
    const since = Math.floor(now().getTime() / 1000) - RECENT_WINDOW_S
    let startingAfter: string | undefined
    for (let page = 0; ; page++) {
      if (page === RECENT_PAGES) {
        return { ok: false, missing: false, reason: 'too many recent payments to list' }
      }
      const listed = await get(listSchema(PaymentIntentSchema), () =>
        asked(accountRef, 'GET /v1/payment_intents', () =>
          stripe.paymentIntents.list(
            {
              created: { gte: since },
              limit: 100,
              ...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
            },
            on(accountRef),
          ),
        ),
      )
      if (!listed.ok) return listed
      for (const intent of listed.value.data) {
        if (ours(intent)) found.add(intent.id)
      }
      const last = listed.value.data.at(-1)
      if (!listed.value.has_more || last === undefined) break
      startingAfter = last.id
    }
    // GET /v1/payment_intents/search (https://docs.stripe.com/api/payment_intents/search.md;
    // query language: https://docs.stripe.com/search.md). Our ids are base62, safe in the quotes.
    // A hold is searched by both keys, joined by `AND` (search.md, "Query structure"): a group
    // payment has one intent per hold, so the payment's id alone may match more than ten.
    const byPayment = `metadata['${PAYMENT_METADATA_KEY}']:'${paymentId}'`
    const query =
      holdId === undefined
        ? byPayment
        : `${byPayment} AND metadata['${HOLD_METADATA_KEY}']:'${holdId}'`
    const searched = await get(SearchResultSchema, () =>
      asked(accountRef, 'GET /v1/payment_intents/search', () =>
        stripe.paymentIntents.search({ query, limit: 10 }, on(accountRef)),
      ),
    )
    if (!searched.ok) return searched
    if (searched.value.has_more) {
      return { ok: false, missing: false, reason: 'more than ten payments carry this payment id' }
    }
    for (const intent of searched.value.data) {
      if (ours(intent)) found.add(intent.id)
    }
    return { ok: true, value: found }
  }

  /** The object a notice names, read back on the account, as the id of its PaymentIntent. */
  async function intentOfNotice(
    accountRef: ProviderRef,
    notice: ProviderNotice,
  ): Promise<Got<string | null>> {
    const objectId = notice.objectRef?.provider
    if (objectId === undefined) return { ok: true, value: null }
    // The object of each event type (https://docs.stripe.com/api/events/types.md): a charge for
    // `charge.refunded`, a refund for `charge.refund.updated` and `refund.*`, a dispute for
    // `charge.dispute.*` (the same table as apps/web/src/connectors/stripe/notices.ts), and the
    // PaymentIntent itself for `payment_intent.*` (#110).
    if (notice.type.startsWith('payment_intent.')) return { ok: true, value: objectId }
    let read: Got<{ payment_intent?: string | null | undefined }>
    if (notice.type.startsWith('charge.dispute.')) {
      // GET /v1/disputes/:id (https://docs.stripe.com/api/disputes/retrieve.md)
      read = await get(DisputeSchema, () => stripe.disputes.retrieve(objectId, {}, on(accountRef)))
    } else if (notice.type === 'charge.refund.updated' || notice.type.startsWith('refund.')) {
      // GET /v1/refunds/:id (https://docs.stripe.com/api/refunds/retrieve.md): a read only.
      read = await get(RefundSchema, () => stripe.refunds.retrieve(objectId, {}, on(accountRef)))
    } else if (notice.type.startsWith('charge.')) {
      read = await get(ChargeSchema, () => stripe.charges.retrieve(objectId, {}, on(accountRef)))
    } else {
      return { ok: true, value: null }
    }
    // An object of another account, or none at all, is not found on this one.
    if (!read.ok) return read.missing ? { ok: true, value: null } : read
    return { ok: true, value: read.value.payment_intent ?? null }
  }

  return {
    kind: STRIPE_KIND,
    capabilities: { ...STRIPE_CAPABILITIES, lineRefund: refundClient !== null },

    async startConnection(request): Promise<PaymentWriteOutcome<StartConnectionResult>> {
      const req = StartConnectionRequestSchema.parse(request)
      let accountId = req.accountRef?.provider
      if (accountId === undefined) {
        // POST /v2/core/accounts: a full-Dashboard merchant that pays Stripe's fees and carries
        // its own losses (D126; https://docs.stripe.com/api/v2/core/accounts/create.md,
        // https://docs.stripe.com/connect/accounts-v2.md). The country is the venue's
        // (`ACCOUNT_COUNTRY`): Stripe refuses a merchant configuration without it
        // (`identity_country_required`).
        try {
          const created = AccountSchema.safeParse(
            await stripe.v2.core.accounts.create(
              {
                dashboard: 'full',
                identity: { country: ACCOUNT_COUNTRY },
                configuration: {
                  merchant: { capabilities: { card_payments: { requested: true } } },
                },
                defaults: {
                  responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' },
                },
                metadata: { restro_venue: req.venueId },
              },
              { idempotencyKey: `${req.idempotencyKey}:account` },
            ),
          )
          if (!created.success)
            return { kind: 'unknown', reason: 'Stripe answered an unreadable account' }
          accountId = created.data.id
        } catch (error) {
          return failedWrite(withoutReleased(classify('startConnection', error)))
        }
      }
      // POST /v2/core/account_links: Stripe's hosted onboarding, everything the account will need
      // asked at once (https://docs.stripe.com/api/v2/core/account-links/create.md,
      // https://docs.stripe.com/connect/hosted-onboarding.md).
      try {
        const link = AccountLinkSchema.safeParse(
          await stripe.v2.core.accountLinks.create(
            {
              account: accountId,
              use_case: {
                type: 'account_onboarding',
                account_onboarding: {
                  collection_options: { fields: 'eventually_due' },
                  return_url: req.returnUrl,
                  refresh_url: req.refreshUrl,
                },
              },
            },
            { idempotencyKey: `${req.idempotencyKey}:link` },
          ),
        )
        if (!link.success) return { kind: 'unknown', reason: 'Stripe answered an unreadable link' }
        return {
          kind: 'done',
          result: { redirectUrl: link.data.url, accountRef: providerRef(link.data.account) },
        }
      } catch (error) {
        return failedWrite(withoutReleased(classify('startConnection', error)))
      }
    },

    async readConnection(accountRef): Promise<PaymentReading<ConnectionStatus>> {
      const ref = ProviderRefSchema.parse(accountRef)
      // GET /v2/core/accounts/:id?include=configuration.merchant,requirements
      // (https://docs.stripe.com/api/v2/core/accounts/retrieve.md)
      let requestId: string | null = null
      const read = await get(AccountSchema, async () => {
        const account = await stripe.v2.core.accounts.retrieve(ref.provider, {
          include: ['configuration.merchant', 'requirements'],
        })
        requestId = requestIdOf(account)
        return account
      })
      if (!read.ok) return unread('the account was not read', read)
      const status = connectionStatus(read.value)
      if (!status.ok) return incomplete(status.reason)
      return {
        complete: true,
        value: status.value,
        ...(requestId === null ? {} : { requestId }),
      }
    },

    // Without `Stripe-Account` it is Restro's own account; with that header the call is made as the
    // venue's (https://docs.stripe.com/connect/authentication.md), as every payment step is.
    async readPlatform(): Promise<PlatformAccess> {
      const read = await accessRead(stripe, {})
      return read.good ? goodPlatform(read) : read.answer
    },

    // The refund key's own reading of the same account. No refund key: nothing is asked.
    async readRefundAccess(): Promise<PlatformAccess> {
      if (refundClient === null) {
        return { answer: 'unknown', call: ACCESS_CALL, status: null, code: null, requestId: null }
      }
      const read = await accessRead(refundClient, {})
      return read.good ? goodPlatform(read) : read.answer
    },

    async readAccess(accountRef): Promise<AccountAccess> {
      const read = await accessRead(stripe, on(ProviderRefSchema.parse(accountRef)))
      if (!read.good) return read.answer
      return { answer: 'good', call: ACCESS_CALL, status: 200, requestId: read.requestId }
    },

    async prepareDomain(request) {
      const req = PrepareDomainRequestSchema.parse(request)
      // POST /v1/payment_method_domains on the venue's account: wallets show only on a registered
      // domain (https://docs.stripe.com/api/payment_method_domains/create.md,
      // https://docs.stripe.com/payments/payment-methods/pmd-registration.md?dashboard-or-api=api:
      // with direct charges, on the connected account).
      try {
        const domain = PaymentMethodDomainSchema.safeParse(
          await stripe.paymentMethodDomains.create(
            { domain_name: req.host },
            keyed(req.accountRef, req.idempotencyKey),
          ),
        )
        if (!domain.success)
          return { kind: 'unknown', reason: 'Stripe answered an unreadable domain' }
        return { kind: 'done', result: {} }
      } catch (error) {
        return failedWrite(withoutReleased(classify('prepareDomain', error)))
      }
    },

    async createHold(request): Promise<PaymentWriteOutcome<CreateHoldResult>> {
      const req = CreateHoldRequestSchema.parse(request)
      if (req.amountMinor < STRIPE_CAPABILITIES.minimumMinor(req.currency)) {
        return {
          kind: 'refused',
          refusal: {
            code: 'amount_too_small',
            scope: 'payment',
            detail: `below Stripe's minimum charge for ${req.currency}`,
          },
        }
      }
      // POST /v1/payment_intents on the venue's account (direct charge): a manual-capture card
      // hold, 3-D Secure asked for whenever the card supports it, our id in the metadata for the
      // read-back, and **no customer, ever** (D125 3.7). `receipt_email` is set only where the
      // request carries an address, which refines D125 3.7 for the one kind of payment the platform
      // passes one for (D189 point 2) and leaves it whole for every other: a request without an
      // address sends none, so every other call is byte for byte the call it was. This package is
      // told an address or nothing, and never what it is paying for — the words for the kinds of
      // payment appear nowhere in it, which its own guardrail test keeps true
      // (https://docs.stripe.com/api/payment_intents/create.md,
      // https://docs.stripe.com/payments/place-a-hold-on-a-payment-method.md,
      // https://docs.stripe.com/payments/3d-secure/authentication-flow.md). Since 2026-09-30.endive
      // the card-only list is `allowed_payment_method_types`; `payment_method_types` is refused
      // (https://docs.stripe.com/changelog/endive/2026-09-30/removes-the-payment-method-types-parameter-from-payment-intents-and-setup-intents.md).
      let answer: unknown
      try {
        answer = await asked(req.accountRef, 'POST /v1/payment_intents', () =>
          stripe.paymentIntents.create(
            {
              amount: req.amountMinor,
              currency: req.currency.toLowerCase(),
              capture_method: 'manual',
              allowed_payment_method_types: ['card'],
              payment_method_options: { card: { request_three_d_secure: 'any' } },
              // A group payment's hold (#543) carries its hold's id too, for its own read-back.
              metadata: {
                [PAYMENT_METADATA_KEY]: req.paymentId,
                ...(req.holdId === undefined ? {} : { [HOLD_METADATA_KEY]: req.holdId }),
              },
              description: req.description,
              ...(req.receiptEmail === undefined ? {} : { receipt_email: req.receiptEmail }),
            },
            keyed(req.accountRef, req.idempotencyKey),
          ),
        )
      } catch (error) {
        return failedWrite(withoutReleased(classify('createHold', error)))
      }
      const intent = PaymentIntentSchema.safeParse(answer)
      if (!intent.success || !intent.data.client_secret) {
        return { kind: 'unknown', reason: 'Stripe answered an unreadable payment' }
      }
      // What Stripe.js needs to mount the card form for a direct charge: the client secret and
      // the account it is initialised with (`stripeAccount`)
      // (https://docs.stripe.com/connect/direct-charges.md?platform=web&ui=elements).
      const form: ProviderFormValues = ProviderFormValuesSchema.parse({
        clientSecret: intent.data.client_secret,
        account: req.accountRef.provider,
      })
      return { kind: 'done', result: { paymentRef: providerRef(intent.data.id), form } }
    },

    // With `holdId`, the one intent of that hold of a group payment (#543). Without it, more than
    // one intent, or one made for a hold, concludes nothing: a group payment's intents are each read
    // back by their hold, never by the payment's id alone.
    async findByPaymentId(
      accountRef,
      paymentId,
      holdId,
    ): Promise<PaymentReading<ProviderPayment | null>> {
      const ref = ProviderRefSchema.parse(accountRef)
      const id = PaymentIdSchema.parse(paymentId)
      const hold = holdId === undefined ? undefined : PaymentHoldIdSchema.parse(holdId)
      const intents = await intentsFor(ref, id, hold)
      if (!intents.ok) return unread('the payments were not read', intents)
      const [only, ...more] = [...intents.value]
      if (only === undefined) return { complete: true, value: null }
      if (more.length > 0) {
        return incomplete(
          hold === undefined
            ? 'more than one payment carries this payment id'
            : 'more than one payment carries this hold id',
        )
      }
      const read = await readIntent(ref, only)
      if (!read.ok) return unread('the payment was not read', read)
      if (hold === undefined && read.value.holdId !== undefined) {
        return incomplete("a group payment's payments are read back by their holds")
      }
      return { complete: true, value: read.value }
    },

    async readPayment(accountRef, paymentRef): Promise<PaymentReading<ProviderPayment>> {
      const account = ProviderRefSchema.parse(accountRef)
      const ref = ProviderRefSchema.parse(paymentRef)
      const read = await readIntent(account, ref.provider)
      return read.ok
        ? { complete: true, value: read.value }
        : unread('the payment was not read', read)
    },

    async readNoticeSubject(accountRef, notice): Promise<Reading<ProviderPayment | null>> {
      const account = ProviderRefSchema.parse(accountRef)
      const parsed = ProviderNoticeSchema.parse(notice)
      if (parsed.kind === 'other') return { complete: true, value: null }
      const intentId = await intentOfNotice(account, parsed)
      if (!intentId.ok) return incomplete(`the notice's object was not read: ${intentId.reason}`)
      if (intentId.value === null) return { complete: true, value: null }
      const read = await get(PaymentIntentSchema, () =>
        stripe.paymentIntents.retrieve(
          intentId.value as string,
          { expand: ['latest_charge'] },
          on(account),
        ),
      )
      if (!read.ok) {
        return read.missing ? { complete: true, value: null } : incomplete(read.reason)
      }
      // A payment Restro did not make (no payment id of ours) leads nowhere.
      if (
        PaymentIdSchema.safeParse(read.value.metadata?.[PAYMENT_METADATA_KEY]).success === false
      ) {
        return { complete: true, value: null }
      }
      const payment = await paymentOf(account, read.value)
      return payment.ok ? { complete: true, value: payment.value } : incomplete(payment.reason)
    },

    async readRefunds(accountRef, paymentRef): Promise<Reading<readonly ProviderRefund[]>> {
      const account = ProviderRefSchema.parse(accountRef)
      const ref = ProviderRefSchema.parse(paymentRef)
      // GET /v1/refunds?payment_intent=…: newest first, a read only
      // (https://docs.stripe.com/api/refunds/list.md). The seam's list is oldest first.
      const newestFirst: ProviderRefund[] = []
      let startingAfter: string | undefined
      for (let page = 0; ; page++) {
        if (page === REFUND_PAGES) return incomplete('too many refunds to list')
        const listed = await get(listSchema(RefundSchema), () =>
          stripe.refunds.list(
            {
              payment_intent: ref.provider,
              limit: 100,
              ...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
            },
            on(account),
          ),
        )
        if (!listed.ok) return incomplete(`the refunds were not read: ${listed.reason}`)
        for (const refund of listed.value.data) {
          const mapped = providerRefund(refund)
          if (!mapped.ok) return incomplete(mapped.reason)
          newestFirst.push(mapped.value)
        }
        const last = listed.value.data.at(-1)
        if (!listed.value.has_more || last === undefined) break
        startingAfter = last.id
      }
      return { complete: true, value: newestFirst.reverse() }
    },

    async capture(request) {
      const req = CaptureRequestSchema.parse(request)
      // POST /v1/payment_intents/:id/capture with `amount_to_capture`: the rest of the hold is
      // released (https://docs.stripe.com/api/payment_intents/capture.md).
      try {
        const answer = await asked(req.accountRef, 'POST /v1/payment_intents/:id/capture', () =>
          stripe.paymentIntents.capture(
            req.paymentRef.provider,
            { amount_to_capture: req.amountMinor, expand: ['latest_charge'] },
            keyed(req.accountRef, req.idempotencyKey),
          ),
        )
        return written(req.accountRef, answer)
      } catch (error) {
        return failed('capture', req.accountRef, error)
      }
    },

    async release(request) {
      const req = ReleaseRequestSchema.parse(request)
      // POST /v1/payment_intents/:id/cancel: the hold is released, nothing moves
      // (https://docs.stripe.com/api/payment_intents/cancel.md).
      try {
        const answer = await asked(req.accountRef, 'POST /v1/payment_intents/:id/cancel', () =>
          stripe.paymentIntents.cancel(
            req.paymentRef.provider,
            { expand: ['latest_charge'] },
            keyed(req.accountRef, req.idempotencyKey),
          ),
        )
        return written(req.accountRef, answer)
      } catch (error) {
        return failed('release', req.accountRef, error)
      }
    },

    async refundLine(request) {
      // No refund key: the step is not offered (`capabilities.lineRefund`), and nothing is sent.
      if (refundClient === null) {
        return {
          kind: 'refused',
          refusal: { code: 'not_supported', scope: 'payment', detail: 'no refund key is set' },
        }
      }
      return refundLineStep(
        {
          refundClient,
          // The platform's key reads the payment as Stripe holds it now.
          readPayment: async (account, ref) => {
            const accountRef = ProviderRefSchema.parse(account)
            // GET /v1/payment_intents/:id?expand[]=latest_charge, like `readNoticeSubject`: one that is
            // not on the account, or carries no payment id of ours, is not a payment Restro made.
            const read = await get(PaymentIntentSchema, () =>
              stripe.paymentIntents.retrieve(
                ref.provider,
                { expand: ['latest_charge'] },
                on(accountRef),
              ),
            )
            if (!read.ok) {
              if (read.missing) return { complete: true, value: null }
              return unreadForRefund(read)
            }
            if (!PaymentIdSchema.safeParse(read.value.metadata?.[PAYMENT_METADATA_KEY]).success) {
              return { complete: true, value: null }
            }
            const payment = await paymentOf(accountRef, read.value)
            return payment.ok ? { complete: true, value: payment.value } : unreadForRefund(payment)
          },
        },
        request,
      )
    },
  }
}

/** A step that is not a release never classifies as already released. */
function withoutReleased(
  classified: ReturnType<typeof classify>,
): Exclude<ReturnType<typeof classify>, { kind: 'already_released' }> {
  return classified.kind === 'already_released'
    ? { kind: 'unknown', reason: 'Stripe answered an unexpected state' }
    : classified
}
