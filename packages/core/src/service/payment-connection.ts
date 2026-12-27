// Connecting a venue's payment account on the service write path (#109; D125 §The venue's side,
// D127). `payment_accounts` holds one row per venue: which provider, the provider's account (backend
// only, rule 3), the state and the checks as last read. The provider calls (a hosted onboarding
// link, reading the account back, registering the guest domain) are the worker's, outside any
// transaction; the commands here decide who may ask and record what the provider answered.
//
// - `payment_account.connect` / `.disconnect` / `.tick`: staff, with `settings.connect_payments` and
//   a sign-in of the last 15 minutes (D125 2.2). Connecting makes the row `connecting`; the worker
//   then asks the provider for the hosted link and records the account (`.started`).
// - `payment_account.return`: staff with the permission, no fresh sign-in (the hosted form can take
//   longer than 15 minutes, and the worker only reads the account back): it checks the right and
//   writes nothing; the worker reads the provider and records it (`.observed`).
// - `payment_account.observed` / `.lost` / `.domain`: the worker's, after a provider reading or an
//   account notice (D125 3.8: the notice is a nudge, the reading is the fact).
//
// Paying is paused by the account's state, not by a pause row: a venue pause would stop ordering to
// the bill too, and D125 2.4 keeps that going. `pay.start` refuses `paying_paused` in `lost_access`,
// and a held, unfinished payment is never charged because the provider refuses its capture. Losing
// access raises one alert to owners and managers (it closes when paying comes back).
//
// The provider's breaker keeps a pause of its own (`paying-pause.ts`). One about this account, whose
// access the provider refuses, ends here with it: when the account is recorded removed or closed,
// disconnected, or left behind for a new one (#1290). Its alerts close with no message.
//
// Locks: the account row is locked `FOR UPDATE` by every writer here and `FOR SHARE` by `pay.start`,
// so a disconnect and a payment starting at the same moment cannot both win. It is taken after the
// rows of the fixed order (`lock-order.ts`) and never before them.

import { randomUUID } from 'node:crypto'

import {
  alerts,
  bars,
  type DbPool,
  paymentAccounts,
  venues,
  venueTables,
  withTenant,
} from '@restro/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { type LegalDetails, readLegalDetails } from '../legal-details'
import {
  type AccountChecks,
  type AccountState,
  ALL_OWNER_TICKS,
  GONE_REASONS,
  goneReason,
  type LostReason,
  NO_CHECKS,
  type PayingReadiness,
  type PaymentTableFacts,
  payingReadiness,
  readAccountChecks,
  readEarlierAccount,
  readEarlierAccounts,
  storedEarlierAccounts,
} from '../payment-connection'
import { AccessFactsSchema } from './access-facts'
import { PAYMENT_ACCOUNT_LOST_KIND, PAYMENT_RECORD_UNREADABLE_KIND } from './alert-rules'
import { stopLivePayments } from './capture-stop-rule'
import type { ServiceTx } from './definition'
import { tableIsNotGone } from './guest-tables'
import type { PAYING_STOPPED_DETAIL } from './log'
import { openVenuePayment } from './open-payments'
import { endRefusedPause, lockPauseAlerts, payingStopped, TOLD_AT_LIFT } from './pause-alerts'
import { accepted, refused, type ServiceResult } from './results'
import { readVenueCapabilities } from './table-capabilities'

/** The permission every account action needs (D125 2.2). */
export const CONNECT_PERMISSION = 'settings.connect_payments' as const

/** Who is told about a lost account: owners and managers (they hold this, D125 2.4). */
const ALERT_PERMISSION = 'money.follow_up' as const

const ProviderKindSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
export const AccountRefSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/)

type AccountRow = typeof paymentAccounts.$inferSelect

/** The account row, locked as asked, or null when the venue has none. */
async function lockAccount(stx: ServiceTx, lock: 'update' | 'share'): Promise<AccountRow | null> {
  const [row] = await stx.tx
    .select()
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
    .for(lock)
  return row ?? null
}

/** The queue of the tables the POS gives no bar. */
const NO_BAR_QUEUE = '-'

/** A queue (a bar, or the tables with no bar) that has guest tables but no payment table yet. */
export interface QueueWithoutPaymentTable {
  /** Our `br_` id of the bar; null for the tables the POS gives no bar. */
  readonly barId: string | null
  /** The POS's name for the bar; null for the no-bar queue. */
  readonly barName: string | null
}

/** `PaymentTableFacts` with the queues that still lack a payment table, named, in the bars' order. */
export interface PaymentTableQueues extends PaymentTableFacts {
  readonly queuesMissing: readonly QueueWithoutPaymentTable[]
}

/**
 * The venue's own tables' side of "payment tables are marked" (D125 2.3, as D194 §8 amends it):
 * each bar (or the no-bar queue) that has a shown Guest table needs a Payment table. Not assigned
 * tables count for nothing, and a gone table (D195) of any tag counts nowhere.
 */
export async function paymentTableFacts(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
): Promise<PaymentTableQueues> {
  const tables = await tx
    .select({
      barId: venueTables.barId,
      tag: venueTables.tag,
      hidden: venueTables.hidden,
    })
    .from(venueTables)
    .where(and(eq(venueTables.venueId, venueId), isNull(venueTables.archivedAt), tableIsNotGone))
  // A payment table serves its bar's queue; tables with no bar share the venue's own queue.
  const queueOf = (barId: string | null) => barId ?? NO_BAR_QUEUE
  const served = new Set(tables.filter((t) => t.tag === 'payment').map((t) => queueOf(t.barId)))
  const needing = new Set(
    tables.filter((t) => t.tag === 'guest' && !t.hidden).map((t) => queueOf(t.barId)),
  )
  const missing = [...needing].filter((queue) => !served.has(queue))
  const barIds = missing.filter((queue) => queue !== NO_BAR_QUEUE)
  const named =
    barIds.length === 0
      ? []
      : await tx
          .select({ id: bars.id, name: bars.name })
          .from(bars)
          .where(and(eq(bars.venueId, venueId), inArray(bars.id, barIds)))
  const nameOf = new Map(named.map((bar) => [bar.id, bar.name] as const))
  return {
    paymentTables: tables.filter((t) => t.tag === 'payment').length,
    queuesWithoutOne: missing.length,
    queuesMissing: missing
      .map((queue) => ({
        barId: queue === NO_BAR_QUEUE ? null : queue,
        barName: queue === NO_BAR_QUEUE ? null : (nameOf.get(queue) ?? null),
      }))
      // Bars by name, the no-bar queue last: the same order on every read.
      .sort(
        (a, b) =>
          Number(a.barId === null) - Number(b.barId === null) ||
          (a.barName ?? '').localeCompare(b.barName ?? '') ||
          (a.barId ?? '').localeCompare(b.barId ?? ''),
      ),
  }
}

/** What the Table manager shows about payment tables: the queues still lacking one, and each table's bar. */
export interface PaymentTableBoard {
  readonly queuesMissing: readonly QueueWithoutPaymentTable[]
  /** Our `tb_` id of every table the POS gave a bar, with that bar. */
  readonly barOfTable: ReadonlyMap<string, { readonly id: string; readonly name: string }>
}

/** Reads the board for the signed-in person's tenant, in one transaction. */
export async function readPaymentTableBoard(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<PaymentTableBoard> {
  return withTenant(pool, tenantId, async (tx) => {
    const facts = await paymentTableFacts(tx, venueId)
    const rows = await tx
      .select({ tableId: venueTables.id, barId: bars.id, barName: bars.name })
      .from(venueTables)
      .innerJoin(bars, eq(bars.id, venueTables.barId))
      .where(and(eq(venueTables.venueId, venueId), isNull(venueTables.archivedAt)))
    return {
      queuesMissing: facts.queuesMissing,
      barOfTable: new Map(rows.map((r) => [r.tableId, { id: r.barId, name: r.barName }] as const)),
    }
  })
}

/** A venue's account as the settings and `pay.start` read it. */
export interface PayingConnection {
  /** Null when the venue never started connecting. */
  readonly state: AccountState | null
  readonly providerKind: string | null
  readonly checks: AccountChecks
  readonly checkedAt: Date | null
  readonly connectedAt: Date | null
  readonly accountName: string | null
  /** The venue's legal details (#198), or null until all four are filled in. */
  readonly legal: LegalDetails | null
  readonly readiness: PayingReadiness
}

/**
 * The venue's connection and whether paying is on (D125 2.3). `lock` takes the account row `FOR
 * SHARE` (`pay.start`), so a disconnect cannot land between the check and the payment.
 */
export async function loadPayingConnection(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
  lock: 'share' | null = null,
): Promise<PayingConnection> {
  const query = tx.select().from(paymentAccounts).where(eq(paymentAccounts.venueId, venueId))
  const [row] = await (lock === null ? query : query.for(lock))
  const checks = readAccountChecks(row?.checks)
  const state = (row?.state ?? null) as AccountState | null
  const tables = await paymentTableFacts(tx, venueId)
  const [venue] = await tx
    .select({ settings: venues.settings })
    .from(venues)
    .where(eq(venues.id, venueId))
  const legal = readLegalDetails(venue?.settings ?? {})
  return {
    state,
    providerKind: row?.providerKind ?? null,
    checks,
    checkedAt: row?.checkedAt ?? null,
    connectedAt: row?.connectedAt ?? null,
    accountName: row?.accountName ?? null,
    legal,
    readiness: payingReadiness({ state, checks, tables, legalDetails: legal }),
  }
}

/** The venue's connection for a screen: its own transaction, as the signed-in person's tenant. */
export async function readPayingConnection(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<PayingConnection> {
  return withTenant(pool, tenantId, (tx) => loadPayingConnection(tx, venueId))
}

/** What the venue's POS lets paying do (D122 §3), for the Paying section to be listed (#116). */
export interface PayingOffer {
  /** A POS serving the venue closes a bill with the card payment type and moves lines to a payment table. */
  readonly offered: boolean
  /** A POS serving the venue puts a tip on the same receipt. */
  readonly tips: boolean
}

/** Whether paying is offered at the venue at all: never at a venue no POS serves. */
export async function readPayingOffer(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<PayingOffer> {
  const pos = await withTenant(pool, tenantId, (tx) => readVenueCapabilities(tx, venueId))
  return {
    offered: pos.some(
      (capabilities) => capabilities.closeWithPaymentType && capabilities.moveLinesToTable,
    ),
    tips: pos.some((capabilities) => capabilities.recordTipOnClose),
  }
}

// ---------------------------------------------------------------------------------------------
// The lost-access alert

/**
 * The open alert about a lost account, locked, or null. A command that may write it calls this
 * before it locks the account: alerts come before the account everywhere else (`payment.account_gone`
 * and the pause hold theirs when they take it), so the other way round can end in a deadlock.
 */
async function openLostAlert(stx: ServiceTx): Promise<{ readonly id: string } | null> {
  stx.rows.claim('alert', [`${PAYMENT_ACCOUNT_LOST_KIND}:${stx.venueId}`])
  const [open] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_ACCOUNT_LOST_KIND),
        isNull(alerts.doneAt),
      ),
    )
    .for('update')
  return open ?? null
}

/** The open alert, if there is one, says why paying stopped; nothing is raised when there is none. */
async function updateLostAlertReason(
  stx: ServiceTx,
  reason: LostReason,
  providerKind: string,
): Promise<void> {
  const open = await openLostAlert(stx)
  if (open === null) return
  await stx.tx
    .update(alerts)
    .set({ details: { reason, providerKind }, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(alerts.id, open.id))
}

/** One alert for owners and managers, once while it stays open. No amount, no guest data. */
async function raiseLostAlert(
  stx: ServiceTx,
  reason: LostReason,
  providerKind: string,
): Promise<void> {
  const open = await openLostAlert(stx)
  if (open !== null) {
    await stx.tx
      .update(alerts)
      .set({ details: { reason, providerKind }, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(alerts.id, open.id))
    return
  }
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_ACCOUNT_LOST_KIND,
    audience: 'venue',
    subjectId: stx.venueId,
    permission: ALERT_PERMISSION,
    details: { reason, providerKind },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: PAYMENT_ACCOUNT_LOST_KIND,
    details: { alertId: id },
  })
}

/**
 * Closes the alert once the account is back or the owner disconnected on purpose. While a pause of
 * paying stands it closes with no message, and the pause's lift says that paying is back.
 */
async function closeLostAlert(stx: ServiceTx, underPause: boolean): Promise<void> {
  const open = await openLostAlert(stx)
  if (open === null) return
  await stx.tx
    .update(alerts)
    .set({
      doneAt: sql`now()`,
      doneBy: stx.provenance.actor,
      via: stx.via,
      nextRepeatAt: null,
      ...(underPause
        ? { details: sql`${alerts.details} || ${JSON.stringify(TOLD_AT_LIFT)}::jsonb` }
        : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(alerts.id, open.id))
  await stx.log({
    kind: 'alert.done',
    reason: PAYMENT_ACCOUNT_LOST_KIND,
    details: { alertId: open.id, resolved: true },
  })
}

// ---------------------------------------------------------------------------------------------
// An earlier account that cannot be read (#1290)

/** The alerts an account command may write: claimed before the account (the lock order). */
const ACCOUNT_ALERTS = [PAYMENT_ACCOUNT_LOST_KIND, PAYMENT_RECORD_UNREADABLE_KIND] as const

/**
 * Tells Restro's team, once per venue, that the record of an earlier account cannot be read: the
 * writers here keep it as it is, but a removal there finds no venue until someone looks. The caller
 * claimed the alert and holds the account, so two at once raise one.
 */
async function tellUnreadable(stx: ServiceTx, checks: AccountChecks): Promise<void> {
  if (!readEarlierAccounts(checks).unreadable) return
  const [told] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.venueId, stx.venueId), eq(alerts.kind, PAYMENT_RECORD_UNREADABLE_KIND)))
    .limit(1)
  if (told !== undefined) return
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_RECORD_UNREADABLE_KIND,
    audience: 'restro',
    subjectId: stx.venueId,
    permission: null,
    details: {},
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: PAYMENT_RECORD_UNREADABLE_KIND,
    details: { alertId: id },
  })
}

// ---------------------------------------------------------------------------------------------
// Staff: connect, return, disconnect, tick

/** `payment_account.connect`'s payload. */
export const ConnectSchema = z.strictObject({
  type: z.literal('payment_account.connect'),
  providerKind: ProviderKindSchema,
})

/**
 * `payment_account.connect`: makes the venue's account `connecting`, to start the provider's hosted
 * form or to come back to it (refresh, or "Reconnect" after lost access). A venue that already
 * takes card payments is refused. An account that is still there keeps its reference, so a refresh
 * continues the same account; one the venue took Restro's access from is left behind and the next
 * link makes a new account (D125 2.5), which starts with no pause about the account before it.
 */
export async function connectAccount(
  stx: ServiceTx,
  command: z.infer<typeof ConnectSchema>,
): Promise<ServiceResult> {
  const pauseAlerts = await lockPauseAlerts(stx, ACCOUNT_ALERTS)
  let row = await lockAccount(stx, 'update')
  if (row === null) {
    // Two first presses at once both find no row: one inserts, the other waits for it, does
    // nothing, and carries on with the row the first made (locked, as every writer here does).
    const inserted = await stx.tx
      .insert(paymentAccounts)
      .values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        providerKind: command.providerKind,
        accountRef: null,
        state: 'connecting',
        checks: { ...NO_CHECKS, connectAttempt: randomUUID() },
        ...stx.provenance,
      })
      .onConflictDoNothing({ target: [paymentAccounts.tenantId, paymentAccounts.venueId] })
      .returning({ venueId: paymentAccounts.venueId })
    if (inserted.length > 0) {
      await stx.log({
        kind: 'settings.changed',
        reason: 'payments_connect',
        toState: 'connecting',
      })
      return accepted(null, { details: { state: 'connecting', changed: true } })
    }
    row = await lockAccount(stx, 'update')
    if (row === null) return refused(null, 'account_missing')
  }

  const checks = readAccountChecks(row.checks)
  await tellUnreadable(stx, checks)
  if (row.state === 'connected' && checks.cardPayments) {
    return refused(null, 'already_connected')
  }
  if (row.state === 'connected') {
    // Connected but the provider still asks for something: a fresh link for the same account.
    return accepted(null, { details: { state: 'connected', changed: false } })
  }
  if (row.state === 'connecting' && row.providerKind === command.providerKind) {
    return accepted(null, { details: { state: 'connecting', changed: false } })
  }

  const sameProvider = row.providerKind === command.providerKind
  // An account the venue took Restro's access from, or closed, is never used again, whatever state
  // the row has reached since (a disconnect keeps the mark): the next link makes a new account
  // (D125 2.5).
  const abandoned = goneReason(checks.lostReason) !== null
  const keepRef = sameProvider && !abandoned
  await stx.tx
    .update(paymentAccounts)
    .set({
      providerKind: command.providerKind,
      accountRef: keepRef ? row.accountRef : null,
      accountName: keepRef ? row.accountName : null,
      state: 'connecting',
      // The till's tick belongs to the venue; the account's own checks start again. The guest host
      // is the web app's, not the account's, and a registration stays with the account it was made
      // for: both are kept on the same account, and only the registration goes with a new one.
      checks: {
        ...NO_CHECKS,
        connectAttempt: randomUUID(),
        guestHost: checks.guestHost,
        domainHost: keepRef ? checks.domainHost : null,
        platformRef: keepRef ? checks.platformRef : null,
        // The account left behind keeps its own mark (D213 §3): a payment may still be open there.
        // An entry that cannot be read is no account to replace: it stays as it is stored.
        earlierAccounts:
          keepRef || row.accountRef === null
            ? checks.earlierAccounts
            : [
                ...storedEarlierAccounts(checks).filter((entry) => {
                  const earlier = readEarlierAccount(entry)
                  return (
                    earlier === null ||
                    earlier.providerKind !== row.providerKind ||
                    earlier.accountRef !== row.accountRef
                  )
                }),
                {
                  providerKind: row.providerKind,
                  accountRef: row.accountRef,
                  removedAt: abandoned ? (await stx.dbNow()).toISOString() : null,
                  removedSeq: abandoned ? checks.lostSeq : null,
                },
              ],
        // The provider's own settings start again with the account: the emails tick and the public
        // details tick (#883) are both about what stands in the provider's account, not the venue's
        // till, so both are asked again.
        ticks: {
          cardTypeInTill: checks.ticks.cardTypeInTill,
          receiptEmailsOff: null,
          publicDetails: null,
        },
      },
      checkedAt: null,
      connectedAt: null,
      ...(keepRef ? {} : await endRefusedPause(stx, pauseAlerts, row)),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  await stx.log({
    kind: 'settings.changed',
    reason: 'payments_connect',
    fromState: row.state,
    toState: 'connecting',
  })
  return accepted(null, { details: { state: 'connecting', changed: true } })
}

/** `payment_account.return`'s payload. */
export const ReturnSchema = z.strictObject({ type: z.literal('payment_account.return') })

/**
 * `payment_account.return`: the owner came back from the provider's form. It only checks that
 * there is an account to read; the worker reads it and records what it finds.
 */
export async function returnFromProvider(stx: ServiceTx): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'share')
  if (
    row === null ||
    row.accountRef === null ||
    (row.state !== 'connecting' && row.state !== 'connected')
  ) {
    return refused(null, 'not_connecting')
  }
  return accepted(null, { details: { state: row.state, changed: false } })
}

/** `payment_account.disconnect`'s payload. */
export const DisconnectSchema = z.strictObject({ type: z.literal('payment_account.disconnect') })

/**
 * `payment_account.disconnect`: the owner stops Restro using the account. Refused while any
 * payment of the venue is open (`openVenuePayment`; D125 2.4: wait until no guest is mid-payment),
 * and the refusal says which, by the name the deletion of a venue uses. A refund still on its way doesn't hold it back: the worker sends and reads it after. The account
 * stays the venue's own at the provider; Restro keeps its reference so a later refund or dispute
 * notice still finds the venue. A pause because the provider refuses this account ends with it.
 */
export async function disconnectAccount(stx: ServiceTx): Promise<ServiceResult> {
  const pauseAlerts = await lockPauseAlerts(stx, ACCOUNT_ALERTS)
  const row = await lockAccount(stx, 'update')
  if (row === null || row.state === 'disconnected') {
    return accepted(null, { details: { state: 'disconnected', changed: false } })
  }
  const open = await openVenuePayment(stx.tx, stx.venueId)
  if (open !== null) return refused(null, 'payment_in_flight', { ...open })
  await tellUnreadable(stx, readAccountChecks(row.checks))
  await stx.tx
    .update(paymentAccounts)
    .set({
      state: 'disconnected',
      ...(await endRefusedPause(stx, pauseAlerts, row)),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  await closeLostAlert(stx, false)
  await stx.log({
    kind: 'settings.changed',
    reason: 'payments_disconnect',
    fromState: row.state,
    toState: 'disconnected',
  })
  return accepted(null, { details: { state: 'disconnected', changed: true } })
}

/** `payment_account.tick`'s payload. */
export const TickCheckSchema = z.strictObject({
  type: z.literal('payment_account.tick'),
  // Every tick the owner can set, the readiness checks and the notes alike (`ALL_OWNER_TICKS`):
  // what a tick means is the settings screen's business, and this command stores any of them the
  // same way. A note tick is not in `payingReadiness`, so ticking one turns nothing on.
  check: z.enum(ALL_OWNER_TICKS),
  done: z.boolean(),
})

/**
 * `payment_account.tick`: the owner says a check the platform cannot read is done, or takes it
 * back (D125 2.3). Stored with who and when, and logged as a record. The default is not done.
 */
export async function tickCheck(
  stx: ServiceTx,
  command: z.infer<typeof TickCheckSchema>,
): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'update')
  if (row === null) return refused(null, 'account_missing')
  const checks = readAccountChecks(row.checks)
  const before = checks.ticks[command.check]
  if ((before !== null) === command.done) {
    return accepted(null, { details: { check: command.check, done: command.done, changed: false } })
  }
  const tick = command.done
    ? { at: (await stx.dbNow()).toISOString(), by: stx.provenance.actor }
    : null
  await stx.tx
    .update(paymentAccounts)
    .set({
      checks: { ...checks, ticks: { ...checks.ticks, [command.check]: tick } },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  await stx.log({
    kind: 'settings.changed',
    reason: 'payments_check',
    details: { check: command.check, done: command.done },
  })
  return accepted(null, { details: { check: command.check, done: command.done, changed: true } })
}

// ---------------------------------------------------------------------------------------------
// Worker: what the provider answered

/** `payment_account.started`'s payload: the provider made, or continued, this account. */
export const StartedSchema = z.strictObject({
  type: z.literal('payment_account.started'),
  accountRef: AccountRefSchema,
  /** The guest page's host, for wallets (D125 3.6); null when the web app named none. */
  guestHost: z.hostname().nullable(),
})

/** `payment_account.started`: records the provider's account on the `connecting` row. */
export async function accountStarted(
  stx: ServiceTx,
  command: z.infer<typeof StartedSchema>,
): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'update')
  if (row === null || (row.state !== 'connecting' && row.state !== 'connected')) {
    return refused(null, 'not_connecting')
  }
  if (row.accountRef !== null && row.accountRef !== command.accountRef) {
    return refused(null, 'account_mismatch')
  }
  const checks = readAccountChecks(row.checks)
  if (row.accountRef === command.accountRef && checks.guestHost === command.guestHost) {
    return accepted(null, { details: { state: row.state, changed: false } })
  }
  await stx.tx
    .update(paymentAccounts)
    .set({
      accountRef: command.accountRef,
      checks: { ...checks, guestHost: command.guestHost },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return accepted(null, { details: { state: row.state, changed: true } })
}

/** `payment_account.observed`'s payload: one complete reading of the provider's account. */
export const ObservedSchema = z.strictObject({
  type: z.literal('payment_account.observed'),
  accountRef: AccountRefSchema,
  canTakePayments: z.boolean(),
  missing: z.array(z.string().min(1).max(200)).max(100),
  /** The owner came back from the hosted form (not a notice): the account is then `connected`. */
  afterReturn: z.boolean(),
  /** The guest page's host the web app named on this return, or null (a notice names none). */
  guestHost: z.hostname().nullable(),
  /** The account's name as the provider shows it, or null when it has none (D125 2.1). */
  displayName: z.string().min(1).max(200).nullable(),
})

/**
 * `payment_account.observed`: the account as the provider says it is now (D125 3.8). A reading
 * after the owner's return connects the account; a later reading that shows card payments gone
 * from an account that had them pauses paying and tells owners and managers (D125 2.4); one that
 * shows them back lifts that pause. A venue that disconnected is only kept up to date.
 */
export async function accountObserved(
  stx: ServiceTx,
  command: z.infer<typeof ObservedSchema>,
): Promise<ServiceResult> {
  await openLostAlert(stx)
  stx.rows.claim('alert', [`${PAYMENT_RECORD_UNREADABLE_KIND}:${stx.venueId}`])
  const row = await lockAccount(stx, 'update')
  if (row === null || row.accountRef !== command.accountRef) {
    return refused(null, 'account_unknown')
  }
  const checks = readAccountChecks(row.checks)
  await tellUnreadable(stx, checks)
  const read = { cardPayments: command.canTakePayments, missing: command.missing }
  let state = row.state as AccountState
  let lostReason: LostReason | null = checks.lostReason

  if (state === 'connecting') {
    if (command.afterReturn || command.canTakePayments) state = 'connected'
  } else if (state === 'connected') {
    if (checks.cardPayments && !command.canTakePayments) {
      state = 'lost_access'
      lostReason = 'account_restricted'
    }
  } else if (state === 'lost_access') {
    if (lostReason === 'account_restricted' && command.canTakePayments) {
      state = 'connected'
      lostReason = null
    }
  }

  // Logged first: a restriction's entry is what the payments it stops point at (`stop-cause.ts`).
  const logged =
    state === row.state
      ? null
      : await stx.log({
          kind: 'settings.changed',
          reason: state === 'lost_access' ? 'payments_lost' : 'payments_connected',
          fromState: row.state,
          toState: state,
          ...(state === 'lost_access'
            ? { details: { providerKind: row.providerKind, ...payingStopped(row, checks) } }
            : {}),
        })
  const gone = goneReason(checks.lostReason) !== null

  const next: AccountChecks = {
    ...checks,
    ...read,
    guestHost: command.guestHost ?? checks.guestHost,
    // Removed or closed is kept through every later reading and any state: only a new account
    // ends it.
    lostReason: gone ? checks.lostReason : state === 'lost_access' ? lostReason : null,
    lostSeq:
      gone || (state === 'lost_access' && state === row.state)
        ? checks.lostSeq
        : state === 'lost_access'
          ? (logged?.seq ?? null)
          : null,
  }
  const accountName = command.displayName ?? row.accountName
  const changed =
    state !== row.state ||
    JSON.stringify(next) !== JSON.stringify(checks) ||
    accountName !== row.accountName ||
    (state === 'connected' && row.connectedAt === null)
  if (changed) {
    await stx.tx
      .update(paymentAccounts)
      .set({
        state,
        checks: next,
        accountName,
        checkedAt: sql`now()`,
        connectedAt:
          state === 'connected' && row.connectedAt === null ? sql`now()` : row.connectedAt,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(paymentAccounts.venueId, stx.venueId))
  }
  if (state !== row.state) {
    if (state === 'lost_access') {
      await raiseLostAlert(stx, 'account_restricted', row.providerKind)
      // As a pause does: what was open when paying stopped is never charged (#1290, D214).
      await stopLivePayments(stx, {
        providerKind: row.providerKind,
        accountRef: row.accountRef,
        checks: next,
        pausedAt: row.payingPausedAt,
        pausedSeq: row.payingPausedSeq,
        breaker: row.breaker,
      })
    }
    // The account is back, whether it recovered by itself or the owner reconnected; paying is too,
    // unless a pause for the provider or for Restro's key still stands.
    if (state === 'connected') await closeLostAlert(stx, row.payingPausedAt !== null)
  }
  return accepted(null, { details: { state, changed, cardPayments: command.canTakePayments } })
}

/** `payment_account.lost`'s payload. */
export const LostSchema = z.strictObject({
  type: z.literal('payment_account.lost'),
  accountRef: AccountRefSchema,
  /** The venue removed Restro (the provider's message), or closed the account (its own reading). */
  reason: z.enum(GONE_REASONS).optional(),
  /** For a closed account: what the three reads answered, for the Log. */
  facts: AccessFactsSchema.optional(),
  /** The provider's message that said so; left out where a read found it. */
  notice: z
    .strictObject({
      /** The message's own id at the provider. */
      eventId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/),
      /** When it happened by the provider's clock, or null for a message stored without it. */
      providerAt: z.iso.datetime({ offset: true }).nullable(),
      /** When Restro received the message. */
      receivedAt: z.iso.datetime({ offset: true }),
    })
    .optional(),
})

/** Which of the venue's accounts a removal was at. */
type RemovedAccount = 'current' | 'disconnected' | 'earlier'

/**
 * The one Log entry of a removal, whichever account it was at (#1290): what each payment that ended
 * because of it points at. It names the provider and its message, never the account.
 */
async function logRemoval(
  stx: ServiceTx,
  command: z.infer<typeof LostSchema>,
  account: RemovedAccount,
  row: { readonly providerKind: string; readonly fromState?: string; readonly toState?: string },
  stopped: { readonly [PAYING_STOPPED_DETAIL]?: true } = {},
): Promise<number> {
  const { reason = 'access_removed', notice, facts } = command
  const { providerKind, ...states } = row
  const entry = await stx.log({
    kind: 'payment_account.removed',
    reason,
    ...states,
    details: {
      account,
      providerKind,
      ...(notice === undefined
        ? {}
        : {
            noticeId: notice.eventId,
            providerAt: notice.providerAt,
            receivedAt: notice.receivedAt,
          }),
      ...facts,
      ...stopped,
    },
  })
  return entry.seq
}

/**
 * `payment_account.lost`: the venue took Restro's access away at the provider (D125 2.4). Paying
 * pauses at once and owners and managers are alerted, offering "Reconnect". It is not undone by a
 * later reading: only a new connection brings it back. An account the provider reads as closed is
 * over the same way, with its own reason (D214): whichever of the two is recorded first stands, and
 * the other changes nothing. A pause because the provider refuses this account ends with it: the
 * account's own alert says why paying stopped. A removal at an account the venue used
 * before the one it has now is marked on that account alone (D213 §3): paying at the account now
 * goes on, and nobody is alerted.
 */
export async function accountLost(
  stx: ServiceTx,
  command: z.infer<typeof LostSchema>,
): Promise<ServiceResult> {
  const { reason = 'access_removed' } = command
  const pauseAlerts = await lockPauseAlerts(stx, ACCOUNT_ALERTS)
  const row = await lockAccount(stx, 'update')
  if (row === null) return refused(null, 'account_unknown')
  const checks = readAccountChecks(row.checks)
  await tellUnreadable(stx, checks)
  if (row.accountRef !== command.accountRef) return earlierAccountLost(stx, row, checks, command)
  // Already marked: nothing more to record, pause or tell.
  if (goneReason(checks.lostReason) !== null) {
    return accepted(null, { details: { state: row.state, changed: false } })
  }
  // The venue disconnected first: nothing to pause or alert, but the account is abandoned all the
  // same, so a later Connect makes a new one.
  if (row.state === 'disconnected') {
    const lostSeq = await logRemoval(stx, command, 'disconnected', {
      providerKind: row.providerKind,
    })
    await stx.tx
      .update(paymentAccounts)
      .set({
        checks: { ...checks, cardPayments: false, lostReason: reason, lostSeq },
        checkedAt: sql`now()`,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(paymentAccounts.venueId, stx.venueId))
    return accepted(null, { details: { state: row.state, changed: true } })
  }
  const lostSeq = await logRemoval(
    stx,
    command,
    'current',
    { providerKind: row.providerKind, fromState: row.state, toState: 'lost_access' },
    payingStopped(row, checks),
  )
  await stx.tx
    .update(paymentAccounts)
    .set({
      state: 'lost_access',
      checks: { ...checks, cardPayments: false, lostReason: reason, lostSeq },
      checkedAt: sql`now()`,
      ...(await endRefusedPause(stx, pauseAlerts, row)),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  // Nobody is told "card payments are paused" unless paying was on: an account still being
  // connected, or connected but never allowed to take cards, had nothing to pause. It is still
  // abandoned (the mark above), and an alert already open (the account was restricted before the
  // owner started to reconnect) now says the real reason.
  if ((row.state === 'connected' && checks.cardPayments) || row.state === 'lost_access') {
    await raiseLostAlert(stx, reason, row.providerKind)
  } else {
    await updateLostAlertReason(stx, reason, row.providerKind)
  }
  return accepted(null, { details: { state: 'lost_access', changed: true } })
}

/**
 * The removal at an account the venue used before (`accountLost`): its own mark and entry, nothing
 * else.
 */
async function earlierAccountLost(
  stx: ServiceTx,
  row: AccountRow,
  checks: AccountChecks,
  command: z.infer<typeof LostSchema>,
): Promise<ServiceResult> {
  const there = readEarlierAccounts(checks).accounts.filter(
    (earlier) => earlier.accountRef === command.accountRef,
  )
  if (there.length === 0) {
    // The refusal takes the alert `accountLost` raised back with it, and this removal is just the
    // one that found no venue because a record cannot be read: so it is raised again after it, and
    // it alone. The refusal let go of the locks too, so they are taken again, in the same order.
    if (readEarlierAccounts(checks).unreadable) {
      stx.keepOnRefusal(async () => {
        await lockPauseAlerts(stx, ACCOUNT_ALERTS)
        const now = await lockAccount(stx, 'update')
        if (now !== null) await tellUnreadable(stx, readAccountChecks(now.checks))
      })
    }
    return refused(null, 'account_unknown')
  }
  const unmarked = there.find((earlier) => earlier.removedAt === null)
  if (unmarked !== undefined) {
    const removedAt = (await stx.dbNow()).toISOString()
    const removedSeq = await logRemoval(stx, command, 'earlier', {
      providerKind: unmarked.providerKind,
    })
    // An entry that cannot be read goes back as it is stored.
    const marked = storedEarlierAccounts(checks).map((entry) => {
      const earlier = readEarlierAccount(entry)
      return earlier?.accountRef === command.accountRef && earlier.removedAt === null
        ? { ...(entry as object), removedAt, removedSeq }
        : entry
    })
    await stx.tx
      .update(paymentAccounts)
      .set({
        checks: { ...checks, earlierAccounts: marked },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(paymentAccounts.venueId, stx.venueId))
  }
  const changed = unmarked !== undefined
  return accepted(null, { details: { state: row.state, changed, earlier: true } })
}

/** `payment_account.platform`'s payload: which of Restro's accounts the venue's belongs to. */
export const PlatformSchema = z.strictObject({
  type: z.literal('payment_account.platform'),
  accountRef: AccountRefSchema,
  platformRef: AccountRefSchema,
})

/** `payment_account.platform`: remembers Restro's own account once, never over a stored one. */
export async function platformRecorded(
  stx: ServiceTx,
  command: z.infer<typeof PlatformSchema>,
): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'update')
  if (row === null || row.accountRef !== command.accountRef) {
    return refused(null, 'account_unknown')
  }
  const checks = readAccountChecks(row.checks)
  if (checks.platformRef !== null) return accepted(null, { details: { changed: false } })
  await stx.tx
    .update(paymentAccounts)
    .set({
      checks: { ...checks, platformRef: command.platformRef },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return accepted(null, { details: { changed: true } })
}

/** `payment_account.watched`'s payload. */
export const WatchedSchema = z.strictObject({
  type: z.literal('payment_account.watched'),
  accountRef: AccountRefSchema,
  /** The stamp the worker read: another worker that stamped since has the look to itself. */
  previous: z.iso.datetime({ offset: true }).nullable(),
  /** When the account was last known to answer, or is being looked at now. */
  at: z.iso.datetime({ offset: true }),
})

/**
 * `payment_account.watched`: the slow watch's stamp (#1290), written before the account is read, so
 * a worker that starts again, or stops halfway, does not read it again the same day.
 */
export async function accountWatched(
  stx: ServiceTx,
  command: z.infer<typeof WatchedSchema>,
): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'update')
  if (row === null || row.accountRef !== command.accountRef || row.state !== 'connected') {
    return refused(null, 'account_unknown')
  }
  const checks = readAccountChecks(row.checks)
  if (checks.accessCheckedAt !== command.previous) {
    return accepted(null, { details: { changed: false } })
  }
  await stx.tx
    .update(paymentAccounts)
    .set({
      checks: { ...checks, accessCheckedAt: command.at },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return accepted(null, { details: { changed: true } })
}

/** `payment_account.domain`'s payload: the guest page's host was registered for wallets. */
export const DomainSchema = z.strictObject({
  type: z.literal('payment_account.domain'),
  accountRef: AccountRefSchema,
  host: z.hostname(),
})

/** `payment_account.domain`: remembers which host is registered, so it is not asked again. */
export async function domainRegistered(
  stx: ServiceTx,
  command: z.infer<typeof DomainSchema>,
): Promise<ServiceResult> {
  const row = await lockAccount(stx, 'update')
  if (row === null || row.accountRef !== command.accountRef) {
    return refused(null, 'account_unknown')
  }
  const checks = readAccountChecks(row.checks)
  if (checks.domainHost === command.host) {
    return accepted(null, { details: { changed: false } })
  }
  await stx.tx
    .update(paymentAccounts)
    .set({
      checks: { ...checks, domainHost: command.host },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return accepted(null, { details: { changed: true } })
}
