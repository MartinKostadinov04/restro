// The headings of option groups a POS sends ("Extras"), which a venue translates once for every
// item that has them (#1447). The pure part, shared by the writer (apply/option-headings.ts), the
// Studio and the publisher; no I/O.
//
// A translation is kept by the POS's own words, so it also serves an item the POS adds later, and
// words the POS changes are another heading. What a group's own name says in a language always
// wins, the POS's text there included: the translation only fills the languages it lacks.

import { z } from 'zod'

import type { MenuDocument } from './document/types'
import type { NodeId } from './ids'
import {
  hasTextIn,
  LOCALES,
  type Locale,
  LocaleSchema,
  type LocalizedText,
  LocalizedTextSchema,
} from './locales'
import type { ResolvedMenu, ResolvedModifierGroup } from './resolve/types'

/** The longest heading, in the POS's words or translated. Longer words of a POS are not listed. */
export const MAX_HEADING_LENGTH = 500

/** A venue's translations of one heading. */
export interface OptionHeading {
  /** The heading as the POS writes it. */
  readonly words: string
  /** The translations; empty once the last one is taken away. */
  readonly label: LocalizedText
}

/** The heading as the POS writes it, with nothing in front or behind. */
export const HeadingWordsSchema = z.string().min(1).max(MAX_HEADING_LENGTH)

/** What changes: a text per language, and an empty one takes the translation away. */
export const HeadingTextsSchema = z
  .partialRecord(LocaleSchema, z.string().trim().max(MAX_HEADING_LENGTH))
  .refine((texts) => Object.keys(texts).length > 0, { message: 'no language named' })

/** What a POS calls one group of options. */
export interface PosHeading {
  /** What its translation is kept by. */
  readonly words: string
  /** The POS's text per language it gives one in. */
  readonly text: LocalizedText
}

/**
 * The heading the POS gives each group of options of a menu. A group made by hand has none, nor
 * has one whose heading is blank. The venue's own row of the POS's text beats the shared one, as
 * everywhere (`pickLayers`). A POS that names a group in several languages is known by the first
 * of them in the fixed order, so that another main language of the venue loses no translation.
 */
export function posHeadings(
  doc: Pick<MenuDocument, 'menu' | 'nodes' | 'values'>,
): ReadonlyMap<NodeId, PosHeading> {
  const groups = new Set(
    doc.nodes.flatMap(({ id, type, status }) =>
      type === 'modifier_group' && status !== 'archived' ? [id] : [],
    ),
  )
  const own = `venue:${doc.menu.venueId}`
  const headings = new Map<NodeId, PosHeading>()
  const fromVenue = new Set<NodeId>()
  for (const { nodeId, fieldKey, layer, scope, value, valid } of doc.values) {
    if (fieldKey !== 'name' || layer !== 'till' || !valid || !groups.has(nodeId)) continue
    if (scope !== 'master' && scope !== own) continue
    if (fromVenue.has(nodeId)) continue
    const parsed = LocalizedTextSchema.safeParse(value)
    if (!parsed.success) continue
    const text = parsed.data
    const first = LOCALES.find((locale) => hasTextIn(text, locale))
    const words = first === undefined ? undefined : text[first]
    if (words === undefined || words.length > MAX_HEADING_LENGTH) continue
    headings.set(nodeId, { words, text })
    if (scope === own) fromVenue.add(nodeId)
  }
  return headings
}

/**
 * What the venue's translations add to the names of the groups: for each language of `locales` a
 * group's own name has no text in, the translation of its heading. `resolved` is the menu without
 * them.
 */
export function headingFills(
  resolved: Pick<ResolvedMenu, 'modifierGroups'>,
  headings: ReadonlyMap<NodeId, PosHeading>,
  translations: readonly OptionHeading[],
  locales: readonly Locale[],
): ReadonlyMap<NodeId, LocalizedText> {
  const labels = new Map(translations.map(({ words, label }) => [words, label]))
  const fills = new Map<NodeId, LocalizedText>()
  for (const group of Object.values(resolved.modifierGroups)) {
    const label = labels.get(headings.get(group.id)?.words ?? '')
    const name = group.fields.name
    if (label === undefined || name === undefined) continue
    const filled = locales.filter(
      (locale) => !hasTextIn(name.value, locale) && hasTextIn(label, locale),
    )
    if (filled.length === 0) continue
    fills.set(group.id, Object.fromEntries(filled.map((locale) => [locale, label[locale]])))
  }
  return fills
}

/**
 * The menu with the venue's translations in the names of the groups (`headingFills`). Everything
 * else, the warnings included, stays as it was resolved.
 */
export function withHeadingTranslations(
  resolved: ResolvedMenu,
  headings: ReadonlyMap<NodeId, PosHeading>,
  translations: readonly OptionHeading[],
  locales: readonly Locale[],
): ResolvedMenu {
  const fills = headingFills(resolved, headings, translations, locales)
  const named = (group: ResolvedModifierGroup): ResolvedModifierGroup => {
    const fill = fills.get(group.id)
    const name = group.fields.name
    if (fill === undefined || name === undefined) return group
    const value = { ...(name.value as LocalizedText | null), ...fill }
    return { ...group, fields: { ...group.fields, name: { ...name, value } } }
  }
  if (fills.size === 0) return resolved
  return {
    ...resolved,
    modifierGroups: Object.fromEntries(
      Object.entries(resolved.modifierGroups).map(([id, group]) => [id, named(group)]),
    ),
  }
}
