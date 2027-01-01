// What the Studio's list of attributes draws (#1447): each attribute of the venue with the number
// of its items that have a text under it. Pure, with the change each action shows before the
// server answers.
import {
  type Attribute,
  type AttributeKey,
  hasTextIn,
  isAttributeKey,
  type Locale,
  type LocalizedText,
  type MenuDocument,
  type NodeId,
} from '@restro/core'

export interface AttributeRow {
  readonly key: AttributeKey
  readonly label: LocalizedText
  /** False: only staff see it, so nothing of it is missing in a guest's language. */
  readonly guestsSee: boolean
  /** How many items have a text under it, over all menus. */
  readonly items: number
  /** Guests start or stop seeing it when the menu is published next. */
  readonly afterPublish: boolean
}

export type AttributesOp =
  | { readonly type: 'change'; readonly attribute: AttributeRow }
  | { readonly type: 'move'; readonly key: AttributeKey; readonly beforeKey: AttributeKey | null }

/**
 * The venue's attributes in its order. `listed` are the items the Tags view lists: an item the POS
 * no longer has counts for no attribute, as for no tag. `waiting` is what the next publish changes
 * (`attributesWaiting`).
 */
export function buildAttributeRows(
  attributes: readonly Attribute[],
  documents: readonly Pick<MenuDocument, 'values'>[],
  listed: ReadonlySet<NodeId>,
  waiting: ReadonlySet<string>,
): AttributeRow[] {
  const holders = new Map<string, Set<NodeId>>()
  for (const { values } of documents) {
    for (const { fieldKey, nodeId, valid } of values) {
      if (!valid || !isAttributeKey(fieldKey) || !listed.has(nodeId)) continue
      const items = holders.get(fieldKey) ?? new Set()
      holders.set(fieldKey, items.add(nodeId))
    }
  }
  return attributes.map(({ key, label, guestsSee }) => ({
    key,
    label,
    guestsSee,
    items: holders.get(key)?.size ?? 0,
    afterPublish: waiting.has(key),
  }))
}

export function attributesReducer(
  rows: readonly AttributeRow[],
  op: AttributesOp,
): readonly AttributeRow[] {
  if (op.type === 'change') {
    return rows.map((row) => (row.key === op.attribute.key ? op.attribute : row))
  }
  const moved = rows.find((row) => row.key === op.key)
  if (!moved) return rows
  const rest = rows.filter((row) => row.key !== op.key)
  const at = rest.findIndex((row) => row.key === op.beforeKey)
  rest.splice(at < 0 ? rest.length : at, 0, moved)
  return rest
}

/** A name with some languages changed; an empty text takes the name in its language away. */
export function withNames(label: LocalizedText, changes: LocalizedText): LocalizedText {
  return Object.fromEntries(
    Object.entries({ ...label, ...changes }).filter(([, name]) => name !== ''),
  )
}

/** The attribute after this one, or null: where an Undo of a move puts it back. */
export function nextAttribute(
  rows: readonly AttributeRow[],
  key: AttributeKey,
): AttributeKey | null {
  const at = rows.findIndex((row) => row.key === key)
  return at < 0 ? null : (rows[at + 1]?.key ?? null)
}

/** The languages guests don't see an attribute in, because its name has no text there. */
export function unnamedLanguages(
  { label, guestsSee }: Pick<AttributeRow, 'label' | 'guestsSee'>,
  shownLocales: readonly Locale[],
): Locale[] {
  return guestsSee ? shownLocales.filter((locale) => !hasTextIn(label, locale)) : []
}
