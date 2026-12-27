// The stored chain from what stopped paying to every payment it stopped (#1290, D213), on a real
// Postgres as the restro_app role: one Log entry per removal, whichever account it is about; the
// link every record of a stop and every ending keeps to the entry of its cause; and an earlier
// account whose record can not be read. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import { applyService, type ServiceCommand } from './index'
import { type AccountCauses, causeAt } from './stop-cause'

const FACTS = {
  controlAnswer: '200',
  controlRequestId: 'req_control',
  actingAnswer: 'account_invalid',
  actingRequestId: 'req_acting',
}

interface Entry {
  readonly seq: string
  readonly kind: string
  readonly reason: string | null
  readonly details: Record<string, unknown>
}

describe.skipIf(!hasDatabase)('the cause of a stop (as the restro_app role)', () => {
  let world: ServiceWorld
  let other: ServiceWorld
  let ownerId: string
  let account: string

  beforeAll(async () => {
    world = await openServiceWorld('stop-cause')
    other = await openServiceWorld('stop-cause-other')
    ownerId = await world.addUser('owner')
  })
  afterAll(async () => {
    await world?.close()
    await other?.close()
  })

  const apply = async (
    command: Record<string, unknown>,
    origin: 'worker' | 'staff' = 'worker',
    at: ServiceWorld = world,
  ) => {
    const actor: ServiceActor =
      origin === 'worker'
        ? { kind: 'system' }
        : { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` }
    const { result } = await applyService(at.app, command as unknown as ServiceCommand, {
      tenantId: at.tenantId,
      venueId: at.venueId,
      origin,
      actor,
      jobId: `job-${randomUUID()}`,
      ...(origin === 'staff' ? { signedInAt: new Date() } : {}),
    })
    return result
  }
  const accepted = async (...args: Parameters<typeof apply>) => {
    const result = await apply(...args)
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'accepted' })
    return result
  }

  /** The venue's account connected and taking cards, as its readings would leave it. */
  const connect = async (at: ServiceWorld = world) => {
    const ref = `acct_${randomUUID().slice(0, 8)}`
    if (at === world) {
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
      await accepted({ type: 'payment_account.started', accountRef: ref, guestHost: null })
    } else {
      await at.owner.query(
        `insert into restro.payment_accounts
           (venue_id, tenant_id, provider_kind, account_ref, state, source, actor, job_id)
         values ($1, $2, 'sim-pay', $3, 'connecting', 'restro', 'system', 'test-seed')`,
        [at.venueId, at.tenantId, ref],
      )
    }
    await reading(true, ref, at)
    return ref
  }
  const reading = (canTakePayments: boolean, ref = account, at: ServiceWorld = world) =>
    accepted(
      {
        type: 'payment_account.observed',
        accountRef: ref,
        canTakePayments,
        missing: canTakePayments ? [] : ['identity document'],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      },
      'worker',
      at,
    )
  const disconnect = () => accepted({ type: 'payment_account.disconnect' }, 'staff')
  const NOTICE = {
    eventId: 'evt_removal_1',
    providerAt: '2026-12-20T20:00:00.000Z',
    receivedAt: '2026-12-20T20:00:05.000Z',
  }
  const removed = (ref = account, more: Record<string, unknown> = { notice: NOTICE }) =>
    accepted({ type: 'payment_account.lost', accountRef: ref, ...more })
  const outage = (action: 'pause' | 'lift', at: ServiceWorld = world) =>
    accepted(
      {
        type: 'paying.breaker',
        action,
        cause: 'provider_unreachable',
        breaker: { open: { cause: 'provider_unreachable' } },
      },
      'worker',
      at,
    )
  const refusedAccess = (cause: 'access_refused' | 'key_refused') =>
    accepted({
      type: 'paying.breaker',
      action: 'pause',
      cause,
      breaker: { open: { cause } },
      access: { accountRef: account, providerKind: 'sim-pay', facts: FACTS },
    })

  const seed = async (state = 'held', ref: string | null = account, at: ServiceWorld = world) => {
    const tableId = at.tables[1] as string
    const open = await at.owner.query<{ id: string }>(
      'select id from restro.sittings where table_id = $1 and ended_at is null',
      [tableId],
    )
    const sittingId = open.rows[0]?.id ?? (await at.openSitting(tableId))
    const id = newId('py')
    await at.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          currency, provider_kind, provider_account_ref, amount_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6,
               encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', 'sim-pay', $7, 1000,
               'restro', 'system', 'test-seed')`,
      [id, at.tenantId, at.venueId, tableId, sittingId, state, ref],
    )
    return id
  }
  /** The payment's ending as a removal says, and the entry its own ending entry points at. */
  const endedByRemoval = async (id: string) => {
    await accepted({ type: 'payment.account_gone', paymentId: id })
    return endingCause(id, 'not_charged')
  }
  const endingCause = async (id: string, state: string, at: ServiceWorld = world) => {
    const { rows } = await at.owner.query<{ cause: string | null }>(
      `select cause_seq as cause from restro.log_entries
        where venue_id = $1 and payment_id = $2 and kind = 'payment.state' and to_state = $3`,
      [at.venueId, id, state],
    )
    expect(rows).toHaveLength(1)
    return entry(rows[0]?.cause ?? null, at)
  }
  /** The entry the payment's record "never charge it" points at. */
  const stopCause = async (id: string, at: ServiceWorld = world) => {
    const { rows } = await at.owner.query<{ cause: string | null }>(
      `select cause_seq as cause from restro.payment_steps
        where venue_id = $1 and payment_id = $2 and step = 'stopCapture'`,
      [at.venueId, id],
    )
    expect(rows).toHaveLength(1)
    return entry(rows[0]?.cause ?? null, at)
  }
  const entry = async (seq: string | null, at: ServiceWorld = world): Promise<Entry | null> =>
    seq === null
      ? null
      : ((
          await at.owner.query<Entry>(
            `select seq, kind, reason, details from restro.log_entries where venue_id = $1 and seq = $2`,
            [at.venueId, seq],
          )
        ).rows[0] ?? null)
  let from = '0'
  /** The venue's entries of this kind written since the test began. */
  const entries = async (kind: string) =>
    (
      await world.owner.query<Entry>(
        `select seq, kind, reason, details from restro.log_entries
          where venue_id = $1 and kind = $2 and seq > $3 order by seq`,
        [world.venueId, kind, from],
      )
    ).rows
  const removals = () => entries('payment_account.removed')

  const clear = async (at: ServiceWorld) => {
    await at.owner.query(
      `update restro.payments set state = 'released', reason = 'test', settled_at = now()
        where venue_id = $1 and settled_at is null`,
      [at.venueId],
    )
    await at.owner.query('delete from restro.alerts where venue_id = $1', [at.venueId])
    await at.owner.query('delete from restro.payment_accounts where venue_id = $1', [at.venueId])
  }
  beforeEach(async () => {
    account = await connect()
    const { rows } = await world.owner.query<{ seq: string }>(
      'select coalesce(max(seq), 0) as seq from restro.log_entries where venue_id = $1',
      [world.venueId],
    )
    from = rows[0]?.seq ?? '0'
  })
  afterEach(async () => {
    await clear(world)
    await clear(other)
  })

  describe('one Log entry per removal', () => {
    it('of the current account: what was lost, the message’s id and both times, no account id', async () => {
      await removed()
      const [one, ...rest] = await removals()
      expect(rest).toEqual([])
      expect(one).toMatchObject({
        reason: 'access_removed',
        details: {
          account: 'current',
          providerKind: 'sim-pay',
          noticeId: NOTICE.eventId,
          providerAt: NOTICE.providerAt,
          receivedAt: NOTICE.receivedAt,
        },
      })
      expect(JSON.stringify(one)).not.toContain(account)
      // It is not told a second time as a change of the settings.
      expect((await entries('settings.changed')).map((row) => row.reason)).toEqual([])
    })

    it('of an account disconnected in Restro first', async () => {
      await disconnect()
      await removed()
      expect(await removals()).toMatchObject([
        { reason: 'access_removed', details: { account: 'disconnected' } },
      ])
    })

    it('of an earlier account, the new one’s payments untouched', async () => {
      const earlier = account
      await disconnect()
      await removed(earlier)
      account = await connect()
      // The first removal is known already; one more account back, one more removal.
      await disconnect()
      await world.owner.query(
        `update restro.payment_accounts
            set checks = jsonb_set(checks, '{earlierAccounts,0,removedAt}', 'null')
          where venue_id = $1`,
        [world.venueId],
      )
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
      await reading(true)
      const current = await seed()
      await removed(earlier)
      expect((await removals()).map((row) => row.details.account)).toEqual([
        'disconnected',
        'earlier',
      ])
      expect(await apply({ type: 'payment.account_gone', paymentId: current })).toMatchObject({
        status: 'refused',
      })
      expect(
        (
          await world.owner.query('select 1 from restro.log_entries where payment_id = $1', [
            current,
          ])
        ).rows,
      ).toEqual([])
    })

    it.each(['current', 'disconnected', 'earlier'])(
      'the same message twice, and one after a read proved it: one entry (%s account)',
      async (which) => {
        const ref = account
        if (which !== 'current') await disconnect()
        if (which === 'earlier') {
          // Only a removal makes the venue's next account another one: it is taken back here.
          await removed(ref)
          account = await connect()
          await world.owner.query(
            `update restro.payment_accounts
                set checks = jsonb_set(checks, '{earlierAccounts,0,removedAt}', 'null')
              where venue_id = $1`,
            [world.venueId],
          )
        }
        await removed(ref, { facts: FACTS })
        await removed(ref)
        await removed(ref)
        const all = (await removals()).filter(
          (row) => which !== 'earlier' || row.details.account === which,
        )
        expect(all).toHaveLength(1)
        expect(all[0]?.details).toMatchObject({ account: which, ...FACTS })
        expect(all[0]?.details).not.toHaveProperty('noticeId')
      },
    )

    it('a closed account says so, and its removal message adds nothing', async () => {
      await removed(account, { reason: 'account_closed' })
      await removed()
      expect((await removals()).map((row) => row.reason)).toEqual(['account_closed'])
    })
  })

  describe('what each stop and ending points at', () => {
    it('a removal: the ending of every payment open there', async () => {
      const [one, two] = [await seed(), await seed()]
      await removed()
      const [removal] = await removals()
      expect((await endedByRemoval(one))?.seq).toBe(removal?.seq)
      expect((await endedByRemoval(two))?.seq).toBe(removal?.seq)
    })

    it('a removal at an account disconnected first, after the venue connected another', async () => {
      const id = await seed()
      await world.owner.query(
        `update restro.payment_accounts set state = 'disconnected' where venue_id = $1`,
        [world.venueId],
      )
      await removed()
      const [removal] = await removals()
      account = await connect()
      expect(removal).toBeDefined()
      expect((await endedByRemoval(id))?.seq).toBe(removal?.seq)
    })

    it('an outage’s pause: the entry of its alert', async () => {
      const id = await seed()
      await outage('pause')
      expect(await stopCause(id)).toMatchObject({ kind: 'alert.raised', reason: 'paying_paused' })
    })

    it('a second outage while its alert is still open: that same entry', async () => {
      await outage('pause')
      const [raised] = await entries('alert.raised')
      await world.owner.query(
        `update restro.payment_accounts set paying_paused_at = null, paying_paused_seq = null
          where venue_id = $1`,
        [world.venueId],
      )
      const id = await seed()
      await outage('pause')
      expect(raised).toBeDefined()
      expect((await stopCause(id))?.seq).toBe(raised?.seq)
    })

    it('a restriction: its own entry', async () => {
      const id = await seed()
      await reading(false)
      expect(await stopCause(id)).toMatchObject({
        kind: 'settings.changed',
        reason: 'payments_lost',
      })
    })

    it.each(['access_refused', 'key_refused'] as const)('%s: its own entry', async (cause) => {
      const id = await seed()
      await refusedAccess(cause)
      expect(await stopCause(id)).toMatchObject({ kind: 'paying.stopped', reason: cause })
    })

    it('a pause that ended before a later removal: the ending points at the pause', async () => {
      const id = await seed()
      await outage('pause')
      const first = await stopCause(id)
      await outage('lift')
      await removed()
      const last = await endedByRemoval(id)
      expect(last).toMatchObject({ kind: 'alert.raised', reason: 'paying_paused' })
      expect(last?.seq).toBe(first?.seq)
    })

    it('a pause over: nothing later is said to come from it', async () => {
      await outage('pause')
      await outage('lift')
      const id = await seed()
      await reading(false)
      expect(await stopCause(id)).toMatchObject({ reason: 'payments_lost' })
    })

    it('a restriction over: a later pause is its own cause', async () => {
      await reading(false)
      await reading(true)
      const id = await seed()
      await outage('pause')
      expect(await stopCause(id)).toMatchObject({ reason: 'paying_paused' })
    })

    it.each(['restriction', 'outage'])('two stops at once: the first (%s)', async (first) => {
      if (first === 'outage') await outage('pause')
      await reading(false)
      if (first === 'restriction') await outage('pause')
      const id = await seed()
      await accepted({ type: 'payment.stop_capture', paymentId: id, reason: 'paying_paused' })
      expect(await stopCause(id)).toMatchObject({
        reason: first === 'outage' ? 'paying_paused' : 'payments_lost',
      })
    })

    it('a removal while an outage’s pause stands: the removal', async () => {
      await outage('pause')
      const id = await seed()
      await removed()
      const [removal] = await removals()
      expect(removal).toBeDefined()
      expect((await endedByRemoval(id))?.seq).toBe(removal?.seq)
    })

    it('a worker that records the stop itself: what stops paying now', async () => {
      await outage('pause')
      const id = await seed()
      await accepted({ type: 'payment.stop_capture', paymentId: id, reason: 'paying_paused' })
      expect(await stopCause(id)).toMatchObject({ kind: 'alert.raised', reason: 'paying_paused' })
    })

    it('a payment its guest was already cancelling: not ended by what came after', async () => {
      const id = await seed('cancelling')
      await removed()
      await accepted({
        type: 'payment.settle',
        paymentId: id,
        from: 'cancelling',
        reason: 'cancelled',
      })
      expect(await endingCause(id, 'released')).toBeNull()
    })

    it('a payment its guest was cancelling when paying stopped: its record says so, its ending not', async () => {
      const id = await seed('cancelling')
      await outage('pause')
      expect(await stopCause(id)).toMatchObject({ reason: 'paying_paused' })
      await accepted({
        type: 'payment.settle',
        paymentId: id,
        from: 'cancelling',
        reason: 'cancelled',
      })
      expect(await endingCause(id, 'released')).toBeNull()
    })

    it('a payment already ending for one stop when another came: still the first', async () => {
      await reading(false)
      const [restricted] = await entries('settings.changed')
      const id = await seed('cancelling')
      await world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, payment_id, from_state, to_state, reason,
            cause_seq, retention, source, actor, job_id)
         values ($1, $2, current_date, 'payment.state', $3, 'priced', 'cancelling',
                 'paying_paused', $4, 'record', 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id, restricted?.seq],
      )
      await reading(true)
      await outage('pause')
      await accepted({
        type: 'payment.settle',
        paymentId: id,
        from: 'cancelling',
        reason: 'paying_paused',
      })
      expect(restricted).toBeDefined()
      expect((await endingCause(id, 'released'))?.seq).toBe(restricted?.seq)
    })

    it('a payment cancelled before its card was asked for, since paying had stopped', async () => {
      await reading(false)
      const id = await seed('priced', null)
      await accepted({
        type: 'payment.settle',
        paymentId: id,
        from: 'priced',
        reason: 'paying_paused',
      })
      expect(await endingCause(id, 'released')).toMatchObject({
        kind: 'settings.changed',
        reason: 'payments_lost',
      })
    })

    it('two removals one after the other: each payment at its own', async () => {
      const first = await seed()
      await removed()
      account = await connect()
      const second = await seed()
      await removed(account, { notice: { ...NOTICE, eventId: 'evt_removal_2' } })
      const [one, two] = await removals()
      expect((await endedByRemoval(first))?.seq).toBe(one?.seq)
      expect((await endedByRemoval(second))?.seq).toBe(two?.seq)
      expect(two?.details.noticeId).toBe('evt_removal_2')
    })

    it('another venue’s payments never get it', async () => {
      const elsewhere = await connect(other)
      const theirs = await seed('held', elsewhere, other)
      const ours = await seed()
      await outage('pause')
      await outage('pause', other)
      const [mine, their] = [await stopCause(ours), await stopCause(theirs, other)]
      expect(mine).not.toBeNull()
      expect(their).not.toBeNull()
      expect(their?.seq).not.toBe(mine?.seq)
    })

    it('a removal recorded before the link existed: the payment ends all the same, with none', async () => {
      const id = await seed()
      await world.owner.query(
        `update restro.payment_accounts
            set state = 'lost_access',
                checks = checks || '{"lostReason":"access_removed"}'::jsonb
          where venue_id = $1`,
        [world.venueId],
      )
      expect(await endedByRemoval(id)).toBeNull()
    })
  })

  describe('an earlier account whose record can not be read', () => {
    const UNREADABLE = ['not a record', { providerKind: 'sim-pay', accountRef: 5, kept: true }]
    const spoil = () =>
      world.owner.query(
        `update restro.payment_accounts
            set checks = checks || jsonb_build_object('earlierAccounts', $2::jsonb) where venue_id = $1`,
        [world.venueId, JSON.stringify(UNREADABLE)],
      )
    const stored = async () =>
      (
        await world.owner.query<{ earlier: unknown[] }>(
          `select checks -> 'earlierAccounts' as earlier from restro.payment_accounts where venue_id = $1`,
          [world.venueId],
        )
      ).rows[0]?.earlier
    const told = async () =>
      (
        await world.owner.query(
          `select audience, permission, subject_id, details from restro.alerts
            where venue_id = $1 and kind = 'payment_record_unreadable'`,
          [world.venueId],
        )
      ).rows

    it('is written back untouched by every write, and Restro’s team is told once', async () => {
      await spoil()
      await accepted({ type: 'payment_account.tick', check: 'cardTypeInTill', done: true }, 'staff')
      expect(await stored()).toEqual(UNREADABLE)
      await reading(false)
      await removed()
      expect(await stored()).toEqual(UNREADABLE)
      account = await connect()
      const kept = await stored()
      expect(kept).toEqual(expect.arrayContaining(UNREADABLE))
      expect(kept).toHaveLength(UNREADABLE.length + 1)
      expect(await told()).toEqual([
        { audience: 'restro', permission: null, subject_id: world.venueId, details: {} },
      ])
    })

    it('a list that is no list at all is kept too', async () => {
      await world.owner.query(
        `update restro.payment_accounts
            set checks = checks || '{"earlierAccounts":{"lost":"list"}}'::jsonb where venue_id = $1`,
        [world.venueId],
      )
      await reading(false)
      await removed()
      account = await connect()
      expect(await stored()).toEqual(expect.arrayContaining([{ lost: 'list' }]))
      expect(await told()).toHaveLength(1)
    })
  })
})

describe('causeAt', () => {
  const paused: AccountCauses = {
    providerKind: 'sim-pay',
    accountRef: 'acct_now',
    checks: {},
    pausedAt: new Date('2026-12-20T20:00:00.000Z'),
    pausedSeq: 7,
    breaker: { open: { cause: 'provider_unreachable' } },
  }

  it('never says an outage ended a payment whose access was refused', () => {
    expect(causeAt(paused, null, false)).toBe(7)
    expect(causeAt(paused, null, true)).toBeNull()
    expect(causeAt({ ...paused, breaker: { open: { cause: 'access_refused' } } }, null, true)).toBe(
      7,
    )
  })
})
