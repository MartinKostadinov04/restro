// A group payment that ends because the venue removed Restro at the provider (D213, #1290), walked
// from the real commands to the guest's screen: one card was charged, one was refused, the bill was
// never paid. The guest whose card was charged reads "checking", never "Paid", and a reload says
// the same (D72). Needs a real Postgres.

import { randomBytes, randomUUID } from 'node:crypto'
import { hashTableCode, newId, serviceDate } from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService, guestShare, hashPaymentHandle } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { GuestShareAnswerSchema, shareScreen } from '@restro/shell'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { shareViewOf } from '@/guest/services-client'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from './test-database'

const SEED = ['restro', 'system', 'test-seed'] as const
const ACCOUNT = `simacct_${randomUUID().replaceAll('-', '')}`

describe.skipIf(!hasDatabase)('a group payment whose account the venue removed Restro from', () => {
  let owner: pg.Pool
  let app: DbPool
  let tenantId = ''
  let venueId = ''
  let night = ''
  let areaId = ''

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { max: 3 })
    const slug = testSlug('share-removed')
    tenantId = newId('tn')
    await prepareTenant(app, { tenantId, name: slug })
    const venue = await prepareVenue(app, tenantId, { name: slug, slug })
    venueId = venue.id
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    const area = await createArea(app, seedAuthority(tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('area refused')
    areaId = area.area.id
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venueId, ACCOUNT, ...SEED],
    )
  })

  afterAll(async () => {
    const client = await owner.connect()
    try {
      await client.query("set session_replication_role = 'replica'")
      const { rows } = await client.query<{ name: string }>(
        `select c.table_name as name from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.table_schema = 'restro' and c.column_name = 'tenant_id'
            and t.table_type = 'BASE TABLE'`,
      )
      for (const { name } of rows) {
        await client.query(`delete from restro."${name}" where tenant_id = $1`, [tenantId])
      }
      await client.query('delete from restro.tenants where id = $1', [tenantId])
    } finally {
      await client.query("set session_replication_role = 'origin'")
      client.release()
    }
    await app.end()
    await owner.end()
  })

  const worker = (command: Record<string, unknown>) =>
    applyService(app, command, {
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `test-${randomUUID()}`,
    })

  /** A table whose bill three guests shared: one card charged, one refused, one still held. */
  async function shared(number: string) {
    const made = await createTable(app, seedAuthority(tenantId), {
      areaId,
      name: `Table ${number}`,
      number,
    })
    if (!made.ok) throw new Error('table refused')
    const tableId = made.table.id
    const code = `code${randomUUID().replaceAll('-', '')}`
    await owner.query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      await hashTableCode(code),
    ])
    const sitting = newId('st')
    await owner.query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [sitting, tenantId, venueId, tableId, night, ...SEED],
    )
    const payment = newId('py')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, shared_minor, currency, provider_kind,
          provider_account_ref, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', 'checked', 'share_short', $7, 9000, 0, 9000,
               'EUR', 'sim-pay', $8, $9, $10, $11)`,
      [
        payment,
        tenantId,
        venueId,
        tableId,
        sitting,
        night,
        hashPaymentHandle(randomUUID()),
        ACCOUNT,
        ...SEED,
      ],
    )
    const step = (name: string, outcome: string, holdId: string | null = null) =>
      owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, hold_id, step, outcome, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tenantId, venueId, payment, holdId, name, outcome, ...SEED],
      )
    await step('isolateLines', 'attempting')
    await step('isolateLines', 'done')
    const card = async (state: string, reason: string | null, captures: readonly string[]) => {
      const id = newId('ph')
      const handle = randomBytes(16).toString('base64url')
      await owner.query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor,
            tip_minor, currency, provider_kind, provider_account_ref, provider_payment_ref,
            settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, 3000, 0, 'EUR', 'sim-pay', $8, $9,
                 case when $5 = 'held' then null else now() end, $10, $11, $12)`,
        [
          id,
          tenantId,
          venueId,
          payment,
          state,
          reason,
          hashPaymentHandle(handle),
          ACCOUNT,
          `simpay_${id}`,
          ...SEED,
        ],
      )
      await step('createHold', 'attempting', id)
      await step('createHold', 'done', id)
      for (const outcome of captures) await step('capture', outcome, id)
      return handle
    }
    return { payment, code, card }
  }

  /** What the phone holding `handle` draws, from the same answer a poll or a reload is given. */
  async function screenOf(code: string, handle: string) {
    const read = await guestShare(app, { code, handle })
    if (!read.ok || read.answer === null) throw new Error(`no share: ${JSON.stringify(read)}`)
    const view = shareViewOf(GuestShareAnswerSchema.parse(read.answer))
    return { view, screen: shareScreen(view) }
  }

  it.each([
    { ending: 'not_charged', number: '1', lastCard: [] },
    { ending: 'outcome_unknown', number: '2', lastCard: ['attempting', 'unknown'] },
  ])('ended $ending: the charged card’s guest reads "checking", never "Paid"', async (row) => {
    const { payment, code, card } = await shared(row.number)
    const charged = await card('captured', null, ['attempting', 'done'])
    await card('released', 'capture_refused', ['attempting', 'refused'])
    await card('held', null, row.lastCard)

    // The second table's removal repeats the first's: it is marked already.
    const lost = await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
    expect(lost.result).toMatchObject({ status: 'accepted' })
    const gone = await worker({ type: 'payment.account_gone', paymentId: payment })
    expect(gone.result).toMatchObject({ status: 'accepted' })

    const { view, screen } = await screenOf(code, charged)
    expect(view).toMatchObject({
      state: row.ending,
      reason: 'access_removed',
      mine: { state: 'captured' },
    })
    expect(screen).toEqual({ kind: 'checking' })
    expect((await screenOf(code, charged)).screen).toEqual({ kind: 'checking' })
  })
})
