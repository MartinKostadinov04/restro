// The Studio's views (D129, D217), declared once like the workspace tabs: Structure (the menu's
// sections and items), Design (the venue's design, a page of its own) and Tags (the venue's tags
// and the guests' filter). The Studio is at `/venues/<id>/studio`, Tags at `?sub=tags`; the old
// `sub=design` leads to the Design page.
import { LayoutListIcon, PaletteIcon, TagsIcon } from 'lucide-react'

import type { WorkspaceTabDef } from '@/components/admin/workspace-tab-defs'

export const SUBTAB_PARAM = 'sub'

export const COMPOSER_SUBTAB_DEFS = [
  { value: 'structure', labelKey: 'composer.subtabs.structure', icon: LayoutListIcon },
  { value: 'design', labelKey: 'composer.subtabs.design', icon: PaletteIcon },
  { value: 'tags', labelKey: 'composer.subtabs.tags', icon: TagsIcon },
] as const satisfies readonly WorkspaceTabDef[]

/** One view of the Studio. */
export type ComposerSubtab = (typeof COMPOSER_SUBTAB_DEFS)[number]['value']

/** A view the Studio's own page draws (Design has a page of its own). */
export type ComposerPageView = Extract<ComposerSubtab, 'structure' | 'tags'>

/** The view an address names: Structure unless it says Tags. */
export function composerViewOf(requested: unknown): ComposerPageView {
  return requested === 'tags' ? 'tags' : 'structure'
}
