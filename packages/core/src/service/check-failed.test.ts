// What Tonight says of a card payment Restro stopped before its close (#1516), on a real Postgres
// and as the restro_app role: what it reads for it, who learns it, and the alert that closes when the
// card turns out to be charged. The payments' own roads to the alert are in the worker's tests.
// Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { quietReceivers } from './alert-rules'
import { applyService } from './apply-service'
import { paymentsWithChargedCard } from './check-failed'
import type { ServiceActor } from './context'
import { readTonight, type ServiceCommand } from './index'
import { chargedAfterNotCharged } from './late-answer'

const CHECK_FAILED = 'payment_check_failed'
const RELEASE_REFUSED = 'payment_release_refused'
const DAY = '2026-12-20'
const SEED = `'restro', 'system', 'test-seed'`

describe.skipIf(!hasDatabase)('a card payment stopped before its close', () => {
  let world: ServiceWorld
  let owner: ServiceActor
  let sittingId: string

  const run = (text: string, values: unknown[] = []) => world.owner.query(text, values)
  const tableId = () => world.tables[0] as string

  beforeAll(async () => {
    world = await openServiceWorld('check-failed')
    owner = await asUser(await world.addUser('owner'))
    sittingId = await world.openSitting(tableId(), DAY)
  })
  afterAll(async () => {
    await world?.close()
  })
  beforeEach(async () => {
    await run('delete from restro.alerts where venue_id = $1', [world.venueId])
  })

  const asUser = async (userId: string): Promise<ServiceActor> => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })

  async function addAlert(kind: string, paymentId: string, details: Record<string, unknown> = {}) {
    await run(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'venue', $6, $7, $8::jsonb, ${SEED})`,
      [
        newId('al'),
        world.tenantId,
        world.venueId,
        DAY,
        kind,
        paymentId,
        kind === CHECK_FAILED ? 'alerts.answer' : 'money.follow_up',
        JSON.stringify({ paymentId, tableId: tableId(), amountMinor: 4000, ...details }),
      ],
    )
  }

  /** A payment stopped before its close, with its open alert, and its cards if several pay. */
  async function addStopped({
    state = 'released',
    cards = [] as readonly (number | null)[],
    alert = {} as Record<string, unknown>,
  } = {}) {
    const id = newId('py')
    const settledAt = state === 'cancelling' ? null : new Date()
    await run(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, shared_minor, currency, provider_kind, provider_account_ref,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, $8, 4000, 0, $9, 'EUR', 'sim-pay',
               'simacct_check', $10, ${SEED})`,
      [
        id,
        world.tenantId,
        world.venueId,
        tableId(),
        sittingId,
        DAY,
        state,
        createHash('sha256').update(id).digest('hex'),
        cards.length === 0 ? null : 4000,
        settledAt,
      ],
    )
    for (const chargedMinor of cards) {
      const holdId = newId('ph')
      await run(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            captured_minor, currency, provider_kind, provider_account_ref, settled_at,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 2000, 0, $7, 'EUR', 'sim-pay', 'simacct_check', now(),
                 ${SEED})`,
        [
          holdId,
          world.tenantId,
          world.venueId,
          id,
          chargedMinor === null ? 'released' : 'captured',
          createHash('sha256').update(holdId).digest('hex'),
          chargedMinor,
        ],
      )
    }
    await addAlert(CHECK_FAILED, id, alert)
    return id
  }

  async function alertsOnTonight(actor: ServiceActor = owner) {
    const read = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
      now: new Date(`${DAY}T21:00:00.000Z`),
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.tonight.alerts
  }
  /** How many statements one read of Tonight sends. */
  async function counted(actor: ServiceActor = owner) {
    const spy = vi.spyOn(pg.Client.prototype, 'query')
    try {
      await alertsOnTonight(actor)
      return spy.mock.calls.length
    } finally {
      spy.mockRestore()
    }
  }
  const caseOf = async (paymentId: string) =>
    (await alertsOnTonight()).find((one) => one.subjectId === paymentId)?.checkFailed

  describe('what Tonight reads', () => {
    it('says "charged" before any reason the alert keeps, and only for the payment it is of', async () => {
      const refused = { reason: 'access_refused', providerKind: 'sim-pay' }
      const expected = [
        [await addStopped({ cards: [null, 2000] }), 'charged'],
        [await addStopped({ cards: [2000, null], alert: { reason: 'paying_paused' } }), 'charged'],
        [await addStopped({ cards: [2000, null], alert: refused }), 'charged_pos'],
        [
          await addStopped({ cards: [2000, null], alert: { reason: 'access_removed' } }),
          'charged_pos',
        ],
        [await addStopped({ cards: [null, null] }), 'not_charged'],
        [await addStopped(), 'not_charged'],
        [await addStopped({ alert: refused }), 'access_refused'],
        [await addStopped({ alert: { reason: 'access_removed' } }), 'access_removed'],
      ] as const
      for (const [id, said] of expected) expect(await caseOf(id), id).toBe(said)
    })

    it('says it of no other alert', async () => {
      await addAlert(RELEASE_REFUSED, await addStopped({ cards: [2000] }))
      const other = (await alertsOnTonight()).find((one) => one.kind === RELEASE_REFUSED)
      expect(other).toBeDefined()
      expect(other).not.toHaveProperty('checkFailed')
    })

    it('takes the same number of statements, however many such alerts there are', async () => {
      await addStopped({ cards: [2000, null] })
      const one = await counted()
      for (const cards of [[2000], [null], [], [2000, 2000]]) await addStopped({ cards })
      expect((await alertsOnTonight()).map((each) => each.checkFailed).sort()).toEqual([
        'charged',
        'charged',
        'charged',
        'not_charged',
        'not_charged',
      ])
      expect(await counted()).toBe(one)
    })

    it('tells nothing of it to a person who does not see the alert, and reads nothing for them', async () => {
      const userId = await world.addUser('member')
      await world.addStaff(['tables.open_close'], userId)
      const nobody = await asUser(userId)
      const withNone = await counted(nobody)
      await addStopped({ cards: [2000] })
      expect(await alertsOnTonight(nobody)).toEqual([])
      expect(await counted(nobody)).toBe(withNone)
    })

    it('reads the cards of the payments asked about, and of no other', async () => {
      const asked = await addStopped({ cards: [2000] })
      const other = await addStopped({ cards: [2000] })
      const read = (ids: readonly string[]) =>
        paymentsWithChargedCard(drizzle(world.owner), world.venueId, ids)
      expect(await read([asked])).toEqual(new Set([asked]))
      expect(await read([asked, other])).toEqual(new Set([asked, other]))
    })

    // As the owner role, which no row rule of the database narrows: the venue is the read's own.
    it('reads nothing of a payment of another venue', async () => {
      const asked = await addStopped({ cards: [2000] })
      const another = newId('vn')
      expect(await paymentsWithChargedCard(drizzle(world.owner), another, [asked])).toEqual(
        new Set(),
      )
    })
  })

  describe('the provider refuses to release the hold', () => {
    const refuses = async (paymentId: string, code: string) => {
      const { result } = await applyService(
        world.app,
        { type: 'payment.release_refused', paymentId, code } as ServiceCommand,
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `job-${randomUUID()}`,
        },
      )
      expect(result).toMatchObject({ status: 'accepted' })
    }
    const openOf = async (paymentId: string) =>
      (
        await run(
          `select kind from restro.alerts
            where subject_id = $1 and done_at is null order by kind`,
          [paymentId],
        )
      ).rows.map((row) => row.kind)
    /** Every alert about the refused release, the earlier first. */
    const releaseRefusedOf = async (paymentId: string) =>
      (
        await run(
          `select id, details->>'code' as code, details, raised_at, done_at, done_by
             from restro.alerts where subject_id = $1 and kind = $2
            order by done_at nulls last`,
          [paymentId, RELEASE_REFUSED],
        )
      ).rows
    const closeReleaseRefused = (paymentId: string) =>
      run(
        `update restro.alerts set done_at = now(), done_by = 'system'
          where subject_id = $1 and kind = $2`,
        [paymentId, RELEASE_REFUSED],
      )

    it('because the card is charged: "the guests can pay again" closes as the other opens', async () => {
      const id = await addStopped({ state: 'cancelling' })
      await refuses(id, 'already_captured')
      expect(await openOf(id)).toEqual([RELEASE_REFUSED])
      const { rows } = await run(
        `select count(distinct at)::int as moments from (
           select done_at as at from restro.alerts where subject_id = $1 and kind = $2
           union all
           select raised_at from restro.alerts where subject_id = $1 and kind = $3) as both_rows`,
        [id, CHECK_FAILED, RELEASE_REFUSED],
      )
      expect(rows).toEqual([{ moments: 1 }])
      // The closed row says who closed it.
      const closed = await run(
        'select done_by, details from restro.alerts where subject_id = $1 and kind = $2',
        [id, CHECK_FAILED],
      )
      expect(closed.rows).toMatchObject([{ done_by: 'system', details: { paymentId: id } }])
    })

    it('for any other reason: nothing was charged, and the alert stays', async () => {
      const id = await addStopped({ state: 'cancelling' })
      await refuses(id, 'not_supported')
      expect(await openOf(id)).toEqual([CHECK_FAILED, RELEASE_REFUSED])
    })

    it('for another reason first and a charged card next: it closes then, once', async () => {
      const id = await addStopped({ state: 'cancelling' })
      await refuses(id, 'not_supported')
      await refuses(id, 'already_captured')
      expect(await openOf(id)).toEqual([RELEASE_REFUSED])
      const replaced = await releaseRefusedOf(id)
      await refuses(id, 'already_captured')
      expect(await openOf(id)).toEqual([RELEASE_REFUSED])
      expect(await releaseRefusedOf(id)).toEqual(replaced)
    })

    // Its words say that the card was not charged, so they may not stay open beside a charged card.
    it.each([
      ['with the alert of the stopped payment open', true],
      ['with no such alert', false],
    ])('a charged card replaces the refused release told before, %s', async (_, stopped) => {
      const id = await addStopped({ state: 'cancelling' })
      if (!stopped) await run('delete from restro.alerts where subject_id = $1', [id])
      const [last] = (await run('select max(seq) as seq from restro.log_entries')).rows
      await refuses(id, 'not_supported')
      await refuses(id, 'already_captured')
      const [first, second, ...more] = await releaseRefusedOf(id)
      expect(more).toEqual([])
      expect(first).toMatchObject({ code: 'not_supported', done_by: 'system' })
      expect(second).toMatchObject({ code: 'already_captured', done_at: null })
      // In one transaction: one of the two is open at every moment.
      expect(first?.done_at).toEqual(second?.raised_at)
      // The Log says once that the release was refused, and keeps both codes.
      const entries = await run(
        `select kind, details ->> 'code' as code from restro.log_entries
          where seq > $1 and reason in ('release_refused', $2) order by seq`,
        [last.seq, RELEASE_REFUSED],
      )
      expect(entries.rows).toEqual([
        { kind: 'alert.raised', code: 'not_supported' },
        { kind: 'payment.state', code: 'not_supported' },
        { kind: 'alert.raised', code: 'already_captured' },
      ])
      // The closed one sends no word that the payment is cancelled at the provider after all.
      expect(quietReceivers(RELEASE_REFUSED, first?.details, { ordering: true })).toEqual([
        'push',
        'venueTelegram',
        'team',
      ])
      expect(quietReceivers(RELEASE_REFUSED, second?.details, { ordering: true })).toEqual([])
    })

    it.each([
      ['the same reason again', 'not_supported', 'not_supported'],
      ['another reason that charges nothing', 'not_supported', 'key_reused'],
      ['another reason after a charged card', 'already_captured', 'not_supported'],
    ])('told once: %s', async (_, code, next) => {
      const id = await addStopped({ state: 'cancelling' })
      await refuses(id, code)
      const before = await releaseRefusedOf(id)
      await refuses(id, next)
      expect(await releaseRefusedOf(id)).toEqual(before)
      expect(before).toMatchObject([{ code, done_at: null }])
    })

    it('a charged card is told once more where the refused release is done with (#1529)', async () => {
      const id = await addStopped({ state: 'cancelling' })
      await refuses(id, 'not_supported')
      await closeReleaseRefused(id)
      await refuses(id, 'already_captured')
      expect(await openOf(id)).toEqual([RELEASE_REFUSED])
      const told = await releaseRefusedOf(id)
      expect(told.map((row) => row.code)).toEqual(['not_supported', 'already_captured'])
      await refuses(id, 'already_captured')
      expect(await releaseRefusedOf(id)).toEqual(told)
      // Done with too: another try of the release tells nobody again.
      await closeReleaseRefused(id)
      await refuses(id, 'already_captured')
      expect(await openOf(id)).toEqual([])
    })
  })

  describe('the provider says later that the card was charged (#1529)', () => {
    const send = async (
      command: Record<string, unknown>,
      actor: ServiceActor = { kind: 'system' },
    ) => {
      const { result } = await applyService(world.app, command as unknown as ServiceCommand, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: actor.kind === 'system' ? 'worker' : 'staff',
        actor,
        jobId: `job-${randomUUID()}`,
      })
      return result
    }
    /** The provider's answer to the capture, which comes after the payment's end. */
    const chargedLate = async (paymentId: string, holdId?: string) =>
      expect(
        await send({
          type: 'payment.step',
          paymentId,
          ...(holdId === undefined ? {} : { holdId }),
          step: 'capture',
          outcome: 'done',
          answer: null,
          idempotencyKey: `restro:${holdId ?? paymentId}:capture`,
        }),
      ).toMatchObject({ status: 'accepted' })
    const lateEntries = async (paymentId: string) =>
      (
        await run(
          `select kind from restro.log_entries
            where payment_id = $1 and kind = 'payment.late_answer'`,
          [paymentId],
        )
      ).rowCount
    const alertIds = async (paymentId: string) =>
      (
        await run(
          `select id, done_at is null as open from restro.alerts
            where subject_id = $1 and kind = $2 order by raised_at, done_at nulls last`,
          [paymentId, CHECK_FAILED],
        )
      ).rows as { id: string; open: boolean }[]
    const openId = async (paymentId: string) =>
      (await alertIds(paymentId)).find((row) => row.open)?.id as string
    const markDone = (alertId: string, actor: ServiceActor = owner) =>
      send({ type: 'alert.done', alertId }, actor)
    /** Somebody who sees and clears alerts, and holds these permissions too. */
    const staffWith = async (...more: string[]) => {
      const userId = await world.addUser('member')
      const staffMemberId = await world.addStaff(['alerts.answer'], userId)
      await run(
        `update restro.roles set permissions = permissions || $2::text[]
          where id in (select role_id from restro.role_assignments where staff_member_id = $1)`,
        [staffMemberId, more],
      )
      return asUser(userId)
    }
    const removed = { reason: 'access_removed' }

    it('the open alert says so, with the provider, and is not raised again', async () => {
      const id = await addStopped({ state: 'not_charged', alert: removed })
      const before = await alertIds(id)
      expect(await caseOf(id)).toBe('access_removed')
      await chargedLate(id)
      const [alert] = await alertsOnTonight()
      expect(alert).toMatchObject({ checkFailed: 'late', lateProviderKind: 'sim-pay' })
      await chargedLate(id)
      expect(await alertIds(id)).toEqual(before)
    })

    it('an alert that is done is raised once more, once per charge', async () => {
      const id = await addStopped({ state: 'not_charged', alert: removed })
      expect(await markDone(await openId(id))).toMatchObject({ status: 'accepted' })
      await chargedLate(id)
      const raised = await alertIds(id)
      expect(raised.map((row) => row.open).sort()).toEqual([false, true])
      expect(await caseOf(id)).toBe('late')
      await chargedLate(id)
      expect(await alertIds(id)).toEqual(raised)
      expect(await markDone(await openId(id))).toMatchObject({ status: 'accepted' })
      await chargedLate(id)
      expect((await alertIds(id)).map((row) => row.open)).toEqual([false, false])
      expect(await lateEntries(id)).toBe(1)
    })

    it('only who may follow up payments says it is seen', async () => {
      const id = await addStopped({ state: 'not_charged', alert: removed })
      await chargedLate(id)
      const alertId = await openId(id)
      expect(await markDone(alertId, await staffWith())).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await openId(id)).toBe(alertId)
      expect(await markDone(alertId, await staffWith('payments.answer'))).toMatchObject({
        status: 'accepted',
      })
      expect(await openId(id)).toBeUndefined()
    })

    it('whoever clears alerts still clears one whose card was not charged', async () => {
      const waiter = await staffWith()
      for (const alert of [removed, {}]) {
        const id = await addStopped({ state: 'not_charged', alert })
        expect(await markDone(await openId(id), waiter)).toMatchObject({ status: 'accepted' })
        expect(await openId(id)).toBeUndefined()
      }
    })

    it('raises nothing for a payment whose end staff were never alerted to', async () => {
      const id = await addStopped({ state: 'not_charged' })
      await run('delete from restro.alerts where subject_id = $1', [id])
      await chargedLate(id)
      expect(await lateEntries(id)).toBe(1)
      expect(await alertIds(id)).toEqual([])
    })

    // No words are settled for one card of several, so a shared payment keeps what it said.
    it('a card of a shared payment changes no words, raises nothing and asks nobody more', async () => {
      const waiter = await staffWith()
      const id = await addStopped({ state: 'not_charged', cards: [null, null], alert: removed })
      const [card] = (
        await run('select id from restro.payment_holds where payment_id = $1 limit 1', [id])
      ).rows
      await chargedLate(id, card.id)
      expect(await lateEntries(id)).toBe(1)
      expect(await caseOf(id)).toBe('access_removed')
      expect(await markDone(await openId(id), waiter)).toMatchObject({ status: 'accepted' })

      const done = await addStopped({ state: 'not_charged', cards: [null, null], alert: removed })
      const [other] = (
        await run('select id from restro.payment_holds where payment_id = $1 limit 1', [done])
      ).rows
      await markDone(await openId(done), waiter)
      await chargedLate(done, other.id)
      expect(await lateEntries(done)).toBe(1)
      expect((await alertIds(done)).map((row) => row.open)).toEqual([false])
    })

    it('reads them in one statement, however many, and of this venue only', async () => {
      const first = await addStopped({ state: 'not_charged', alert: removed })
      const one = await counted()
      await chargedLate(first)
      const second = await addStopped({ state: 'not_charged', alert: removed })
      await chargedLate(second)
      expect(await counted()).toBe(one)
      const read = (venueId: string) =>
        chargedAfterNotCharged(drizzle(world.owner), venueId, [first, second])
      expect(await read(world.venueId)).toEqual(
        new Map([
          [first, 'sim-pay'],
          [second, 'sim-pay'],
        ]),
      )
      expect(await read(newId('vn'))).toEqual(new Map())
    })
  })
})
