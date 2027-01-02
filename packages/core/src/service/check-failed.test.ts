// What Tonight says of a card payment Restro stopped before its close (#1516), on a real Postgres
// and as the restro_app role: what it reads for it, who learns it, and the alert that closes when the
// card turns out to be charged. The payments' own roads to the alert are in the worker's tests.
// Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import type { ReadTx } from '@restro/db'
import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { startedBehind } from '../testing/lock-waits'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { quietReceivers } from './alert-rules'
import { applyService } from './apply-service'
import { paymentsWithChargedCard } from './charged-cards'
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
  /** Reads as the owner role, which no row rule of the database narrows. */
  const ownerTx = () => drizzle(world.owner) as unknown as ReadTx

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
      // No payment account at the venue: nothing was removed, and nobody can pay in the app.
      const charged = { accountRemoved: false, guestsCanPayAgain: false }
      const read = (ids: readonly string[]) =>
        paymentsWithChargedCard(ownerTx(), world.venueId, ids)
      expect(await read([asked])).toEqual(new Map([[asked, charged]]))
      expect(await read([asked, other])).toEqual(
        new Map([
          [asked, charged],
          [other, charged],
        ]),
      )
    })

    // As the owner role, which no row rule of the database narrows: the venue is the read's own.
    it('reads nothing of a payment of another venue', async () => {
      const asked = await addStopped({ cards: [2000] })
      const another = newId('vn')
      expect(await paymentsWithChargedCard(ownerTx(), another, [asked])).toEqual(new Map())
    })
  })

  // The alert keeps the reason it was raised for; what staff read follows the account as it is now.
  describe('the venue removes Restro after a card of a shared payment was charged (#1529)', () => {
    const PAID_AT = 'simacct_check'
    const accepted = async (command: Record<string, unknown>, staff = false) => {
      const { result } = await applyService(world.app, command as unknown as ServiceCommand, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: staff ? 'staff' : 'worker',
        actor: staff ? owner : { kind: 'system' },
        jobId: `job-${randomUUID()}`,
        ...(staff ? { signedInAt: new Date() } : {}),
      })
      expect(result, String(command.type)).toMatchObject({ status: 'accepted' })
    }
    /** The venue connects this account, and guests can pay with it. */
    const connects = async (accountRef: string) => {
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, true)
      await accepted({ type: 'payment_account.started', accountRef, guestHost: null })
      await accepted({
        type: 'payment_account.observed',
        accountRef,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      })
      for (const check of ['cardTypeInTill', 'receiptEmailsOff']) {
        await accepted({ type: 'payment_account.tick', check, done: true }, true)
      }
    }
    const removes = (accountRef: string) =>
      accepted({ type: 'payment_account.lost', accountRef, reason: 'access_removed' })

    beforeEach(async () => {
      await run('delete from restro.payment_accounts where venue_id = $1', [world.venueId])
      await run("update restro.tables set tag = 'payment' where id = $1", [world.tables[3]])
      await run('update restro.venues set settings = settings || $2::jsonb where id = $1', [
        world.venueId,
        JSON.stringify({
          legalDetails: {
            name: 'Club EOOD',
            eik: '123456789',
            address: 'Sofia, 1 Vitosha Blvd',
            privacyUrl: 'https://club.example/privacy',
          },
        }),
      ])
      await connects(PAID_AT)
    })
    afterAll(async () => {
      await run('delete from restro.payment_accounts where venue_id = $1', [world.venueId])
    })

    it('while the payment is still open: staff take the payment in the POS', async () => {
      const id = await addStopped({ state: 'cancelling', cards: [2000, null] })
      // Its other card is not let go yet.
      await run(
        "update restro.payment_holds set state = 'held', settled_at = null where payment_id = $1 and state = 'released'",
        [id],
      )
      expect(await caseOf(id)).toBe('charged')
      await removes(PAID_AT)
      expect(await caseOf(id)).toBe('charged_pos')
      await accepted({ type: 'payment.account_gone', paymentId: id })
      const { rows } = await run('select state from restro.payments where id = $1', [id])
      expect(rows).toEqual([{ state: 'not_charged' }])
      expect(await caseOf(id)).toBe('charged_pos')
    })

    it.each([
      ['another reason', { reason: 'paying_paused' }],
      ['no reason', {}],
    ])('once the payment has ended, its alert raised for %s', async (_, alert) => {
      const id = await addStopped({ state: 'not_charged', cards: [2000, null], alert })
      expect(await caseOf(id)).toBe('charged')
      await removes(PAID_AT)
      expect(await caseOf(id)).toBe('charged_pos')
    })

    it('reads the account of a payment from before its own was recorded as the venue’s', async () => {
      const id = await addStopped({ cards: [2000, null] })
      for (const [table, column] of [
        ['payments', 'id'],
        ['payment_holds', 'payment_id'],
      ]) {
        await run(`update restro.${table} set provider_account_ref = null where ${column} = $1`, [
          id,
        ])
      }
      await removes(PAID_AT)
      expect(await caseOf(id)).toBe('charged_pos')
    })

    it('guests can pay again at another account: still the POS, as Restro cannot refund at the removed one', async () => {
      const ids = [
        await addStopped({ cards: [2000, null] }),
        await addStopped({ cards: [2000, null], alert: { reason: 'access_removed' } }),
      ]
      await removes(PAID_AT)
      for (const id of ids) expect(await caseOf(id)).toBe('charged_pos')
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, true)
      for (const id of ids) expect(await caseOf(id)).toBe('charged_pos')
      await connects('simacct_after')
      for (const id of ids) expect(await caseOf(id)).toBe('charged_pos')
    })

    it('the same account connected again: today’s line, while guests can pay with it', async () => {
      const id = await addStopped({ cards: [2000, null], alert: { reason: 'access_removed' } })
      await removes(PAID_AT)
      expect(await caseOf(id)).toBe('charged_pos')
      await connects(PAID_AT)
      expect(await caseOf(id)).toBe('charged')
      // Paying paused: nobody can pay again in the app.
      await run('update restro.payment_accounts set paying_paused_at = now() where venue_id = $1', [
        world.venueId,
      ])
      expect(await caseOf(id)).toBe('charged_pos')
    })

    it('a refused access while paying is still on: today’s line only once an account is connected since', async () => {
      const id = await addStopped({ cards: [2000, null], alert: { reason: 'access_refused' } })
      expect(await caseOf(id)).toBe('charged_pos')
      await accepted({ type: 'payment_account.disconnect' }, true)
      expect(await caseOf(id)).toBe('charged_pos')
      await connects(PAID_AT)
      expect(await caseOf(id)).toBe('charged')
    })

    it('reads the accounts once, however many such alerts there are', async () => {
      await addStopped({ cards: [2000, null] })
      await removes(PAID_AT)
      const one = await counted()
      await addStopped({ cards: [2000, null] })
      await addStopped({ cards: [2000, 2000], alert: { reason: 'access_removed' } })
      const told = (await alertsOnTonight()).filter((each) => each.kind === CHECK_FAILED)
      expect(told.map((each) => each.checkFailed)).toEqual([
        'charged_pos',
        'charged_pos',
        'charged_pos',
      ])
      expect(await counted()).toBe(one)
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

    it('a charge recorded while somebody else clears the alert is seen by them first', async () => {
      const entryOf = await addStopped({ state: 'not_charged', alert: removed })
      await chargedLate(entryOf)
      const id = await addStopped({ state: 'not_charged', alert: removed })
      const alertId = await openId(id)
      const waiter = await staffWith()
      // The other connection records the charge as `logLateAnswer` does: under the payment's lock.
      const answer = await startedBehind(
        world.owner,
        ['select id from restro.payments where id = $1 for update', [id]],
        () => markDone(alertId, waiter),
        (recording) =>
          recording.query(
            `insert into restro.log_entries
               (tenant_id, venue_id, kind, payment_id, to_state, details, service_date, retention,
                source, actor, job_id)
             select tenant_id, venue_id, kind, $2, to_state, details, service_date, retention,
                    source, actor, job_id
               from restro.log_entries where payment_id = $1 and kind = 'payment.late_answer'`,
            [entryOf, id],
          ),
      )
      expect(answer).toMatchObject({ status: 'refused', code: 'permission_denied' })
      expect(await openId(id)).toBe(alertId)
      expect(await caseOf(id)).toBe('late')
    }, 30_000)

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

    describe('and its provider’s reading shows refunds', () => {
      /** The worker's reading of the payment, whose card of 40.00 was charged, after its end. */
      const reads = async (
        paymentId: string,
        refunds: readonly { amountMinor: number; failed?: boolean; pending?: boolean }[] | null,
      ) => {
        const ref = `simpay_${paymentId}`
        await run('update restro.payments set provider_payment_ref = $2 where id = $1', [
          paymentId,
          ref,
        ])
        expect(
          await send({
            type: 'payment.observe',
            paymentId,
            providerKind: 'sim-pay',
            providerPaymentRef: ref,
            capturedMinor: 4000,
            refunds:
              refunds?.map(({ amountMinor, failed = false, pending = false }, index) => ({
                ref: `simre_${index}`,
                amountMinor,
                failed,
                pending,
              })) ?? null,
            dispute: null,
          }),
        ).toMatchObject({ status: 'refused', code: 'payment_not_captured' })
      }
      const opens = async (paymentId: string) => (await alertIds(paymentId)).map((row) => row.open)
      const full = [{ amountMinor: 1500 }, { amountMinor: 2500 }]

      it('the whole charge, learned with it: logged once, the open alert closed by Restro', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        await reads(id, full)
        expect(await opens(id)).toEqual([false])
        const [closed] = (
          await run('select done_by from restro.alerts where subject_id = $1', [id])
        ).rows
        expect(closed.done_by).toBe('system')
        await reads(id, full)
        expect(await opens(id)).toEqual([false])
        expect(await lateEntries(id)).toBe(1)
      })

      it('the whole charge, while somebody clears the alert: waits for them, and never for each other', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        // The other connection is Done: the alert first, then its payment, which nobody may hold.
        await startedBehind(
          world.owner,
          ['select id from restro.alerts where subject_id = $1 for update', [id]],
          () => reads(id, full),
          (done) =>
            done.query('select id from restro.payments where id = $1 for update nowait', [id]),
        )
        expect(await opens(id)).toEqual([false])
        expect(await lateEntries(id)).toBe(1)
      }, 30_000)

      it('the whole charge, learned with it: a done alert is not raised again', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        await markDone(await openId(id))
        await reads(id, full)
        expect(await opens(id)).toEqual([false])
        expect(await lateEntries(id)).toBe(1)
      })

      it('the whole charge, in a later reading: the alert with the late words is closed', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        await chargedLate(id)
        expect(await caseOf(id)).toBe('late')
        await reads(id, full)
        expect(await opens(id)).toEqual([false])

        const again = await addStopped({ state: 'not_charged', alert: removed })
        await markDone(await openId(again))
        await reads(again, [])
        expect((await opens(again)).sort()).toEqual([false, true])
        await reads(again, full)
        expect(await opens(again)).toEqual([false, false])
        expect(await lateEntries(again)).toBe(1)
      })

      it.each([
        ['a part of it', [{ amountMinor: 3999 }]],
        ['a refund that failed', [{ amountMinor: 4000, failed: true }]],
        ['a refund the provider still holds', [{ amountMinor: 4000, pending: true }]],
        ['nothing, as they were not read', null],
      ])('%s: the alert stays, and one that is done is raised again', async (_, refunds) => {
        const open = await addStopped({ state: 'not_charged', alert: removed })
        await reads(open, refunds)
        await reads(open, refunds)
        expect(await opens(open)).toEqual([true])
        expect(await caseOf(open)).toBe('late')

        const done = await addStopped({ state: 'not_charged', alert: removed })
        await markDone(await openId(done))
        await reads(done, refunds)
        expect((await opens(done)).sort()).toEqual([false, true])
        expect(await lateEntries(done)).toBe(1)
      })

      it('the whole charge, held by the provider first: closed once the refund is made', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        await reads(id, [{ amountMinor: 1500 }, { amountMinor: 2500, pending: true }])
        expect(await opens(id)).toEqual([true])
        expect(await caseOf(id)).toBe('late')
        await reads(id, full)
        expect(await opens(id)).toEqual([false])
        expect(await lateEntries(id)).toBe(1)
      })

      it('the whole charge, held by the provider first, then failed: the alert never closed', async () => {
        const id = await addStopped({ state: 'not_charged', alert: removed })
        await reads(id, [{ amountMinor: 4000, pending: true }])
        expect(await opens(id)).toEqual([true])
        await reads(id, [{ amountMinor: 4000, failed: true }])
        expect(await opens(id)).toEqual([true])
        expect(await caseOf(id)).toBe('late')
        expect(await lateEntries(id)).toBe(1)
      })

      describe('and one of them fails afterwards (#1412)', () => {
        /** The alerts that a refund failed: each one's open or done, oldest first. */
        const failedTold = async (paymentId: string) =>
          (
            await run(
              `select done_at is null as open from restro.alerts
                where subject_id = $1 and kind = 'payment_refund_failed' order by raised_at, id`,
              [paymentId],
            )
          ).rows.map((row) => row.open as boolean)

        it('held, then no longer listed: the charge is not taken for given back', async () => {
          const id = await addStopped({ state: 'not_charged', alert: removed })
          await reads(id, [{ amountMinor: 4000, pending: true }])
          expect(await opens(id)).toEqual([true])
          await reads(id, [])
          expect(await opens(id)).toEqual([true])
        })

        it('held, its alert marked Seen, then failed: somebody is told once', async () => {
          const id = await addStopped({ state: 'not_charged', alert: removed })
          await reads(id, [{ amountMinor: 4000, pending: true }])
          expect(await failedTold(id)).toEqual([])
          await markDone(await openId(id))
          await reads(id, [{ amountMinor: 4000, pending: true }])
          expect(await failedTold(id)).toEqual([])
          await reads(id, [{ amountMinor: 4000, failed: true }])
          await reads(id, [{ amountMinor: 4000, failed: true }])
          expect(await failedTold(id)).toEqual([true])
        })

        it('made in full, which closed the alert, then failed: somebody is told once', async () => {
          const id = await addStopped({ state: 'not_charged', alert: removed })
          await reads(id, full)
          expect(await opens(id)).toEqual([false])
          const second = [{ amountMinor: 1500 }, { amountMinor: 2500, failed: true }]
          await reads(id, second)
          await reads(id, second)
          expect(await failedTold(id)).toEqual([true])
        })

        it.each([
          ['made', {}],
          ['held', { pending: true }],
        ])(
          'nobody is told while another refund of the money is %s; once that fails too, once',
          async (_, other) => {
            const id = await addStopped({ state: 'not_charged', alert: removed })
            await reads(id, [{ amountMinor: 4000, pending: true }])
            await markDone(await openId(id))
            const first = { amountMinor: 4000, failed: true }
            await reads(id, [first, { amountMinor: 4000, ...other }])
            expect(await failedTold(id)).toEqual([])
            await reads(id, [first, first])
            await reads(id, [first, first])
            expect(await failedTold(id)).toEqual([true])
          },
        )

        it('a part that failed is not told while a later refund is of as much; an earlier one does not count', async () => {
          const part = { amountMinor: 1500 }
          const id = await addStopped({ state: 'not_charged', alert: removed })
          await reads(id, [{ ...part, failed: true }, part])
          expect(await failedTold(id)).toEqual([])
          await reads(id, [{ ...part, failed: true }, { amountMinor: 1499 }])
          expect(await failedTold(id)).toEqual([true])
          const other = await addStopped({ state: 'not_charged', alert: removed })
          await reads(other, [part, { ...part, failed: true }])
          expect(await failedTold(other)).toEqual([true])
        })

        it('the alert closes once the money is refunded again, and is raised again if that fails', async () => {
          const id = await addStopped({ state: 'not_charged', alert: removed })
          const first = { amountMinor: 4000, failed: true }
          await reads(id, [first])
          expect(await failedTold(id)).toEqual([true])
          // Not read: it says nothing.
          await reads(id, null)
          expect(await failedTold(id)).toEqual([true])
          await reads(id, [first, { amountMinor: 4000, pending: true }])
          expect(await failedTold(id)).toEqual([false])
          await reads(id, [first, first])
          await reads(id, [first, first])
          expect((await failedTold(id)).sort()).toEqual([false, true])
        })

        it('one that is done is not raised again by a later reading', async () => {
          const id = await addStopped({ state: 'not_charged', alert: removed })
          await reads(id, [{ amountMinor: 4000, failed: true }])
          await run(
            `update restro.alerts set done_at = now(), done_by = 'system'
              where subject_id = $1 and kind = 'payment_refund_failed'`,
            [id],
          )
          await reads(id, [{ amountMinor: 4000, failed: true }])
          expect(await failedTold(id)).toEqual([false])
        })
      })

      it('of a payment that ended another way: its alert stays as it is', async () => {
        const id = await addStopped({ state: 'released', alert: removed })
        await reads(id, full)
        expect(await lateEntries(id)).toBe(1)
        expect(await opens(id)).toEqual([true])
        expect(await caseOf(id)).toBe('access_removed')
      })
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
