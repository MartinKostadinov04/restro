// The leak guard (rule 3; brief S3-01a): a snapshot is published only if it parses against the
// strict `menu-snapshot/1` schema AND no string in it — value or key — equals a value the
// backend keeps to itself. The strict schema leaves no slot for a till's id or an internal
// field; the walk catches a builder bug that would put one into a slot that does exist.
//
// `collectForbiddenValues` gathers those values from the document. External ids are refused
// outright. Internal field values and override bases are refused unless the same string is
// public anyway (a public value of the document, the template's public labels, or a word of
// the snapshot's own vocabulary): an override basis is the till's earlier text, which commonly
// equals a public value elsewhere (the till's allergen codes beside our override of them, the
// other languages of a name), and refusing those would block every publish without keeping
// anything private.
//
// The guard is narrower in three places (#1447), and no other:
// - a person typed an attribute's name and its values, so one that reads like a till's id ("2019")
//   is no leak: where the file carries that very text of an attribute guests see, the ids are not
//   asked. Everything else still is, there too.
// - the same holds for a venue's translation of a POS's option heading, in the one place it fills:
//   the name of that group, in that language (`headingTexts`).
// - the text of an attribute only staff see is compared with the file's texts, not with the
//   format's own key names ("name", "full"). Beside that, no such attribute's key may stand
//   anywhere in the file, in whole or as a part (`attributeTexts`).

import { ALLERGENS, DIETARY_LABELS } from '../allergens'
import { isAttributeKey, isPublishedAttribute, withoutPlace } from '../attributes'
import type { MenuDocument } from '../document/types'
import type { FieldDefinition } from '../field-definition'
import { FIELD_TYPE_NAMES, MEASUREMENT_UNITS } from '../field-types/catalog'
import type { NodeId } from '../ids'
import { LOCALES, type Locale, type LocalizedText } from '../locales'
import { CURRENCIES } from '../money'
import type { NodeType } from '../node-types'
import type { Template } from '../template'
import { ORDER_MODES, SECTION_LAYOUTS } from '../templates/venue-menu'
import { CALL_WAITER_KINDS, GuestFeaturesSchema } from '../theme/presentation'
import { ROLE_MODES, ROLE_NAMES, THEME_SCHEMES } from '../theme/roles'
import { parseSnapshot, SnapshotError, type SnapshotProblem, snapshotPath } from './errors'
import {
  type MenuSnapshot,
  NEW_BADGE,
  SNAPSHOT_ITEM_STATES,
  SNAPSHOT_MENU_LAYOUTS,
  SNAPSHOT_ORDER_MODES,
  SNAPSHOT_SCHEMA,
  SnapshotLayoutSchema,
  type SnapshotTheme,
} from './schema'

/** What a forbidden value is, for the error (the value itself is never shown). */
export type ForbiddenKind =
  | 'external_id'
  | 'internal_value'
  | 'override_basis'
  | 'backend_only'
  /** The name or a value of an attribute only staff see: refused as a text, not as a key name. */
  | 'staff_only'
  /** The key of an attribute only staff see: refused anywhere. */
  | 'staff_only_key'

/** Values that must never appear in a snapshot, by what they are. */
export type ForbiddenValues = ReadonlyMap<string, ForbiddenKind>

/**
 * The paths the walk does not enter: the `design` block (D129). `parseSnapshot` has just held it to
 * the contract's words (D130: it reads an older or newer block, and what it returns is the
 * contract's own words either way), so it can say nothing private, and a till's id that
 * reads `2` must not refuse Basic's two description lines. Its words stay out of the vocabulary:
 * `2`, `name` or `all` in an internal note is still refused everywhere else in the snapshot.
 */
const HELD_BY_THE_SCHEMA: readonly (readonly PropertyKey[])[] = [['design']]

/** Every string a snapshot's own structure can hold whatever the document says. */
const SNAPSHOT_VOCABULARY: readonly string[] = [
  SNAPSHOT_SCHEMA,
  NEW_BADGE,
  'master',
  ...SNAPSHOT_ITEM_STATES,
  ...SNAPSHOT_ORDER_MODES,
  ...ORDER_MODES,
  ...ALLERGENS,
  ...DIETARY_LABELS,
  ...LOCALES,
  ...CURRENCIES,
  ...MEASUREMENT_UNITS,
  ...FIELD_TYPE_NAMES,
  // SH-01: the theme roles and the guest services, keys and fixed values. The venue's own values
  // (role colours, the font family) are public strings the publisher passes in
  // (`ForbiddenSources.publicStrings`).
  'roles',
  'scheme',
  'features',
  ...ROLE_MODES,
  ...ROLE_NAMES,
  ...THEME_SCHEMES,
  ...Object.keys(GuestFeaturesSchema.shape),
  ...Object.keys(GuestFeaturesSchema.shape.call_waiter.shape),
  ...CALL_WAITER_KINDS,
  // D92: the menu's layout and the sections' layout hints, keys and fixed values.
  'layout',
  ...Object.keys(SnapshotLayoutSchema.shape),
  ...SNAPSHOT_MENU_LAYOUTS,
  ...SECTION_LAYOUTS,
  // D129: the venue's design, its key alone (see `HELD_BY_THE_SCHEMA` for its words).
  'design',
]

/**
 * The strings of a venue's look that are public by design (SH-01): the font family, the palette
 * and every role colour. The publisher passes them as `publicStrings`, so an internal note that
 * happens to read like a colour never blocks the theme. The design block needs none: the walk
 * leaves it to its schema.
 */
export function lookPublicStrings(theme: SnapshotTheme): string[] {
  const strings = [theme.font, ...theme.palette]
  if (theme.roles !== undefined) {
    strings.push(...Object.values(theme.roles.light), ...Object.values(theme.roles.dark))
  }
  return strings
}

/** Every string inside a JSON value (object keys excluded: they are shapes, not data). */
function stringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value !== '') out.push(value)
  } else if (Array.isArray(value)) {
    for (const member of value) stringLeaves(member, out)
  } else if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) stringLeaves(member, out)
  }
  return out
}

/** The sources of the forbidden values of one document. */
export interface ForbiddenSources {
  readonly template: Template
  readonly doc: MenuDocument
  /** External ids of the document's nodes (the till's item, category, modifier ids …). */
  readonly externalIds: Iterable<string>
  /** Other backend-only strings, always refused (asset storage keys and origins …). */
  readonly backendOnly?: Iterable<string>
  /** Strings public by design that are not field values (theme tokens, tag labels …). */
  readonly publicStrings?: Iterable<string>
}

/** Each field of the template by its node type, and the one a stored value belongs to. */
function definitionsOf({ template, doc }: Pick<ForbiddenSources, 'template' | 'doc'>) {
  const definitions = new Map<string, FieldDefinition>()
  for (const [type, spec] of Object.entries(template.nodeTypes) as [
    NodeType,
    { fields: FieldDefinition[] },
  ][]) {
    for (const def of spec.fields) definitions.set(`${type}\u0000${def.key}`, def)
  }
  const typeOf = new Map(doc.nodes.map((node) => [node.id, node.type]))
  const definitionOf = (row: MenuDocument['values'][number]) => {
    const type = typeOf.get(row.nodeId)
    return type === undefined ? undefined : definitions.get(`${type}\u0000${row.fieldKey}`)
  }
  return { definitions, definitionOf }
}

/** What the guard knows of a venue's attributes (#1447; see the file header). */
export interface AttributeTexts {
  /** The names and values of each attribute guests see, by its stored key. */
  readonly seen: ReadonlyMap<string, ReadonlySet<string>>
  /** The stored keys of the attributes only staff see, and of any the template does not have. */
  readonly staffKeys: ReadonlySet<string>
}

/** The attributes of one document, for `assertSnapshotSafe`. */
export function attributeTexts(
  sources: Pick<ForbiddenSources, 'template' | 'doc' | 'backendOnly'>,
): AttributeTexts {
  const { definitions, definitionOf } = definitionsOf(sources)
  const backendOnly = new Set(sources.backendOnly ?? [])
  const seen = new Map<string, Set<string>>()
  const staffKeys = new Set<string>()
  const add = (def: FieldDefinition | undefined, key: string, value: unknown) => {
    if (!isAttributeKey(key)) return
    if (def?.visibility !== 'public') {
      staffKeys.add(key)
      return
    }
    const texts = seen.get(key) ?? new Set()
    for (const text of stringLeaves(value)) if (!backendOnly.has(text)) texts.add(text)
    seen.set(key, texts)
  }
  for (const def of definitions.values()) add(def, def.key, def.label)
  for (const row of sources.doc.values) add(definitionOf(row), row.fieldKey, row.value)
  return { seen, staffKeys }
}

/** The translations of option headings a file carries: the text by its group and language. */
export type HeadingTexts = ReadonlyMap<NodeId, LocalizedText>

/** What the venue's translations fill in (`headingFills`), for `assertSnapshotSafe`. */
export function headingTexts(fills: HeadingTexts, backendOnly: Iterable<string>): HeadingTexts {
  const hidden = new Set(backendOnly)
  return new Map(
    [...fills].map(([group, name]) => [
      group,
      Object.fromEntries(Object.entries(name).filter(([, text]) => !hidden.has(text))),
    ]),
  )
}

/**
 * The forbidden values of one document: every external id and backend-only string, plus every
 * string of an internal field's value (or of a field the template does not know) and of an
 * override basis that is not also public (see the file header).
 */
export function collectForbiddenValues(sources: ForbiddenSources): Map<string, ForbiddenKind> {
  const { doc } = sources
  const { definitions, definitionOf } = definitionsOf(sources)

  const publicStrings = new Set<string>([...SNAPSHOT_VOCABULARY, ...(sources.publicStrings ?? [])])
  for (const def of definitions.values()) {
    if (def.visibility !== 'public') continue
    for (const text of stringLeaves(def.label)) publicStrings.add(text)
    if (def.unit !== undefined) publicStrings.add(def.unit)
    for (const option of def.options ?? []) publicStrings.add(option)
  }
  for (const row of doc.values) {
    if (definitionOf(row)?.visibility === 'public') {
      for (const text of stringLeaves(row.value)) publicStrings.add(text)
    }
  }

  const forbidden = new Map<string, ForbiddenKind>()
  for (const id of sources.externalIds) if (id !== '') forbidden.set(id, 'external_id')
  for (const text of sources.backendOnly ?? []) {
    if (text !== '' && !forbidden.has(text)) forbidden.set(text, 'backend_only')
  }
  const addUnlessPublic = (texts: readonly string[], kind: ForbiddenKind) => {
    for (const text of texts) {
      if (!publicStrings.has(text) && !forbidden.has(text)) forbidden.set(text, kind)
    }
  }
  for (const row of doc.values) {
    if (definitionOf(row)?.visibility !== 'public' && !isAttributeKey(row.fieldKey)) {
      addUnlessPublic(stringLeaves(row.value), 'internal_value')
    }
    if (row.basis !== null && row.basis !== undefined) {
      addUnlessPublic(stringLeaves(row.basis), 'override_basis')
    }
  }
  // Last, so a text that is also an internal note or an id keeps that stricter kind.
  for (const def of definitions.values()) {
    if (isAttributeKey(def.key) && def.visibility !== 'public') {
      addUnlessPublic(stringLeaves(def.label), 'staff_only')
    }
  }
  for (const row of doc.values) {
    if (isAttributeKey(row.fieldKey) && definitionOf(row)?.visibility !== 'public') {
      addUnlessPublic(stringLeaves(row.value), 'staff_only')
    }
  }
  return forbidden
}

/**
 * The attribute whose name or value stands at a path of the file: `field_types.<key>.label.<locale>`
 * or `items.<id>.fields.<key>.<locale>`; null anywhere else.
 */
function attributeAt(path: readonly PropertyKey[]): string | null {
  const [root, second, third, fourth] = path.map(String)
  const key =
    path.length === 4 && root === 'field_types' && third === 'label'
      ? second
      : path.length === 5 && root === 'items' && third === 'fields'
        ? fourth
        : undefined
  return key !== undefined && isPublishedAttribute(key) ? withoutPlace(key) : null
}

/**
 * Refuses a snapshot that is not a valid `menu-snapshot/1` or that holds, as a value or a key,
 * any string of `forbidden`. Returns the parsed snapshot. The error lists every place found
 * (redacted path and kind), never the value.
 */
export function assertSnapshotSafe(
  snapshot: unknown,
  forbidden: ForbiddenValues,
  options: {
    /**
     * Paths the walk skips: places whose text is public by design (the guest heading, D92), so a
     * forbidden value that happens to read the same is still refused everywhere else.
     */
    readonly exempt?: readonly (readonly PropertyKey[])[]
    /** The venue's attributes (`attributeTexts`): see the file header for what they change. */
    readonly attributes?: AttributeTexts
    /** The venue's translations of option headings (`headingTexts`): see the file header. */
    readonly headings?: HeadingTexts
  } = {},
): MenuSnapshot {
  const parsed = parseSnapshot(snapshot, forbidden)
  const problems: SnapshotProblem[] = []
  const exempt = [...HELD_BY_THE_SCHEMA, ...(options.exempt ?? [])]
  const isExempt = (path: PropertyKey[]) =>
    exempt.some((e) => e.length === path.length && e.every((k, i) => String(k) === String(path[i])))
  // The random part is what a stored key and a published one share.
  const staffParts = [...(options.attributes?.staffKeys ?? [])].map(
    (key) => key.split('_')[1] ?? key,
  )
  const holdsStaffKey = (text: string) => staffParts.some((part) => text.includes(part))
  /** A translation of a heading, in the place it fills. */
  const isTranslatedHeading = (text: string, path: PropertyKey[]) => {
    const [root, group, field, locale] = path.map(String)
    if (path.length !== 4 || root !== 'modifier_groups' || field !== 'name') return false
    return options.headings?.get(group as NodeId)?.[locale as Locale] === text
  }
  const typedByTheVenue = (text: string, path: PropertyKey[]) => {
    const key = attributeAt(path)
    if (key === null) return isTranslatedHeading(text, path)
    return options.attributes?.seen.get(key)?.has(text) === true
  }
  const kindOfText = (text: string, path: PropertyKey[]): ForbiddenKind | undefined => {
    if (holdsStaffKey(text)) return 'staff_only_key'
    const kind = forbidden.get(text)
    return kind === 'external_id' && typedByTheVenue(text, path) ? undefined : kind
  }
  const kindOfKey = (key: string): ForbiddenKind | undefined => {
    if (holdsStaffKey(key)) return 'staff_only_key'
    const kind = forbidden.get(key)
    return kind === 'staff_only' ? undefined : kind
  }
  const walk = (value: unknown, path: PropertyKey[]) => {
    if (isExempt(path)) return
    if (typeof value === 'string') {
      const kind = kindOfText(value, path)
      if (kind !== undefined) problems.push({ path: snapshotPath(path, forbidden), code: kind })
    } else if (Array.isArray(value)) {
      for (const [index, member] of value.entries()) walk(member, [...path, index])
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, member] of Object.entries(value)) {
        const kind = kindOfKey(key)
        if (kind !== undefined) {
          problems.push({ path: snapshotPath([...path, key], forbidden), code: kind })
        }
        walk(member, [...path, key])
      }
    }
  }
  walk(snapshot, [])
  if (problems.length > 0) throw new SnapshotError('forbidden_value', problems)
  return parsed
}
