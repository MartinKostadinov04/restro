// The proof after a provider refused Restro's access to a venue's account (#1290, D214). A hold, a
// capture, a release or a payment read refused at the account level starts it
// (`watchedProvider`, `../jobs/payment-breaker.ts`); a refund and a refused card never do. It runs
// beside the payment step, which neither waits for it nor learns its answer: the step has already
// settled what a refusal means for its own payment.
//
// - It asks (`readPlatform`, then `readConnection` and `readAccess` together), `judgeAccess` judges,
//   and it does what the row says: pause the venue, pause every venue of the provider, record a
//   closed or a restricted account, tell Restro's team of a missing permission, or nothing.
// - One proof at a time per account, none while the pause it caused stands (its own probes watch the
//   account then), and none within `PROOF_WAIT_MS` of one that paused nothing.
// - Two things don't wait for that minute: the slow watch, which looks once a day
//   (`../jobs/payment-recovery.ts`), and the third refusal running of one call
//   (`./refused-calls.ts`). One that comes while a proof runs is proven right after it.
// - A closed account the watch saw is proven while a pause stands too: the pause's own probes learn
//   no closure. That proof only removes the account; anything else leaves the pause as it is.
// - Its reads go to the provider itself, not through the breaker: only its verdict pauses.
//
// Restro's key is every venue's: a key at fault pauses each venue of that provider, one organisation
// at a time through row-level security, as the recovery tick visits them. The venue whose refusal
// started the proof comes first, with the one alert to Restro's team, which names every venue about
// to be paused: a worker that stops halfway has told the team, and each venue it did not reach is
// paused by its own next refusal. Where that first venue's account has changed meanwhile, the next
// venue that is paused carries the alert.

import { randomUUID } from 'node:crypto'

import {
  type AccountAccess,
  type ConnectionStatus,
  goneReason,
  type PaymentProvider,
  type PaymentReading,
  type PlatformAccess,
  type ProviderCall,
  providerRef,
  readAccountChecks,
} from '@restro/core'
import {
  type AccessFacts,
  accessPauseCause,
  applyService,
  PAYMENT_KEY_REFUSED_KIND,
  type ServiceCommand,
} from '@restro/core/service'
import {
  alerts,
  authOrganization,
  type DbPool,
  paymentAccounts,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import type { PayingRef, PaymentBreakers } from '../jobs/payment-breaker'
import type { Logger } from '../logger'
import { judgeAccess } from './access-verdict'
import { type CallRefusal, openRefusedCalls, RefusedCalls } from './refused-calls'

/** How long after a proof that paused nothing the same account may be proven again. */
export const PROOF_WAIT_MS = 60_000
/** How many venues the team's alert names; it says how many there are. */
const NAMED_VENUES = 30
/** The longest a venue's name goes into that alert. */
const NAME_LENGTH = 200

export interface AccessProofStart {
  readonly env: { readonly pool: DbPool; readonly log: Logger; readonly now: () => Date }
  readonly ref: PayingRef
  /** The provider itself, not the watched one. */
  readonly provider: PaymentProvider
  /** The account that was refused, as the provider names it. */
  readonly accountRef: string
  readonly breakers: PaymentBreakers
  /** Not one more refusal of a payment step: `PROOF_WAIT_MS` does not hold it back. */
  readonly urgent?: boolean
  /** The slow watch read the account as closed: proven even while a pause stands. */
  readonly closedSeen?: boolean
}

interface AccountRow {
  readonly providerKind: string
  readonly accountRef: string
  readonly platformRef: string | null
}

export class AccessProofs {
  readonly #running = new Map<string, Promise<void>>()
  readonly #waitUntil = new Map<string, number>()
  /** One sweep over every venue at a time, per provider. */
  readonly #sweeps = new Map<string, Promise<unknown>>()
  /** An urgent one that came while a proof ran: made right after it. */
  readonly #next = new Map<string, AccessProofStart>()
  readonly #calls = new RefusedCalls()

  /**
   * Starts a proof unless one runs or was just made; an urgent one is only put off until the one
   * that runs is over. Returns at once and never throws.
   */
  start(input: AccessProofStart): void {
    const key = keyOf(input)
    if (this.#running.has(key)) {
      if (input.urgent !== true) return
      const closedSeen = input.closedSeen === true || this.#next.get(key)?.closedSeen === true
      this.#next.set(key, { ...input, closedSeen })
      return
    }
    const until = this.#waitUntil.get(key)
    if (until !== undefined && input.urgent !== true) {
      if (input.env.now().getTime() < until) return
      this.#waitUntil.delete(key)
    }
    const run = this.#prove(input)
      .catch((error: unknown) => {
        input.env.log.error(
          { venueId: input.ref.venueId, err: error },
          'the proof of a refused access failed',
        )
        return false
      })
      .then((paused) => {
        if (!paused) this.#waitUntil.set(key, input.env.now().getTime() + PROOF_WAIT_MS)
        this.#running.delete(key)
        const next = this.#next.get(key)
        this.#next.delete(key)
        if (next !== undefined) this.start(next)
      })
    this.#running.set(key, run)
  }

  /**
   * One call of a paying step was answered: good closes the call's alert, where it was made at the
   * venue's present account, and the third refusal running is proven at once. Returns at once and
   * never throws.
   */
  heard(input: AccessProofStart, call: ProviderCall): void {
    const key = keyOf(input)
    if (this.#calls.heard(key, call)) this.start({ ...input, urgent: true })
    if (call.outcome !== 'good') return
    this.#calls
      .close(
        key,
        call.call,
        () => openRefusedCalls(input.env.pool, input.ref),
        async () => {
          // The money of an earlier account is still let go there: its answer says nothing of the
          // present account, which the alert is about.
          if ((await presentRow(input)) === null) return false
          await this.#callRefused(input, 'close', { call: call.call, code: null, requestId: null })
          return true
        },
      )
      .catch((error: unknown) => {
        input.env.log.error(
          { venueId: input.ref.venueId, err: error },
          'the alert of a refused call could not be closed',
        )
      })
  }

  /** Waits for the proofs that run now, and what they start (for tests). */
  async settled(): Promise<void> {
    while (this.#running.size > 0) await Promise.all(this.#running.values())
    await this.#calls.settled()
  }

  #callRefused(
    input: AccessProofStart,
    action: 'raise' | 'close',
    refusal: CallRefusal,
  ): Promise<void> {
    const providerKind = input.provider.kind
    return this.#write(input, { type: 'paying.call_refused', action, providerKind, ...refusal })
  }

  /** True when it paused the venue, or found it paused by an earlier proof. */
  async #prove(input: AccessProofStart): Promise<boolean> {
    const { env, ref, provider, breakers } = input
    const row = await presentRow(input)
    // The refused account is no longer the venue's, or is over already: nothing left to prove.
    if (row === null) return false
    const standing = accessPauseCause(await breakers.state(env, ref)) !== null
    // A refusal the pause explains is no longer one call's own.
    if (standing) this.#calls.forget(keyOf(input))
    if (standing && input.closedSeen !== true) return true

    const control = await provider.readPlatform().catch((): PlatformAccess => noAnswer)
    const reads = { control, storedPlatformRef: row.platformRef }
    let verdict = judgeAccess({ ...reads, venue: null })
    let facts: AccessFacts = {
      controlAnswer: answerOf(control),
      controlRequestId: control.requestId,
    }
    if (verdict.kind === 'ask_venue') {
      const account = providerRef(row.accountRef)
      const [reading, acting] = await Promise.all([
        provider
          .readConnection(account)
          .catch((): PaymentReading<ConnectionStatus> => ({ complete: false, reason: 'threw' })),
        provider.readAccess(account).catch((): AccountAccess => noAnswer),
      ])
      // Restro's own account is learnt only from a key that also reaches this venue: a key of
      // another account of ours answers the first read too, and must never become the reference.
      if (
        control.answer === 'good' &&
        acting.answer === 'good' &&
        reads.storedPlatformRef === null
      ) {
        await this.#write(input, {
          type: 'payment_account.platform',
          accountRef: row.accountRef,
          platformRef: control.platformRef.provider,
        })
      }
      verdict = judgeAccess({ ...reads, venue: { account: reading, acting } })
      facts = {
        ...facts,
        actingAnswer: answerOf(acting),
        actingRequestId: acting.requestId,
        ...accountFacts(reading),
      }
    }
    env.log.warn(
      { venueId: ref.venueId, verdict: verdict.kind, ...facts },
      "the provider refused Restro's access: proven",
    )

    if (standing && verdict.kind !== 'closed') return true
    // A refusal the key or the account explains is no longer one call's own.
    if (verdict.kind !== 'all_good' && verdict.kind !== 'unproven') this.#calls.forget(keyOf(input))
    const { accountRef, providerKind } = row
    switch (verdict.kind) {
      case 'all_good':
        await this.#calls.tell(keyOf(input), (refusal) =>
          this.#callRefused(input, 'raise', refusal),
        )
        return false
      case 'access_refused': {
        const access = { accountRef, providerKind, facts }
        return (await breakers.pauseFor(env, ref, 'access_refused', access)) !== 'refused'
      }
      case 'restro_key':
        return this.#oneSweep(providerKind, () => this.#pauseEveryVenue(input, providerKind, facts))
      case 'closed':
        await this.#write(input, {
          type: 'payment_account.lost',
          accountRef: row.accountRef,
          reason: 'account_closed',
          facts,
        })
        return false
      case 'restricted':
        if (verdict.reading === null) return false
        await this.#write(input, {
          type: 'payment_account.observed',
          accountRef: row.accountRef,
          canTakePayments: verdict.reading.canTakePayments,
          missing: [...verdict.reading.missing],
          afterReturn: false,
          guestHost: null,
          displayName: verdict.reading.displayName,
        })
        return false
      case 'permission_missing':
        await this.#write(input, {
          type: 'paying.permission_missing',
          providerKind,
          call: verdict.call,
          requestId: verdict.requestId,
        })
        return false
      default:
        return false
    }
  }

  #oneSweep<T>(providerKind: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#sweeps.get(providerKind) ?? Promise.resolve()).then(work, work)
    this.#sweeps.set(
      providerKind,
      run.catch(() => undefined),
    )
    return run
  }

  /** Every venue at the provider paused for Restro's key; true when the proof's own venue is. */
  async #pauseEveryVenue(
    input: AccessProofStart,
    providerKind: string,
    facts: AccessFacts,
  ): Promise<boolean> {
    const { env, ref, breakers } = input
    const { named, alerted } = await venuesOf(env.pool, providerKind)
    const isOwn = (venue: NamedVenue) => venue.venueId === ref.venueId
    const order = [...named.filter(isOwn), ...named.filter((venue) => !isOwn(venue))]
    // The alert goes out with the first pause, so it names who is about to be paused.
    const names = order.filter((venue) => !venue.pausedForAccess).map((venue) => venue.name)
    const key = { venueCount: Math.max(names.length, 1), venues: names.slice(0, NAMED_VENUES) }
    let told = alerted
    let ownPaused = false
    for (const venue of order) {
      try {
        const answer = await breakers.pauseFor(env, venue, 'restro_key', {
          accountRef: venue.accountRef,
          providerKind,
          facts,
          ...(told ? {} : { key }),
        })
        if (answer === 'paused') told = true
        // The key explains what this venue's calls were refused for as well.
        if (answer !== 'refused') {
          this.#calls.forget(keyOf({ ref: venue, accountRef: venue.accountRef }))
        }
        if (isOwn(venue)) ownPaused = answer !== 'refused'
      } catch (error) {
        env.log.error({ venueId: venue.venueId, err: error }, 'a venue could not be paused')
      }
    }
    return ownPaused
  }

  async #write(input: AccessProofStart, command: ServiceCommand): Promise<void> {
    const { result } = await applyService(input.env.pool, command, {
      tenantId: input.ref.tenantId,
      venueId: input.ref.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `access-proof-${randomUUID()}`,
    })
    if (result.status === 'refused') {
      input.env.log.warn(
        { venueId: input.ref.venueId, command: command.type, code: result.code },
        'what a proof found was not recorded',
      )
    }
  }
}

const keyOf = ({ ref, accountRef }: Pick<AccessProofStart, 'ref' | 'accountRef'>) =>
  `${ref.tenantId}:${ref.venueId}:${accountRef}`

/** The proofs every payment job of this process shares. */
export const SHARED_ACCESS_PROOFS = new AccessProofs()

/** A read that threw: no answer at all. */
const noAnswer = {
  answer: 'unknown',
  code: null,
  call: 'threw',
  status: null,
  requestId: null,
} as const

/** The provider's own code, else the answer's status; null when it did not answer. */
function answerOf(read: PlatformAccess | AccountAccess): string | null {
  const code = read.answer === 'good' ? null : read.code
  return code ?? (read.status === null ? null : String(read.status))
}

function accountFacts(
  reading: PaymentReading<ConnectionStatus>,
): Pick<AccessFacts, 'accountAnswer' | 'accountRequestId'> {
  if (reading.complete) {
    return { accountAnswer: '200', accountRequestId: reading.requestId ?? null }
  }
  const trace = reading.refusal?.trace
  return {
    accountAnswer: trace?.code ?? (trace?.status == null ? null : String(trace.status)),
    accountRequestId: trace?.requestId ?? null,
  }
}

/** The states in which the account is the venue's; one that is gone for good is not asked again. */
const PROVEN_STATES = ['connected', 'lost_access']
const isGone = (checks: unknown) => goneReason(readAccountChecks(checks).lostReason) !== null

/** The venue's account as it stands, or null where there is nothing to prove about it. */
async function accountRow(pool: DbPool, ref: PayingRef): Promise<AccountRow | null> {
  const [row] = await withTenant(pool, ref.tenantId, (tx) =>
    tx
      .select({
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        state: paymentAccounts.state,
        checks: paymentAccounts.checks,
      })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, ref.venueId)),
  )
  if (row === undefined || row.accountRef === null) return null
  if (!PROVEN_STATES.includes(row.state) || isGone(row.checks)) return null
  return {
    providerKind: row.providerKind,
    accountRef: row.accountRef,
    platformRef: readAccountChecks(row.checks).platformRef,
  }
}

/** The same, or null where the account a step ran at is no longer the venue's. */
async function presentRow({
  env,
  ref,
  provider,
  accountRef,
}: AccessProofStart): Promise<AccountRow | null> {
  const row = await accountRow(env.pool, ref)
  return row?.accountRef === accountRef && row.providerKind === provider.kind ? row : null
}

interface NamedVenue extends PayingRef {
  readonly name: string
  readonly accountRef: string
  /** Paused for a refused access already: this sweep changes nothing there. */
  readonly pausedForAccess: boolean
}

/** Every venue at this provider, and whether Restro's team already has the key's alert open. */
async function venuesOf(
  pool: DbPool,
  providerKind: string,
): Promise<{ readonly named: readonly NamedVenue[]; readonly alerted: boolean }> {
  const organizations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization).orderBy(asc(authOrganization.id)),
  )
  const named: NamedVenue[] = []
  let alerted = false
  for (const { id: tenantId } of organizations) {
    const { rows, open } = await withTenant(pool, tenantId, async (tx) => ({
      rows: await tx
        .select({
          venueId: paymentAccounts.venueId,
          accountRef: paymentAccounts.accountRef,
          checks: paymentAccounts.checks,
          pausedAt: paymentAccounts.payingPausedAt,
          breaker: paymentAccounts.breaker,
          name: venues.name,
        })
        .from(paymentAccounts)
        .innerJoin(venues, eq(venues.id, paymentAccounts.venueId))
        .where(
          and(
            eq(paymentAccounts.providerKind, providerKind),
            isNotNull(paymentAccounts.accountRef),
            inArray(paymentAccounts.state, PROVEN_STATES),
            isNull(venues.archivedAt),
          ),
        )
        .orderBy(asc(paymentAccounts.venueId)),
      open: await tx
        .select({ id: alerts.id })
        .from(alerts)
        .where(
          and(
            eq(alerts.kind, PAYMENT_KEY_REFUSED_KIND),
            isNull(alerts.doneAt),
            sql`${alerts.details} ->> 'providerKind' = ${providerKind}`,
          ),
        )
        .limit(1),
    }))
    alerted ||= open.length > 0
    for (const row of rows) {
      if (row.accountRef === null || isGone(row.checks)) continue
      named.push({
        tenantId,
        venueId: row.venueId,
        name: row.name.slice(0, NAME_LENGTH),
        accountRef: row.accountRef,
        pausedForAccess: row.pausedAt !== null && accessPauseCause(row.breaker) !== null,
      })
    }
  }
  return { named, alerted }
}
