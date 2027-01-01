// Whether a receipt covers the money a refund gives back (#1290): `noReceiptFor` for each way a
// card of a group payment can stand, and `refundHasNoReceipt`, its twin for the lists of refunds,
// giving the same answer for each on a real Postgres. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { PAYMENT_FINAL_STATES, paymentRefunds, payments, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { UNDONE_REASONS } from './pay-route'
import {
  noReceiptFor,
  receiptNotKnown,
  receiptNotKnownSql,
  refundHasNoReceipt,
} from './refund-receipt'

interface Case {
  readonly state: string
  readonly reason: string | null
  /** What the payment took for its bill; the card itself was charged €50.00. */
  readonly took: number | null
  readonly hold?: { readonly state?: string; readonly reason?: string | null }
  readonly noReceipt: boolean
}

const CASES: readonly Case[] = [
  // The share ended without closing its bill, or its lines are on their way back.
  { state: 'released', reason: 'share_refunded', took: null, noReceipt: true },
  { state: 'cancelling', reason: 'cancelled', took: null, noReceipt: true },
  { state: 'stranded', reason: 'check_failed', took: null, noReceipt: true },
  { state: 'not_charged', reason: 'account_gone', took: null, noReceipt: true },
  { state: 'outcome_unknown', reason: 'account_gone', took: null, noReceipt: true },
  ...UNDONE_REASONS.map((reason) => ({ state: 'isolated', reason, took: null, noReceipt: true })),
  // The share may still close its bill with this card on the receipt.
  { state: 'isolated', reason: null, took: null, noReceipt: false },
  { state: 'isolated', reason: 'share_short', took: null, noReceipt: false },
  { state: 'checked', reason: null, took: null, noReceipt: false },
  { state: 'checked', reason: null, took: 5_000, noReceipt: false },
  // The bill was closed, or may have been, before the money: a storno is still asked for.
  { state: 'closed', reason: null, took: null, noReceipt: false },
  { state: 'unconfirmed', reason: null, took: null, noReceipt: false },
  { state: 'capture_failed', reason: null, took: null, noReceipt: false },
  // The bill was closed with what the payment took: the receipt was printed.
  { state: 'closed', reason: null, took: 5_000, noReceipt: false },
  { state: 'captured', reason: null, took: 5_000, noReceipt: false },
  { state: 'not_charged', reason: 'account_gone', took: 5_000, noReceipt: false },
  // A card let go before it was charged is on no receipt, whatever the others paid for.
  {
    state: 'captured',
    reason: null,
    took: 5_000,
    hold: { reason: 'withdrawn' },
    noReceipt: true,
  },
  { state: 'checked', reason: null, took: null, hold: { reason: 'withdrawn' }, noReceipt: true },
  // A card that was not charged has no money to be on a receipt.
  {
    state: 'released',
    reason: 'share_refunded',
    took: null,
    hold: { state: 'released', reason: 'withdrawn' },
    noReceipt: false,
  },
]

const name = (one: Case) =>
  `${one.state}/${one.reason} took ${one.took}, card ${one.hold?.state ?? 'captured'}/${one.hold?.reason ?? null}`

describe('noReceiptFor', () => {
  it.each(CASES.map((one) => [name(one), one] as const))('%s', (_, one) => {
    const payment = { state: one.state, reason: one.reason, capturedMinor: one.took }
    const hold = { state: one.hold?.state ?? 'captured', reason: one.hold?.reason ?? null }
    expect(noReceiptFor(payment, hold)).toBe(one.noReceipt)
  })
})

describe.skipIf(!hasDatabase)('refundHasNoReceipt (as the restro_app role)', () => {
  let world: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('refund-receipt')
  })
  afterAll(async () => {
    await world?.close()
  })

  /** A refund of €5.00 made at the provider: of the case's card, or of the whole payment. */
  async function seed(one: Case, ofCard = true): Promise<string> {
    const id = newId('py')
    const hold = newId('ph')
    const refund = newId('rf')
    const holdState = one.hold?.state ?? 'captured'
    const own = [world.tenantId, world.venueId]
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    const ref = () => `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, captured_minor, refunded_minor, currency,
          provider_kind, shared_minor, settled_at, source, actor, job_id)
       select $1, $2, $3, s.table_id, s.id, s.service_date, 'on_bill', $5, $6, $7, 5000, 0, $8, 0,
              'EUR', 'sim-pay', 5000, case when $9 then now() end, 'restro', 'system', 'test-seed'
         from restro.sittings s where s.id = $4`,
      [
        id,
        ...own,
        sitting,
        one.state,
        one.reason,
        hash(id),
        one.took,
        (PAYMENT_FINAL_STATES as readonly string[]).includes(one.state),
      ],
    )
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor, tip_minor,
          captured_minor, refunded_minor, currency, provider_kind, provider_payment_ref, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 5000, 0, $8, 0, 'EUR', 'sim-pay', $9, now(),
               'restro', 'system', 'test-seed')`,
      [
        hold,
        ...own,
        id,
        holdState,
        one.hold?.reason ?? null,
        hash(hold),
        holdState === 'captured' ? 5_000 : null,
        ref(),
      ],
    )
    await world.owner.query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, hold_id, origin, amount_minor,
          provider_refund_ref, service_date, seen_at, source, actor, job_id)
       select $1, $2, $3, $4, $5, 'provider', 500, $6, p.service_date, now(),
              'restro', 'system', 'test-seed'
         from restro.payments p where p.id = $4`,
      [refund, ...own, id, ofCard ? hold : null, ref()],
    )
    return refund
  }
  let sitting = ''
  const readBack = async (refundId: string) => {
    const [row] = await withTenant(world.app, world.tenantId, (tx) =>
      tx
        .select({ noReceipt: refundHasNoReceipt(tx) })
        .from(paymentRefunds)
        .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
        .where(eq(paymentRefunds.id, refundId)),
    )
    return row?.noReceipt
  }

  it('answers as noReceiptFor for every case', async () => {
    const read: [string, boolean | undefined][] = []
    for (const one of CASES) {
      // One open payment a table: each case has its own sitting.
      sitting = await world.openSitting(world.tables[0] as string)
      read.push([name(one), await readBack(await seed(one))])
      await world.owner.query(
        "update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1",
        [sitting],
      )
    }
    expect(read).toEqual(CASES.map((one) => [name(one), one.noReceipt]))
  })

  it('reads in the database whether a receipt is known as the code does (#1290)', async () => {
    const both: [string, boolean, boolean][] = []
    for (const one of CASES) {
      sitting = await world.openSitting(world.tables[2] as string)
      const refundId = await seed(one)
      const [row] = await withTenant(world.app, world.tenantId, (tx) =>
        tx
          .select({ payment: payments, read: receiptNotKnownSql })
          .from(paymentRefunds)
          .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
          .where(eq(paymentRefunds.id, refundId)),
      )
      if (row === undefined) throw new Error('no payment')
      both.push([name(one), receiptNotKnown(row.payment), row.read])
      await world.owner.query(
        "update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1",
        [sitting],
      )
    }
    expect(both.filter(([, code, read]) => code !== read)).toEqual([])
    // Both answers are among the cases.
    expect(new Set(both.map(([, code]) => code))).toEqual(new Set([true, false]))
  })

  // D221: the receipt is for the other payment, whatever this one was charged and however refunded.
  it.each([
    ['of a card', true],
    ['of the whole payment', false],
  ] as const)('is true for a refund %s of a payment answered "Paid twice"', async (_, ofCard) => {
    sitting = await world.openSitting(world.tables[1] as string)
    const twice = { state: 'unconfirmed', reason: 'paid_twice', took: 5_000, noReceipt: true }
    expect(await readBack(await seed(twice, ofCard))).toBe(true)
    await world.owner.query(
      "update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1",
      [sitting],
    )
  })

  it('is false for a refund of no card, made on the whole payment', async () => {
    sitting = await world.openSitting(world.tables[1] as string)
    const ended = CASES[0] as Case
    expect(await readBack(await seed(ended, false))).toBe(false)
  })
})

describe('whether anybody knows of a receipt (#1290)', () => {
  const payment = {
    kind: 'on_bill',
    state: 'unconfirmed',
    reason: 'close_unknown' as string | null,
    receiptNumber: null as string | null,
    receiptBroughtAt: null as Date | null,
  }
  it.each([
    ['the till never proved the close', {}, true],
    ['the till refused the close', { reason: 'close_refused' }, true],
    ['the till still closes the bill', { state: 'checked', reason: null }, true],
    ['the till closed the bill', { state: 'captured', reason: null }, false],
    ['a manager says it was printed', { reason: 'receipt_printed' }, false],
    ['a manager says it was paid twice', { reason: 'paid_twice' }, false],
    ['its number is known', { receiptNumber: 'R-1' }, false],
    ['a prepayment before its receipt', { kind: 'prepayment', state: 'captured' }, true],
    [
      'a prepayment whose receipt was brought',
      { kind: 'prepayment', state: 'captured', receiptBroughtAt: new Date() },
      false,
    ],
    ['a song, which has none', { kind: 'song_request', state: 'captured' }, false],
  ] as const)('%s', (_, over, notKnown) => {
    expect(receiptNotKnown({ ...payment, ...over })).toBe(notKnown)
  })
})
