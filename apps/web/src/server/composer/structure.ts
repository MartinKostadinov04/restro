// What the composer's structure edits write (brief S6; D89, D90, D92): renaming a section or an
// item and deleting a section, planned from the menu document as change-set ops for `apply()`.
// Pure: the server actions (`@/composer/actions`) read the document and apply what this returns.
//
// - A rename goes where the item sheet would put it (`planFieldSave`, brief S2-06b): a language
//   the till holds becomes an override over the till's text (the dictionary of a POS venue, D90,
//   D91), a language it lacks and every name of a node made here go to the manual layer. Only the
//   languages named are changed; the others stay as they are shown.
// - Deleting a section takes it and the sections under it out of the menu (status `archived`; the
//   history keeps every step, rule 2) and their items out of them, so items placed nowhere else go
//   to Unsorted. A section that mirrors a category of the till cannot be deleted (only hidden,
//   D92), and neither can one that holds such a section.
import {
  type ChangeSetOp,
  type FieldDefinition,
  isTillSource,
  LOCALES,
  type Locale,
  type LocalizedText,
  type MenuDocument,
  type NodeId,
  type Scope,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'

import { layerView } from '@/server/item-sheet/layers'
import {
  layersAfter,
  ourText,
  type PlanContext,
  type PlannedWrite,
  planFieldSave,
  planKeepOverride,
  planRevert,
  shownText,
  type UndoStep,
  undoOps,
} from '@/server/item-sheet/plan'

/** True when the node mirrors an object of a till (a till link, in any state). */
export function isTillLinked(doc: MenuDocument, nodeId: NodeId): boolean {
  return doc.links.some((link) => link.nodeId === nodeId && isTillSource(link.source))
}

/** The section and every section under it, the deepest first. */
export function sectionSubtree(doc: MenuDocument, sectionId: NodeId): NodeId[] {
  const childrenOf = new Map<NodeId, NodeId[]>()
  for (const node of doc.nodes) {
    if (node.type !== 'section' || node.parentId === null) continue
    childrenOf.set(node.parentId, [...(childrenOf.get(node.parentId) ?? []), node.id])
  }
  const out: NodeId[] = []
  const visit = (id: NodeId, seen: Set<NodeId>) => {
    if (seen.has(id)) return
    seen.add(id)
    for (const child of childrenOf.get(id) ?? []) visit(child, seen)
    out.push(id)
  }
  visit(sectionId, new Set())
  return out
}

/** What deleting a section writes, or why it is refused. */
export type DeleteSectionPlan =
  | { readonly ok: true; readonly ops: ChangeSetOp[] }
  | { readonly ok: false; readonly error: 'till_section' | 'invalid' }

/**
 * The ops that delete a section of the document: its items (and those of the sections under it)
 * leave it, and it and its sub-sections are archived. Refused for a node that is not a live
 * section of the document, and (`till_section`) when it or a section under it mirrors the till.
 */
export function deleteSectionPlan(doc: MenuDocument, sectionId: NodeId): DeleteSectionPlan {
  const section = doc.nodes.find((node) => node.id === sectionId)
  if (section?.type !== 'section' || section.status === 'archived') {
    return { ok: false, error: 'invalid' }
  }
  const subtree = sectionSubtree(doc, sectionId)
  if (subtree.some((id) => isTillLinked(doc, id))) return { ok: false, error: 'till_section' }
  const inSubtree = new Set(subtree)
  const ops: ChangeSetOp[] = doc.placements
    .filter((placement) => inSubtree.has(placement.sectionId))
    .map((placement) => ({
      op: 'removePlacement' as const,
      item: { id: placement.itemId },
      section: { id: placement.sectionId },
    }))
  for (const id of subtree) {
    const node = doc.nodes.find((candidate) => candidate.id === id)
    if (node !== undefined && node.status !== 'archived') {
      ops.push({ op: 'setNodeStatus', node: { id }, status: 'archived' })
    }
  }
  return { ok: true, ops }
}

/** The ops that take the answers about a section's names back; null where a step is no text. */
export function sectionUndoOps(
  doc: MenuDocument,
  sectionId: NodeId,
  venueScope: `venue:${string}`,
  steps: readonly UndoStep[],
): ChangeSetOp[] | null {
  const definition = definitionOf('section', 'title')
  if (definition === undefined) return null
  const till = layerView(doc, sectionId, 'title', venueScope).till?.value ?? null
  const ops: ChangeSetOp[] = []
  for (const step of steps) {
    const planned = undoOps(definition, sectionId, till, step)
    if (planned === null) return null
    ops.push(...planned)
  }
  return ops
}

const definitionOf = (type: 'section' | 'item', key: string): FieldDefinition | undefined =>
  VENUE_MENU_TEMPLATE.nodeTypes[type]?.fields.find((field) => field.key === key)

const filled = (text: string | undefined): text is string =>
  text !== undefined && text.trim() !== ''

/** A node's names in each language: what the owner wrote (ours), and the POS's own text. */
export interface NodeNames {
  readonly own: LocalizedText
  readonly pos: LocalizedText
}

export function namesOf(
  doc: MenuDocument,
  nodeId: NodeId,
  venueScope: Scope,
  fieldKey: 'title' | 'name' = 'title',
): NodeNames {
  const layers = layerView(doc, nodeId, fieldKey, venueScope)
  return { own: ourText(layers), pos: (layers.till?.value ?? {}) as LocalizedText }
}

/**
 * What renaming writes, or `ok: false` when it is refused: `stale` when the names changed since
 * they were loaded. An empty list: nothing changes.
 */
export type RenamePlan =
  | { readonly ok: true; readonly ops: ChangeSetOp[]; readonly undo?: readonly UndoStep[] }
  | { readonly ok: false; readonly stale?: true }

/** What a rename needs to know. */
export interface RenameInput {
  readonly doc: MenuDocument
  readonly nodeId: NodeId
  /** `section` renames its `title`, `item` its `name`. */
  readonly nodeType: 'section' | 'item'
  readonly venueId: string
  /** The new text of each language changed; the other languages stay as they are. */
  readonly text: LocalizedText
  /**
   * Languages to take our own text out of (the Undo of a rename that added one): the stored value
   * goes, so what shows is what the till says, or nothing of ours. Never together with `text`.
   */
  readonly clear?: readonly Locale[]
  /** The venue's languages: a name is only written in them. */
  readonly languages: readonly string[]
  /**
   * The names as the person's screen showed them. A language written here that somebody else or a
   * POS read changed since is not written over (#1370).
   */
  readonly loaded?: NodeNames
  /**
   * Languages where the POS changed its name after ours was written: ours is kept, or given up
   * for the POS's (#1370). The plan then carries the steps that take it all back.
   */
  readonly keep?: readonly Locale[]
  readonly take?: readonly Locale[]
}

/**
 * The ops that rename a section or an item in the languages given. Refused for a node that is
 * not of that type in the document, a language the venue does not list, a blank text, or a name
 * left with no text in any language (check V3). One with none in the main language is only
 * reminded about (D218): the name it has can be corrected, and a main name taken back again.
 */
export function renamePlan(input: RenameInput): RenamePlan {
  const { doc, nodeId, nodeType, text } = input
  const node = doc.nodes.find((candidate) => candidate.id === nodeId)
  if (node?.type !== nodeType || node.status === 'archived') return { ok: false }
  const fieldKey = nodeType === 'section' ? 'title' : 'name'
  const definition = definitionOf(nodeType, fieldKey)
  if (definition === undefined) return { ok: false }
  const languages = Object.keys(text) as Locale[]
  const clear = input.clear ?? []
  const keep = input.keep ?? []
  const take = input.take ?? []
  const answered = [...keep, ...take]
  if (languages.length === 0 && clear.length === 0 && answered.length === 0) return { ok: false }
  if (languages.some((locale) => !input.languages.includes(locale))) return { ok: false }
  if (clear.some((locale) => !input.languages.includes(locale) || languages.includes(locale))) {
    return { ok: false }
  }
  // Any language: a mark in one the venue no longer lists has to be cleared somewhere.
  if (answered.some((locale) => languages.includes(locale) || clear.includes(locale))) {
    return { ok: false }
  }
  if (languages.some((locale) => !filled(text[locale]))) return { ok: false }

  const { loaded } = input
  if (loaded !== undefined) {
    const now = namesOf(doc, nodeId, `venue:${input.venueId}`, fieldKey)
    const moved = [...languages, ...clear, ...answered].some(
      (locale) => now.own[locale] !== loaded.own[locale] || now.pos[locale] !== loaded.pos[locale],
    )
    if (moved) return { ok: false, stale: true }
  }

  const layers = layerView(doc, nodeId, fieldKey, `venue:${input.venueId}`)
  const context: PlanContext = { definition, linkedToTill: isTillLinked(doc, nodeId), layers }
  // Each plan reads the layers as the ones before it left them; a layer's last write stands.
  let after = layers
  const last = new Map<'manual' | 'override', PlannedWrite>()
  let basisLocales: Set<Locale> | null = new Set()
  const run = (plan: ReturnType<typeof planFieldSave>) => {
    if (!plan.ok) return false
    for (const write of plan.writes) {
      last.set(write.layer, write)
      after = layersAfter(definition, after, write)
      if (write.kind === 'set' && write.layer === 'override') {
        if (write.basisLocales === undefined) basisLocales = null
        else for (const changed of write.basisLocales) basisLocales?.add(changed)
      }
    }
    return true
  }
  for (const locale of keep) {
    if (!run(planKeepOverride({ ...context, layers: after }, locale))) return { ok: false }
  }
  for (const locale of take) {
    if (!run(planRevert({ ...context, layers: after }, locale))) return { ok: false }
  }
  if (languages.length > 0 || clear.length > 0) {
    const shown = shownText({ ...context, layers: after }.layers)
    const edited: LocalizedText = {}
    for (const locale of LOCALES) {
      if (clear.includes(locale)) continue
      const wanted = Object.hasOwn(text, locale) ? text[locale]?.trim() : shown[locale]
      if (filled(wanted)) edited[locale] = wanted
    }
    if (Object.keys(edited).length === 0) return { ok: false }
    if (!run(planFieldSave({ ...context, layers: after }, edited))) return { ok: false }
  }
  const writes = [...last.values()]
    .filter((write) => write.kind === 'set' || layers[write.layer] !== undefined)
    .map((write): PlannedWrite => {
      if (write.kind !== 'set' || write.layer !== 'override') return write
      const { basisLocales: _last, ...rest } = write
      return basisLocales === null ? rest : { ...rest, basisLocales: [...basisLocales] }
    })
  const undo: UndoStep[] = writes.map((write) => ({
    fieldKey,
    layer: write.layer,
    before: layers[write.layer]?.value ?? null,
    beforeBasis: write.layer === 'override' ? (layers.override?.basis ?? null) : null,
    after: write.kind === 'set' ? write.value : null,
  }))

  const ops: ChangeSetOp[] = writes.map((write) => {
    const target = { id: nodeId }
    // What apply() must still find in the slot, so nothing written between this read and its
    // write is lost. An override over a text the POS has dropped is not checked: apply() would
    // refuse it for having no POS value at all.
    const expected =
      loaded === undefined || (write.layer === 'override' && layers.till === undefined)
        ? {}
        : { expected: (layers[write.layer]?.value ?? null) as never }
    if (write.kind === 'clear') {
      return {
        op: 'clearField',
        node: target,
        fieldKey,
        layer: write.layer,
        scope: 'master',
        ...expected,
      }
    }
    return write.layer === 'override'
      ? {
          op: 'setField',
          node: target,
          fieldKey,
          layer: 'override',
          scope: 'master',
          value: write.value as LocalizedText,
          basis: write.basis as LocalizedText,
          ...expected,
          ...(write.basisLocales === undefined ? {} : { basisLocales: [...write.basisLocales] }),
        }
      : {
          op: 'setField',
          node: target,
          fieldKey,
          layer: 'manual',
          scope: 'master',
          value: write.value as LocalizedText,
          ...expected,
        }
  })
  return { ok: true, ops, ...(answered.length === 0 ? {} : { undo }) }
}
