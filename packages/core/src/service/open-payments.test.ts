// "A card payment at this venue is still open" (#1290), on a real Postgres as the restro_app role:
// a delete and a payment that starts at the same moment, each on its own connection, so one of the
// two always loses; and what holds back a delete but not Disconnect, or both. Which open thing a
// delete names is in the web app's `venue-lifecycle-actions.test.ts`. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'

import type { ReadTx } from '@restro/db'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { archiveVenue, CardPaymentOpenError } from '../apply/venue-lifecycle'
import { newId } from '../ids'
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
    archiveVenue(world.app, world.tenantId, world.venueId, { openCardPayment: check })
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
    const removing = remove(async (tx: Pick<ReadTx, 'select'>, venueId) => {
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

  /** A payment of a shared bill at the table, already ended. */
  const endedPayment = async (state: 'released' | 'captured') => {
    const id = newId('py')
    const tableId = world.tables[0] as string
    const taken = state === 'captured' ? 4000 : null
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, currency, provider_kind, shared_minor, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6, $7, 4000, 0, $8, 'EUR', 'sim-pay',
               4000, now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        tableId,
        await world.openSitting(tableId),
        state,
        sha(id),
        taken,
      ],
    )
    return id
  }
  const disconnect = () => run({ type: 'payment_account.disconnect' })

  it('a card still being let go after its payment ended holds back both, until its hold runs out', async () => {
    const payment = await endedPayment('released')
    const hold = newId('ph')
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor, currency,
          provider_kind, capture_before, source, actor, job_id)
       values ($1, $2, $3, $4, 'releasing', $5, 4000, 0, 'EUR', 'sim-pay', now() + interval '1 hour',
               'restro', 'system', 'test-seed')`,
      [hold, world.tenantId, world.venueId, payment, sha(hold)],
    )
    const heldUntil = (until: string) =>
      world.owner.query(`update restro.payment_holds set ${until} where id = $1`, [hold])
    await expect(remove()).rejects.toMatchObject({ open: { what: 'table' } })
    expect(await disconnect()).toMatchObject({ status: 'refused', code: 'payment_in_flight' })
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

  it('a refund still to be sent holds back the delete, never Disconnect, which leaves it to be sent', async () => {
    const payment = await endedPayment('captured')
    const refund = newId('rf')
    await world.owner.query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'line', 1, 500, current_date, 'restro', 'system', 'test-seed')`,
      [refund, world.tenantId, world.venueId, payment],
    )
    expect(await disconnect()).toMatchObject({ status: 'accepted' })
    await expect(remove()).rejects.toMatchObject({ open: { what: 'refund' } })
    await world.owner.query('update restro.payment_refunds set failed_at = now() where id = $1', [
      refund,
    ])
    expect(await remove()).toMatchObject({ changed: true })
  }, 60_000)
})
