// The items a stopped payment left on its payment table, free again once the POS shows them back on
// the guests' table (#1290, D213): `payment.lines_back` and the step that keeps what was left, on a
// real Postgres as the restro_app role. Only a reading frees them, never a tap. The worker's reading
// itself is in `apps/worker/tests/payment-route.test.ts`. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService, type ServiceCommand } from './index'

const STRANDED = 'payment_stranded'

interface Line {
  readonly pos: string
  readonly quantity: string
  readonly amountMinor: number
}

describe.skipIf(!hasDatabase)('items back on the guests’ table (restro_app role)', () => {
  let world: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('payment-lines-back')
  })
  afterAll(async () => {
    await world?.close()
  })
  afterEach(async () => {
    await world.owner.query('delete from restro.alerts where venue_id = $1', [world.venueId])
  })

  const apply = async (
    command: Record<string, unknown>,
    origin: 'worker' | 'staff' | 'guest' = 'worker',
  ) => {
    const { result } = await applyService(world.app, command as unknown as ServiceCommand, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin,
      actor:
        origin === 'staff'
          ? { kind: 'user', userId: 'someone', sessionId: 'session-1' }
          : origin === 'guest'
            ? { kind: 'guest' }
            : { kind: 'system' },
      jobId: `job-${randomUUID()}`,
    })
    return result as {
      readonly status: string
      readonly code?: string | null
      readonly details: Record<string, unknown>
    }
  }

  const table = (index: number) => world.tables[index] as string
  const HERE = 1
  const PAYMENT_TABLE = 2

  /** Two lines of the payment, as the POS holds them on the payment table (its own references). */
  const left = (id: string): Line[] => [
    { pos: `${id}-a`, quantity: '1', amountMinor: 1000 },
    { pos: `${id}-b`, quantity: '2', amountMinor: 2200 },
  ]

  /** A table payment that ended "not charged" with its items still on its payment table. */
  const seed = async (more: Record<string, unknown> = {}) => {
    const tableId = table(HERE)
    const open = await world.owner.query<{ id: string }>(
      'select id from restro.sittings where table_id = $1 and ended_at is null',
      [tableId],
    )
    const id = newId('py')
    const row = {
      id,
      tenant_id: world.tenantId,
      venue_id: world.venueId,
      table_id: tableId,
      sitting_id: open.rows[0]?.id ?? (await world.openSitting(tableId)),
      service_date: '2026-12-20',
      kind: 'on_bill',
      state: 'not_charged',
      reason: 'access_removed',
      settled_at: new Date(),
      handle_hash: randomUUID().replaceAll('-', '').repeat(2),
      currency: 'EUR',
      provider_kind: 'sim-pay',
      provider_account_ref: 'acct_test',
      amount_minor: 3200,
      payment_table_id: table(PAYMENT_TABLE),
      source: 'restro',
      actor: 'system',
      job_id: 'test-seed',
      ...more,
    }
    const names = Object.keys(row)
    await world.owner.query(
      `insert into restro.payments (${names.join(', ')})
       values (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(row),
    )
    for (const [index, line] of left(id).entries()) {
      // The picked line's reference on the guests' table: what is left of a split line keeps it.
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, pos_line_ref, quantity,
            pos_amount_minor, display_name, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'Gin tonic', 'restro', 'system', 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          id,
          tableId,
          index + 1,
          `${id}-picked-${index}`,
          line.quantity,
          line.amountMinor,
        ],
      )
    }
    return id
  }
  const kept = (id: string, lines: readonly Line[] = left(id)) =>
    apply({
      type: 'payment.step',
      paymentId: id,
      step: 'linesLeft',
      outcome: 'done',
      answer: null,
      idempotencyKey: `${id}:linesLeft`,
      lines,
    })
  /** A payment whose lines left on the payment table were read and kept. */
  const stranded = async (more: Record<string, unknown> = {}) => {
    const id = await seed(more)
    expect(await kept(id)).toMatchObject({ status: 'accepted' })
    return id
  }
  const reading = (
    id: string,
    read: {
      readonly complete?: boolean
      readonly onPaymentTable?: readonly Line[]
      readonly onGuestTables?: readonly Line[]
    } = {},
  ) =>
    apply({
      type: 'payment.lines_back',
      paymentId: id,
      complete: read.complete ?? true,
      onPaymentTable: read.onPaymentTable ?? [],
      onGuestTables: read.onGuestTables ?? left(id),
    })
  const hold = async (paymentId: string, state: string, reason: string | null = null) => {
    const id = newId('ph')
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor, tip_minor,
          currency, provider_kind, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 1000, 0, 'EUR', 'sim-pay', now(),
               'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        paymentId,
        state,
        reason,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    return id
  }
  const alerted = (id: string) =>
    world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, '2026-12-20', $4, 'venue', $5, 'alerts.answer', $6::jsonb,
               'restro', 'system', 'test-seed')`,
      [newId('al'), world.tenantId, world.venueId, STRANDED, id, JSON.stringify({ paymentId: id })],
    )
  const alertsOpen = async (id: string) =>
    (
      await world.owner.query<{ open: boolean }>(
        `select done_at is null as open from restro.alerts
          where venue_id = $1 and subject_id = $2 and kind = $3`,
        [world.venueId, id, STRANDED],
      )
    ).rows.map((row) => row.open)
  /** Each line of the payment: true while the payment holds it. */
  const locked = async (id: string) =>
    (
      await world.owner.query<{ open: boolean }>(
        'select open from restro.payment_lines where payment_id = $1 order by position',
        [id],
      )
    ).rows.map((row) => row.open)
  const logged = async (id: string) =>
    (
      await world.owner.query<{ reason: string }>(
        `select reason from restro.log_entries
          where venue_id = $1 and payment_id = $2 and kind = 'payment.lines_checked' order by seq`,
        [world.venueId, id],
      )
    ).rows.map((row) => row.reason)
  const stepsKept = async (id: string) =>
    (
      await world.owner.query<{ answer: string | null; lines: Line[] }>(
        `select answer, lines from restro.payment_steps
          where payment_id = $1 and step = 'linesLeft' order by seq`,
        [id],
      )
    ).rows
  const stays = async (id: string, log: readonly string[]) => {
    expect(await locked(id)).toEqual([true, true])
    expect(await logged(id)).toEqual(log)
  }

  describe('every line is back', () => {
    it('frees the items, refreshes the table and closes the open question', async () => {
      const id = await stranded()
      await alerted(id)
      // An earlier reading, so the table's order row is there: a command makes it where it is missing.
      await reading(id, { complete: false })
      const version = async () =>
        (
          await world.owner.query<{ version: number }>(
            `select o.version::int as version from restro.table_orders o
               join restro.payments p on p.sitting_id = o.sitting_id where p.id = $1`,
            [id],
          )
        ).rows.map((row) => row.version)
      const before = await version()
      expect(before).toEqual([expect.any(Number)])
      expect(await reading(id)).toMatchObject({
        status: 'accepted',
        details: { state: 'not_charged', changed: true, reading: 'back' },
      })
      expect(await locked(id)).toEqual([false, false])
      expect(await alertsOpen(id)).toEqual([false])
      expect(await logged(id)).toEqual(['incomplete', 'back'])
      // What a phone at the table sees has changed, so the version rises once.
      expect(await version()).toEqual(before.map((was) => was + 1))
    })

    it('run twice: one change, one entry', async () => {
      const id = await stranded()
      await reading(id)
      const [first] = (
        await world.owner.query<{ at: string }>(
          'select lines_back_at::text as at from restro.payments where id = $1',
          [id],
        )
      ).rows
      expect(await reading(id)).toMatchObject({ status: 'accepted', details: { changed: false } })
      const [second] = (
        await world.owner.query<{ at: string }>(
          'select lines_back_at::text as at from restro.payments where id = $1',
          [id],
        )
      ).rows
      expect(first?.at).toEqual(expect.any(String))
      expect(second).toEqual(first)
      expect(await logged(id)).toEqual(['back'])
    })

    it('lets go of the party’s advance, for another payment to take', async () => {
      const reservationId = newId('rv')
      await world.owner.query(
        `insert into restro.reservations
           (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
            prepay_minor, prepay_currency, source, actor, job_id)
         values ($1, $2, $3, '2026-12-20', '2026-12-20T20:00:00Z', 'booking', 'reserved', 4, 'Ivan',
                 20000, 'EUR', 'restro', 'system', 'test-seed')`,
        [reservationId, world.tenantId, world.venueId],
      )
      const advance = { advance_minor: 500, advance_reservation_id: reservationId }
      const id = await stranded(advance)
      const another = () => seed({ ...advance, state: 'released', reason: null })
      const claims = async (other: string) =>
        world.owner.query("update restro.payments set state = 'captured' where id = $1", [other])
      const other = await another()

      await reading(id, { onGuestTables: [] })
      await expect(claims(other)).rejects.toThrow('payments_advance_reservation_unique')
      expect(await reading(id)).toMatchObject({ details: { reading: 'back' } })
      await claims(other)
    })

    it('lines merged into larger ones on the table are back too', async () => {
      const id = await stranded()
      const [a, b] = left(id) as [Line, Line]
      await reading(id, { onGuestTables: [a, { ...b, quantity: '3', amountMinor: 3300 }] })
      expect(await locked(id)).toEqual([false, false])
    })
  })

  describe('a line below zero, a return, counts the other way round', () => {
    const returned = async (amountMinor: number) => {
      const id = await seed()
      const [a, b] = left(id) as [Line, Line]
      const back = { ...b, quantity: '1', amountMinor: -500 }
      expect(await kept(id, [a, back])).toMatchObject({ status: 'accepted' })
      return { id, read: await reading(id, { onGuestTables: [a, { ...back, amountMinor }] }) }
    }

    it.each([-500, -700])('%i where -500 was left: back', async (amountMinor) => {
      const { id, read } = await returned(amountMinor)
      expect(read).toMatchObject({ details: { changed: true, reading: 'back' } })
      expect(await locked(id)).toEqual([false, false])
    })

    it('-300 where -500 was left: not all of it', async () => {
      const { id, read } = await returned(-300)
      expect(read).toMatchObject({ details: { changed: false, reading: 'not_found' } })
      await stays(id, ['not_found'])
    })
  })

  describe('a reading that proves nothing changes nothing', () => {
    it('an incomplete one, whatever it shows', async () => {
      const id = await stranded()
      expect(await reading(id, { complete: false })).toMatchObject({
        status: 'accepted',
        details: { changed: false, reading: 'incomplete' },
      })
      await stays(id, ['incomplete'])
    })

    it.each<[string, (lines: readonly [Line, Line]) => Line[]]>([
      ['one line is missing', ([a]) => [a]],
      ['a smaller quantity', ([a, b]) => [a, { ...b, quantity: '1' }]],
      ['a smaller amount', ([a, b]) => [a, { ...b, amountMinor: 1100 }]],
      [
        'the same items entered again',
        ([a, b]) => [
          { ...a, pos: 'typed-again-1' },
          { ...b, pos: 'typed-again-2' },
        ],
      ],
    ])('%s', async (_, onTable) => {
      const id = await stranded()
      const onGuestTables = onTable(left(id) as [Line, Line])
      expect(await reading(id, { onGuestTables })).toMatchObject({
        status: 'accepted',
        details: { changed: false, reading: 'not_found' },
      })
      await stays(id, ['not_found'])
    })

    it('what is left of a split line: only the stored references count', async () => {
      const id = await stranded()
      // The picked lines' own references (`payment_lines`) are still on the guests' table.
      const onGuestTables = left(id).map((line, index) => ({
        ...line,
        pos: `${id}-picked-${index}`,
      }))
      expect(await reading(id, { onGuestTables })).toMatchObject({
        details: { changed: false, reading: 'not_found' },
      })
      await stays(id, ['not_found'])
    })

    it('a line on both tables', async () => {
      const id = await stranded()
      expect(await reading(id, { onPaymentTable: left(id).slice(0, 1) })).toMatchObject({
        details: { changed: false, reading: 'not_found' },
      })
      await stays(id, ['not_found'])
    })

    it('nothing was kept of what was left', async () => {
      const id = await seed()
      const onGuestTables = left(id).map((line, index) => ({
        ...line,
        pos: `${id}-picked-${index}`,
      }))
      expect(await reading(id, { onGuestTables })).toMatchObject({
        status: 'accepted',
        details: { changed: false, reading: 'not_recorded' },
      })
      await stays(id, ['not_recorded'])
    })

    it('is logged once, and again only when the result changes', async () => {
      const id = await stranded()
      const away = { onGuestTables: [] }
      await reading(id, away)
      await reading(id, away)
      await stays(id, ['not_found'])
      await reading(id, { complete: false })
      await reading(id, { complete: false })
      await reading(id, away)
      await stays(id, ['not_found', 'incomplete', 'not_found'])
    })
  })

  describe('money that was or may have been taken', () => {
    it.each<[string, string | null]>([
      ['one guest’s card was charged', null],
      ['one guest’s card was charged after it was let go', 'access_removed'],
    ])('%s: never freed', async (_, reason) => {
      const id = await stranded({ shared_minor: 3200 })
      await hold(id, 'released')
      await hold(id, 'captured', reason)
      expect(await reading(id)).toMatchObject({ status: 'refused', code: 'payment_captured' })
      await stays(id, [])
    })

    it('the payment’s own charge: never freed', async () => {
      const id = await stranded()
      await world.owner.query('update restro.payments set captured_minor = 3200 where id = $1', [
        id,
      ])
      expect(await reading(id)).toMatchObject({ status: 'refused', code: 'payment_captured' })
      await stays(id, [])
    })

    it('a charge the provider told of after the ending: never freed', async () => {
      const id = await stranded()
      await apply({
        type: 'payment.step',
        paymentId: id,
        step: 'release',
        outcome: 'refused',
        answer: 'already_captured',
        idempotencyKey: `${id}:release`,
      })
      expect(await reading(id)).toMatchObject({ status: 'refused', code: 'payment_captured' })
      await stays(id, [])
    })

    it.each(['outcome_unknown', 'unconfirmed'])('%s: never freed', async (state) => {
      const id = await stranded()
      await world.owner.query('update restro.payments set state = $2 where id = $1', [id, state])
      expect(await reading(id)).toMatchObject({ status: 'refused', code: 'payment_not_freed' })
      await stays(id, [])
    })
  })

  describe('what was left on the payment table', () => {
    it('is kept once, with the payment table it was read on', async () => {
      const id = await stranded()
      expect(await kept(id, [{ pos: 'other', quantity: '1', amountMinor: 1 }])).toMatchObject({
        status: 'refused',
        code: 'step_attempted',
      })
      expect(await stepsKept(id)).toEqual([{ answer: table(PAYMENT_TABLE), lines: left(id) }])
    })

    it.each<[string, Record<string, unknown>]>([
      ['a payment that has not ended', { state: 'isolated', reason: null, settled_at: null }],
      ['one that may have been charged', { state: 'outcome_unknown' }],
      ['one with its items back', { lines_back_at: new Date() }],
      ['one that no longer has a payment table', { payment_table_id: null }],
    ])('is not kept for %s', async (_, more) => {
      const id = await seed(more)
      expect(await kept(id)).toMatchObject({ status: 'refused', code: 'lines_not_awaited' })
      expect(await stepsKept(id)).toEqual([])
      // One open payment a payment table and a line at a time: the next test starts clear.
      await world.owner.query(
        `update restro.payments set state = 'released', settled_at = now() where id = $1`,
        [id],
      )
    })
  })

  it.each(['staff', 'guest'] as const)('is never taken from %s', async (origin) => {
    const id = await stranded()
    const taken = await apply(
      {
        type: 'payment.lines_back',
        paymentId: id,
        complete: true,
        onPaymentTable: [],
        onGuestTables: left(id),
      },
      origin,
    )
    expect(taken).toMatchObject({ status: 'refused', code: 'origin_not_allowed' })
    await stays(id, [])
  })
})
