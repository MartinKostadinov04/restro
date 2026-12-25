// The payment provider's breakers of this process (#112; D127 3.8, D120's rule): one per venue
// account (a venue's account at its provider, `payment_accounts`). The pure breaker (`stepBreaker`
// in core) decides; this registry feeds it every provider call of the payment jobs and writes what
// it answers through `applyService` (`paying.breaker`):
// - a pause: paying in the app pauses at the venue (`payment_accounts.paying_paused_at`), and
//   whoever may follow up on money there and Restro's team are told; ordering goes on; the third in
//   30 minutes also tells Restro's team the venue's paying is unstable (D120);
// - a pause for a refused access (#1290, D214): `pauseFor`, called by the proof
//   (`../payments/access-proof.ts`) that a refused hold, capture, release or payment read starts;
// - a probe's progress: the breaker's state, so a restarted worker restores it;
// - a lift: paying is back.
// A call that answered counts as good, a refusal too (the provider answered); one that threw or
// whose write answered `unknown` counts as failed. A reading that came back incomplete counts for
// nothing: it can be one payment's own data (a duplicate, a missing intent), not an outage.
// The breaker judges the venue's account as it stands now: a call about a song's or a booking's hold
// that was asked at another account of the venue is not fed to it, whatever it answers (#1287).
// The database stays the gate: the hold step, `pay.start` and the queue read `paying_paused_at`.
// A step's state is kept only once what it answered is written, so a failed write is repeated by
// the next event. One the command did not take (another worker recorded a refused access, the
// account changed or is over) is dropped, and the state is read from the database again. A pause is
// read again before every step: it can end outside this registry, with the account it was about.
// Probes (read-only) run from the payment recovery tick when one is due, so they come at most every
// 30 s (the breaker asks for 15 s gaps; lifting takes a little longer). A probe asks for what the
// pause's cause says was refused: `readAccess` where the venue's account refuses Restro, `readPlatform`
// where Restro's key is at fault, `readConnection` after an outage. Another read being good lifts
// nothing: the account's record can be read while every payment at it is refused.
// Steps of one account run one at a time; a process runs one registry (`SHARED_PAYMENT_BREAKERS`).

import { randomUUID } from 'node:crypto'

import type {
  PaymentHoldId,
  PaymentId,
  PaymentProvider,
  PaymentReading,
  PaymentRefusal,
  PaymentWriteOutcome,
  ProviderCallListener,
  ProviderRef,
} from '@restro/core'
import {
  type AccessFacts,
  type AccessPauseCause,
  accessPauseCause,
  applyService,
  BREAKER,
  BREAKER_CAUSES,
  type BreakerAction,
  type BreakerEvent,
  type BreakerState,
  BreakerStateSchema,
  closedBreaker,
  probeDue,
  stepBreaker,
} from '@restro/core/service'
import { type DbPool, paymentAccounts, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'

import type { Logger } from '../logger'

/** What a breaker step needs: the database, a log and the clock. */
export interface PayingBreakerEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
}

/** One venue account: the venue's account at its payment provider. */
export interface PayingRef {
  readonly tenantId: string
  readonly venueId: string
}

/** What a pause for a refused access writes beside its cause: the proof, and the team's alert. */
export interface AccessPause {
  /** The account the proof read: the pause is refused when the venue's is another by then. */
  readonly accountRef: string
  readonly providerKind: string
  readonly facts: AccessFacts
  /** Only on the one venue that carries the team's alert about Restro's key. */
  readonly key?: { readonly venueCount: number; readonly venues: string[] }
}

/**
 * What `pauseFor` came to: it paused the venue, the venue is paused for a refused access already,
 * or the account it was about is no longer the venue's.
 */
export type AccessPauseAnswer = 'paused' | 'stands' | 'refused'

/** The cause a paying pause records when no call to the provider succeeded. */
export const PROVIDER_UNREACHABLE_CAUSE = 'provider_unreachable'

const keyOf = (ref: PayingRef) => `${ref.tenantId}:${ref.venueId}`

/**
 * The breaker as the database left it: its saved state; a pause with no saved state is rebuilt
 * from when it started, and probes at once.
 */
export async function restorePayingBreaker(
  pool: DbPool,
  ref: PayingRef,
  now: number,
): Promise<BreakerState> {
  const [row] = await withTenant(pool, ref.tenantId, (tx) =>
    tx
      .select({ pausedAt: paymentAccounts.payingPausedAt, breaker: paymentAccounts.breaker })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, ref.venueId)),
  )
  if (row === undefined) return closedBreaker()
  const saved = BreakerStateSchema.safeParse(row.breaker)
  if (row.pausedAt !== null) {
    if (saved.success && saved.data.open !== null) return saved.data
    const since = row.pausedAt.getTime()
    return {
      ...closedBreaker(),
      autoPauses: [since],
      open: {
        since,
        cause: PROVIDER_UNREACHABLE_CAUSE,
        refused: false,
        holdUntil: since + BREAKER.minPauseMs,
        goodInRow: 0,
        attempt: 0,
        nextProbeAt: now,
      },
    }
  }
  if (!saved.success) return closedBreaker()
  // Saved open but not paused in the database: the pause was never written; start closed.
  return saved.data.open === null
    ? saved.data
    : { ...closedBreaker(), autoPauses: saved.data.autoPauses }
}

/** The breakers of this process, one per venue account. */
export class PaymentBreakers {
  readonly #states = new Map<string, BreakerState>()
  readonly #chains = new Map<string, Promise<unknown>>()
  readonly #random: () => number

  constructor(random: () => number = Math.random) {
    this.#random = random
  }

  /** Runs `work` after the account's earlier steps. */
  #serial<T>(ref: PayingRef, work: () => Promise<T>): Promise<T> {
    const key = keyOf(ref)
    const run = (this.#chains.get(key) ?? Promise.resolve()).then(work, work)
    this.#chains.set(
      key,
      run.catch(() => undefined),
    )
    return run
  }

  async #load(env: PayingBreakerEnvironment, ref: PayingRef): Promise<BreakerState> {
    const known = this.#states.get(keyOf(ref))
    // Every step of a pause is written, so the database has all that is known of one here.
    if (known !== undefined && known.open === null) return known
    const restored = await restorePayingBreaker(env.pool, ref, env.now().getTime())
    this.#states.set(keyOf(ref), restored)
    return restored
  }

  /** The database's state, whatever this process remembers. */
  #reload(env: PayingBreakerEnvironment, ref: PayingRef): Promise<BreakerState> {
    this.#states.delete(keyOf(ref))
    return this.#load(env, ref)
  }

  /** The account's breaker (read from the database on first use, and while it is paused). */
  state(env: PayingBreakerEnvironment, ref: PayingRef): Promise<BreakerState> {
    return this.#serial(ref, () => this.#load(env, ref))
  }

  /** Feeds the breaker what happened and writes what it answers. Never throws. */
  async record(
    env: PayingBreakerEnvironment,
    ref: PayingRef,
    event: BreakerEvent,
    /** For a probe: when its reading started, against which "a probe is due" is judged. */
    startedAt?: Date,
  ): Promise<BreakerState | null> {
    return (await this.#step(env, ref, event, startedAt)).state
  }

  /** `record`, and whether the event was kept (not ignored, read and written). */
  #step(
    env: PayingBreakerEnvironment,
    ref: PayingRef,
    event: BreakerEvent,
    startedAt?: Date,
    /** For a probe: the state it was made for. */
    probed?: BreakerState,
  ): Promise<{ state: BreakerState | null; counted: boolean }> {
    return this.#serial(ref, async () => {
      let before: BreakerState
      try {
        before = await this.#load(env, ref)
      } catch (error) {
        env.log.warn({ venueId: ref.venueId, err: error }, 'the paying breaker could not be read')
        return { state: null, counted: false }
      }
      // The pause it probed is over, or is about something else by now: its answer says nothing.
      if (
        probed !== undefined &&
        (probed.open?.since !== before.open?.since || probed.open?.cause !== before.open?.cause)
      ) {
        return { state: before, counted: false }
      }
      const now = env.now().getTime()
      // A good probe counts only when one was due (R7, #166): a recovery tick that overruns can
      // overlap the next, and the second good reading of the same moment must not add to the good
      // ones in a row (D120 lifts on 3). It is judged at the reading's start, so a slow write
      // cannot make it due. A bad or refused probe always counts: a late failed reading still
      // resets the good ones.
      if (
        event.kind === 'probe' &&
        event.outcome === 'good' &&
        !probeDue(before, startedAt?.getTime() ?? now)
      ) {
        return { state: before, counted: false }
      }
      const stepped = stepBreaker(before, event, now, this.#random)
      const after = stepped.state
      try {
        let written: Written = 'same'
        for (const action of stepped.actions) {
          written = await act(env, ref, before, after, action)
        }
        if (
          stepped.actions.length === 0 &&
          after.open !== null &&
          JSON.stringify(after.open) !== JSON.stringify(before.open)
        ) {
          const { cause } = after.open
          written = await write(env, ref, { action: 'progress', cause, breaker: after })
        }
        if (written === 'dropped') return { state: await this.#reload(env, ref), counted: false }
      } catch (error) {
        // Nothing kept: the breaker stays where the database is, and the next event steps again.
        env.log.error({ venueId: ref.venueId, err: error }, 'a paying breaker step failed')
        return { state: before, counted: false }
      }
      this.#states.set(keyOf(ref), after)
      return { state: after, counted: true }
    })
  }

  /**
   * Pauses paying at the venue for a refused access that a proof found (#1290), at once. A pause an
   * outage started takes the new cause, and its count of good probes starts again: what lifts it is
   * another read now. One that stands for a refused access already is left alone, whichever worker
   * recorded it.
   */
  pauseFor(
    env: PayingBreakerEnvironment,
    ref: PayingRef,
    cause: AccessPauseCause,
    access: AccessPause,
  ): Promise<AccessPauseAnswer> {
    return this.#serial(ref, async () => {
      const before = await this.#reload(env, ref)
      if (accessPauseCause(before) !== null) return 'stands'
      const now = env.now().getTime()
      const tripped = stepBreaker(
        before.open === null ? before : closedBreaker(),
        { kind: 'refused', cause },
        now,
        this.#random,
      )
      const fresh = tripped.state.open
      const after: BreakerState =
        before.open === null || fresh === null
          ? tripped.state
          : {
              ...before,
              open: { ...fresh, since: before.open.since, holdUntil: before.open.holdUntil },
            }
      const unstable = tripped.actions.some((one) => one.kind === 'pause' && one.unstable)
      const written = await write(env, ref, {
        action: 'pause',
        cause,
        breaker: after,
        unstable,
        access,
      })
      if (written === 'dropped') {
        return accessPauseCause(await this.#reload(env, ref)) === null ? 'refused' : 'stands'
      }
      this.#states.set(keyOf(ref), after)
      env.log.warn({ venueId: ref.venueId, cause, unstable }, 'paying in the app is paused')
      return 'paused'
    })
  }

  /**
   * Probes the account when a probe is due: the read the pause's cause asks for, good when quick and
   * whole. True when the probe was recorded.
   */
  async probeIfDue(
    env: PayingBreakerEnvironment,
    ref: PayingRef,
    provider: PaymentProvider,
    accountRef: ProviderRef,
    /** Restro's own account as stored when the venue connected; null where it was never read. */
    platformRef: string | null = null,
  ): Promise<boolean> {
    const state = await this.state(env, ref)
    const startedAt = env.now()
    if (!probeDue(state, startedAt.getTime())) return false
    const started = Date.now()
    let outcome: 'good' | 'bad' | 'refused' = 'bad'
    try {
      outcome = await probeOf(provider, accessPauseCause(state), accountRef, platformRef)
      if (outcome === 'good' && Date.now() - started > BREAKER.probeBudgetMs) outcome = 'bad'
    } catch (error) {
      env.log.warn({ venueId: ref.venueId, err: error }, 'the paying probe threw')
    }
    const { counted } = await this.#step(
      env,
      ref,
      { kind: 'probe', outcome, cause: null },
      startedAt,
      state,
    )
    return counted
  }
}

/** The registry every payment job of this process shares. */
export const SHARED_PAYMENT_BREAKERS = new PaymentBreakers()

/** The read that says whether what the pause is about works again, and what it answered. */
async function probeOf(
  provider: PaymentProvider,
  cause: AccessPauseCause | null,
  accountRef: ProviderRef,
  platformRef: string | null,
): Promise<'good' | 'bad' | 'refused'> {
  if (cause === null) return (await provider.readConnection(accountRef)).complete ? 'good' : 'bad'
  if (cause === 'access_refused') {
    const { answer } = await provider.readAccess(accountRef)
    return answer === 'unknown' ? 'bad' : answer
  }
  const control = await provider.readPlatform()
  if (control.answer !== 'good') return control.answer === 'refused' ? 'refused' : 'bad'
  // A key that works, but as another account of ours, still reaches no venue.
  return platformRef === null || control.platformRef.provider === platformRef ? 'good' : 'refused'
}

/**
 * What a write came to: the pause changed, only the breaker's state was stored, or nothing was: the
 * command was refused, or the database holds a pause this worker does not know (`kept`).
 */
type Written = 'changed' | 'same' | 'dropped'

async function write(
  env: PayingBreakerEnvironment,
  ref: PayingRef,
  command: {
    readonly action: 'pause' | 'progress' | 'lift'
    readonly cause: string | null
    readonly breaker: BreakerState
    readonly unstable?: boolean
    readonly access?: AccessPause
  },
): Promise<Written> {
  const { result } = await applyService(
    env.pool,
    { type: 'paying.breaker', ...command },
    {
      tenantId: ref.tenantId,
      venueId: ref.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `paying-breaker-${randomUUID()}`,
    },
  )
  if (result.status === 'refused') {
    env.log.warn({ venueId: ref.venueId, code: result.code }, 'a paying breaker step was refused')
    return 'dropped'
  }
  if (result.details?.kept === true) return 'dropped'
  return result.details?.changed === true ? 'changed' : 'same'
}

/** Writes a pause or a lift. */
async function act(
  env: PayingBreakerEnvironment,
  ref: PayingRef,
  before: BreakerState,
  after: BreakerState,
  action: BreakerAction,
): Promise<Written> {
  if (action.kind === 'pause') {
    const cause =
      action.cause === BREAKER_CAUSES.unreachable ? PROVIDER_UNREACHABLE_CAUSE : action.cause
    const { unstable } = action
    const written = await write(env, ref, { action: 'pause', cause, breaker: after, unstable })
    if (written === 'changed') {
      env.log.warn({ venueId: ref.venueId, cause, unstable }, 'paying in the app is paused')
    }
    return written
  }
  const cause = before.open?.cause ?? null
  const written = await write(env, ref, { action: 'lift', cause, breaker: after })
  if (written === 'changed') env.log.info({ venueId: ref.venueId }, 'paying in the app is back')
  return written
}

/**
 * The provider with every call fed to the account's breaker: answered (a refusal too) is good;
 * thrown or a write's `unknown` is a failed call. A reading that came back is good when whole and
 * counts for nothing when incomplete (one payment's data, not the provider down).
 *
 * `onAccessRefused` hears a hold, a capture, a release or a payment read that was refused for the
 * whole account (#1290): it starts the proof, and is never awaited, so it can neither delay nor
 * change the step. A refused card is not one, and a refund never is. `onCall` hears each call those
 * steps make, good or refused, for whoever counts one call's refusals.
 */
export function watchedProvider(
  provider: PaymentProvider,
  feed: (ok: boolean) => Promise<unknown>,
  onAccessRefused?: (accountRef: string) => void,
  onCall?: ProviderCallListener,
): PaymentProvider {
  const heard = (accountRef: ProviderRef, refusal: PaymentRefusal | undefined) => {
    if (refusal?.scope === 'account') onAccessRefused?.(accountRef.provider)
  }
  const writing =
    <R extends { readonly accountRef: ProviderRef }, T>(
      call: (request: R) => Promise<PaymentWriteOutcome<T>>,
    ) =>
    async (request: R): Promise<PaymentWriteOutcome<T>> => {
      const outcome = await call(request)
      if (outcome.kind === 'refused') heard(request.accountRef, outcome.refusal)
      return outcome
    }
  const reading =
    <A extends [ProviderRef, ...unknown[]], T>(call: (...args: A) => Promise<PaymentReading<T>>) =>
    async (...args: A): Promise<PaymentReading<T>> => {
      const outcome = await call(...args)
      if (!outcome.complete) heard(args[0], outcome.refusal)
      return outcome
    }
  const watch =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>, ok: (answer: R) => boolean | null) =>
    async (...args: A): Promise<R> => {
      let answer: R
      try {
        answer = await call(...args)
      } catch (error) {
        await feed(false)
        throw error
      }
      const fed = ok(answer)
      if (fed !== null) await feed(fed)
      return answer
    }
  const wrote = (answer: { readonly kind: string }) => answer.kind !== 'unknown'
  const read = (answer: { readonly complete: boolean }) => (answer.complete ? true : null)
  return {
    kind: provider.kind,
    capabilities: provider.capabilities,
    startConnection: watch(provider.startConnection.bind(provider), wrote),
    readConnection: watch(provider.readConnection.bind(provider), read),
    // Passed through: the proof after an access refusal asks these, and judges what they answer.
    readPlatform: provider.readPlatform.bind(provider),
    readAccess: provider.readAccess.bind(provider),
    readRefundAccess: provider.readRefundAccess.bind(provider),
    prepareDomain: watch(provider.prepareDomain.bind(provider), wrote),
    createHold: writing(watch((request) => provider.createHold(request, onCall), wrote)),
    findByPaymentId: reading(
      watch(
        (accountRef: ProviderRef, paymentId: PaymentId, holdId?: PaymentHoldId) =>
          provider.findByPaymentId(accountRef, paymentId, holdId, onCall),
        read,
      ),
    ),
    readPayment: reading(
      watch(
        (accountRef: ProviderRef, paymentRef: ProviderRef) =>
          provider.readPayment(accountRef, paymentRef, onCall),
        read,
      ),
    ),
    readNoticeSubject: watch(provider.readNoticeSubject.bind(provider), read),
    readRefunds: watch(provider.readRefunds.bind(provider), read),
    capture: writing(watch((request) => provider.capture(request, onCall), wrote)),
    release: writing(watch((request) => provider.release(request, onCall), wrote)),
    // Passed through, never fed to the breaker: a refund key that fails must not pause paying (148).
    refundLine: provider.refundLine.bind(provider),
  }
}
