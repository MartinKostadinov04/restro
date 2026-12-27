// The stored chain from what stopped paying to every payment it stopped (#1290, D213), on a real
// Postgres as the restro_app role: one Log entry per removal, whichever account it is about; the
// link every record of a stop and every ending keeps to the entry of its cause; and an earlier
// account whose record can not be read. Skipped without a database.
import { randomUUID } from 'node:crypto'

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
  /** A table payment on its open card form, its time to confirm already over. */
  const seedOverdue = async () => {
    const id = await seed('awaiting_guest')
    await world.owner.query(
      `update restro.payments
          set provider_payment_ref = $2, updated_at = now() - interval '1 hour',
              confirm_by = now() - interval '2 minutes', session_ends_at = now() - interval '1 minute'
        where id = $1`,
      [id, `simpay_${id}`],
    )
    return id
  }
  /** The worker reads it: nothing held, and its time is over, so its card form is cancelled. */
  const overdue = (id: string) =>
    accepted({
      type: 'payment.check',
      paymentId: id,
      reading: {
        ref: `simpay_${id}`,
        status: 'awaiting_guest',
        needsGuestAction: false,
        currency: 'EUR',
        amountMinor: 1000,
        heldMinor: 0,
        captureBefore: null,
        threeDs: null,
        authorisationCode: null,
      },
    })
  const settle = (id: string) =>
    accepted({ type: 'payment.settle', paymentId: id, from: 'cancelling', reason: 'cancelled' })
  /** The payment as it stands, and how many entries say it began to end. */
  const began = async (id: string) =>
    (
      await world.owner.query<{ state: string; reason: string | null; said: number }>(
        `select state, reason,
                (select count(*)::int from restro.log_entries l
                  where l.payment_id = p.id and l.to_state = 'cancelling') as said
           from restro.payments p where id = $1`,
        [id],
      )
    ).rows[0]
  /** Resolves once another connection waits for what this one holds. */
  const waitsFor = async (holder: pg.PoolClient) => {
    const me = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
    await expect
      .poll(
        async () =>
          (
            await world.owner.query(
              `select 1 from pg_stat_activity
                where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
              [me.rows[0]?.pid],
            )
          ).rowCount,
        { timeout: 5_000 },
      )
      .toBeGreaterThan(0)
  }
  const wrote = (id: string, to: string, causeSeq: string | null, reason: string) =>
    world.owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, from_state, to_state, reason,
          cause_seq, retention, source, actor, job_id)
       values ($1, $2, current_date, 'payment.state', $3, 'priced', $4, $5, $6, 'record',
               'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, id, to, reason, causeSeq],
    )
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
        status: 'accepted',
        details: { changed: false, notEnded: 'account_not_removed' },
      })
      expect(
        (
          await world.owner.query(
            'select kind, reason, cause_seq from restro.log_entries where payment_id = $1',
            [current],
          )
        ).rows,
      ).toEqual([{ kind: 'payment.not_ended', reason: 'account_not_removed', cause_seq: null }])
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

    it('a stopped payment whose ending began with no entry of its own: what its record says', async () => {
      const id = await seedOverdue()
      await outage('pause')
      await overdue(id)
      expect(await began(id)).toEqual({ state: 'cancelling', reason: 'expired', said: 0 })
      await settle(id)
      const cause = await endingCause(id, 'released')
      expect(cause).toMatchObject({ kind: 'alert.raised', reason: 'paying_paused' })
      expect(cause?.seq).toBe((await stopCause(id))?.seq)
    })

    it('a payment whose time was over before paying stopped: its record says so, its ending not', async () => {
      const id = await seedOverdue()
      await overdue(id)
      await outage('pause')
      expect(await stopCause(id)).toMatchObject({ reason: 'paying_paused' })
      await settle(id)
      expect(await endingCause(id, 'released')).toBeNull()
    })

    it('a stop that began first but was recorded after the payment’s time was over: not its cause', async () => {
      const id = await seedOverdue()
      const holder = await world.owner.connect()
      let stop: Promise<unknown> = Promise.resolve()
      try {
        await holder.query('begin')
        await holder.query('select 1 from restro.payment_accounts where venue_id = $1 for update', [
          world.venueId,
        ])
        stop = outage('pause')
        // The stop's transaction has begun, and waits for the account before it asks for payments.
        await waitsFor(holder)
        await world.owner.query(
          "update restro.payments set state = 'cancelling', reason = 'expired', updated_at = now() where id = $1",
          [id],
        )
        await holder.query('commit')
      } finally {
        await holder.query('rollback')
        holder.release()
      }
      await stop
      expect(await stopCause(id)).toMatchObject({ reason: 'paying_paused' })
      await settle(id)
      expect(await endingCause(id, 'released')).toBeNull()
    })

    it.each(['cancelled', 'guest_withdrew'])(
      'a stopped payment its guest took back (%s): not ended by the stop',
      async (reason) => {
        const id = await seedOverdue()
        await outage('pause')
        // As `pay.cancel` leaves it, which writes no entry.
        await world.owner.query(
          "update restro.payments set state = 'cancelling', reason = $2, updated_at = now() where id = $1",
          [id, reason],
        )
        await settle(id)
        expect(await endingCause(id, 'released')).toBeNull()
      },
    )

    it('a stopped payment whose ending began for its own reason: its entry decides, with no link', async () => {
      const id = await seedOverdue()
      await outage('pause')
      await overdue(id)
      await wrote(id, 'cancelling', null, 'hold_refused')
      await settle(id)
      expect(await endingCause(id, 'released')).toBeNull()
    })

    it('a card of a group payment: its own entry, never another card’s', async () => {
      await reading(false)
      const [restricted] = await entries('settings.changed')
      const id = await seed('cancelling')
      await world.owner.query(
        "update restro.payments set shared_minor = 1000, reason = 'expired' where id = $1",
        [id],
      )
      const cards = [newId('ph'), newId('ph')]
      for (const [index, card] of cards.entries()) {
        await world.owner.query(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor,
              currency, provider_kind, source, actor, job_id)
           values ($1, $2, $3, $4, 'releasing', 'hold_refused',
                   encode(sha256(convert_to($1, 'UTF8')), 'hex'), 500, 'EUR', 'sim-pay',
                   'restro', 'system', 'test-seed')`,
          [card, world.tenantId, world.venueId, id],
        )
        await world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, service_date, kind, payment_id, from_state, to_state, reason,
              cause_seq, details, retention, source, actor, job_id)
           values ($1, $2, current_date, 'payment.hold', $3, 'priced', 'releasing', 'hold_refused',
                   $4, jsonb_build_object('holdId', $5::text), 'record', 'restro', 'system',
                   'test-seed')`,
          [world.tenantId, world.venueId, id, index === 1 ? restricted?.seq : null, card],
        )
      }
      const causes = []
      for (const card of cards) {
        await accepted({
          type: 'share.hold_settle',
          paymentId: id,
          holdId: card,
          reason: 'hold_refused',
        })
        const { rows } = await world.owner.query<{ cause: string | null }>(
          `select cause_seq as cause from restro.log_entries
            where payment_id = $1 and kind = 'payment.hold' and to_state = 'released'
              and details ->> 'holdId' = $2`,
          [id, card],
        )
        expect(rows).toHaveLength(1)
        causes.push(rows[0]?.cause)
      }
      expect(restricted).toBeDefined()
      expect(causes).toEqual([null, restricted?.seq])
    })

    /** A shared bill whose items are on the payment table, one of its two cards charged. */
    const seedPartlyCharged = async () => {
      const id = await seed('isolated')
      await world.owner.query('update restro.payments set shared_minor = 1000 where id = $1', [id])
      for (const [state, captured] of [
        ['captured', 500],
        ['held', null],
      ] as const) {
        await world.owner.query(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor,
              captured_minor, currency, provider_kind, provider_account_ref, settled_at, source,
              actor, job_id)
           values ($1, $2, $3, $4, $5, encode(sha256(convert_to($1, 'UTF8')), 'hex'), 500, $6::int,
                   'EUR', 'sim-pay', $7, case when $6::int is null then null else now() end,
                   'restro', 'system', 'test-seed')`,
          [newId('ph'), world.tenantId, world.venueId, id, state, captured, account],
        )
      }
      return id
    }

    it('a shared bill partly charged when paying stopped: what stopped it, on that road alone', async () => {
      const id = await seedPartlyCharged()
      await outage('pause')
      await accepted({ type: 'payment.stop_capture', paymentId: id, reason: 'paying_paused' })
      expect(await accepted({ type: 'payment.end_stopped', paymentId: id })).toMatchObject({
        details: { state: 'unconfirmed', changed: true },
      })
      const cause = await stopCause(id)
      expect(cause).not.toBeNull()
      expect((await endingCause(id, 'unconfirmed'))?.seq).toBe(cause?.seq)
    })

    it('a partly charged bill whose access was refused before the stop had an entry', async () => {
      const id = await seedPartlyCharged()
      await world.owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, source, actor, job_id)
         values ($1, $2, $3, 'capture', 'refused', 'access_lost', 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id],
      )
      await accepted({ type: 'payment.stop_capture', paymentId: id, reason: 'access_refused' })
      expect(await stopCause(id)).toBeNull()
      await refusedAccess('access_refused')
      await accepted({ type: 'payment.end_stopped', paymentId: id })
      expect(await endingCause(id, 'unconfirmed')).toMatchObject({
        kind: 'paying.stopped',
        reason: 'access_refused',
      })
    })

    it('a bill the till left unconfirmed while paying is stopped: no cause', async () => {
      const id = await seed('checked')
      await outage('pause')
      await world.owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
         values ($1, $2, $3, 'payAndClose', 'attempting', 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id],
      )
      await accepted({
        type: 'payment.closed',
        paymentId: id,
        outcome: 'unknown',
        code: 'timeout',
        receiptNumber: null,
        fiscalMemoryNumber: null,
      })
      expect(await endingCause(id, 'unconfirmed')).toBeNull()
    })

    it('a restriction read a second time: still the entry of the first reading', async () => {
      await reading(false)
      await reading(false)
      const [restricted, ...more] = await entries('settings.changed')
      expect(more).toEqual([])
      const id = await seed()
      await accepted({ type: 'payment.stop_capture', paymentId: id, reason: 'paying_paused' })
      expect(restricted).toMatchObject({ reason: 'payments_lost' })
      expect((await stopCause(id))?.seq).toBe(restricted?.seq)
    })

    it('a stop recorded before the link existed: no later stop is said to have ended it', async () => {
      const id = await seed()
      await outage('pause')
      await world.owner.query(
        "update restro.payment_steps set cause_seq = null where payment_id = $1 and step = 'stopCapture'",
        [id],
      )
      await outage('lift')
      await refusedAccess('access_refused')
      await accepted({ type: 'payment.end_stopped', paymentId: id })
      expect(await began(id)).toMatchObject({ state: 'cancelling', reason: 'paying_paused' })
      expect(await endingCause(id, 'cancelling')).toBeNull()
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

    it('a removal at an account no record names: refused, and Restro’s team is still told, once', async () => {
      await spoil()
      const open = await seed()
      const before = await world.owner.query(
        'select * from restro.payment_accounts where venue_id = $1',
        [world.venueId],
      )
      const unknown = () =>
        apply({ type: 'payment_account.lost', accountRef: 'acct_nobody', notice: NOTICE })
      expect(await unknown()).toMatchObject({ status: 'refused', code: 'account_unknown' })
      expect(await told()).toEqual([
        { audience: 'restro', permission: null, subject_id: world.venueId, details: {} },
      ])
      expect(await unknown()).toMatchObject({ status: 'refused', code: 'account_unknown' })
      expect(await told()).toHaveLength(1)
      // Nothing else of the refused command is kept: the alert and its own entry are all there is.
      const after = await world.owner.query(
        'select * from restro.payment_accounts where venue_id = $1',
        [world.venueId],
      )
      expect(after.rows).toEqual(before.rows)
      const { rows } = await world.owner.query(
        'select kind, reason from restro.log_entries where venue_id = $1 and seq > $2',
        [world.venueId, from],
      )
      expect(rows).toEqual([{ kind: 'alert.raised', reason: 'payment_record_unreadable' }])
      expect(await began(open)).toMatchObject({ state: 'held', reason: null })
    })

    it('it is told under the account’s lock, so two such removals at once tell once', async () => {
      await spoil()
      const removal = () => apply({ type: 'payment_account.lost', accountRef: 'acct_nobody' })
      const holder = await world.owner.connect()
      const query = pg.Client.prototype.query as (...args: unknown[]) => Promise<unknown>
      let between = false
      // The refusal has let go of the account, and another takes it before the alert is raised.
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const answer = query.apply(this, args)
        const [asked] = args as [string | { text?: string }]
        const text = typeof asked === 'string' ? asked : asked.text
        if (between || text !== 'rollback to savepoint service_command') return answer
        between = true
        return answer.then(async (rolledBack) => {
          await holder.query('begin')
          await holder.query(
            'select 1 from restro.payment_accounts where venue_id = $1 for update',
            [world.venueId],
          )
          return rolledBack
        })
      } as never)
      try {
        const first = removal()
        await expect.poll(() => between, { timeout: 5_000 }).toBe(true)
        await waitsFor(holder)
        await holder.query('commit')
        expect(await first).toMatchObject({ status: 'refused', code: 'account_unknown' })
      } finally {
        spy.mockRestore()
        await holder.query('rollback')
        holder.release()
      }
      await Promise.all([removal(), removal()])
      expect(await told()).toHaveLength(1)
    })

    it('a removal at an account no record names, every record read: nobody is told', async () => {
      expect(
        await apply({ type: 'payment_account.lost', accountRef: 'acct_nobody' }),
      ).toMatchObject({ status: 'refused', code: 'account_unknown' })
      expect(await told()).toEqual([])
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

  const restricted = { lostReason: 'account_restricted', lostSeq: 50 }

  it('the first of two that stand, and none where either’s entry is not known', () => {
    expect(causeAt({ ...paused, checks: restricted }, null, false)).toBe(7)
    expect(causeAt({ ...paused, checks: { ...restricted, lostSeq: 3 } }, null, false)).toBe(3)
    expect(causeAt({ ...paused, pausedSeq: null, checks: restricted }, null, false)).toBeNull()
    expect(
      causeAt({ ...paused, checks: { lostReason: 'account_restricted' } }, null, false),
    ).toBeNull()
  })

  it('never says a restriction ended a payment whose access was refused', () => {
    const access = { ...paused, breaker: { open: { cause: 'access_refused' } } }
    const first = { ...restricted, lostSeq: 3 }
    expect(causeAt({ ...paused, pausedAt: null, checks: first }, null, true)).toBeNull()
    expect(causeAt({ ...paused, checks: first }, null, true)).toBeNull()
    expect(causeAt({ ...access, checks: first }, null, true)).toBe(7)
    expect(causeAt({ ...access, pausedSeq: null, checks: first }, null, true)).toBeNull()
  })

  it('the same account reference at another provider is another account', () => {
    const at = (providerKind: string) =>
      causeAt(paused, { providerKind, providerAccountRef: 'acct_now' }, false)
    expect(at('sim-pay')).toBe(7)
    expect(at('other-pay')).toBeNull()
  })
})
