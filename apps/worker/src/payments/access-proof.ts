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
// - Its reads go to the provider itself, not through the breaker: only its verdict pauses.
//
// Restro's key is every venue's: a key at fault pauses each venue of that provider, one organisation
// at a time through row-level security, as the recovery tick visits them. The venue whose refusal
// started the proof comes last, and carries Restro's one alert: a worker that stops halfway leaves it
// unpaused, so its next refusal finishes the sweep.

import { randomUUID } from 'node:crypto'

import {
  type AccountAccess,
  type ConnectionStatus,
  goneReason,
  type PaymentProvider,
  type PaymentReading,
  type PlatformAccess,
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

  /** Starts a proof unless one runs or was just made. Returns at once and never throws. */
  start(input: AccessProofStart): void {
    const key = `${input.ref.tenantId}:${input.ref.venueId}:${input.accountRef}`
    if (this.#running.has(key)) return
    const until = this.#waitUntil.get(key)
    if (until !== undefined) {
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
      })
    this.#running.set(key, run)
  }

  /** Waits for the proofs that run now (tests, and a worker that stops). */
  async settled(): Promise<void> {
    await Promise.all(this.#running.values())
  }

  /** True when it paused the venue, or found it paused by an earlier proof. */
  async #prove(input: AccessProofStart): Promise<boolean> {
    const { env, ref, provider, breakers } = input
    const row = await accountRow(env.pool, ref)
    // The refused account is no longer the venue's, or is over already: nothing left to prove.
    if (row === null || row.accountRef !== input.accountRef || row.providerKind !== provider.kind) {
      return false
    }
    if (accessPauseCause(await breakers.state(env, ref)) !== null) return true

    const control = await provider.readPlatform().catch((): PlatformAccess => noAnswer)
    if (control.answer === 'good' && row.platformRef === null) {
      await this.#write(input, {
        type: 'payment_account.platform',
        accountRef: row.accountRef,
        platformRef: control.platformRef.provider,
      })
    }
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

    const providerKind = row.providerKind
    switch (verdict.kind) {
      case 'access_refused':
        return breakers.pauseFor(env, ref, 'access_refused', { providerKind, facts })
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

  async #pauseEveryVenue(
    input: AccessProofStart,
    providerKind: string,
    facts: AccessFacts,
  ): Promise<boolean> {
    const { env, ref, breakers } = input
    const { named, alerted } = await venuesOf(env.pool, providerKind)
    const paused: string[] = []
    for (const venue of named) {
      if (venue.venueId === ref.venueId) continue
      try {
        const access = { providerKind, facts }
        if (await breakers.pauseFor(env, venue, 'restro_key', access)) paused.push(venue.name)
      } catch (error) {
        env.log.error({ venueId: venue.venueId, err: error }, 'a venue could not be paused')
      }
    }
    const own = named.find((venue) => venue.venueId === ref.venueId)
    const all = [...(own === undefined ? [] : [own.name]), ...paused]
    const key = { venueCount: Math.max(all.length, 1), venues: all.slice(0, NAMED_VENUES) }
    return breakers.pauseFor(env, ref, 'restro_key', {
      providerKind,
      facts,
      ...(alerted ? {} : { key }),
    })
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

interface NamedVenue extends PayingRef {
  readonly name: string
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
          checks: paymentAccounts.checks,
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
      if (isGone(row.checks)) continue
      named.push({ tenantId, venueId: row.venueId, name: row.name.slice(0, NAME_LENGTH) })
    }
  }
  return { named, alerted }
}
