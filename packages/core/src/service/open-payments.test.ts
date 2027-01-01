// "A card payment at this venue is still open" (#1290), on a real Postgres as the restro_app role:
// a delete and a payment that starts at the same moment, each on its own connection, so one of the
// two always loses; and what holds back a delete but not Disconnect, or both, and the open thing each
// of them names. Skipped without a database.

import { createHash, randomUUID } from 'node:crypto'
import type { ReadTx } from '@restro/db'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { CardPaymentOpenError } from '../apply/venue-lifecycle'
import { newId } from '../ids'
import { prepareDeletedVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'
import { openCardPayment } from './open-payments'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** A promise the test settles by hand, to hold a transaction open at a chosen point. */
function gate() {
  let open!: () => void
  const passed = new Promise<void>((resolve) => {
    open = resolve
  })
  return { passed, open }
}

/**
 * Stops the next transaction that is about to commit, everything it wrote stored and its locks
 * held. No statement of its own waits meanwhile, so the service's lock timeout can't end it on a
 * slow machine. `pid` is its connection.
 */
function holdNextCommit() {
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
  const go = gate()
  let stopped!: (pid: number) => void
  const pid = new Promise<number>((resolve) => {
    stopped = resolve
  })
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client & { processID?: number },
    ...args: unknown[]
  ) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text
    if (text !== 'commit') return query.apply(this, args)
    spy.mockRestore()
    stopped(this.processID ?? 0)
    return go.passed.then(() => query.apply(this, args))
  } as never)
  return { pid, commit: go.open, restore: () => spy.mockRestore() }
}

describe.skipIf(!hasDatabase)('a venue’s open card payments (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  const worlds: ServiceWorld[] = []

  // Each test deletes its venue, so each has its own.
  beforeEach(async () => {
    world = await openServiceWorld('open-payments')
    worlds.push(world)
    ownerId = await world.addUser('owner')
    await world.switchSongRequestsOn()
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    await accepted({ type: 'song_prices.set', requestMinor: 500, greetingMinor: 300 })
    await accepted({
      type: 'song_settings.set',
      requestsOn: true,
      greetingsOn: true,
      sameSongMinutes: 0,
    })
    await accepted({ type: 'songs.open_door' })
  }, 180_000)

  afterAll(async () => {
    for (const each of worlds) {
      await each.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        each.venueId,
      ])
      await each.close()
    }
  })

  const ownerContext = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: new Date(),
    via: 'tonight',
  })
  const run = async (command: Record<string, unknown>) =>
    (await applyService(world.app, command, ownerContext())).result
  const accepted = async (command: Record<string, unknown>) =>
    expect(await run(command), String(command.type)).toMatchObject({ status: 'accepted' })

  /** A guest pays for a song: the command that starts their payment, as their phone sends it. */
  const songToPay = async () => {
    const songId = newId('sg')
    await world.owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Alpha', 'A Band', 'restro', 'system', 'test-seed')`,
      [songId, `ref-${songId}`],
    )
    return async () => {
      const { result } = await applyService(
        world.app,
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sha(`session-${songId}`),
          songId,
          seenMinor: 500,
          handleHash: sha(`handle-${songId}`),
        },
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'guest',
          actor: { kind: 'guest' },
          jobId: `guest-${randomUUID()}`,
        },
      )
      return result
    }
  }
  const remove = (check: typeof openCardPayment = openCardPayment) =>
    prepareDeletedVenue(world.app, world.tenantId, world.venueId, { openCardPayment: check })
  const isDeleted = async () =>
    (
      await world.owner.query<{ deleted: boolean }>(
        'select archived_at is not null as deleted from restro.venues where id = $1',
        [world.venueId],
      )
    ).rows[0]?.deleted
  const paymentStates = async () =>
    (
      await world.owner.query<{ state: string }>(
        'select state from restro.payments where venue_id = $1',
        [world.venueId],
      )
    ).rows.map((row) => row.state)
  /** Waits until `n` connections stand behind connection `pid`, directly or behind one another. */
  const waitingBehind = (pid: number, n: number) =>
    expect
      .poll(
        async () =>
          (
            await world.owner.query<{ n: number }>(
              `with recursive waits as (
                 select pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))
                 union
                 select a.pid from pg_stat_activity a, waits w
                  where w.pid = any(pg_blocking_pids(a.pid)))
               select count(*)::int as n from waits`,
              [pid],
            )
          ).rows[0]?.n,
        { timeout: 20_000 },
      )
      .toBe(n)

  it('the delete goes first: the payment that starts meanwhile waits, then is refused, and none is stored', async () => {
    const pay = await songToPay()
    const midway = gate()
    let deleting!: (pid: number) => void
    const pid = new Promise<number>((resolve) => {
      deleting = resolve
    })
    // The real check, held open after its answer: nothing was open when the delete asked.
    const removing = remove(async (tx: Pick<ReadTx, 'select' | 'selectDistinct'>, venueId) => {
      const open = await openCardPayment(tx, venueId)
      const [own] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(sql`(values (1)) v`)
      deleting(own?.pid ?? 0)
      await midway.passed
      return open
    })
    // A phone asks again after `busy`, which a wait of two seconds ends in on a slow machine.
    const paying = (async () => {
      for (;;) {
        const result = await pay()
        if (result.status !== 'refused' || result.code !== 'busy') return result
      }
    })()
    await waitingBehind(await pid, 1)
    midway.open()
    expect(await removing).toMatchObject({ changed: true })
    expect(await paying).toMatchObject({ status: 'refused', code: 'venue_archived' })
    expect(await paymentStates()).toEqual([])
    expect(await isDeleted()).toBe(true)
  }, 60_000)

  it('the payment goes first: the delete that comes meanwhile waits, then is refused for it', async () => {
    const pay = await songToPay()
    const held = holdNextCommit()
    try {
      const paying = pay()
      const pid = await held.pid
      const removing = remove().then(
        () => 'deleted',
        (error: unknown) => (error instanceof CardPaymentOpenError ? error.open : error),
      )
      await waitingBehind(pid, 1)
      held.commit()
      expect(await paying).toMatchObject({ status: 'accepted' })
      expect(await removing).toEqual({ what: 'song_request' })
    } finally {
      held.commit()
      held.restore()
    }
    expect(await paymentStates()).toHaveLength(1)
    expect(await isDeleted()).toBe(false)
  }, 60_000)

  /** A booking a prepayment can be for. */
  const booking = async () => {
    const id = newId('rv')
    await world.owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, '2030-01-05', '2030-01-05T20:00:00Z', 'booking', 'requested', 4, 'Maria',
               'restro', 'system', 'test-seed')`,
      [id, world.tenantId, world.venueId],
    )
    return id
  }
  /** A payment as stored: of a shared bill at table `table` (their numbers are 1 to 4), or a booking's. */
  const paymentOf = async (state: string, table: number | 'booking' = 1) => {
    const id = newId('py')
    const tableId = table === 'booking' ? null : (world.tables[table - 1] as string)
    const ended = ['captured', 'released', 'unconfirmed'].includes(state)
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, reservation_id, service_date, kind, state,
          handle_hash, amount_minor, tip_minor, captured_minor, currency, provider_kind, shared_minor,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, current_date, $7, $8, $9, 4000, 0, $10, 'EUR', 'sim-pay', $11,
               $12, 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        tableId,
        tableId === null ? null : await world.openSitting(tableId),
        tableId === null ? await booking() : null,
        tableId === null ? 'prepayment' : 'on_bill',
        state,
        sha(id),
        state === 'captured' ? 4000 : null,
        tableId === null ? null : 4000,
        ended ? new Date() : null,
      ],
    )
    return id
  }
  /** A card of the shared bill `payment` that is still being let go. */
  const cardLeft = async (payment: string) => {
    const hold = newId('ph')
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor, currency,
          provider_kind, capture_before, source, actor, job_id)
       values ($1, $2, $3, $4, 'releasing', $5, 4000, 0, 'EUR', 'sim-pay', now() + interval '1 hour',
               'restro', 'system', 'test-seed')`,
      [hold, world.tenantId, world.venueId, payment, sha(hold)],
    )
    return hold
  }
  const disconnect = () => run({ type: 'payment_account.disconnect' })
  /** Both are refused, and both name `open`: the delete, and Disconnect in its answer's details. */
  const bothRefusedFor = async (open: Record<string, unknown>) => {
    await expect(remove()).rejects.toMatchObject({ open })
    expect(await disconnect()).toMatchObject({
      status: 'refused',
      code: 'payment_in_flight',
      details: open,
    })
  }
  const settle = (payment: string) =>
    world.owner.query(
      "update restro.payments set state = 'released', settled_at = now() where id = $1",
      [payment],
    )
  const tableOpen = (label: string, releasing: boolean) => ({
    what: 'table',
    label,
    numbered: true,
    releasing,
  })

  it('a card still being let go after its payment ended holds back both, until its hold runs out', async () => {
    const hold = await cardLeft(await paymentOf('released'))
    const heldUntil = (until: string) =>
      world.owner.query(`update restro.payment_holds set ${until} where id = $1`, [hold])
    await bothRefusedFor(tableOpen('1', true))
    // The provider never said until when: a week after the card was asked, and no longer.
    await heldUntil("capture_before = null, created_at = now() - interval '6 days 23 hours'")
    await expect(remove()).rejects.toMatchObject({ open: { what: 'table' } })
    await heldUntil("created_at = now() - interval '7 days 1 minute'")
    expect(await disconnect()).toMatchObject({ status: 'accepted' })
    // The provider's own deadline counts, however old the ask is.
    await heldUntil("capture_before = now() + interval '1 hour'")
    await expect(remove()).rejects.toMatchObject({ open: { what: 'table' } })
    await heldUntil("capture_before = now() - interval '1 minute'")
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it('Disconnect and the delete name the same open payment, and one that has not ended before a card being let go', async () => {
    // The oldest is at a table and only lets a card go: whoever reads it can do nothing there.
    await cardLeft(await paymentOf('released', 1))
    const pay = await songToPay()
    expect(await pay()).toMatchObject({ status: 'accepted' })
    await bothRefusedFor({ what: 'song_request' })
    const prepaid = await paymentOf('held', 'booking')
    await bothRefusedFor({ what: 'prepayment' })
    const table = await paymentOf('held', 2)
    await bothRefusedFor(tableOpen('2', false))
    await settle(table)
    await settle(prepaid)
    await world.owner.query(
      "update restro.payments set state = 'released', settled_at = now() where kind = 'song_request' and venue_id = $1",
      [world.venueId],
    )
    await bothRefusedFor(tableOpen('1', true))
  }, 60_000)

  it('a payment that waits for a manager’s answer is a table’s open payment, whatever its cards do', async () => {
    await cardLeft(await paymentOf('released', 1))
    await cardLeft(await paymentOf('unconfirmed', 3))
    await bothRefusedFor(tableOpen('3', false))
  }, 60_000)

  it('what a refusal carries is the open thing’s name and nothing else', async () => {
    await cardLeft(await paymentOf('released', 4))
    const answer = await disconnect()
    expect(answer).toHaveProperty('details', tableOpen('4', true))
  }, 60_000)

  /** Restro's own refund on `payment`: still to be sent, or `sent` and never read back. */
  const refundOf = async (payment: string, sent: boolean, hold: string | null = null) => {
    const refund = newId('rf')
    await world.owner.query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, origin, line_position, hold_id, amount_minor,
          service_date, provider_refund_ref, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 500, current_date, $8, 'restro', 'system', 'test-seed')`,
      [
        refund,
        world.tenantId,
        world.venueId,
        payment,
        hold === null ? 'line' : 'share_ended',
        hold === null ? 1 : null,
        hold,
        sent ? `re_${refund}` : null,
      ],
    )
    return refund
  }
  /** The account the card was charged at, as the payment, or the card, recorded it. */
  const chargedAt = (table: 'payments' | 'payment_holds', id: string, account: string) =>
    world.owner.query(`update restro.${table} set provider_account_ref = $2 where id = $1`, [
      id,
      account,
    ])
  const venueAccount = async () =>
    (
      await world.owner.query<{ account_ref: string }>(
        'select account_ref from restro.payment_accounts where venue_id = $1',
        [world.venueId],
      )
    ).rows[0]?.account_ref as string
  const checks = (value: Record<string, unknown>) =>
    world.owner.query('update restro.payment_accounts set checks = $2 where venue_id = $1', [
      world.venueId,
      value,
    ])
  const accountIs = (state: string) =>
    world.owner.query('update restro.payment_accounts set state = $2 where venue_id = $1', [
      world.venueId,
      state,
    ])

  it('a refund still to be sent holds back the delete, never Disconnect, which leaves it to be sent', async () => {
    const refund = await refundOf(await paymentOf('captured'), false)
    expect(await disconnect()).toMatchObject({ status: 'accepted' })
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await world.owner.query('update restro.payment_refunds set failed_at = now() where id = $1', [
      refund,
    ])
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it('a refund already sent at an account that still answers holds back the delete until it is read back', async () => {
    const refund = await refundOf(await paymentOf('captured'), true)
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await world.owner.query(
      'update restro.payment_refunds set confirmed_at = now() where id = $1',
      [refund],
    )
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it.each(['access_removed', 'account_closed'])(
    'a refund already sent at an account that is over for Restro (%s) holds back nothing: nobody can read it any more',
    async (lostReason) => {
      await refundOf(await paymentOf('captured'), true)
      await accountIs('lost_access')
      await checks({ lostReason })
      expect(await remove()).toMatchObject({ changed: true })
    },
    60_000,
  )

  it('a refused key, a paused or a disconnected account is no removal: a refund already sent still holds back the delete', async () => {
    const payment = await paymentOf('captured')
    await chargedAt('payments', payment, await venueAccount())
    await refundOf(payment, true)
    const refused = () => expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await accountIs('lost_access')
    await refused()
    await checks({ lostReason: 'restricted' })
    await refused()
    await checks({})
    await world.owner.query(
      'update restro.payment_accounts set paying_paused_at = now() where venue_id = $1',
      [world.venueId],
    )
    await refused()
    await accountIs('disconnected')
    await refused()
    expect(await isDeleted()).toBe(false)
  }, 60_000)

  it.each(['the payment’s', 'the card’s'])(
    'the account that counts is the one the card was charged at, %s own, while the venue has another now',
    async (whose) => {
      const payment = await paymentOf('captured')
      const hold = whose === 'the card’s' ? await cardLeft(payment) : null
      if (hold !== null) {
        await world.owner.query(
          "update restro.payment_holds set state = 'captured', settled_at = now(), captured_minor = 4000 where id = $1",
          [hold],
        )
        // The payment itself names the account the venue has now.
        await chargedAt('payments', payment, await venueAccount())
      }
      const earlier = 'acct_venue_earlier'
      await (hold === null
        ? chargedAt('payments', payment, earlier)
        : chargedAt('payment_holds', hold, earlier))
      await refundOf(payment, true, hold)
      const before = (removedAt: string | null) =>
        checks({ earlierAccounts: [{ providerKind: 'sim-pay', accountRef: earlier, removedAt }] })
      // The venue only moved to another account: the earlier one still answers.
      await before(null)
      await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
      // Restro is removed at today's account, which says nothing about the earlier one.
      await checks({ lostReason: 'access_removed' })
      await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
      await before('2030-01-04T10:00:00Z')
      expect(await remove()).toMatchObject({ changed: true })
    },
    60_000,
  )

  /** A sent refund on a payment that names no account of its own, nor does its card. */
  const refundWithoutAccount = async () => {
    const payment = await paymentOf('captured')
    await refundOf(payment, true)
    const { rows } = await world.owner.query(
      'select provider_account_ref from restro.payments where id = $1',
      [payment],
    )
    expect(rows).toEqual([{ provider_account_ref: null }])
  }

  it('a payment that names no account of its own counts as charged at the venue’s present one', async () => {
    await refundWithoutAccount()
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await accountIs('lost_access')
    await checks({ lostReason: 'access_removed' })
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it.each([
    [
      'the venue’s account is another provider’s, removed or not',
      `update restro.payment_accounts
          set provider_kind = 'other-pay', state = 'lost_access',
              checks = '{"lostReason":"access_removed"}' where venue_id = $1`,
    ],
    ['the venue has no account', 'delete from restro.payment_accounts where venue_id = $1'],
  ])(
    'a refund already sent at an account nobody can name holds back the delete: %s',
    async (_, change) => {
      await refundWithoutAccount()
      await world.owner.query(change, [world.venueId])
      await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
      expect(await isDeleted()).toBe(false)
    },
    60_000,
  )

  it('one refund nobody can read any more doesn’t hide another that can still be read', async () => {
    const gone = await paymentOf('captured', 1)
    await chargedAt('payments', gone, 'acct_venue_earlier')
    await refundOf(gone, true)
    const alive = await refundOf(await paymentOf('captured', 2), true)
    await checks({
      earlierAccounts: [
        {
          providerKind: 'sim-pay',
          accountRef: 'acct_venue_earlier',
          removedAt: '2030-01-04T10:00:00Z',
        },
      ],
    })
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await world.owner.query(
      'update restro.payment_refunds set confirmed_at = now() where id = $1',
      [alive],
    )
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it('a refund never sent holds back the delete at a removed account too, until the worker has ended it as failed', async () => {
    const refund = await refundOf(await paymentOf('captured'), false)
    await accountIs('lost_access')
    await checks({ lostReason: 'access_removed' })
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await world.owner.query('update restro.payment_refunds set failed_at = now() where id = $1', [
      refund,
    ])
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)

  it.each([
    ['nobody answered', null],
    ['a person says it was refunded', 'refunded'],
  ])(
    'a refund nobody knows the end of holds back neither Disconnect nor the delete: %s (#1290)',
    async (_, answer) => {
      const refund = await refundOf(await paymentOf('captured'), false)
      await accountIs('lost_access')
      await checks({ lostReason: 'access_removed' })
      await world.owner.query(
        `update restro.payment_refunds
            set unknown_at = now(), answer = $2::text,
                answered_at = case when $2::text is null then null else now() end,
                answered_by = case when $2::text is null then null else 'staff:sm_1' end
          where id = $1`,
        [refund, answer],
      )
      expect(await disconnect()).toMatchObject({ status: 'accepted' })
      expect(await remove()).toMatchObject({ changed: true })
    },
    60_000,
  )
})
