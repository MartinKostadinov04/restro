// The payment provider's breaker at one venue (#112; D127 3.8, D120's rule): when no call to the
// venue's payment provider succeeded for 60 s, with at least 3 attempts, paying in the app pauses
// there; it lifts the same way a connection pause does (probes, 3 good in a row). Ordering never
// stops for it: the pause is the payment account's `paying_paused_at`, never a `pauses` row (those
// stop ordering at their target).
//
// The pure breaker (`stepBreaker`) decides in the worker; `paying.breaker` writes what it answers:
// - `pause`: paying pauses (new payments are refused `paying_paused`, a waiting one is cancelled at
//   its turn) and the owners, managers and Restro's team are told once; the third pause in 30
//   minutes (`unstable`) also tells Restro's team the venue's paying is unstable (D120);
// - `progress`: the breaker's state only, so a restarted worker restores it;
// - `lift`: paying is back, and the alerts close (their rules say "back" or "resolved").
//
// A pause also comes from a refused access (#1290): the provider answered, and a proof of three
// reads found what is wrong. It carries that proof's facts, and tells whom the cause is for:
// - `access_refused` (this venue's account refuses Restro): the venue's own alert and the team's;
// - `restro_key` (Restro's own key or account at the provider): nothing at the venue but its Log
//   line, since nobody there can do anything; the one alert to the team, for every venue paused
//   by it, sits on the venue whose refusal showed it (`key`).
// It takes over a pause for an outage that already stands: that one's alert stays open with the
// new ones until paying is back, since closing it would announce that paying is back.

import { alerts, paymentAccounts } from '@restro/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { RefusalRequestIdSchema } from '../provider-request-id'
import { AccessFactsSchema } from './access-facts'
import {
  PAYING_PAUSED_KIND,
  PAYING_UNSTABLE_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_KEY_REFUSED_KIND,
  PAYMENT_PERMISSION_MISSING_KIND,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, refused } from './results'

const Cause = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
const BreakerJson = z.record(z.string(), z.unknown())

/** The two causes a proof finds (#1290): each lifts by the read that was refused. */
export const ACCESS_PAUSE_CAUSES = ['access_refused', 'restro_key'] as const
export type AccessPauseCause = (typeof ACCESS_PAUSE_CAUSES)[number]

/** The proof's cause of the pause a stored breaker holds, or null: an outage, or no pause. */
export function accessPauseCause(breaker: unknown): AccessPauseCause | null {
  const open = (breaker as { open?: { cause?: unknown } | null } | null)?.open
  return ACCESS_PAUSE_CAUSES.find((cause) => cause === open?.cause) ?? null
}

/** The alerts a pause may leave open, all closed when it lifts. */
const PAUSE_ALERTS = [
  PAYING_PAUSED_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_KEY_REFUSED_KIND,
] as const

const AccessPauseSchema = z.strictObject({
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
      const kinds = command.unstable ? [...PAUSE_ALERTS, PAYING_UNSTABLE_KIND] : [...PAUSE_ALERTS]
      stx.rows.claim(
        'alert',
        kinds.map((kind) => `${kind}:${stx.venueId}`),
      )
      const locked = await stx.tx
        .select({ id: alerts.id, kind: alerts.kind, serviceDate: alerts.serviceDate })
        .from(alerts)
        .where(
          and(
            inArray(alerts.kind, kinds),
            eq(alerts.subjectId, stx.venueId),
            isNull(alerts.doneAt),
          ),
        )
        .orderBy(alerts.id)
        .for('update')
      const open = locked.filter((alert) => alert.kind !== PAYING_UNSTABLE_KIND)
      // It never closes by itself, so one of an earlier day never keeps a new one back (#1333).
      const unstableOpen = locked.some(
        (alert) => alert.kind === PAYING_UNSTABLE_KIND && alert.serviceDate === stx.serviceDate,
      )
      stx.rows.claim('payment', [`account:${stx.venueId}`])
      const [account] = await stx.tx
        .select({ pausedAt: paymentAccounts.payingPausedAt, breaker: paymentAccounts.breaker })
        .from(paymentAccounts)
        .where(eq(paymentAccounts.venueId, stx.venueId))
        .for('update')
      if (account === undefined) return refused(null, 'paying_not_offered')
      const paused = account.pausedAt !== null
      const set = (more: Partial<typeof paymentAccounts.$inferInsert>) =>
        stx.tx
          .update(paymentAccounts)
          .set({ breaker: command.breaker, ...more, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(paymentAccounts.venueId, stx.venueId))

      if (command.action === 'progress') {
        await set({})
        return accepted(null, { details: { paused, changed: false } })
      }
      if (command.action === 'pause') {
        const { access } = command
        const cause = command.cause ?? 'provider_unreachable'
        // A proof's cause takes over an outage's pause; anything else adds nothing to one that stands.
        if (paused && (access === undefined || accessPauseCause(account.breaker) !== null)) {
          await set({})
          return accepted(null, { details: { paused: true, changed: false } })
        }
        await set(paused ? {} : { payingPausedAt: await stx.dbNow() })
        const raise = async (
          kind: (typeof PAUSE_ALERTS)[number],
          audience: 'venue' | 'restro',
          details: Record<string, unknown>,
        ) => {
          if (open.some((alert) => alert.kind === kind)) return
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
          await stx.log({ kind: 'alert.raised', reason: kind, details: { alertId: id, cause } })
        }
        if (access === undefined) {
          // The Log shows the pause as its alert (D120: Restro's pauses have no entry of their own).
          await raise(PAYING_PAUSED_KIND, 'venue', { cause })
        } else {
          const { providerKind, facts, key } = access
          // Its own entry, with what the reads answered: what support needs to look it up later.
          await stx.log({
            kind: 'paying.stopped',
            reason: cause,
            details: { providerKind, ...facts },
          })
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
        if (command.unstable && !unstableOpen) await alertUnstable(stx)
        return accepted(null, { details: { paused: true, changed: true } })
      }
      if (!paused) {
        await set({})
        return accepted(null, { details: { paused: false, changed: false } })
      }
      await set({ payingPausedAt: null })
      for (const alert of open) {
        await stx.tx
          .update(alerts)
          .set({
            doneAt: sql`now()`,
            doneBy: stx.provenance.actor,
            via: stx.via,
            nextRepeatAt: null,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(alerts.id, alert.id))
        await stx.log({
          kind: 'alert.done',
          reason: alert.kind,
          details: { alertId: alert.id, lifted: true },
        })
      }
      return accepted(null, { details: { paused: false, changed: true } })
    },
  })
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
