// The permission check of a menu write (the permissions plan, §4): what one change set needs, and
// where, asked through the authority its caller handed in. `apply()` runs it after deciding every
// op in memory and before its first write; without the `Signed` it returns there is nothing to
// write with. Which permission a change asks is `needs.ts`.
//
// `core/apply` never reads the staff tables: the authority brings its own reader. That reader runs
// in this same transaction, after the tenant's document lock, but takes no lock on the staff rows.
// So a write that began a moment before somebody lost a right may still finish, and their next one
// is refused (the plan, §4, last line).

import { fieldValues, menus, venues } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { isNull, sql } from 'drizzle-orm'

import type { AnyOf, Authority, Need, OrgKey, Signed, VenueKey } from '../access'
import type { ChangeSetOpName, Layer, Scope } from '../change-set'
import type { NodeId } from '../ids'
import { venueLanguages } from '../languages'
import type { Locale } from '../locales'
import type { NodeStatus, NodeType } from '../node-types'
import { ENOUGH_AT_ONE_VENUE, type MenuChange, needsOf, styleNeeds } from './needs'

interface WrittenNode {
  readonly id: NodeId
  readonly type: NodeType
  readonly parentId: NodeId | null
}

/** What a change set is about to write, as `apply()` holds it in memory. */
export interface Written {
  readonly nodes: ReadonlyMap<NodeId, WrittenNode>
  readonly createdNodes: readonly WrittenNode[]
  readonly movedFrom: ReadonlyMap<NodeId, { readonly parentId: NodeId | null }>
  readonly dirtyPlacements: ReadonlyMap<
    string,
    { readonly sectionId: NodeId; readonly itemId: NodeId }
  >
  /** The slots whose row changes, as `[nodeId, fieldKey, layer, scope]` in JSON. */
  readonly dirtyValues: ReadonlySet<string>
  readonly values: ReadonlyMap<string, { readonly value: unknown }>
  readonly dirtyLinks: ReadonlySet<string>
  readonly dirtyLinkStates: ReadonlySet<string>
  readonly dirtyDesigns: ReadonlyMap<string, unknown>
  readonly dirtyStyles: ReadonlyMap<string, unknown>
  readonly events: readonly {
    readonly op: ChangeSetOpName
    readonly nodeId: NodeId | null
    readonly fieldKey: string
    readonly layer: Layer
    readonly scope: Scope
    readonly oldValue: unknown
    readonly newValue: unknown
  }[]
}

/** True when the change set leaves everything as it was, so there is nothing to ask. */
export function writesNothing(written: Written): boolean {
  return (
    written.events.length === 0 &&
    written.createdNodes.length === 0 &&
    written.movedFrom.size === 0 &&
    written.dirtyPlacements.size === 0 &&
    written.dirtyValues.size === 0 &&
    written.dirtyLinks.size === 0 &&
    written.dirtyLinkStates.size === 0 &&
    written.dirtyDesigns.size === 0 &&
    written.dirtyStyles.size === 0
  )
}

/** One change, with the node it is on and the one venue its value is for, if any. */
interface PlacedChange {
  readonly change: MenuChange
  readonly nodeId: NodeId | null
  /** `place`: the section. */
  readonly sectionId: NodeId | null
  readonly scopeVenue: string | null
}

const venueOfScope = (scope: Scope): string | null =>
  scope === 'master' ? null : scope.slice('venue:'.length)

function changesOf(written: Written): PlacedChange[] {
  const isNew = new Set(written.createdNodes.map((node) => node.id))
  const out: PlacedChange[] = []
  const add = (
    change: MenuChange,
    nodeId: NodeId | null,
    rest: { sectionId?: NodeId; scope?: Scope } = {},
  ) =>
    out.push({
      change,
      nodeId,
      sectionId: rest.sectionId ?? null,
      scopeVenue: venueOfScope(rest.scope ?? 'master'),
    })
  const addField = (
    slot: { nodeId: NodeId; fieldKey: string; layer: Layer; scope: Scope },
    before: unknown,
    after: unknown,
  ) => {
    const { nodeId, fieldKey, layer, scope } = slot
    const node = written.nodes.get(nodeId)
    // A node that isn't loaded can't be written to; the link change is the one nobody may make.
    if (node === undefined) add({ kind: 'link' }, nodeId)
    else {
      const change = { fieldKey, layer, before, after, isNew: isNew.has(nodeId) }
      add({ kind: 'field', nodeType: node.type, ...change }, nodeId, { scope })
    }
  }

  const slots = new Set<string>()
  for (const event of written.events) {
    const { op, nodeId, oldValue, newValue } = event
    if (op === 'setDesign') {
      add({ kind: 'design' }, null, { scope: event.scope })
      continue
    }
    // Asked of the organisation, not of a venue (`stylesNeeded`).
    if (op === 'setStyle' || op === 'setStyleStatus') continue
    const node = nodeId === null ? undefined : written.nodes.get(nodeId)
    if (nodeId === null || node === undefined) {
      add({ kind: 'link' }, nodeId)
      continue
    }
    switch (op) {
      case 'createNode':
        add({ kind: 'add', nodeType: node.type }, nodeId)
        break
      case 'setNodeStatus': {
        const [before, after] = [oldValue as NodeStatus, newValue as NodeStatus]
        add({ kind: 'status', nodeType: node.type, before, after }, nodeId)
        break
      }
      case 'moveNode':
        add({ kind: 'move', nodeType: node.type }, nodeId)
        break
      case 'setPlacement':
      case 'removePlacement':
        // Taken from the pairs below, which name each section the item goes into or leaves.
        break
      case 'linkSource':
      case 'unlinkSource':
      case 'setLinkState':
        add({ kind: 'link' }, nodeId)
        break
      case 'setField':
      case 'clearField':
        slots.add(JSON.stringify([nodeId, event.fieldKey, event.layer, event.scope]))
        addField({ ...event, nodeId }, oldValue, newValue)
        break
      default:
        op satisfies never
    }
  }
  for (const { sectionId, itemId } of written.dirtyPlacements.values()) {
    add({ kind: 'place', isNew: isNew.has(itemId) }, itemId, { sectionId })
  }
  // What leaves no line in the changelog is a write too: a rejected value kept with its reason, one
  // cleared away, and a link's last sighting.
  for (const key of written.dirtyValues) {
    if (slots.has(key)) continue
    const [nodeId, fieldKey, layer, scope] = JSON.parse(key) as [NodeId, string, Layer, Scope]
    addField({ nodeId, fieldKey, layer, scope }, null, written.values.get(key)?.value ?? null)
  }
  if (written.dirtyLinks.size > 0 || written.dirtyLinkStates.size > 0) add({ kind: 'link' }, null)
  return out
}

/** The nodes above one, itself first. */
function pathOf(written: Written, id: NodeId): WrittenNode[] {
  const path: WrittenNode[] = []
  let current = written.nodes.get(id)
  while (current !== undefined && path.length <= 16) {
    path.push(current)
    current = current.parentId === null ? undefined : written.nodes.get(current.parentId)
  }
  return path
}

const rootOf = (written: Written, id: NodeId): NodeId => pathOf(written, id).at(-1)?.id ?? id

interface Places {
  /** Every venue of the organisation that wasn't deleted, with the main language of its menu. */
  readonly mainOf: ReadonlyMap<string, Locale>
  readonly venueOfMenu: ReadonlyMap<string, string>
  /** The venues whose menus hold the item, in the bin or not. */
  readonly onMenusOf: ReadonlyMap<string, ReadonlySet<string>>
  /** The venues the item has a value of its own for. */
  readonly valuesFor: ReadonlyMap<string, ReadonlySet<string>>
  /** The items whose every menu is a deleted venue's: no living venue's to change. */
  readonly leftBehind: ReadonlySet<string>
}

async function readPlaces(tx: WriteTx, itemIds: readonly NodeId[]): Promise<Places> {
  const mainOf = new Map<string, Locale>()
  for (const venue of await tx.select().from(venues).where(isNull(venues.archivedAt))) {
    mainOf.set(venue.id, venueLanguages(venue).main)
  }
  const venueOfMenu = new Map<string, string>()
  for (const row of await tx.select({ id: menus.id, venueId: menus.venueId }).from(menus)) {
    venueOfMenu.set(row.id, row.venueId)
  }
  const onMenusOf = new Map<string, Set<string>>()
  const valuesFor = new Map<string, Set<string>>()
  const leftBehind = new Set<string>()
  if (itemIds.length === 0) return { mainOf, venueOfMenu, onMenusOf, valuesFor, leftBehind }

  const put = (into: Map<string, Set<string>>, itemId: string, venueId: string) => {
    if (!mainOf.has(venueId)) return
    const own = into.get(itemId) ?? new Set<string>()
    into.set(itemId, own.add(venueId))
  }
  const ids = sql`${sql.param([...itemIds])}::text[]`
  const placed = await tx.execute<{ item_id: string; menu_id: string }>(sql`
    with recursive up as (
      select p.item_id, n.id, n.parent_id
      from restro.placements p join restro.nodes n on n.id = p.section_id
      where p.item_id = any(${ids})
      union
      select up.item_id, n.id, n.parent_id
      from up join restro.nodes n on n.id = up.parent_id
    )
    select distinct item_id, id as menu_id from up where parent_id is null`)
  for (const row of placed.rows) {
    const venueId = venueOfMenu.get(row.menu_id)
    if (venueId === undefined) continue
    put(onMenusOf, row.item_id, venueId)
    leftBehind.add(row.item_id)
  }
  for (const itemId of onMenusOf.keys()) leftBehind.delete(itemId)
  const own = await tx
    .selectDistinct({ itemId: fieldValues.nodeId, scope: fieldValues.scope })
    .from(fieldValues)
    .where(sql`${fieldValues.nodeId} = any(${ids}) and ${fieldValues.scope} like 'venue:%'`)
  for (const row of own) put(valuesFor, row.itemId, row.scope.slice('venue:'.length))
  return { mainOf, venueOfMenu, onMenusOf, valuesFor, leftBehind }
}

const NONE: ReadonlySet<string> = new Set()

/**
 * The `Signed` a change set may be written with, or null when anything it needs is missing: one
 * refused permission refuses all of it, also where a change set may be accepted in part.
 */
export async function checkChange(
  tx: WriteTx,
  authority: Authority,
  stated: { readonly tenantId: string; readonly source: string; readonly actor: string },
  written: Written,
): Promise<Signed | null> {
  if (authority.isSystem && authority.purpose === 'edit') return authority.check(tx, stated, [])
  const needs = await neededFor(tx, authority, written)
  return needs === null ? null : authority.check(tx, stated, needs)
}

/** What the change set's Styles ask, for the whole organisation, or null when nobody may. */
function stylesNeeded(authority: Authority, written: Written): AnyOf[] | null {
  const needs = new Map<OrgKey, AnyOf>()
  for (const { op, oldValue } of written.events) {
    if (op !== 'setStyle' && op !== 'setStyleStatus') continue
    const key = styleNeeds(authority.purpose, op === 'setStyle' && oldValue === null)
    if (key === null) return null
    needs.set(key, [{ key, venueId: null } as Need])
  }
  return [...needs.values()]
}

async function neededFor(
  tx: WriteTx,
  authority: Authority,
  written: Written,
): Promise<AnyOf[] | null> {
  const styles = stylesNeeded(authority, written)
  if (styles === null) return null
  const changes = changesOf(written)
  if (changes.length === 0) return styles
  const named = authority.venueId
  // Only the organisation's Styles are changed without a venue.
  if (named === null) return null
  const itemOf = (id: NodeId) => pathOf(written, id).find((node) => node.type === 'item')?.id
  const itemIds = new Set<NodeId>()
  for (const { nodeId } of changes) {
    const itemId = nodeId === null ? undefined : itemOf(nodeId)
    if (itemId !== undefined) itemIds.add(itemId)
  }
  const places = await readPlaces(tx, [...itemIds])
  const venueOf = (id: NodeId) => places.venueOfMenu.get(rootOf(written, id)) ?? null

  // The venues of the sections this change set puts the item into, beside the ones it was in.
  const goesTo = new Map<NodeId, Set<string>>()
  for (const { sectionId, itemId } of written.dirtyPlacements.values()) {
    const venueId = venueOf(sectionId)
    if (venueId !== null) goesTo.set(itemId, (goesTo.get(itemId) ?? new Set()).add(venueId))
  }
  /** Every venue whose guests see the item change, or null when the item isn't the named venue's. */
  const venuesOfItem = (itemId: NodeId): string[] | null => {
    const onMenusOf = places.onMenusOf.get(itemId) ?? NONE
    const valuesFor = places.valuesFor.get(itemId) ?? NONE
    const all = new Set([...onMenusOf, ...(goesTo.get(itemId) ?? NONE)])
    const isThere = all.has(named) || valuesFor.has(named)
    // An item on no menu at all is asked about only at the named venue. A deleted venue's menu still
    // counts as one, so what is only there isn't the named venue's.
    const elsewhere = all.size > 0 || valuesFor.size > 0 || places.leftBehind.has(itemId)
    if (!isThere && elsewhere) return null
    return [...all.add(named)]
  }

  const needs = new Map<string, AnyOf>()
  const ask = (key: VenueKey, venueIds: readonly string[]) => {
    const anyOf = [...venueIds].sort().map((venueId) => ({ key, venueId }) as Need)
    needs.set(`${key} ${anyOf.map((need) => need.venueId).join(' ')}`, anyOf)
  }

  /** Where a change is asked, or null when that isn't the named venue's to change. */
  const placesOf = ({ change, nodeId, sectionId, scopeVenue }: PlacedChange): string[] | null => {
    if (change.kind === 'design') return scopeVenue === null ? null : [scopeVenue]
    if (nodeId === null) return null
    if (change.kind === 'place')
      return sectionId !== null && venueOf(sectionId) === named ? [named] : null
    const itemId = itemOf(nodeId)
    if (itemId === undefined) {
      const before = written.movedFrom.get(nodeId)?.parentId ?? null
      const from = before === null ? named : venueOf(before)
      return venueOf(nodeId) === named && from === named ? [named] : null
    }
    const venueIds = venuesOfItem(itemId)
    if (venueIds === null || scopeVenue === null) return venueIds
    // A value for one venue only. Sold out there is that venue's own.
    const sold = change.kind === 'field' && change.fieldKey === 'for_sale'
    return sold ? [scopeVenue] : [...new Set([...venueIds, scopeVenue])]
  }

  for (const placed of changes) {
    const { change, nodeId } = placed
    const venueIds = placesOf(placed)
    if (venueIds === null) return null
    const atOne = new Set<VenueKey>()
    for (const venueId of venueIds) {
      const main = places.mainOf.get(venueId)
      if (main === undefined) return null
      const keys = needsOf(authority.purpose, change, main)
      if (keys === null) return null
      for (const key of keys) {
        if (ENOUGH_AT_ONE_VENUE.has(key)) atOne.add(key)
        else ask(key, [venueId])
      }
    }
    for (const key of atOne) ask(key, venueIds)
    // An item from another venue's menu put on this one: they must be able to see it there.
    if (change.kind === 'place' && !change.isNew && nodeId !== null) {
      const elsewhere = places.onMenusOf.get(nodeId) ?? NONE
      const here = elsewhere.has(named) || places.valuesFor.get(nodeId)?.has(named) === true
      if (!here && places.leftBehind.has(nodeId)) return null
      if (elsewhere.size > 0 && !here) ask('menu.see', [...elsewhere])
    }
  }
  if (authority.purpose === 'copy') return [...needs.values(), ...copyAsks(authority)]
  return [...styles, ...needs.values()]
}

/** What copying a menu asks, whatever is on it: copying here, and seeing the menu it comes from. */
export function copyAsks(authority: Authority): AnyOf[] {
  const { venueId, fromVenueId } = authority
  if (venueId === null || fromVenueId === null) return [[]]
  return [[{ key: 'menu.menu_copy', venueId }], [{ key: 'menu.see', venueId: fromVenueId }]]
}
