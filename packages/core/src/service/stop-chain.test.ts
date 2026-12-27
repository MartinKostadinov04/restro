// The chain a venue reads in its Log (#1290, D213), on a real Postgres as the restro_app role: what
// a stop ended, counted when it is read and never more than can be opened; why a payment ended; and
// the provider's answer that came after it had. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import { applyService, type ServiceCommand } from './index'
import * as nightRead from './night-read'
import { endedBy } from './stop-chain'

const FACTS = {
  controlAnswer: '200',
  controlRequestId: 'req_control',
  actingAnswer: 'account_invalid',
  actingRequestId: 'req_acting',
}

describe.skipIf(!hasDatabase)('the chain in the Log (as the restro_app role)', () => {
  let world: ServiceWorld
  let other: ServiceWorld
  let ownerId: string
  let managerId: string
  let staffId: string
  let today: string
  let yesterday: string

  beforeAll(async () => {
    world = await openServiceWorld('stop-chain')
    other = await openServiceWorld('stop-chain-other')
    ownerId = await world.addUser('owner')
    managerId = await world.addUser('member')
    await world.addStaff(
      ['night.view', 'log.view', 'night.view_full', 'money.follow_up'],
      managerId,
    )
    staffId = await world.addUser('member')
    await world.addStaff(['night.view', 'log.view'], staffId)
    const first = await log(managerId)
    today = first.day
    yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  })
  afterAll(async () => {
    await world?.close()
    await other?.close()
  })

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const asked = (userId: string, at: ServiceWorld = world) => ({
    tenantId: at.tenantId,
    venueId: at.venueId,
    actor: user(userId),
  })
  const log = async (userId: string, more: Record<string, unknown> = {}) => {
    const read = await nightRead.readLog(world.app, { ...asked(userId), limit: 500, ...more })
    if (!read.ok) throw new Error(read.code)
    return read.page
  }
  const ended = async (seq: number, userId = managerId) => {
    const read = await nightRead.readLogEnded(world.app, { ...asked(userId), seq })
    if (!read.ok) throw new Error(read.code)
    return read.ended
  }
  const line = async (seq: number, userId = managerId, day = today) =>
    (await log(userId, { day })).rows.find((row) => row.seq === seq)

  const apply = async (command: Record<string, unknown>, origin: 'worker' | 'staff' = 'worker') => {
    const { result } = await applyService(world.app, command as unknown as ServiceCommand, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin,
      actor: origin === 'worker' ? { kind: 'system' } : user(ownerId),
      jobId: `job-${randomUUID()}`,
      ...(origin === 'staff' ? { signedInAt: new Date() } : {}),
    })
    return result
  }
  const accepted = async (...args: Parameters<typeof apply>) => {
    const result = await apply(...args)
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'accepted' })
  }

  const SEED = "'restro', 'system', 'test-seed'"
  /** Writes one entry of the Log as it would stand there, and says its number. */
  const wrote = async (
    kind: string,
    fields: {
      readonly day?: string
      readonly paymentId?: string
      readonly from?: string
      readonly to?: string
      readonly reason?: string
      readonly causeSeq?: number | null
      readonly details?: Record<string, unknown>
    } = {},
    at: ServiceWorld = world,
  ) => {
    const { rows } = await at.owner.query<{ seq: string }>(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, from_state, to_state, reason,
          cause_seq, details, retention, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'record', ${SEED}) returning seq`,
      [
        at.tenantId,
        at.venueId,
        fields.day ?? today,
        kind,
        fields.paymentId ?? null,
        fields.from ?? null,
        fields.to ?? null,
        fields.reason ?? null,
        fields.causeSeq ?? null,
        JSON.stringify(fields.details ?? {}),
      ],
    )
    return Number(rows[0]?.seq)
  }
  const removal = (day?: string, at: ServiceWorld = world) =>
    wrote(
      'payment_account.removed',
      {
        ...(day === undefined ? {} : { day }),
        reason: 'access_removed',
        details: { account: 'current', providerKind: 'sim-pay' },
      },
      at,
    )

  /** Another venue of the same organisation. */
  const secondVenue = async (): Promise<ServiceWorld> => {
    const venueId = newId('vn')
    await world.owner.query(
      `insert into restro.venues (id, tenant_id, name, slug, public_id, settings)
       select $1, tenant_id, $1, $1, $2, settings from restro.venues where id = $3`,
      [venueId, randomUUID().replaceAll('-', '').slice(0, 12), world.venueId],
    )
    return { ...world, venueId }
  }

  /** A payment of a table, a song or a booking, as it stands. */
  const seed = async (
    state: string,
    fields: {
      readonly ref?: string
      readonly account?: string
      readonly song?: string
      readonly booking?: string
    } = {},
  ) => {
    const onTable = fields.song === undefined && fields.booking === undefined
    const tableId = onTable ? (world.tables[1] as string) : null
    const open = await world.owner.query<{ id: string }>(
      'select id from restro.sittings where table_id = $1 and ended_at is null',
      [world.tables[1]],
    )
    const sittingId = onTable
      ? (open.rows[0]?.id ?? (await world.openSitting(tableId as string)))
      : null
    const id = newId('py')
    const done = !['held', 'cancelling'].includes(state)
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, song_request_id, reservation_id,
          service_date, kind, state, handle_hash, currency, provider_kind, provider_account_ref,
          provider_payment_ref, amount_minor, tip_minor, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', 'sim-pay', $11, $12, 1000, 0,
               case when $13 then now() end, ${SEED})`,
      [
        id,
        world.tenantId,
        world.venueId,
        tableId,
        sittingId,
        fields.song ?? null,
        fields.booking ?? null,
        today,
        fields.song !== undefined
          ? 'song_request'
          : fields.booking !== undefined
            ? 'prepayment'
            : 'on_bill',
        state,
        fields.account ?? null,
        fields.ref ?? `simpay_${id}`,
        done,
      ],
    )
    return id
  }
  /** A payment this entry ended, with the entry that says so. */
  const endedAs = async (causeSeq: number | null, to = 'not_charged', kind = 'payment.state') => {
    const id = await seed(to)
    await wrote(kind, { paymentId: id, from: 'held', to, reason: 'access_removed', causeSeq })
    return id
  }
  const booking = async () => {
    const id = newId('rv')
    await world.owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, $4::date, ($4::date + time '20:00') at time zone 'UTC', 'booking',
               'reserved', 4, 'Party', ${SEED})`,
      [id, world.tenantId, world.venueId, today],
    )
    return id
  }
  let priceId: string | null = null
  const price = async () => {
    if (priceId !== null) return priceId
    priceId = newId('pl')
    await world.owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 1000, 3800, 'EUR', ${SEED})`,
      [priceId, world.tenantId, world.venueId],
    )
    return priceId
  }
  const song = async () => {
    const id = newId('sq')
    const songId = `sg_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Alpha', 'A Band', ${SEED})`,
      [songId, `ref-${songId}`],
    )
    await world.owner.query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, status,
          is_free, amount_minor, price_id, currency, supporters, asked_at, release_by, marked_at,
          marked_by, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'song', $6, encode(sha256(convert_to($1, 'UTF8')), 'hex'),
               'played', false, 1000, $5, 'EUR', 1, now(), now() + interval '1 hour', now(),
               'system', now(), ${SEED})`,
      [id, world.tenantId, world.venueId, today, await price(), songId],
    )
    return id
  }

  /** What the line of a stop counts. */
  const counted = async (seq: number) => (await line(seq))?.stop?.ended

  describe('what a stop ended', () => {
    it('is counted by how each payment ended', async () => {
      const both = await removal()
      await endedAs(both)
      await endedAs(both)
      await endedAs(both, 'outcome_unknown')
      expect((await line(both))?.stop).toEqual({
        kind: 'access_removed',
        payingStopped: false,
        ended: { total: 3, notCharged: 2, unknown: 1, charged: 0 },
      })

      const one = await removal()
      await endedAs(one, 'released')
      expect(await counted(one)).toEqual({ total: 1, notCharged: 1, unknown: 0, charged: 0 })

      const none = await removal()
      const alone = await line(none)
      expect(alone?.stop).toEqual({ kind: 'access_removed', payingStopped: false, ended: null })
      expect(await ended(none)).toEqual({ day: today, rows: [] })
    })

    it('counts a payment once, by its last ending, and none still on its way there', async () => {
      const cause = await removal()
      const twice = await seed('released')
      for (const [from, to] of [
        ['held', 'cancelling'],
        ['cancelling', 'released'],
      ] as const) {
        await wrote('payment.state', { paymentId: twice, from, to, causeSeq: cause })
      }
      const ending = await seed('cancelling')
      await wrote('payment.state', {
        paymentId: ending,
        from: 'held',
        to: 'cancelling',
        causeSeq: cause,
      })
      // One ending again after it was first said to have ended is not over either.
      const again = await seed('cancelling')
      await wrote('payment.state', {
        paymentId: again,
        from: 'held',
        to: 'released',
        causeSeq: cause,
      })
      expect(await counted(cause)).toEqual({ total: 1, notCharged: 1, unknown: 0, charged: 0 })
      expect((await ended(cause)).rows.map((row) => [row.paymentId, row.toState])).toEqual([
        [twice, 'released'],
      ])
    })

    it('leaves out a payment a person ended, or one that was charged in the end', async () => {
      const cause = await removal()
      await endedAs(null)
      const charged = await endedAs(cause)
      await wrote('payment.state', { paymentId: charged, from: 'not_charged', to: 'captured' })
      expect((await line(cause))?.stop?.ended).toBeNull()
    })

    it.each(['unconfirmed', 'unresolved'])('leaves out one that ended as %s since', async (to) => {
      const cause = await removal()
      const id = await endedAs(cause)
      expect((await counted(cause))?.total).toBe(1)
      await wrote('payment.state', { paymentId: id, from: 'not_charged', to })
      expect(await counted(cause)).toBeNull()
    })

    it('keeps one whose ending was written again with no change', async () => {
      const cause = await removal()
      const id = await endedAs(cause)
      await wrote('payment.state', { paymentId: id, from: 'not_charged', to: 'not_charged' })
      expect((await counted(cause))?.total).toBe(1)
      expect((await ended(cause)).rows.map((row) => row.paymentId)).toEqual([id])
    })

    it('leaves a payment that something else ended last to that alone', async () => {
      const [first, last] = [await removal(), await removal()]
      const paymentId = await seed('not_charged')
      const [from, to] = ['outcome_unknown', 'not_charged']
      await wrote('payment.state', { paymentId, from: 'held', to: from, causeSeq: first })
      await wrote('payment.state', { paymentId, from, to, causeSeq: last })
      const byPerson = await seed('not_charged')
      await wrote('payment.state', { paymentId: byPerson, from: 'held', to: from, causeSeq: first })
      await wrote('payment.state', { paymentId: byPerson, from, to })
      expect((await line(first))?.stop?.ended).toBeNull()
      expect((await ended(first)).rows).toEqual([])
      expect((await ended(last)).rows.map((row) => row.paymentId)).toEqual([paymentId])
    })

    /** One payment a stop ended, whose count is read after what the provider said later. */
    const stopped = async (to: 'not_charged' | 'outcome_unknown') => {
      const cause = await removal()
      return { cause, id: await endedAs(cause, to) }
    }
    const only = (part: 'notCharged' | 'unknown' | 'charged') => ({
      total: 1,
      notCharged: 0,
      unknown: 0,
      charged: 0,
      [part]: 1,
    })

    it('counts by what is known now: not known, then charged', async () => {
      const { cause, id } = await stopped('outcome_unknown')
      expect(await counted(cause)).toEqual(only('unknown'))
      await accepted(step(id, 'done'))
      expect(await counted(cause)).toEqual(only('charged'))
      // How it ended is written once and stays.
      expect((await ended(cause)).rows.map((row) => row.toState)).toEqual(['outcome_unknown'])
    })

    it('says under a payment in its list what the provider said later (#1290)', async () => {
      const cause = await removal()
      const [late, silent] = [
        await endedAs(cause, 'outcome_unknown'),
        await endedAs(cause, 'outcome_unknown'),
      ]
      await accepted(step(late, 'done'))
      const later = new Map(
        (await ended(cause)).rows.map((row) => [
          row.paymentId,
          (row as { laterAnswers?: readonly unknown[] }).laterAnswers,
        ]),
      )
      expect(later.get(late)).toEqual([
        { charged: true, providerKind: 'sim-pay', at: expect.any(Date), day: today },
      ])
      expect(later.get(silent)).toBeUndefined()
      // Only there: the Log has the answer as a line of its own.
      const said = (await log(managerId)).rows.filter((row) => row.paymentId === late)
      expect(said).toHaveLength(2)
      for (const row of said) expect(row).not.toHaveProperty('laterAnswers')
    })

    it('counts by what is known now: not known, then not charged', async () => {
      const { cause, id } = await stopped('outcome_unknown')
      await accepted(step(id, 'refused', { answer: 'gone' }))
      expect(await counted(cause)).toEqual(only('notCharged'))
      expect((await ended(cause)).rows.map((row) => row.toState)).toEqual(['outcome_unknown'])
    })

    it('counts by what is known now: not charged, then charged', async () => {
      const { cause, id } = await stopped('not_charged')
      expect(await counted(cause)).toEqual(only('notCharged'))
      await apply(observed(id, 1000))
      expect(await counted(cause)).toEqual(only('charged'))
    })

    it('counts by what is known now: not known, and no clear answer since', async () => {
      const { cause, id } = await stopped('outcome_unknown')
      await accepted(step(id, 'unknown'))
      expect(await counted(cause)).toEqual(only('unknown'))
    })

    /** The same of a shared bill of two cards. */
    const stoppedShared = async (states: Parameters<typeof shared>[0]) => {
      const cause = await removal()
      const bill = await shared(states)
      await wrote('payment.state', {
        paymentId: bill.id,
        from: 'held',
        to: 'outcome_unknown',
        causeSeq: cause,
      })
      return { cause, ...bill }
    }

    it('does not know of a shared bill while a card has not answered, another charged', async () => {
      const { cause, answered } = await stoppedShared(['outcome_unknown', 'captured'])
      await answered(0, 'attempting')
      expect(await counted(cause)).toEqual(only('unknown'))
      await answered(0, 'refused', 'gone')
      expect(await counted(cause)).toEqual(only('charged'))
    })

    it('knows of a shared bill once every card has answered, a card charged later too', async () => {
      const { cause, answered, noticed } = await stoppedShared([
        'outcome_unknown',
        'outcome_unknown',
      ])
      await answered(0, 'attempting')
      await answered(1, 'attempting')
      expect(await counted(cause)).toEqual(only('unknown'))
      await noticed(0)
      expect(await counted(cause)).toEqual(only('unknown'))
      await noticed(1)
      expect(await counted(cause)).toEqual(only('charged'))
    })

    it('knows a shared bill as not charged once no card was', async () => {
      const { cause, answered } = await stoppedShared(['outcome_unknown', 'outcome_unknown'])
      await answered(0, 'attempting')
      await answered(1, 'attempting')
      await answered(0, 'refused', 'gone')
      expect(await counted(cause)).toEqual(only('unknown'))
      await answered(1, 'refused', 'gone')
      expect(await counted(cause)).toEqual(only('notCharged'))
    })

    /** A shared bill the stop left partly charged: its cards let go, and staff's to finish. */
    const partlyCharged = async (
      cause: number | null,
      states: Parameters<typeof shared>[0] = ['outcome_unknown', 'captured'],
    ) => {
      const bill = await shared(states)
      await world.owner.query("update restro.payments set state = 'unconfirmed' where id = $1", [
        bill.id,
      ])
      await wrote('payment.state', {
        paymentId: bill.id,
        from: 'isolated',
        to: 'unconfirmed',
        reason: 'close_refused',
        causeSeq: cause,
      })
      return bill
    }

    it('counts a shared bill it left partly charged, by what is known of its cards', async () => {
      const cause = await removal()
      const { id, answered } = await partlyCharged(cause)
      await answered(0, 'attempting')
      expect(await counted(cause)).toEqual(only('unknown'))
      await answered(0, 'refused', 'gone')
      expect(await counted(cause)).toEqual(only('charged'))
      expect((await ended(cause)).rows).toMatchObject([
        { paymentId: id, toState: 'unconfirmed', why: { seq: cause, kind: 'access_removed' } },
      ])
    })

    it('leaves out a partly charged bill the till did not close: no stop ended that', async () => {
      const cause = await removal()
      await partlyCharged(null)
      expect(await counted(cause)).toBeNull()
      // Nor one that ended otherwise since: closed by staff after all.
      const { id } = await partlyCharged(cause)
      expect((await counted(cause))?.total).toBe(1)
      await wrote('payment.state', { paymentId: id, from: 'unconfirmed', to: 'captured' })
      expect(await counted(cause)).toBeNull()
    })

    it('puts a partly charged bill in one part beside the others', async () => {
      const cause = await removal()
      await endedAs(cause)
      await endedAs(cause, 'outcome_unknown')
      const open = await partlyCharged(cause)
      await open.answered(0, 'attempting')
      await partlyCharged(cause, ['captured', 'captured'])
      expect(await counted(cause)).toEqual({ total: 4, notCharged: 1, unknown: 2, charged: 1 })
      expect((await ended(cause)).rows).toHaveLength(4)
    })

    it('puts each payment in one part, so the parts add up to the total', async () => {
      const cause = await removal()
      await endedAs(cause)
      const late = [await endedAs(cause), await endedAs(cause, 'outcome_unknown')]
      const refused = await endedAs(cause, 'outcome_unknown')
      await endedAs(cause, 'outcome_unknown')
      for (const id of late) await apply(observed(id, 1000))
      await accepted(step(refused, 'refused', { answer: 'gone' }))
      expect(await counted(cause)).toEqual({ total: 5, notCharged: 2, unknown: 1, charged: 2 })
    })

    it('counts one that ended on the next service day, and opens it', async () => {
      const cause = await removal(yesterday)
      const next = await endedAs(cause, 'not_charged', 'song_request.money')
      expect((await line(cause, managerId, yesterday))?.stop?.ended?.total).toBe(1)
      const read = await ended(cause)
      expect(read.day).toBe(yesterday)
      expect(read.rows).toMatchObject([
        {
          paymentId: next,
          day: today,
          why: { seq: cause, kind: 'access_removed', day: yesterday },
        },
      ])
    })

    it('is the same number for every reader of the Log, and the same rows', async () => {
      const cause = await removal()
      await endedAs(cause)
      await endedAs(cause, 'outcome_unknown')
      await endedAs(cause, 'not_charged', 'reservation.prepayment')
      for (const reader of [managerId, staffId]) {
        const total = (await line(cause, reader))?.stop?.ended?.total
        expect(total).toBe(3)
        expect((await ended(cause, reader)).rows).toHaveLength(3)
      }
    })

    it('two removals keep two chains', async () => {
      const first = await removal()
      const one = await endedAs(first)
      const second = await removal()
      const two = await endedAs(second)
      expect((await ended(first)).rows.map((row) => row.paymentId)).toEqual([one])
      expect((await ended(second)).rows.map((row) => row.paymentId)).toEqual([two])
    })

    it('finds nothing at another venue, nor under an entry that stopped nothing', async () => {
      const theirs = await removal(undefined, other)
      expect(await ended(theirs)).toEqual({ day: null, rows: [] })
      const plain = await wrote('settings.changed', { reason: 'ordering' })
      await endedAs(plain)
      expect(await ended(plain)).toEqual({ day: null, rows: [] })
      expect((await line(plain))?.stop).toBeUndefined()
      // An entry here that points at another venue's says nothing of it.
      const id = await endedAs(theirs)
      const row = (await log(managerId)).rows.find((one) => one.paymentId === id)
      expect(row).toBeDefined()
      expect(row?.why).toBeUndefined()
    })

    it("finds nothing at the organisation's other venue", async () => {
      const second = await secondVenue()
      const theirs = await removal(undefined, second)
      expect(await ended(theirs)).toEqual({ day: null, rows: [] })
    })

    it("never counts the entries of the organisation's other venue", async () => {
      const second = await secondVenue()
      const [mine, theirs] = [await removal(), await removal(undefined, second)]
      const id = await endedAs(mine)
      const entry = (await ended(mine)).rows[0]?.seq
      const [from, to] = ['held', 'not_charged']
      await wrote('payment.state', { paymentId: newId('py'), from, to, causeSeq: theirs }, second)
      // Nor does one there that names this venue's payment change how it ended here.
      await wrote('payment.state', { paymentId: id, from: to, to: 'captured' }, second)
      // Asked with no filter of the reader's own, so only this read keeps to the venue.
      const counts = (venueId: string) =>
        withTenant(world.app, world.tenantId, (tx) =>
          endedBy(tx, venueId, [mine, theirs], undefined),
        )
      expect((await counts(world.venueId)).map((row) => row.seq)).toEqual([entry])
      expect((await counts(second.venueId)).map((row) => row.causeSeq)).toEqual([theirs])
    })

    it('counts no more than its reader may see', async () => {
      const cause = await removal()
      await endedAs(cause)
      const read = (seen: ReturnType<typeof sql>) =>
        withTenant(world.app, world.tenantId, (tx) => endedBy(tx, world.venueId, [cause], seen))
      expect(await read(sql`true`)).toHaveLength(1)
      expect(await read(sql`false`)).toEqual([])
    })

    it('is for readers of the Log alone', async () => {
      const nobody = await world.addUser('member')
      await world.addStaff(['night.view'], nobody)
      expect(
        await nightRead.readLogEnded(world.app, { ...asked(nobody), seq: await removal() }),
      ).toEqual({ ok: false, code: 'permission_denied' })
    })

    it('carries no reference of the provider or of the message that told of it', async () => {
      const cause = await wrote('payment_account.removed', {
        reason: 'access_removed',
        details: { account: 'current', providerKind: 'sim-pay', noticeId: 'evt_secret_1' },
      })
      const id = await seed('not_charged', { ref: 'pi_secret_1', account: 'acct_secret_1' })
      await wrote('payment.state', {
        paymentId: id,
        from: 'held',
        to: 'not_charged',
        causeSeq: cause,
      })
      const said = JSON.stringify([await line(cause), await ended(cause)])
      expect(said).toContain(id)
      expect(said).not.toMatch(/evt_secret_1|pi_secret_1|acct_secret_1/)
    })
  })

  describe('why a payment ended', () => {
    it.each([
      ['payment_account.removed', 'access_removed', 'access_removed'],
      ['payment_account.removed', 'account_closed', 'account_closed'],
      ['settings.changed', 'payments_lost', 'restricted'],
      ['paying.stopped', 'access_refused', 'access_refused'],
      ['paying.stopped', 'restro_key', 'restro_key'],
      ['alert.raised', 'paying_paused', 'outage'],
    ])('%s, %s: %s, with the provider and the day of its entry', async (kind, reason, says) => {
      const cause = await wrote(kind, {
        day: yesterday,
        reason,
        details: { providerKind: 'sim-pay' },
      })
      const id = await endedAs(cause)
      const row = (await log(managerId)).rows.find((one) => one.paymentId === id)
      expect(row?.why).toMatchObject({
        seq: cause,
        kind: says,
        providerKind: 'sim-pay',
        day: yesterday,
      })
    })

    it('says nothing where its entry was erased, or while the payment is only ending', async () => {
      const erased = await endedAs(2_000_000_000)
      const ending = await seed('cancelling')
      const stopped = await removal()
      await wrote('payment.state', {
        paymentId: ending,
        from: 'held',
        to: 'cancelling',
        causeSeq: stopped,
      })
      await endedAs(stopped)
      const rows = (await log(managerId)).rows
      for (const id of [erased, ending]) {
        const row = rows.find((one) => one.paymentId === id)
        expect(row).toBeDefined()
        expect(row?.why).toBeUndefined()
      }
    })

    it('reads a removal written before it had its own entry as no restriction', async () => {
      const before = await wrote('settings.changed', { reason: 'payments_lost' })
      const named = await wrote('settings.changed', {
        reason: 'payments_lost',
        details: { cause: 'access_removed', providerKind: 'sim-pay' },
      })
      expect((await line(before))?.stop).toBeUndefined()
      expect((await line(named))?.stop).toBeUndefined()
    })

    it('is reached however far down its day it stands', async () => {
      const cause = await removal(yesterday)
      for (let index = 0; index < 4; index += 1) {
        await wrote('payment_account.removed', { day: yesterday, reason: 'access_removed' })
      }
      const short = await log(managerId, { day: yesterday, limit: 2 })
      expect(short.rows).toHaveLength(2)
      const down = await log(managerId, { day: yesterday, limit: 2, reach: cause })
      expect(down.rows).toHaveLength(5)
      expect(down.rows.at(-1)?.seq).toBe(cause)
      // An entry of another day is not on this one, so it changes nothing.
      expect((await log(managerId, { day: today, limit: 2, reach: cause })).rows).toHaveLength(2)
    })
  })

  describe('that paying stopped because of it', () => {
    const account = `acct_${randomUUID().slice(0, 8)}`
    const reading = (canTakePayments: boolean) =>
      accepted({
        type: 'payment_account.observed',
        accountRef: account,
        canTakePayments,
        missing: canTakePayments ? [] : ['identity document'],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      })
    const last = async (kind: string) =>
      (await log(managerId)).rows.find((row) => row.kind === kind)?.stop

    it('is said where paying was on, and only there', async () => {
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
      await accepted({ type: 'payment_account.started', accountRef: account, guestHost: null })
      await reading(true)
      await reading(false)
      expect(await last('settings.changed')).toMatchObject({
        kind: 'restricted',
        payingStopped: true,
      })
      // Paying is off already when the access goes: the removal did not stop it.
      await accepted({
        type: 'payment_account.lost',
        accountRef: account,
        notice: {
          eventId: 'evt_chain_1',
          providerAt: '2026-12-20T20:00:00.000Z',
          receivedAt: '2026-12-20T20:00:05.000Z',
        },
      })
      expect(await last('payment_account.removed')).toMatchObject({
        kind: 'access_removed',
        payingStopped: false,
      })
    })

    it('is said of a removal that found paying on', async () => {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
      await accepted({ type: 'payment_account.started', accountRef: account, guestHost: null })
      await reading(true)
      await accepted({ type: 'payment_account.lost', accountRef: account, facts: FACTS })
      expect(await last('payment_account.removed')).toMatchObject({ payingStopped: true })
    })
  })

  const step = (
    paymentId: string,
    outcome: 'attempting' | 'done' | 'refused' | 'unknown',
    more: Record<string, unknown> = {},
  ) => ({
    type: 'payment.step',
    paymentId,
    step: 'capture',
    outcome,
    answer: null,
    idempotencyKey: `restro:${paymentId}:capture`,
    ...more,
  })
  const observed = (paymentId: string, capturedMinor: number) => ({
    type: 'payment.observe',
    paymentId,
    providerKind: 'sim-pay',
    providerPaymentRef: `simpay_${paymentId}`,
    capturedMinor,
    refunds: null,
    dispute: null,
  })
  const lateAnswers = async (paymentId: string) =>
    (await log(managerId)).rows
      .filter((row) => row.kind === ('payment.late_answer' as never) && row.paymentId === paymentId)
      .map((row) => row.toState)
  const stateOf = async (paymentId: string) =>
    (
      await world.owner.query<{ state: string }>(
        'select state from restro.payments where id = $1',
        [paymentId],
      )
    ).rows[0]?.state

  /** A shared bill of two cards that ended with no word on its money, its cards as they stand. */
  const shared = async (states: readonly [string, string]) => {
    const id = await seed('outcome_unknown')
    const taken = states.filter((state) => state === 'captured').length * 500
    // As a bill closed already ends (`endClosedBill`): what its charged cards took is on it.
    await world.owner.query(
      `update restro.payments
          set shared_minor = 1000, provider_payment_ref = null, captured_minor = $2 where id = $1`,
      [id, taken === 0 ? null : taken],
    )
    const [first, second] = [newId('ph'), newId('ph')]
    for (const [card, state] of [
      [first, states[0]],
      [second, states[1]],
    ]) {
      await world.owner.query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            captured_minor, currency, provider_kind, provider_payment_ref, settled_at, source,
            actor, job_id)
         values ($1, $2, $3, $4, $5, encode(sha256(convert_to($1, 'UTF8')), 'hex'), 500, 0, $6,
                 'EUR', 'sim-pay', $7, case when $5 <> 'releasing' then now() end, ${SEED})`,
        [
          card,
          world.tenantId,
          world.venueId,
          id,
          state,
          state === 'captured' ? 500 : null,
          `simpay_${card}`,
        ],
      )
    }
    const cards = [first, second] as const
    /** What the provider answered to the capture of one card. */
    const answered = (
      at: 0 | 1,
      outcome: 'attempting' | 'done' | 'refused',
      answer: string | null = null,
    ) =>
      accepted(
        step(id, outcome, {
          holdId: cards[at],
          answer,
          idempotencyKey: `restro:${cards[at]}:capture`,
        }),
      )
    /** A notice of the provider that this card was charged. */
    const noticed = (at: 0 | 1) =>
      apply({ ...observed(id, 500), providerPaymentRef: `simpay_${cards[at]}` })
    return { id, cards, answered, noticed }
  }

  describe('an answer that came after the ending', () => {
    const payments = {
      table: () => seed('outcome_unknown'),
      song: async () => seed('outcome_unknown', { song: await song() }),
      booking: async () => seed('outcome_unknown', { booking: await booking() }),
    }
    const kinds = ['table', 'song', 'booking'] as const

    it.each(kinds)('of a %s: charged, once, and the ending stays', async (kind) => {
      const id = await payments[kind]()
      await accepted(step(id, 'done'))
      await accepted(step(id, 'done'))
      expect(await lateAnswers(id)).toEqual(['charged'])
      expect(await stateOf(id)).toBe('outcome_unknown')
      const row = (await log(managerId)).rows.find((one) => one.paymentId === id)
      expect(row).toMatchObject({ kind: 'payment.late_answer', providerKind: 'sim-pay' })
      expect(row?.songRequestId === null).toBe(kind !== 'song')
      expect(row?.tableId === null).toBe(kind !== 'table')
      if (kind === 'song') {
        expect(row?.song).toMatchObject({ greeting: false, title: 'Alpha', artist: 'A Band' })
      } else expect(row?.song).toBeUndefined()
    })

    it.each(kinds)('of a %s: not charged, once, and the ending stays', async (kind) => {
      const id = await payments[kind]()
      await accepted(step(id, 'refused', { answer: 'gone' }))
      await accepted(step(id, 'refused', { answer: 'gone' }))
      expect(await lateAnswers(id)).toEqual(['not_charged'])
      expect(await stateOf(id)).toBe('outcome_unknown')
    })

    it('from a notice too, which still waits for what it could not record', async () => {
      const id = await seed('not_charged')
      expect(await apply(observed(id, 1000))).toMatchObject({ status: 'refused' })
      expect(await apply(observed(id, 1000))).toMatchObject({ status: 'refused' })
      expect(await lateAnswers(id)).toEqual(['charged'])
      const none = await seed('not_charged')
      await apply(observed(none, 0))
      expect(await lateAnswers(none)).toEqual([])
    })

    it('says nothing new: a payment still open, one told as not charged, or no clear answer', async () => {
      const open = await seed('held')
      await accepted(step(open, 'done'))
      const known = await seed('not_charged')
      await accepted(step(known, 'refused', { answer: 'gone' }))
      const unclear = await seed('outcome_unknown')
      await accepted(step(unclear, 'unknown'))
      for (const id of [open, known, unclear]) expect(await lateAnswers(id)).toEqual([])
    })

    it('says "not charged" of a group payment once every card has answered', async () => {
      const { id, answered } = await shared(['outcome_unknown', 'outcome_unknown'])
      await answered(1, 'attempting')
      await answered(0, 'refused', 'gone')
      expect(await lateAnswers(id)).toEqual([])
      await answered(1, 'refused', 'gone')
      expect(await lateAnswers(id)).toEqual(['not_charged'])
    })

    it('never says "not charged" of a group payment with a card that was charged', async () => {
      const { id, answered } = await shared(['outcome_unknown', 'captured'])
      await answered(0, 'refused', 'gone')
      expect(await lateAnswers(id)).toEqual([])
    })

    it('says "charged" of a card found charged later, on a bill another card was charged for', async () => {
      const { id, cards, answered, noticed } = await shared(['outcome_unknown', 'captured'])
      await answered(0, 'attempting')
      await noticed(0)
      expect(await lateAnswers(id)).toEqual(['charged'])
      // Read again, by a notice or by the worker: once. The card charged before is no news.
      await noticed(0)
      await answered(0, 'done')
      await answered(1, 'done')
      expect(await lateAnswers(id)).toEqual(['charged'])
      expect(JSON.stringify(await log(managerId))).not.toContain(cards[0])
    })

    it('says "charged" of each card of a shared bill, once', async () => {
      const { id, answered, noticed } = await shared(['outcome_unknown', 'outcome_unknown'])
      await answered(0, 'done')
      await noticed(0)
      expect(await lateAnswers(id)).toEqual(['charged'])
      await noticed(1)
      await answered(1, 'done')
      expect(await lateAnswers(id)).toEqual(['charged', 'charged'])
    })

    it('leaves a card still being let go to its own record', async () => {
      const { id, answered } = await shared(['releasing', 'captured'])
      await world.owner.query("update restro.payments set state = 'captured' where id = $1", [id])
      await answered(0, 'refused', 'already_captured')
      expect(await lateAnswers(id)).toEqual([])
    })

    it('says nothing of a payment whose money is recorded, read again', async () => {
      const id = await seed('captured')
      await world.owner.query('update restro.payments set captured_minor = 1000 where id = $1', [
        id,
      ])
      await accepted(step(id, 'done'))
      expect(await lateAnswers(id)).toEqual([])
    })

    /** One card's payment whose bill closed before its charge (D127's earlier order), answered. */
    const billClosedFirst = async (account?: string) => {
      const id = await seed('unconfirmed', account === undefined ? {} : { account })
      await world.owner.query(
        "update restro.payments set reason = 'receipt_printed' where id = $1",
        [id],
      )
      return id
    }

    it.each([
      ['the worker', false],
      ['a notice first', true],
    ])('is not the ordinary charge after a closed bill, told by %s', async (_, noticed) => {
      const id = await billClosedFirst()
      await accepted(step(id, 'attempting'))
      if (noticed) expect(await apply(observed(id, 1000))).toMatchObject({ status: 'refused' })
      else await accepted(step(id, 'done'))
      expect(await lateAnswers(id)).toEqual([])
      await accepted({
        type: 'payment.captured',
        paymentId: id,
        outcome: 'captured',
        capturedMinor: 1000,
        code: null,
      })
      expect(await stateOf(id)).toBe('captured')
      expect(await lateAnswers(id)).toEqual([])
    })

    it('is said of a payment whose bill was closed first, once it had ended', async () => {
      const account = `acct_${randomUUID().slice(0, 8)}`
      await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
      await accepted({ type: 'payment_account.started', accountRef: account, guestHost: null })
      const [asked, told] = [await billClosedFirst(account), await billClosedFirst(account)]
      for (const id of [asked, told]) await accepted(step(id, 'attempting'))
      await accepted({ type: 'payment_account.lost', accountRef: account, facts: FACTS })
      for (const id of [asked, told]) {
        await accepted({ type: 'payment.account_gone', paymentId: id })
        expect(await stateOf(id)).toBe('outcome_unknown')
      }
      await accepted(step(asked, 'done'))
      await apply(observed(told, 1000))
      for (const id of [asked, told]) expect(await lateAnswers(id)).toEqual(['charged'])
    })

    it('never says "not charged" after "charged"', async () => {
      const id = await seed('outcome_unknown')
      await accepted(step(id, 'done'))
      await accepted(step(id, 'refused', { answer: 'gone' }))
      expect(await lateAnswers(id)).toEqual(['charged'])
    })

    it('read twice at once: one entry', async () => {
      const id = await seed('outcome_unknown')
      await world.saveTogether([() => apply(step(id, 'done')), () => apply(step(id, 'done'))])
      expect(await lateAnswers(id)).toEqual(['charged'])
    }, 30_000)

    it('told by two notices at once: one entry', async () => {
      const id = await seed('not_charged')
      await world.saveTogether([() => apply(observed(id, 1000)), () => apply(observed(id, 1000))])
      expect(await lateAnswers(id)).toEqual(['charged'])
    }, 30_000)
  })
})
