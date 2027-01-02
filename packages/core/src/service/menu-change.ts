// The menu changed a lot (D191, #922): a complete menu read, or the automatic publish after it,
// took more than 30% of the menu's items away (at least 5), or found an empty menu. Restro adopts
// such a read as received, keeping the venue's own changes on the items still in it; the read
// raises this before any publish, and while automatic publishing is paused after a return to an
// earlier version the new menu is not published at all. This command only tells the venue's alert
// recipients and Restro's team, so a person checks the menu in the Studio. The worker sends it;
// its details hold counts and the instance only, never an item (the words name none).
//
// Every big change that is adopted tells people (D191 point 3), each one with its own alert: a
// read (or an upload) that adopts a big change always raises one, however many are open. The
// automatic publish that follows such a read is the same change, so it raises only when no read
// announced a change since the venue's previous published snapshot of that menu: it alone tells
// people about a big hide no read reported (the venue's own hides). One alert per job: a retried run
// adds none.

import { alerts, snapshots } from '@restro/db'
import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { alertPermission, MENU_CHANGED_A_LOT_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, type ServiceResult } from './results'

const COUNT = z.int().min(0).max(1_000_000)

const schema = z
  .strictObject({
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
    /** What adopted the change: a menu read (or upload), or the automatic publish of a menu. */
    raisedBy: z.enum(['read', 'publish']),
    /** The menu the automatic publish published (`nd_…`); null for a read. */
    menuId: z
      .string()
      .regex(/^nd_[0-9A-Za-z]+$/)
      .nullable(),
  })
  .refine((command) => (command.raisedBy === 'publish') === (command.menuId !== null), {
    message: 'a publish names its menu, a read names none',
  })

/** Whether a read announced a change since the menu's previous published snapshot. */
async function readAnnouncedIt(stx: ServiceTx, menuId: string): Promise<boolean> {
  // The latest published snapshot is the one this publish just made; the one before it is where
  // the change it published began. Both times are the database's (`created_at`, `raised_at`).
  const [previous] = await stx.tx
    .select({ createdAt: snapshots.createdAt })
    .from(snapshots)
    .where(
      and(
        eq(snapshots.venueId, stx.venueId),
        eq(snapshots.menuId, menuId),
        isNotNull(snapshots.publishedAt),
      ),
    )
    .orderBy(desc(snapshots.version))
    .limit(1)
    .offset(1)
  const [announced] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, MENU_CHANGED_A_LOT_KIND),
        eq(alerts.subjectId, stx.venueId),
        sql`${alerts.details} ->> 'raisedBy' = 'read'`,
        ...(previous === undefined ? [] : [gte(alerts.raisedAt, previous.createdAt)]),
      ),
    )
    .limit(1)
  return announced !== undefined
}

/**
 * `menu.changed_a_lot`: a new alert for every big change adopted (see the header); the publish of
 * a change a read announced adds none, and so does a retried job.
 */
export async function raiseMenuChangedALot(
  stx: ServiceTx,
  command: z.infer<typeof schema>,
): Promise<ServiceResult> {
  // One at a time per venue, so a read and a publish never both decide "not announced yet".
  stx.rows.claim('alert', [`${MENU_CHANGED_A_LOT_KIND}:${stx.venueId}`])
  const [sameJob] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, MENU_CHANGED_A_LOT_KIND),
        eq(alerts.subjectId, stx.venueId),
        eq(alerts.jobId, stx.provenance.jobId),
      ),
    )
    .limit(1)
  if (sameJob !== undefined) return accepted(null, { details: { raised: 0 } })
  if (command.menuId !== null && (await readAnnouncedIt(stx, command.menuId))) {
    return accepted(null, { details: { raised: 0 } })
  }
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: MENU_CHANGED_A_LOT_KIND,
    audience: 'venue',
    subjectId: stx.venueId,
    permission: alertPermission(MENU_CHANGED_A_LOT_KIND, 'venue'),
    details: {
      hidden: command.hidden,
      added: command.added,
      raisedBy: command.raisedBy,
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
    idempotency: 'by_state',
    handle: raiseMenuChangedALot,
  })
