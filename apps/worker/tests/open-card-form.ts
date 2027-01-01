// A guest at the card form of an order that is not in yet (#1479), in a world of `world.ts`: a table,
// its sitting, the sent order of one item and the pay-first payment that waits for the card.
import { newId } from '@restro/core'

import type { World } from './world'

/** Opens it for one `itemId` with its options, sent at `unitMinor` in all; the payment's id. */
export async function openCardForm(
  world: World,
  {
    itemId,
    optionIds = [],
    unitMinor,
  }: {
    readonly itemId: string
    readonly optionIds?: readonly string[]
    readonly unitMinor: number
  },
): Promise<string> {
  const { tenantId, venueId } = world
  const areaId = newId('ar')
  await world.query(
    `insert into restro.areas (id, tenant_id, venue_id, name, sort_key)
     values ($1, $2, $3, 'Card form', 'zz')`,
    [areaId, tenantId, venueId],
  )
  const tableId = newId('tb')
  await world.query(
    `insert into restro.tables (id, tenant_id, venue_id, area_id, number, sort_key)
     values ($1, $2, $3, $4, '901', 'a0')`,
    [tableId, tenantId, venueId, areaId],
  )
  const sittingId = newId('st')
  await world.query(
    `insert into restro.sittings
       (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
     values ($1, $2, $3, $4, current_date, 'one', 'staff', 'system', 'test-seed')`,
    [sittingId, tenantId, venueId, tableId],
  )
  const sentOrderId = newId('so')
  const line = {
    id: newId('ol'),
    itemId,
    optionIds,
    qty: 1,
    unitMinor,
    name: 'Item',
    optionNames: [],
  }
  await world.query(
    `insert into restro.sent_orders
       (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
        lines, total_minor, action_id, source, actor, job_id)
     values ($1, $2, $3, $4, $5, current_date, 'pay_first', 'K7Q2', 'waiting', $6::jsonb, $7,
             gen_random_uuid(), 'guest', 'guest', 'test-seed')`,
    [sentOrderId, tenantId, venueId, tableId, sittingId, JSON.stringify([line]), unitMinor],
  )
  const paymentId = newId('py')
  await world.query(
    `insert into restro.payments
       (id, tenant_id, venue_id, table_id, sitting_id, sent_order_id, service_date, kind, state,
        handle_hash, amount_minor, currency, provider_kind, provider_payment_ref, confirm_by,
        source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, current_date, 'pay_first', 'awaiting_guest',
             encode(sha256(convert_to($1, 'UTF8')), 'hex'), $7, 'EUR', 'sim-pay', 'simpay_' || $1,
             now() + interval '2 minutes', 'restro', 'system', 'test-seed')`,
    [paymentId, tenantId, venueId, tableId, sittingId, sentOrderId, unitMinor],
  )
  return paymentId
}
