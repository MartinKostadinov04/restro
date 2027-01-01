// What changed between two snapshots (brief S3-05, the Publish tab's "changes waiting"): items
// added, hidden or removed, prices and names changed, any other change of an item, and the parts
// of the menu outside the items (look, sections, texts, guest features, languages, tags, choices).
// Pure.
// SH-01: the theme and the design (D129) count as the look; the guest services are their own
// area (#1039), not the menu's title or introduction.
//
// A snapshot has no hidden items, so "hidden" and "removed" are the same thing here: an item the
// live snapshot shows and the next one would not. That is exactly what V11 counts, so the list is
// `compareVisibility`'s, and `hiddenShare` says how large it is against the 30% rule.

import { isPublishedAttribute, withoutPlace } from '../attributes'
import { canonicalJson } from '../hash'
import type { NodeId } from '../ids'
import { isLocale, LOCALES, type Locale } from '../locales'
import { compareVisibility } from '../resolve/compare-visibility'
import type { MenuSnapshot, SnapshotItem } from './schema'

/** An item of a diff: its id and its name in every language the snapshot has. */
export interface DiffItem {
  readonly id: NodeId
  readonly name: SnapshotItem['name']
}

/** An item whose price (or "from" price) differs. */
export interface DiffPrice extends DiffItem {
  readonly from: SnapshotItem['price']
  readonly to: SnapshotItem['price']
}

/** An item whose name differs in some language. */
export interface DiffRename {
  readonly id: NodeId
  readonly from: SnapshotItem['name']
  readonly to: SnapshotItem['name']
}

/** The parts of a snapshot outside the items that can differ. */
export const DIFF_AREAS = ['look', 'sections', 'menu', 'features', 'languages', 'tags'] as const
export type DiffArea = (typeof DIFF_AREAS)[number]

export interface SnapshotDiff {
  /** On the next menu, not on the live one (everything, when nothing is live yet). */
  readonly added: readonly DiffItem[]
  /** On the live menu, not on the next one: hidden, taken off the menu or deleted. Live names. */
  readonly hidden: readonly DiffItem[]
  readonly priceChanged: readonly DiffPrice[]
  readonly renamed: readonly DiffRename[]
  /** On both menus, changed in something other than the name or the price (photo, text, …). */
  readonly otherChanged: readonly DiffItem[]
  /** Parts outside the items that differ. */
  readonly areas: readonly DiffArea[]
  /** Items touched (each once) plus the parts outside the items. 0 = nothing to publish. */
  readonly total: number
  /** V11's numbers for the hidden items: share of the live items, and how many were live. */
  readonly hiddenShare: number
  readonly previouslyVisible: number
}

const EMPTY: SnapshotDiff = {
  added: [],
  hidden: [],
  priceChanged: [],
  renamed: [],
  otherChanged: [],
  areas: [],
  total: 0,
  hiddenShare: 0,
  previouslyVisible: 0,
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)

/**
 * A snapshot with each of its texts only in `locales`, the languages guests see on both menus, so
 * that switching a language on or off reads as one change and not as one for every item with a text
 * in it (D218). A text in none of them stays as the first one it has: that is what guests read,
 * except for a tag, which they don't see in a language it has no name in (D220).
 */
function readIn<T>(value: T, locales: ReadonlySet<Locale>): T {
  if (Array.isArray(value)) return value.map((entry) => readIn(entry, locales)) as T
  if (value === null || typeof value !== 'object') return value
  const keys = Object.keys(value)
  if (keys.length > 0 && keys.every(isLocale)) {
    const written = LOCALES.filter((locale) => Object.hasOwn(value, locale))
    const read = written.filter((locale) => locales.has(locale))
    const kept = read.length > 0 ? read : written.slice(0, 1)
    return Object.fromEntries(kept.map((locale) => [locale, value[locale as keyof T]])) as T
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, readIn(entry, locales)]),
  ) as T
}

/** The name to sort and show by: the default language, else any language. */
function sortName(name: SnapshotItem['name'], preferred: Locale): string {
  return (name[preferred] ?? Object.values(name).find((text) => text !== undefined) ?? '').trim()
}

function byName(preferred: Locale) {
  return <T extends { readonly id: NodeId; readonly name: SnapshotItem['name'] }>(a: T, b: T) =>
    sortName(a.name, preferred).localeCompare(sortName(b.name, preferred), 'bg') ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** Everything about an item that is not its name or price, with its choices written out. */
function restOf(snapshot: MenuSnapshot, item: SnapshotItem) {
  const { name: _name, price: _price, price_from: _priceFrom, ...rest } = item
  const groups = item.modifier_groups.map((groupId) => {
    const group = snapshot.modifier_groups[groupId]
    return group === undefined
      ? null
      : { ...group, options: group.options.map((optionId) => snapshot.options[optionId] ?? null) }
  })
  // An attribute's key starts with its place; moving one changes no item (`attributesView`).
  const fields = Object.fromEntries(
    Object.entries(item.fields).map(([key, value]) => [withoutPlace(key), value]),
  )
  return { ...rest, fields, modifier_groups: groups }
}

/** The fields every venue has; its own attributes are compared by `attributesView`. */
const fixedFieldTypes = (snapshot: MenuSnapshot) =>
  Object.fromEntries(
    Object.entries(snapshot.field_types).filter(([key]) => !isPublishedAttribute(key)),
  )

/**
 * The venue's attributes (#1447) both menus have, in order, as the guest sees them. One that comes
 * or goes does so with the values on the items, which are counted there.
 */
function attributesView(snapshot: MenuSnapshot, other: MenuSnapshot) {
  const inOther = new Set(Object.keys(other.field_types).map(withoutPlace))
  return Object.entries(snapshot.field_types)
    .filter(([key]) => isPublishedAttribute(key) && inOther.has(withoutPlace(key)))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, type]) => [withoutPlace(key), type])
}

/**
 * The tags of the vocabulary that an item in `common` uses, as the guest sees them (#817). A tag's
 * `order` is its place among all the venue's tags, unused ones included, so adding, archiving or
 * moving a tag no item carries shifts it without changing anything the guest sees. So the view
 * keeps each used tag's place among the used tags only (`rank`), not the raw `order`. Tags with no
 * `order` go last, ties by id.
 */
function tagsView(snapshot: MenuSnapshot, common: ReadonlySet<string>) {
  const used = new Set<string>()
  for (const id of common) for (const tag of snapshot.items[id]?.tags ?? []) used.add(tag)
  const place = (order: number | undefined) => order ?? Number.POSITIVE_INFINITY
  const entries = Object.entries(snapshot.tags)
    .filter(([id]) => used.has(id))
    .sort(([a, x], [b, y]) => place(x.order) - place(y.order) || (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(
    entries.map(([id, { order: _order, ...entry }], rank) => [id, { ...entry, rank }]),
  )
}

/**
 * The sections both menus have, without the items one of the two lacks, so that adding or hiding
 * an item does not also read as "the sections changed" (a section appears or disappears with its
 * items: the snapshot leaves out a section with nothing to show). A rename, a reorder or a move
 * between sections still does.
 */
function sectionsView(
  snapshot: MenuSnapshot,
  items: ReadonlySet<string>,
  sections: ReadonlySet<string>,
) {
  return {
    menu: snapshot.menu.sections.filter((id) => sections.has(id)),
    sections: Object.fromEntries(
      Object.entries(snapshot.sections)
        .filter(([id]) => sections.has(id))
        .map(([id, section]) => [
          id,
          {
            ...section,
            sections: section.sections.filter((child) => sections.has(child)),
            items: section.items.filter((item) => items.has(item)),
          },
        ]),
    ),
  }
}

/**
 * The difference between the live snapshot and the next one. `live` null (nothing published yet)
 * makes every item "added". Two snapshots with the same hash have no difference.
 */
export function diffSnapshots(live: MenuSnapshot | null, next: MenuSnapshot): SnapshotDiff {
  const preferred = next.locales.default
  const sorted = byName(preferred)
  if (live === null) {
    const added = (Object.keys(next.items) as NodeId[])
      .map((id) => ({ id, name: next.items[id]?.name ?? {} }))
      .sort(sorted)
    return { ...EMPTY, added, total: added.length }
  }
  if (live.snapshot.hash === next.snapshot.hash) {
    return { ...EMPTY, previouslyVisible: Object.keys(live.items).length }
  }

  const liveIds = Object.keys(live.items) as NodeId[]
  const nextIds = Object.keys(next.items) as NodeId[]
  const common = new Set(liveIds.filter((id) => Object.hasOwn(next.items, id)))
  const commonSections = new Set(
    Object.keys(live.sections).filter((id) => Object.hasOwn(next.sections, id)),
  )

  const visibility = compareVisibility(
    { items: Object.fromEntries(liveIds.map((id) => [id, { visible: true }])) },
    { items: Object.fromEntries(nextIds.map((id) => [id, { visible: true }])) },
  )
  const hidden = visibility.hiddenItemIds
    .map((id) => ({ id, name: live.items[id]?.name ?? {} }))
    .sort(sorted)
  const added = nextIds
    .filter((id) => !Object.hasOwn(live.items, id))
    .map((id) => ({ id, name: next.items[id]?.name ?? {} }))
    .sort(sorted)

  const onBoth = new Set(
    live.locales.available.filter((locale) => next.locales.available.includes(locale)),
  )
  const was = readIn(live, onBoth)
  const will = readIn(next, onBoth)

  const priceChanged: DiffPrice[] = []
  const renamed: DiffRename[] = []
  const otherChanged: DiffItem[] = []
  for (const id of common) {
    const before = was.items[id]
    const after = will.items[id]
    if (before === undefined || after === undefined) continue
    const from = live.items[id]?.name ?? {}
    const to = next.items[id]?.name ?? {}
    if (!same(before.price, after.price) || !same(before.price_from, after.price_from)) {
      priceChanged.push({ id, name: to, from: before.price, to: after.price })
    }
    if (!same(before.name, after.name)) renamed.push({ id, from, to })
    // Its choices are in the menu, not in the item: a heading or an option changed is its change.
    if (!same(restOf(was, before), restOf(will, after))) otherChanged.push({ id, name: to })
  }
  priceChanged.sort(sorted)
  otherChanged.sort(sorted)
  renamed.sort((a, b) => sorted({ id: a.id, name: a.to }, { id: b.id, name: b.to }))

  const differs: Record<DiffArea, () => boolean> = {
    // The look: the theme and the design (its layout with it, D129), and the template a snapshot
    // published before the design carried (D69).
    look: () =>
      !same(
        [was.theme, was.design ?? null, was.presentation ?? null],
        [will.theme, will.design ?? null, will.presentation ?? null],
      ),
    sections: () =>
      !same(sectionsView(was, common, commonSections), sectionsView(will, common, commonSections)),
    // The menu's own texts.
    menu: () =>
      !same(
        [was.menu.title, was.menu.intro, was.menu.availability],
        [will.menu.title, will.menu.intro, will.menu.availability],
      ),
    // The guest services the menu offers (D71).
    features: () => !same(was.features ?? null, will.features ?? null),
    languages: () =>
      !same(
        [was.locales, was.currency, fixedFieldTypes(was)],
        [will.locales, will.currency, fixedFieldTypes(will)],
      ),
    // The venue's own words about its items: its tags and its attributes, one list in the Studio.
    tags: () =>
      !same(
        [tagsView(was, common), attributesView(was, will)],
        [tagsView(will, common), attributesView(will, was)],
      ),
  }
  const areas = DIFF_AREAS.filter((area) => differs[area]())

  const touched = new Set<string>([
    ...added.map((item) => item.id),
    ...hidden.map((item) => item.id),
    ...priceChanged.map((item) => item.id),
    ...renamed.map((item) => item.id),
    ...otherChanged.map((item) => item.id),
  ])
  return {
    added,
    hidden,
    priceChanged,
    renamed,
    otherChanged,
    areas,
    total: touched.size + areas.length,
    hiddenShare: visibility.hiddenShare,
    previouslyVisible: visibility.previouslyVisible,
  }
}
