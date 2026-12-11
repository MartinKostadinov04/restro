// The payment recovery's own alarm (#1050): Restro's team is told when one phase of the recovery
// pass has failed for one organisation on several passes in a row, and the alert closes by itself
// on that phase's first good pass afterwards.
//
// The recovery pass (`apps/worker/src/jobs/payment-recovery.ts`) reads each organisation in
// phases, each in its own `try`, so one phase's failure never silences another's stuck alarm. A
// phase whose own read fails has no rows to call stuck: this alert is then that phase's alarm. The
// worker counts the failures in a row in its memory and asks here to raise or to close; these
// commands only write the row, through the same path as every service write (D122 §9).
//
// **Scope: one open alert per organisation and phase.** A failure is the organisation's, not a
// venue's: the pass reads all of an organisation's payments at once. An alert row needs a venue
// (`alerts.venue_id` is not null and keyed to the venue), so the row sits on the venue the worker
// names (the organisation's first live one), as `connections.paused_together` (#920) sits on one;
// its subject is the organisation itself (`tn_…`), and an open one is found by its organisation
// and phase wherever it sits, so the venue it was raised on may change without a second row.
//
// **What it carries:** the phase, and the failure's error types and SQLSTATE codes (no message, no
// row, nothing of a guest: D189 point 8). The schema refuses anything that is not a short code.

import { alerts } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { PAYMENT_RECOVERY_FAILING_KIND, RECOVERY_PHASES, type RecoveryPhase } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, type ServiceResult } from './results'

/** An error's class name, as the worker's `describeError` reads it: a code, never a message. */
const ErrorType = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/)
/** A SQLSTATE (`42702`) or a system code (`ECONNREFUSED`). */
const ErrorCode = z.string().regex(/^[A-Za-z0-9_]{1,40}$/)

const phase = z.enum(RECOVERY_PHASES)

const FailingSchema = z.strictObject({
  type: z.literal('payment_recovery.failing'),
  phase,
  /** The types down the failure's cause chain (`DrizzleQueryError`, `DatabaseError`). */
  types: z.array(ErrorType).max(6),
  /** The SQLSTATE or system codes down the same chain. */
  codes: z.array(ErrorCode).max(6),
})

const RecoveredSchema = z.strictObject({
  type: z.literal('payment_recovery.recovered'),
  phase,
})

/** Locks and reads the organisation's open alert of one phase, wherever its row sits. */
async function openAlertOf(stx: ServiceTx, of: RecoveryPhase) {
  stx.rows.claim('alert', [`${PAYMENT_RECOVERY_FAILING_KIND}:${stx.tenantId}:${of}`])
  const [open] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, PAYMENT_RECOVERY_FAILING_KIND),
        eq(alerts.subjectId, stx.tenantId),
        sql`${alerts.details} ->> 'phase' = ${of}`,
        isNull(alerts.doneAt),
      ),
    )
    .orderBy(alerts.id)
    .limit(1)
    .for('update')
  return open
}

/** `payment_recovery.failing`: raises the phase's alert, unless one is open already. */
export async function paymentRecoveryFailing(
  stx: ServiceTx,
  command: z.infer<typeof FailingSchema>,
): Promise<ServiceResult> {
  const open = await openAlertOf(stx, command.phase)
  if (open !== undefined) return accepted(null, { details: { raised: false } })
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_RECOVERY_FAILING_KIND,
    audience: 'restro',
    // The organisation: the failure is its, and the venue only holds the row.
    subjectId: stx.tenantId,
    permission: null,
    details: { phase: command.phase, types: command.types, codes: command.codes },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: PAYMENT_RECOVERY_FAILING_KIND,
    details: { alertId: id, phase: command.phase },
  })
  return accepted(null, { details: { raised: true } })
}

/** `payment_recovery.recovered`: the phase passed again, so its open alert closes by itself. */
export async function paymentRecoveryRecovered(
  stx: ServiceTx,
  command: z.infer<typeof RecoveredSchema>,
): Promise<ServiceResult> {
  const open = await openAlertOf(stx, command.phase)
  if (open === undefined) return accepted(null, { details: { closed: false } })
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
    .where(eq(alerts.id, open.id))
  await stx.log({
    kind: 'alert.done',
    reason: PAYMENT_RECOVERY_FAILING_KIND,
    details: { alertId: open.id, phase: command.phase },
  })
  return accepted(null, { details: { closed: true } })
}

/** The two commands, for the registry: the worker's alone. */
export const PAYMENT_RECOVERY_ALERT_COMMANDS = {
  'payment_recovery.failing': defineCommand({
    schema: FailingSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: paymentRecoveryFailing,
  }),
  'payment_recovery.recovered': defineCommand({
    schema: RecoveredSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: paymentRecoveryRecovered,
  }),
} as const
