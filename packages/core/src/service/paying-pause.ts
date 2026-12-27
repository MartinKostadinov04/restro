// The payment provider's breaker at one venue (#112; D127 3.8, D120's rule): when no call to the
// venue's payment provider succeeded for 60 s, with at least 3 attempts, paying in the app pauses
// there; it lifts the same way a connection pause does (probes, 3 good in a row). Ordering never
// stops for it: the pause is the payment account's `paying_paused_at`, never a `pauses` row (those
// stop ordering at their target).
//
// The pure breaker (`stepBreaker`) decides in the worker; `paying.breaker` writes what it answers:
// - `pause`: paying pauses (new payments are refused `paying_paused`, a waiting one is cancelled at
//   its turn) and whoever holds the alert's permission is told once, with Restro's team; the third
//   pause in 30 minutes (`unstable`) also tells the team the venue's paying is unstable (D120);
// - `progress`: the breaker's state only, so a restarted worker restores it;
// - `lift`: paying is back, and the alerts close (their rules say "back" or "resolved"). They close
//   with no message when the account cannot take cards at that moment, disconnected or restricted
//   or never finished: "card payments are back on" would be untrue (#1290).
//
// A pause also comes from a refused access (#1290): the provider answered, and a proof of three
// reads found what is wrong. It carries that proof's facts, and tells whom the cause is for:
// - `access_refused` (this venue's account refuses Restro): the venue's own alert and the team's;
// - `restro_key` (Restro's own key or account at the provider): nothing at the venue but its Log
//   line, since nobody there can do anything; the one alert to the team, for every venue paused
//   by it, sits on the venue whose refusal showed it (`key`).
// It takes over a pause for an outage that already stands: that one's alert stays open with the
// new ones until paying is back, since closing it would announce that paying is back. When the
// refusal was the venue's account's, one message says so: the outage's alert closes with none.
//
// The breaker lives in each worker's memory, so a step may come from one that does not know the
// refusal another worker recorded. A step names the pause it knows (`cause`): one that names
// another than the stored refusal changes nothing, and `kept` tells the worker to read the
// database again. The proof names the account it read (`access.accountRef`): a pause about an
// account the venue no longer uses is refused, under the lock.

import { alerts, logEntries, paymentAccounts } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { goneReason, readAccountChecks } from '../payment-connection'
import { RefusalRequestIdSchema } from '../provider-request-id'
import { AccessFactsSchema } from './access-facts'
import {
  PAYING_PAUSED_KIND,
  PAYING_UNSTABLE_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_ACCOUNT_LOST_KIND,
  PAYMENT_KEY_REFUSED_KIND,
  PAYMENT_PERMISSION_MISSING_KIND,
} from './alert-rules'
import { stopLivePayments } from './capture-stop-rule'
import { defineCommand, type ServiceTx } from './definition'
import {
  ACCESS_PAUSE_CAUSES,
  accessPauseCause,
  closeAtLift,
  lockPauseAlerts,
  type OpenAlert,
  type PAUSE_ALERTS,
  payingStopped,
} from './pause-alerts'
import { AccountRefSchema } from './payment-connection'
import { accepted, refused } from './results'

const Cause = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
const BreakerJson = z.record(z.string(), z.unknown())

const AccessPauseSchema = z.strictObject({
  /** The provider's account the proof read: the pause is about this one only (backend only). */
  accountRef: AccountRefSchema,
  providerKind: z.string().min(1).max(32),
  facts: AccessFactsSchema,
  /** On the one venue that carries the team's alert about Restro's key: every venue paused by it. */
  key: z
    .strictObject({
      venueCount: z.number().int().min(1),
      venues: z.array(z.string().min(1).max(200)).max(30),
    })
    .optional(),
})

/** True while the provider's breaker pauses paying in the app at the venue. */
export async function payingPaused(stx: ServiceTx): Promise<boolean> {
  return payingPausedAt(stx.tx, stx.venueId)
}

/** `payingPaused` in a read's own transaction (the guest state, #113). */
export async function payingPausedAt(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
): Promise<boolean> {
  const [account] = await tx
    .select({ pausedAt: paymentAccounts.payingPausedAt })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  return account !== undefined && account.pausedAt !== null
}

/** `paying.breaker`: the provider's breaker paused paying at the venue, moved, or lifted. */
export function payingBreaker() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('paying.breaker'),
      action: z.enum(['pause', 'progress', 'lift']),
      /** Why paying pauses; on `progress` and `lift`, the cause of the pause the worker knows. */
      cause: Cause.nullable().default(null),
      breaker: BreakerJson,
      /** The proof behind a pause whose cause is one of `ACCESS_PAUSE_CAUSES`. */
      access: AccessPauseSchema.optional(),
      /** The third automatic pause in 30 minutes (D120): Restro's team is told. */
      unstable: z.boolean().default(false),
    }),
    origins: ['worker'],
    permission: null,
    // `progress` is the breaker's own memory: phones are told nothing by it.
    payingState: (command) => command.action !== 'progress',
    idempotency: 'by_state',
    async handle(stx, command) {
      // The team's unstable alert is locked with them, before the account (the lock order).
      // So is the alert of a lost account: the lift may say what it kept quiet.
      const open = await lockPauseAlerts(stx, [
        ...(command.unstable ? [PAYING_UNSTABLE_KIND] : []),
        ...(command.action === 'lift' ? [PAYMENT_ACCOUNT_LOST_KIND] : []),
      ])
      // It never closes by itself, so one of an earlier day never keeps a new one back (#1333).
      const unstableOpen = open.some(
        (alert) => alert.kind === PAYING_UNSTABLE_KIND && alert.serviceDate === stx.serviceDate,
      )
      stx.rows.claim('payment', [`account:${stx.venueId}`])
      const [account] = await stx.tx
        .select({
          pausedAt: paymentAccounts.payingPausedAt,
          pausedSeq: paymentAccounts.payingPausedSeq,
          breaker: paymentAccounts.breaker,
          providerKind: paymentAccounts.providerKind,
          accountRef: paymentAccounts.accountRef,
          state: paymentAccounts.state,
          checks: paymentAccounts.checks,
        })
        .from(paymentAccounts)
        .where(eq(paymentAccounts.venueId, stx.venueId))
        .for('update')
      if (account === undefined) return refused(null, 'paying_not_offered')
      const checks = readAccountChecks(account.checks)
      // The account may have changed or ended while the proof was reading the one it names.
      if (
        command.access !== undefined &&
        (command.access.accountRef !== account.accountRef ||
          account.state === 'disconnected' ||
          goneReason(checks.lostReason) !== null)
      ) {
        return refused(null, 'account_unknown')
      }
      const paused = account.pausedAt !== null
      // The refused access behind the pause that stands, and the one this step knows of.
      const standing = paused ? accessPauseCause(account.breaker) : null
      const known = ACCESS_PAUSE_CAUSES.find((cause) => cause === command.cause) ?? null
      /** The stored pause and breaker stay as they are: the worker's own are out of date. */
      const kept = () => accepted(null, { details: { paused, changed: false, kept: true } })
      const set = (more: Partial<typeof paymentAccounts.$inferInsert>) =>
        stx.tx
          .update(paymentAccounts)
          .set({ breaker: command.breaker, ...more, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(paymentAccounts.venueId, stx.venueId))

      if (command.action === 'progress') {
        if (!paused || standing !== known) return kept()
        await set({})
        return accepted(null, { details: { paused, changed: false } })
      }
      if (command.action === 'pause') {
        const { access } = command
        const cause = command.cause ?? 'provider_unreachable'
        // A proof's cause takes over an outage's pause; anything else adds nothing to one that stands.
        if (standing !== null) return kept()
        if (paused && access === undefined) {
          await set({})
          return accepted(null, { details: { paused: true, changed: false } })
        }
        /** Raises it unless one is open; the `seq` of the entry that says so, or null. */
        const raise = async (
          kind: (typeof PAUSE_ALERTS)[number],
          audience: 'venue' | 'restro',
          details: Record<string, unknown>,
        ): Promise<number | null> => {
          if (open.some((alert) => alert.kind === kind)) return null
          const id = newId('al')
          await stx.tx.insert(alerts).values({
            id,
            tenantId: stx.tenantId,
            venueId: stx.venueId,
            serviceDate: stx.serviceDate,
            kind,
            audience,
            subjectId: stx.venueId,
            permission: audience === 'venue' ? 'money.follow_up' : null,
            details,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          const entry = await stx.log({
            kind: 'alert.raised',
            reason: kind,
            // The provider is named where a payment says what ended it (#1290).
            details: { alertId: id, cause, providerKind: account.providerKind },
          })
          return entry.seq
        }
        // The entry every payment this pause stops points at (`stop-cause.ts`).
        let pausedSeq: number | null
        if (access === undefined) {
          // The Log shows the pause as its alert (D120: Restro's pauses have no entry of their own).
          pausedSeq =
            (await raise(PAYING_PAUSED_KIND, 'venue', { cause })) ??
            (await raisedSeq(
              stx,
              open.find((alert) => alert.kind === PAYING_PAUSED_KIND),
            ))
        } else {
          const { providerKind, facts, key } = access
          // Its own entry, with what the reads answered: what support needs to look it up later.
          const entry = await stx.log({
            kind: 'paying.stopped',
            reason: cause,
            details: {
              providerKind,
              ...facts,
              ...payingStopped({ ...account, payingPausedAt: account.pausedAt }, checks),
            },
          })
          pausedSeq = entry.seq
          if (cause === 'access_refused') {
            await raise(PAYMENT_ACCESS_REFUSED_KIND, 'venue', { providerKind })
            await raise(PAYMENT_ACCESS_REFUSED_TEAM_KIND, 'restro', { providerKind, ...facts })
          }
          if (key !== undefined) {
            await raise(PAYMENT_KEY_REFUSED_KIND, 'restro', {
              providerKind,
              requestId: facts.controlRequestId,
              ...key,
            })
          }
        }
        const pausedAt = account.pausedAt ?? (await stx.dbNow())
        await set({ ...(paused ? {} : { payingPausedAt: pausedAt }), payingPausedSeq: pausedSeq })
        if (command.unstable && !unstableOpen) await alertUnstable(stx)
        // No card is charged while paying is stopped, nor after for what was open then (#1290, D214).
        await stopLivePayments(stx, {
          ...account,
          pausedAt,
          pausedSeq,
          breaker: command.breaker,
        })
        return accepted(null, { details: { paused: true, changed: true } })
      }
      if (!paused || standing !== known) return kept()
      await set({ payingPausedAt: null, payingPausedSeq: null })
      await closeAtLift(stx, open, account.state === 'connected' && checks.cardPayments)
      return accepted(null, { details: { paused: false, changed: true } })
    },
  })
}

/** The entry that says an alert already open was raised, or null when the Log no longer has it. */
async function raisedSeq(stx: ServiceTx, alert: OpenAlert | undefined): Promise<number | null> {
  if (alert === undefined) return null
  const [entry] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.kind, 'alert.raised'),
        eq(logEntries.reason, alert.kind),
        sql`${logEntries.details} ->> 'alertId' = ${alert.id}`,
      ),
    )
    .limit(1)
  return entry?.seq ?? null
}

/** The service day's one open alert to Restro's team that the venue's paying is unstable. */
async function alertUnstable(stx: ServiceTx): Promise<void> {
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYING_UNSTABLE_KIND,
    audience: 'restro',
    subjectId: stx.venueId,
    permission: null,
    details: {},
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({ kind: 'alert.raised', reason: PAYING_UNSTABLE_KIND, details: { alertId: id } })
}

/**
 * `paying.permission_missing`: the provider refused one kind of call for want of a permission of
 * Restro's key (#1290). Restro's team is told once a service day per venue and call; it pauses
 * nothing, since the venue's account and the key both answered.
 */
export function payingPermissionMissing() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('paying.permission_missing'),
      providerKind: z.string().min(1).max(32),
      /** The refused call, as the connector names it (`GET /v1/balance`). */
      call: z.string().min(1).max(120),
      requestId: RefusalRequestIdSchema.nullable(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const { providerKind, call, requestId } = command
      stx.rows.claim('alert', [`${PAYMENT_PERMISSION_MISSING_KIND}:${stx.venueId}`])
      const [open] = await stx.tx
        .select({ id: alerts.id })
        .from(alerts)
        .where(
          and(
            eq(alerts.kind, PAYMENT_PERMISSION_MISSING_KIND),
            eq(alerts.subjectId, stx.venueId),
            eq(alerts.serviceDate, stx.serviceDate),
            sql`${alerts.details} ->> 'call' = ${call}`,
            isNull(alerts.doneAt),
          ),
        )
        .limit(1)
        .for('update')
      if (open !== undefined) return accepted(null, { details: { raised: false } })
      const id = newId('al')
      await stx.tx.insert(alerts).values({
        id,
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        serviceDate: stx.serviceDate,
        kind: PAYMENT_PERMISSION_MISSING_KIND,
        audience: 'restro',
        subjectId: stx.venueId,
        permission: null,
        details: { providerKind, call, requestId },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      await stx.log({
        kind: 'alert.raised',
        reason: PAYMENT_PERMISSION_MISSING_KIND,
        details: { alertId: id, call, requestId },
      })
      return accepted(null, { details: { raised: true } })
    },
  })
}
