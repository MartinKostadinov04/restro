// How Tonight and the Log screen read the Log, on a real Postgres as the restro_app role: by venue
// and service day, so their cost does not grow with every night (#1553). The statements explained
// are the ones the screens send. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { readLog } from './night-read'
import { readTonight } from './read'

const INDEX = 'log_entries_venue_date_seq_idx'
/** What a read that grows with the venue's history, or with the whole Log, goes by. */
const GROWING = /log_entries_pkey|log_entries_venue_id_at_idx|Seq Scan on log_entries/
const REF = 'pi_plan_1553'

interface Statement {
  readonly text: string
  readonly values: readonly unknown[]
}

describe.skipIf(!hasDatabase)('the reads of one night’s Log (restro_app)', () => {
  let world: ServiceWorld
  let owner: string
  let operator: string

  const asOwner = () => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    actor: { kind: 'user' as const, userId: owner, sessionId: `sess-${randomUUID()}` },
  })

  /** A line on each of the last `days` days, `each` to a day, counted back from `from`. */
  const lines = (
    days: number,
    each: number,
    line: { readonly from?: number; readonly kind?: string; readonly reason?: string } = {},
  ) =>
    world.owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, reason, details, retention, source, actor, job_id)
       select $1, $2, current_date - ($5::int + d), $6, $7, '{}'::jsonb, 'record', 'restro',
              'system', 'test-seed'
         from generate_series($3::int - 1, 0, -1) d, generate_series(1, $4::int) i`,
      [
        world.tenantId,
        world.venueId,
        days,
        each,
        line.from ?? 1,
        line.kind ?? 'table.call',
        line.reason ?? null,
      ],
    )

  beforeAll(async () => {
    world = await openServiceWorld('log-by-day-plan')
    owner = await world.addUser('owner')
    operator = await world.addUser()
    await world.addOperator(operator)
    // Statistics from before the Log grew.
    await world.owner.query('analyze restro.log_entries')
    await lines(100, 60)
    // A day further back than all of them that holds only an alert of Restro's team.
    await lines(1, 1, { from: 101, kind: 'alert.raised', reason: 'payment_stuck' })
  }, 60_000)
  afterAll(async () => {
    await world?.close()
  })

  /** The statements on the Log that `read` sends, whose text matches. */
  async function sent(read: () => Promise<{ ok: boolean }>, of: RegExp): Promise<Statement[]> {
    const spy = vi.spyOn(pg.Client.prototype, 'query')
    try {
      expect((await read()).ok).toBe(true)
      return (spy.mock.calls as unknown as readonly unknown[][])
        .map(([first, second]) => ({
          text: typeof first === 'string' ? first : (first as { text: string }).text,
          values: (second ?? (first as { values?: unknown[] }).values ?? []) as unknown[],
        }))
        .filter(({ text }) => text.includes('log_entries') && of.test(text))
    } finally {
      spy.mockRestore()
    }
  }

  async function planOf({ text, values }: Statement): Promise<string> {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await client.connect()
    try {
      await client.query('begin')
      await client.query(`select set_config('app.tenant_id', $1, true)`, [world.tenantId])
      const found = await client.query<{ 'QUERY PLAN': string }>(`explain ${text}`, [...values])
      return found.rows.map((row) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.end()
    }
  }

  async function expectByDay(read: () => Promise<{ ok: boolean }>, of: RegExp) {
    const statements = await sent(read, of)
    expect(statements.length).toBeGreaterThan(0)
    for (const statement of statements) {
      const plan = await planOf(statement)
      expect(plan).toContain(INDEX)
      expect(plan).not.toMatch(GROWING)
    }
  }

  const PAGE = /order by "restro"\."log_entries"\."seq" desc limit/

  it('reads Tonight’s Log by the venue and the day', async () => {
    await expectByDay(() => readTonight(world.app, asOwner()), PAGE)
  })

  it('reads the Log screen’s list by the venue and the day', async () => {
    await expectByDay(() => readLog(world.app, asOwner()), PAGE)
  })

  it('reads a search that may find a payment by its id on any day without walking the Log', async () => {
    // With today's statistics: on a Log of this size, old ones make any index of the venue's look as
    // good as the next.
    await world.owner.query('analyze restro.log_entries')
    const statements = await sent(() => readLog(world.app, { ...asOwner(), search: REF }), PAGE)
    expect(statements).toHaveLength(1)
    const plan = await planOf(statements[0] as Statement)
    expect(plan).toContain(INDEX)
    expect(plan).toContain('log_entries_payment_id_idx')
    expect(plan).not.toMatch(GROWING)
  })

  it('finds the Log’s days one from another, not from every line', async () => {
    await expectByDay(() => readLog(world.app, asOwner()), /select (distinct|\("|day)|recursive/)
  })

  it('lists the newest 60 days the reader has a line of, newest first', async () => {
    const days = async (userId: string, kind: 'user' | 'operator') => {
      const read = await readLog(world.app, {
        ...asOwner(),
        actor: { kind, userId, sessionId: `sess-${randomUUID()}` },
      })
      if (!read.ok) throw new Error(read.code)
      return read.page.days
    }
    const seeded = await withTenant(world.app, world.tenantId, async (tx) =>
      (
        await tx.execute<{ day: string }>(
          sql`select distinct service_date::text as day from restro.log_entries
              where venue_id = ${world.venueId} and kind = 'table.call' order by day desc`,
        )
      ).rows.map((row) => row.day),
    )
    expect(seeded.length).toBe(100)
    expect(await days(owner, 'user')).toEqual(seeded.slice(0, 60))
    // Fewer than 60: every day, and the one that holds only the team's alert is the team's alone.
    await world.owner.query(
      `delete from restro.log_entries where venue_id = $1 and kind = 'table.call'
         and service_date < $2`,
      [world.venueId, seeded[1]],
    )
    const left = seeded.slice(0, 2)
    const asVenue = await days(owner, 'user')
    expect(asVenue.filter((day) => left.includes(day))).toEqual(left)
    const asTeam = await days(operator, 'operator')
    expect(asTeam).toHaveLength(asVenue.length + 1)
    expect(asTeam.slice(0, asVenue.length)).toEqual(asVenue)
  })
})
