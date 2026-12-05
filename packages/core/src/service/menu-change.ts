// The menu changed a lot (D191, #922): a complete menu read, or the automatic publish after it,
// took more than 30% of the menu's items away (at least 5), or found an empty menu. Restro adopts
// such a read as received, keeping the venue's own changes on the items still in it; the read
// raises this before any publish, and while automatic publishing is paused after a return to an
// earlier version the new menu is not published at all. This command only tells the venue's alert
// recipients and Restro's team, so a person checks the menu in the Studio. The worker sends it;
// its details hold counts and the instance only, never an item (the words name none).
//
// One open alert per venue and service day: the read and the publish that follows it report the
// same change, so the second adds none, and a repeat later that night adds none either until a
// person presses Done.

import { alerts } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { MENU_CHANGED_A_LOT_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, type ServiceResult } from './results'

const COUNT = z.int().min(0).max(1_000_000)

const schema = z.strictObject({
  type: z.literal('menu.changed_a_lot'),
  /** Items guests could order before that this read or publish took away. */
  hidden: COUNT,
  /** Items this read or publish added. */
  added: COUNT,
  /** The instance the menu came from (its kind names `{source}`), or null when not known. */
  integrationId: z
    .string()
    .regex(/^in_[0-9A-Za-z]+$/)
    .nullable(),
})

/** `menu.changed_a_lot`: one open alert per venue and service day; a repeat adds none. */
export async function raiseMenuChangedALot(
  stx: ServiceTx,
  command: z.infer<typeof schema>,
): Promise<ServiceResult> {
  stx.rows.claim('alert', [`${MENU_CHANGED_A_LOT_KIND}:${stx.venueId}:${stx.serviceDate}`])
  const [open] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, MENU_CHANGED_A_LOT_KIND),
        eq(alerts.subjectId, stx.venueId),
        eq(alerts.serviceDate, stx.serviceDate),
        isNull(alerts.doneAt),
      ),
    )
    .for('update')
  if (open !== undefined) return accepted(null, { details: { raised: 0 } })
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: MENU_CHANGED_A_LOT_KIND,
    audience: 'venue',
    subjectId: stx.venueId,
    permission: 'alerts.answer',
    details: {
      hidden: command.hidden,
      added: command.added,
      ...(command.integrationId === null ? {} : { integrationId: command.integrationId }),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: MENU_CHANGED_A_LOT_KIND,
    details: { alertId: id },
  })
  return accepted(null, { details: { raised: 1 } })
}

/** The command's definition: the worker's (a menu read and its publish run there). */
export const menuChangedALot = () =>
  defineCommand({
    schema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: raiseMenuChangedALot,
  })
