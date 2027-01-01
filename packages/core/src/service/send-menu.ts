// What a Send prices its lines with (#77): the table's menu as the guest sees it, the published
// snapshot plus the live overlay's sold-out marks (rule 4's files, read here from the database
// they are made from), with the newest price Restro has read from the POS in place of the
// published one (D222, #1478): a venue that publishes by hand may still show the old price. An
// item or option that is not the POS's keeps its published price, so a draft price of a hand-made
// menu never reaches a guest. Read by the guest API before the Send's transaction, never inside
// it, so the transaction stays short; the handler then checks every line against it
// (`changedPrices`, `priceSentLines`).
//
// One price is newer still (#1482): the one the POS gave right before an order of this table was to
// go in, so that it ended Not sent. The guest was asked about it, and a confirmed price is not
// asked about twice (D222), so the next Send is checked against it. It stays with the table's
// sitting, in the record of that order, and is never written to the menu (rule 1); the next reading
// of the menu is newer and wins.
//
// A line's name for the bar and the alerts is the POS's own name where the item came from a POS
// (its till-layer `name`), else the menu's name in its default language: staff read it against
// the POS (D116's alert "items by the POS's names"). Never shown to a guest.

import { type DbPool, fieldValues, sentOrders, sittings, sourceLinks, withTenant } from '@restro/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'

import { resolveRoutesIn } from '../apply/menu-routes'
import { loadLiveOverlay, loadSnapshotToServe } from '../apply/publish'
import type { Layer, Scope, Source } from '../change-set'
import type { NodeId } from '../ids'
import type { LocalizedText } from '../locales'
import { addMinor, type Currency, multiplyMinor } from '../money'
import { newestPosPrices, POS_PRICE_FIELDS } from '../resolve/pos-prices'
import { orderLineKey } from '../table-order'
import type { PaymentMode } from '../templates/venue-menu'
import { sentOrderLinesOf } from './sent-order-line'

/** One option of an item, as a Send prices it. */
export interface SendMenuOption {
  readonly deltaMinor: number
  readonly name: string
}

/** One item of the table's menu, as a Send prices it. */
export interface SendMenuItem {
  /**
   * The newest price Restro has read from the POS, or the published one where the item is not the
   * POS's (D222). Null for an item without a price (never orderable).
   */
  readonly priceMinor: number | null
  readonly orderable: boolean
  readonly soldOut: boolean
  readonly name: string
  /** The item's public name in every language of the menu: what a guest's pay screen shows (#197). */
  readonly publicName?: LocalizedText
  readonly options: ReadonlyMap<string, SendMenuOption>
  /** A modifier group of the item asks for at least one choice (`min` 1 or more). */
  readonly requiredOptions?: boolean
  /** The item's own payment mode (D113), or null where it takes the venue's default. */
  readonly paymentMode?: PaymentMode | null
}

/** The table's menu for a Send. */
export interface SendMenu {
  readonly currency: Currency
  readonly items: ReadonlyMap<string, SendMenuItem>
  /**
   * The unit prices the POS gave this table right before an order was to go in, where they are
   * newer than the menu's (#1482), by `orderLineKey` without a note: an item with those options.
   */
  readonly fromPos?: ReadonlyMap<string, number>
  /**
   * The last unit price the POS itself gave this table in its sitting, by the same key, also where
   * the menu was read again since (#1479): a price the guest may have confirmed. Nothing is priced
   * with it.
   */
  readonly lastFromPos?: ReadonlyMap<string, number>
}

/** The first text of a name: its default language, else any. */
function textOf(text: LocalizedText | undefined, locale: string): string {
  if (text === undefined) return ''
  const record = text as Readonly<Record<string, string | undefined>>
  return record[locale] ?? Object.values(record).find((value) => value !== undefined) ?? ''
}

/**
 * The menu the table's phones show (its route, else the venue's live menu), with tonight's
 * sold-out marks; null when nothing is published for it.
 */
export async function loadSendMenu(
  pool: DbPool,
  target: { readonly tenantId: string; readonly venueId: string; readonly tableId: string },
): Promise<SendMenu | null> {
  const routes = await withTenant(pool, target.tenantId, (tx) =>
    resolveRoutesIn(tx, target.venueId),
  )
  const menuId = routes.tables.get(target.tableId as never) ?? routes.live
  if (menuId === null) return null
  const scope = { menuId, venueId: target.venueId }
  const snapshot = await loadSnapshotToServe(pool, target.tenantId, scope)
  if (snapshot === null || snapshot.body === null) return null
  const live = await loadLiveOverlay(pool, target.tenantId, scope)
  const soldOut = new Set(Object.keys(live?.overlay.items ?? {}))
  const body = snapshot.body
  const locale = body.locales.default

  const nodeIds = [...Object.keys(body.items), ...Object.keys(body.options)]
  const tillNames = new Map<string, string>()
  // By the published ids: the draft may no longer hold an item this menu still offers.
  let posPrices: ReadonlyMap<NodeId, number | null> = new Map()
  const fromPos = new Map<string, number>()
  const lastFromPos = new Map<string, number>()
  if (nodeIds.length > 0) {
    const venueScope: Scope = `venue:${target.venueId}`
    const { rows, links, asked } = await withTenant(pool, target.tenantId, async (tx) => ({
      rows: await tx
        .select()
        .from(fieldValues)
        .where(
          and(
            inArray(fieldValues.nodeId, nodeIds),
            inArray(fieldValues.fieldKey, ['name', ...POS_PRICE_FIELDS]),
            eq(fieldValues.layer, 'till'),
            inArray(fieldValues.scope, ['master', venueScope]),
          ),
        ),
      links: await tx
        .select({ nodeId: sourceLinks.nodeId, seenAt: sourceLinks.lastSeenAt })
        .from(sourceLinks)
        .where(inArray(sourceLinks.nodeId, nodeIds)),
      asked: await tx
        .select({ lines: sentOrders.lines, settledAt: sentOrders.settledAt })
        .from(sentOrders)
        .innerJoin(sittings, eq(sittings.id, sentOrders.sittingId))
        .where(
          and(
            eq(sentOrders.tableId, target.tableId),
            eq(sentOrders.state, 'not_sent'),
            isNull(sittings.endedAt),
          ),
        )
        .orderBy(asc(sentOrders.settledAt)),
    }))
    posPrices = newestPosPrices(
      rows.map((row) => ({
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
      })),
      [...new Set(links.map((link) => link.nodeId as NodeId))],
      venueScope,
    )
    const readAt = new Map<string, number>()
    for (const { nodeId, seenAt } of links) {
      readAt.set(nodeId, Math.max(readAt.get(nodeId) ?? 0, seenAt.getTime()))
    }
    for (const { lines, settledAt } of asked) {
      for (const line of sentOrderLinesOf(lines)) {
        // A price taken from this very menu says nothing the menu doesn't (#1479).
        if (line.newUnitMinor === undefined || line.newUnitFrom === 'menu') continue
        if (settledAt === null) continue
        const menuReadAt = Math.max(
          ...[line.itemId, ...line.optionIds].map((id) => readAt.get(id) ?? 0),
        )
        // Oldest first, so the newest answer stands.
        const key = orderLineKey({ ...line, note: '' })
        lastFromPos.set(key, line.newUnitMinor)
        if (settledAt.getTime() > menuReadAt) fromPos.set(key, line.newUnitMinor)
      }
    }
    for (const row of rows) {
      if (row.fieldKey !== 'name' || row.scope !== 'master') continue
      const name = typeof row.value === 'object' ? textOf(row.value as LocalizedText, locale) : ''
      if (name !== '') tillNames.set(row.nodeId, name)
    }
  }
  const newest = (id: string, published: number | null): number | null => {
    const read = posPrices.get(id as NodeId)
    return read === undefined ? published : read
  }
  const nameOf = (id: string, text: LocalizedText) =>
    (tillNames.get(id) ?? textOf(text, locale)).slice(0, 200)

  const items = new Map<string, SendMenuItem>()
  for (const [id, item] of Object.entries(body.items)) {
    const options = new Map<string, SendMenuOption>()
    for (const groupId of item.modifier_groups) {
      for (const optionId of body.modifier_groups[groupId]?.options ?? []) {
        const option = body.options[optionId]
        if (option === undefined) continue
        options.set(optionId, {
          deltaMinor: newest(optionId, option.price_delta?.amount_minor ?? null) ?? 0,
          name: nameOf(optionId, option.name),
        })
      }
    }
    items.set(id, {
      requiredOptions: requiresOptions(item.modifier_groups, body.modifier_groups),
      priceMinor: newest(id, item.price?.amount_minor ?? null),
      orderable: item.orderable,
      soldOut: soldOut.has(id) || item.availability.state === 'sold_out',
      name: nameOf(id, item.name),
      publicName: item.name,
      options,
      paymentMode: item.payment_mode ?? null,
    })
  }
  return { currency: body.currency, items, fromPos, lastFromPos }
}

/** True when one of the item's modifier groups asks for at least one choice. */
export function requiresOptions(
  groupIds: readonly string[],
  groups: Readonly<Record<string, { readonly min: number } | undefined>>,
): boolean {
  return groupIds.some((groupId) => (groups[groupId]?.min ?? 0) > 0)
}

/** One line a Send names. */
export interface SendLineInput {
  readonly itemId: string
  readonly optionIds: readonly string[]
  readonly qty: number
}

/** One priced line: the unit price is the item's plus its options' (rule 8, minor units). */
export interface PricedLine {
  readonly unitMinor: number
  readonly totalMinor: number
  readonly name: string
  /** The item's public name per language (#197); absent where the menu has none. */
  readonly publicName?: LocalizedText
  readonly optionNames: readonly string[]
}

/**
 * True when the menu can take the line tonight: its item is on the menu, priced, orderable and not
 * sold out, and every option is one the item has. A line that isn't stays on the order at Send,
 * greyed, and Send offers the others (#78).
 */
export function lineAvailable(
  menu: SendMenu,
  line: Pick<SendLineInput, 'itemId' | 'optionIds'>,
): boolean {
  const item = menu.items.get(line.itemId)
  if (item === undefined || !item.orderable || item.soldOut || item.priceMinor === null) {
    return false
  }
  return line.optionIds.every((optionId) => item.options.has(optionId))
}

/**
 * The price of one of the line's item with its options, or null where the menu can't take the line
 * tonight (`lineAvailable`): what the POS last told this table, else the menu's. Integer minor
 * units (rule 8).
 */
export function unitPriceMinor(
  menu: SendMenu,
  line: Pick<SendLineInput, 'itemId' | 'optionIds'>,
): number | null {
  const item = menu.items.get(line.itemId)
  if (item === undefined || item.priceMinor === null || !lineAvailable(menu, line)) return null
  const told = menu.fromPos?.get(orderLineKey({ ...line, note: '' }))
  if (told !== undefined) return told
  return line.optionIds.reduce(
    (unit, optionId) => addMinor(unit, item.options.get(optionId)?.deltaMinor ?? 0),
    item.priceMinor,
  )
}

/**
 * Prices the lines against the menu. A line whose item is not on the menu, not orderable, sold
 * out tonight, or names an option the item does not have is `item_unavailable` (rule 5: Restro
 * never sends what the guest could not order).
 */
export function priceSentLines(
  menu: SendMenu,
  lines: readonly SendLineInput[],
):
  | {
      readonly ok: true
      readonly lines: readonly PricedLine[]
      readonly totalMinor: number
    }
  | { readonly ok: false; readonly code: 'item_unavailable'; readonly itemId: string } {
  const priced: PricedLine[] = []
  let total = 0
  for (const line of lines) {
    const item = menu.items.get(line.itemId)
    const unit = unitPriceMinor(menu, line)
    if (item === undefined || unit === null) {
      return { ok: false, code: 'item_unavailable', itemId: line.itemId }
    }
    const optionNames = line.optionIds.flatMap((optionId) => item.options.get(optionId)?.name ?? [])
    const lineTotal = multiplyMinor(unit, line.qty)
    total = addMinor(total, lineTotal)
    priced.push({
      unitMinor: unit,
      totalMinor: lineTotal,
      name: item.name,
      ...(item.publicName === undefined ? {} : { publicName: item.publicName }),
      optionNames,
    })
  }
  return { ok: true, lines: priced, totalMinor: total }
}
