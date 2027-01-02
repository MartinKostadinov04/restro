// How `failedRefundSeen` reads the Log, on a real Postgres as the restro_app role: by the refund's
// payment, so its cost does not grow with every night's entries. Asked for once per failed refund on
// Tonight and on the end of the night. Skipped without a database.
import { paymentRefunds, withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { failedRefundSeen } from './payment-todos'

describe.skipIf(!hasDatabase)('the read of whether a failed refund was seen (restro_app)', () => {
  let world: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('refund-seen-plan')
  })
  afterAll(async () => {
    await world?.close()
  })

  it('goes by the payment’s own entries, with statistics from before the Log grew', async () => {
    await world.owner.query('analyze restro.log_entries')
    await world.owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, details, retention, source, actor,
          job_id)
       select $1, $2, '2026-12-20', 'payment.state', 'py_' || md5(n::text), '{}'::jsonb, 'record',
              'restro', 'system', 'test-seed'
         from generate_series(1, 6000) n`,
      [world.tenantId, world.venueId],
    )
    const plan = await withTenant(world.app, world.tenantId, async (tx) => {
      const result = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain select ${failedRefundSeen} from ${paymentRefunds}
            where ${paymentRefunds.id} = ${newId('rf')}`,
      )
      return result.rows.map((row) => row['QUERY PLAN']).join('\n')
    })
    expect(plan).toContain('log_entries_payment_id_idx')
    expect(plan).not.toMatch(/log_entries_pkey|Seq Scan on log_entries/)
  })
})
