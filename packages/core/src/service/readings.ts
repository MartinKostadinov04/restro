// Recording a reading of a table's POS bills, and the sitting's end by a reading (D122 §4, §6;
// D111; ticket #74). The worker reads the table outside any transaction and hands the reading to
// `reading.record`, which decides under the sitting's lock:
//
// - With no open sitting nothing is stored: the bill is the sitting's.
// - A partial reading concludes nothing (rule 6): the bill shown stays the last complete one, the
//   row only says the latest reading failed. No sitting ends, no order clears, no pause lifts. It
//   pauses that table until its next good reading (D111, D120).
// - A complete reading overwrites the row in place with our ids and names (`bill.ts`) and marks
//   the sitting as having had lines once any POS bill holds one. A line's name is the one the
//   guest's menu shows, from the published snapshot (#345), so a composer edit not yet published
//   never reaches a bill or a Pay sheet; after a Publish the next reading carries the new name.
// - A complete reading is also matched with the table's Unconfirmed sent orders (`late-landing.ts`,
//   #135): one that shows up after all is written to the Log, never resent or set back to Added.
// - The sitting ends (`bill_closed`) when a complete reading shows every POS bill gone or empty
//   after they held lines, unless the table's lines sit on a payment table (part 2's payment
//   owns them until it is done), or an empty bill whose items were paid from the phones is still
//   open and is to be closed first (#1465).
// - What to do with such a bill is decided here, reading by reading (`emptied-bill.ts`): the answer
//   may be a call the worker makes after this command (`details.closeBill`), holding the table's slot.
//   So a restart loses nothing: the next reading decides again.
//
// The table is touched (its version rises) only when what a phone sees changed: the bill, or
// whether the latest reading was complete.
//
// Locks, in the fixed order: the sitting `update` (the reading may end it), the order, the table's
// slot, the reading's row, the pause, the alert, the payment.

import {
  billReadings,
  fieldValues,
  nodes,
  pauses,
  paymentLines,
  payments,
  publishPointers,
  sittings,
  snapshots,
  sourceLinks,
} from '@restro/db'
import { and, eq, exists, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import { resolveRoutesIn } from '../apply/menu-routes'
import type { Layer, Scope, Source } from '../change-set'
import { canonicalJson } from '../hash'
import { idSchema, type NodeId, newId, type TableId } from '../ids'
import { venueLanguages } from '../languages'
import { type LocalizedText, LocalizedTextSchema } from '../locales'
import { combineField } from '../resolve/combine'
import { indexRows, isEmptyValue, pickLayers, type ValueRow } from '../resolve/layers'
import { findField } from '../template'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import {
  billView,
  type LineItem,
  parseStoredBills,
  type StoredBill,
  sittingEndsByReading,
  storedBills,
  TableReadingSchema,
} from './bill'
import {
  askStaffToClose,
  decideBills,
  ownCloses,
  recordTry,
  type StartedClose,
  startClose,
  touchedBills,
} from './close-empty-bill'
import { defineCommand, type ServiceTx } from './definition'
import { EMPTIED_BILL_CLOSES, holdsVisit } from './emptied-bill'
import { lockLateCandidates, recordLateLandings } from './late-landing'
import { leaseLedgerKey, lockLeases } from './leases'
import { openOrders } from './open-orders'
import { LIFT_REASONS, liftTablePauses, READING_FAILED_CAUSE } from './pauses'
import { accepted } from './results'
import { ORDER_UNCONFIRMED_CAUSE } from './sent-order'
import { endSitting } from './sittings'
import { tookWholeBill } from './whole-bill-route'

const ITEM_NAME = findField(VENUE_MENU_TEMPLATE, 'item', 'name')

/** The bill-id key the caller passed (`BILL_ID_KEY`); a reading can't be stored without it. */
function billIdKey(stx: ServiceTx): string {
  if (stx.billIdKey === null) throw new Error('a reading needs the bill-id key (BILL_ID_KEY)')
  return stx.billIdKey
}

/**
 * The names the published snapshot of the table's menu (its route, else the live menu) gives
 * these items: the file the guest's menu is drawn from (rule 4). An item that menu does not have
 * is absent, as is every item when nothing is published for the table.
 */
async function publishedNames(
  stx: ServiceTx,
  tableId: TableId,
  nodeIds: readonly string[],
): Promise<Map<string, LocalizedText>> {
  const names = new Map<string, LocalizedText>()
  if (nodeIds.length === 0 || ITEM_NAME === undefined) return names
  const routes = await resolveRoutesIn(stx.tx, stx.venueId)
  const menuId = routes.tables.get(tableId) ?? routes.live
  if (menuId === null) return names
  const rows = await stx.tx.execute<{ id: string; name: unknown }>(sql`
    select item.key as id, item.value -> 'name' as name
    from ${publishPointers}
    join ${snapshots} on ${snapshots.id} = ${publishPointers.currentSnapshotId}
    cross join lateral jsonb_each(${snapshots.body} -> 'items') as item(key, value)
    where ${publishPointers.menuId} = ${menuId}
      and ${publishPointers.venueId} = ${stx.venueId}
      and item.key in (${sql.join(
        nodeIds.map((id) => sql`${id}`),
        sql`, `,
      )})`)
  for (const row of rows.rows) {
    const name = LocalizedTextSchema.safeParse(row.name)
    if (name.success && !isEmptyValue(ITEM_NAME, name.data)) names.set(row.id, name.data)
  }
  return names
}

/**
 * The POS's own names for these items: their till text, resolved for the venue (D75). What a line
 * shows when the published menu does not have its item; never a value of ours (an override), since
 * one may not be published.
 */
async function tillNames(
  stx: ServiceTx,
  nodeIds: readonly string[],
): Promise<Map<string, LocalizedText>> {
  const names = new Map<string, LocalizedText>()
  if (nodeIds.length === 0 || ITEM_NAME === undefined) return names
  const rows = await stx.tx
    .select()
    .from(fieldValues)
    .where(
      and(
        inArray(fieldValues.nodeId, [...nodeIds]),
        eq(fieldValues.fieldKey, 'name'),
        eq(fieldValues.layer, 'till'),
      ),
    )
  const values: ValueRow[] = rows.map((row) => ({
    nodeId: row.nodeId as NodeId,
    fieldKey: row.fieldKey,
    layer: row.layer as Layer,
    scope: row.scope as Scope,
    value: row.value,
    valueHash: row.valueHash,
    source: row.source as Source,
    observedAt: row.observedAt.toISOString(),
    basis: row.basis ?? null,
    valid: row.valid,
  }))
  const index = indexRows(values, `venue:${stx.venueId}`, () => false)
  const locales = [...venueLanguages(stx.venue).listed]
  for (const nodeId of nodeIds) {
    const picked = pickLayers(
      ITEM_NAME,
      index.get(nodeId as NodeId)?.get('name'),
      (layer) => layer === 'till',
      false,
    )
    const { value } = combineField({
      definition: ITEM_NAME,
      layers: picked.values,
      linkedToTill: true,
      locales,
    }).field
    if (value === null || value === undefined || isEmptyValue(ITEM_NAME, value)) continue
    names.set(nodeId, value as LocalizedText)
  }
  return names
}

/**
 * Our items for these POS items, through the till links of the reading's instance whose node is
 * an item, each named as the guest's menu names it (#345): its name in the published snapshot of
 * the table's menu, else the POS's own name (`tillNames`). A composer edit that is not published
 * never names a line. The link's node type says it is an item's link, so no connector's link
 * types are needed here.
 */
async function lineItems(
  stx: ServiceTx,
  tableId: TableId,
  posItems: readonly string[],
): Promise<Map<string, LineItem>> {
  const found = new Map<string, LineItem>()
  if (posItems.length === 0 || stx.actor.kind !== 'integration') return found
  const links = await stx.tx
    .select({ externalId: sourceLinks.externalId, nodeId: sourceLinks.nodeId })
    .from(sourceLinks)
    .innerJoin(nodes, eq(nodes.id, sourceLinks.nodeId))
    .where(
      and(
        eq(sourceLinks.integrationId, stx.actor.integrationId),
        eq(nodes.nodeType, 'item'),
        inArray(sourceLinks.externalId, [...new Set(posItems)]),
      ),
    )
  if (links.length === 0) return found

  const nodeIds = [...new Set(links.map((link) => link.nodeId))]
  const published = await publishedNames(stx, tableId, nodeIds)
  const till = await tillNames(
    stx,
    nodeIds.filter((id) => !published.has(id)),
  )
  for (const link of links) {
    const itemId = link.nodeId as NodeId
    found.set(link.externalId, {
      itemId,
      name: published.get(itemId) ?? till.get(itemId) ?? null,
    })
  }
  return found
}

/**
 * True while some of the sitting's lines sit on a payment table (part 2's hook), or a payment is
 * closing the whole bill on the guests' own table (D221): the visit ends once that is over. One
 * payment for linked tables belongs to the visit it was started in, and its lines name every table
 * they came from: each of those tables' visits waits for it.
 */
async function onPaymentTable(
  stx: ServiceTx,
  sitting: Pick<typeof sittings.$inferSelect, 'id' | 'tableId' | 'openedAt'>,
): Promise<boolean> {
  const [held] = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        or(
          eq(payments.sittingId, sitting.id),
          and(
            gte(payments.createdAt, sitting.openedAt),
            exists(
              stx.tx
                .select({ paymentId: paymentLines.paymentId })
                .from(paymentLines)
                .where(
                  and(
                    eq(paymentLines.paymentId, payments.id),
                    eq(paymentLines.tableId, sitting.tableId),
                  ),
                ),
            ),
          ),
        ),
        or(
          isNotNull(payments.paymentTableId),
          and(inArray(payments.state, ['isolated', 'checked', 'closed']), tookWholeBill(stx.tx)),
        ),
      ),
    )
    .limit(1)
  return held !== undefined
}

/** What a phone sees of a reading row, to tell whether a new reading changed it. */
function shown(row: { complete: boolean; bills: unknown } | null): string {
  if (row === null) return 'none'
  const view = billView({
    readAt: new Date(0),
    complete: row.complete,
    bills: parseStoredBills(row.bills),
  })
  return canonicalJson({ ...view, readAt: null })
}

/**
 * Lifts the table's Unconfirmed pause after a complete reading (D120, #79) when every POS bill
 * of the table is closed (it held lines once: an empty table is not a closed bill), or when a
 * waiter acted at the till: a line staff entered (the connector says who entered a line only
 * where its POS does) that the last stored reading did not show, entered after the pause started
 * where the POS gives the time.
 */
async function liftUnconfirmed(
  stx: ServiceTx,
  tableId: string,
  hadBillLines: boolean,
  before: readonly StoredBill[],
  after: readonly StoredBill[],
  /** The visit goes on over an emptied bill (#1465): its bills aren't closed yet. */
  held: boolean,
): Promise<void> {
  const [pause] = await stx.tx
    .select({ startedAt: pauses.startedAt })
    .from(pauses)
    .where(
      and(
        eq(pauses.scope, 'table'),
        eq(pauses.targetId, tableId),
        eq(pauses.cause, ORDER_UNCONFIRMED_CAUSE),
        isNull(pauses.liftedAt),
      ),
    )
  if (pause === undefined) return
  if (!held && hadBillLines && after.every((bill) => bill.lines.length === 0)) {
    await liftTablePauses(stx, tableId, LIFT_REASONS.billsClosed, [ORDER_UNCONFIRMED_CAUSE])
    return
  }
  const keyOf = (bill: StoredBill, line: StoredBill['lines'][number]) => `${bill.pos} ${line.pos}`
  const seen = new Set(before.flatMap((bill) => bill.lines.map((line) => keyOf(bill, line))))
  const acted = after.some((bill) =>
    bill.lines.some(
      (line) =>
        line.enteredBy === 'staff' &&
        !seen.has(keyOf(bill, line)) &&
        (line.enteredAt === null || new Date(line.enteredAt) >= pause.startedAt),
    ),
  )
  if (acted) {
    await liftTablePauses(stx, tableId, LIFT_REASONS.waiterActed, [ORDER_UNCONFIRMED_CAUSE])
  }
}

/** Starts the table's pause for a failed reading; while one is active a repeat changes nothing. */
async function pauseForFailedReading(
  stx: ServiceTx,
  tableId: string,
  sittingId: string,
): Promise<void> {
  stx.rows.claim('pause', [`table:${tableId}:${READING_FAILED_CAUSE}`])
  const [active] = await stx.tx
    .select({ id: pauses.id })
    .from(pauses)
    .where(
      and(
        eq(pauses.scope, 'table'),
        eq(pauses.targetId, tableId),
        eq(pauses.cause, READING_FAILED_CAUSE),
        isNull(pauses.liftedAt),
      ),
    )
    .for('update')
  if (active !== undefined) return
  await stx.tx.insert(pauses).values({
    id: newId('pa'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    scope: 'table',
    targetId: tableId,
    cause: READING_FAILED_CAUSE,
    restroStarted: true,
    details: {},
    ...stx.provenance,
  })
  await stx.log({ kind: 'pause.started', tableId, sittingId, reason: READING_FAILED_CAUSE })
  stx.rows.touch(tableId)
}

/** `reading.record`: stores a reading of the table's POS bills and ends the sitting it closes. */
export function recordReading() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('reading.record'),
      tableId: idSchema('tb'),
      reading: TableReadingSchema,
      /**
       * How this venue's POS closes a bill emptied by payments (`emptiedBillCloses`), and whether the
       * caller will make the call if the answer is to close one. Without it: staff close it.
       */
      emptied: z
        .strictObject({ closes: z.enum(EMPTIED_BILL_CLOSES), start: z.boolean() })
        .optional(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const key = billIdKey(stx)
      const sitting = await stx.rows.openSitting(command.tableId, 'update')
      if (sitting === null) return accepted(null, { details: { recorded: false } })
      await stx.rows.tableOrder(command.tableId)
      // A complete reading may show an Unconfirmed sent order after all (#135); its row is locked
      // before the reading's (`lock-order.ts`).
      const lateCandidates = command.reading.complete
        ? await lockLateCandidates(stx, command.tableId, sitting.id)
        : []
      const slot = { scope: 'order_slot', key: command.tableId } as const
      const slotHolder = command.reading.complete
        ? ((await lockLeases(stx, [slot])).get(leaseLedgerKey(slot))?.holder ?? null)
        : null
      stx.rows.claim('bill_reading', [command.tableId])
      const [before] = await stx.tx
        .select()
        .from(billReadings)
        .where(eq(billReadings.tableId, command.tableId))
        .for('update')

      const reading = command.reading
      if (!reading.complete) {
        // Rule 6: the bill and its age stay those of the last complete reading. With none yet,
        // the row's time is the epoch, "never read well": older than any sitting, so no bill is
        // shown (never an empty one) and the table stays due for a reading.
        if (before === undefined) {
          await stx.tx.insert(billReadings).values({
            tenantId: stx.tenantId,
            venueId: stx.venueId,
            tableId: command.tableId,
            readSeq: 1,
            readAt: sql`to_timestamp(0)`,
            complete: false,
            bills: [],
            ...stx.provenance,
          })
        } else {
          await stx.tx
            .update(billReadings)
            .set({ readSeq: sql`${billReadings.readSeq} + 1`, complete: false, ...stx.provenance })
            .where(eq(billReadings.tableId, command.tableId))
        }
        // A phone sees the change only where a bill was shown: it is now marked not up to date.
        if (before?.complete === true) stx.rows.touch(command.tableId)
        await pauseForFailedReading(stx, command.tableId, sitting.id)
        return accepted(null, { details: { recorded: true, complete: false, ended: false } })
      }

      const posItems = reading.bills.flatMap((bill) =>
        bill.lines.flatMap((line) => (line.itemPos === null ? [] : [line.itemPos])),
      )
      const items = await lineItems(stx, command.tableId, posItems)
      const read = storedBills({
        key,
        tenantId: stx.tenantId,
        currency: reading.currency,
        bills: reading.bills,
        itemOf: (pos) => items.get(pos),
      })
      await recordLateLandings(stx, lateCandidates, read)

      // The bills whose items were paid from the phones, and what becomes of each empty one.
      const known = parseStoredBills(before?.bills ?? [])
      const touched = await touchedBills(
        stx,
        command.tableId,
        sitting,
        before === undefined ? null : { readAt: before.readAt, bills: known },
        read,
      )
      const lines = read.reduce((sum, bill) => sum + bill.lines.length, 0)
      const gone = known.filter(
        (bill) => (bill.closing?.tries ?? 0) > 0 && read.every((other) => other.id !== bill.id),
      )
      const standsEmpty = touched.some(
        (one) => one.closing !== undefined && one.bill.lines.length === 0,
      )
      const own =
        lines === 0 || gone.length > 0 || standsEmpty
          ? await ownCloses(stx, command.tableId, sitting)
          : null
      const emptied = touched.some((one) => one.closing !== undefined) || own?.any === true
      const orders = emptied
        ? await openOrders(stx, command.tableId, sitting.id)
        : { orderOpen: false, orderUnconfirmed: false }
      const decided = decideBills(touched, {
        closes: command.emptied?.closes ?? 'staff',
        ...orders,
        slotFree: slotHolder === null,
        own,
      })
      let started: StartedClose | null = null
      const bills: StoredBill[] = []
      for (const one of decided) {
        const counts =
          one.decision.do === 'close'
            ? command.emptied?.start === true
            : one.decision.do === 'wait' && one.decision.because === 'closes_itself'
        if (one.decision.do === 'close' && counts) {
          started = await startClose(stx, command.tableId, one)
        }
        const tried = counts && (one.decision.do !== 'close' || started !== null)
        bills.push(
          one.closing === undefined
            ? one.bill
            : {
                ...one.bill,
                closing: {
                  ...one.closing,
                  tries: one.closing.tries + (tried ? 1 : 0),
                  asked: one.closing.asked || one.decision.do === 'staff',
                },
              },
        )
      }
      // After Restro's own close an order of this visit still opens a bill in it: the visit waits
      // for that order. Where the POS closes the bill itself, or a waiter does, it ends as ever.
      const held =
        decided.some((one) => holdsVisit(one.decision)) ||
        (own?.any === true && (orders.orderOpen || orders.orderUnconfirmed))

      const after = { complete: true, bills }
      await stx.tx
        .insert(billReadings)
        .values({
          tenantId: stx.tenantId,
          venueId: stx.venueId,
          tableId: command.tableId,
          readSeq: 1,
          readAt: sql`now()`,
          ...after,
          ...stx.provenance,
        })
        .onConflictDoUpdate({
          target: [billReadings.tenantId, billReadings.tableId],
          set: {
            readSeq: sql`${billReadings.readSeq} + 1`,
            readAt: sql`now()`,
            ...after,
            ...stx.provenance,
          },
        })
      if (shown(before ?? null) !== shown(after)) stx.rows.touch(command.tableId)

      if (lines > 0 && !sitting.hadBillLines) {
        await stx.tx
          .update(sittings)
          .set({ hadBillLines: true, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(sittings.id, sitting.id))
      }
      const ends = sittingEndsByReading({
        complete: true,
        hadBillLines: sitting.hadBillLines,
        bills,
        onPaymentTable: sitting.hadBillLines && (await onPaymentTable(stx, sitting)),
        held,
      })
      // Said only once a reading shows the bill gone, and never where the POS refused the last try.
      for (const bill of gone) {
        if (own?.mayHaveClosed.has(bill.id) !== true) continue
        await stx.log({
          kind: 'bill.closed',
          tableId: command.tableId,
          sittingId: sitting.id,
          details: { billId: bill.id },
        })
      }
      if (ends) await endSitting(stx, sitting, 'bill_closed')
      else {
        await liftUnconfirmed(
          stx,
          command.tableId,
          sitting.hadBillLines || lines > 0,
          known,
          bills,
          held,
        )
        await liftTablePauses(stx, command.tableId, LIFT_REASONS.goodReading, [
          READING_FAILED_CAUSE,
        ])
      }
      for (const one of decided) {
        if (one.decision.do !== 'staff') continue
        await askStaffToClose(stx, {
          id: one.bill.id,
          tableId: command.tableId,
          sittingId: sitting.id,
          stopped: false,
        })
      }
      if (started !== null) await recordTry(stx, started)
      return accepted(null, {
        details: {
          recorded: true,
          complete: true,
          ended: ends,
          bills: bills.length,
          lines,
          ...(started === null
            ? {}
            : {
                closeBill: started.billId,
                closePayment: started.paymentId,
                closeFence: started.fence,
              }),
        },
      })
    },
  })
}
