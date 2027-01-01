// Where part 2 (#115) fills the end of the night (plan `2026-10-27-tonight-end-of-night-plan.md`
// §3). Part 1 draws sections 1 (To fix), 2 (Sent orders) and 7 (Totals); part 2 fills the rows
// of To fix and Totals, and its own sections 3–6 (payments, money alerts and their answers,
// refunds and pending stornos, disputes). Nothing of that is built here: the page takes these
// slots and draws what they hold, in the plan's order, and an empty slot draws nothing.
//
// Who may see a part 2 section is decided here, not by the part that fills it: payments are for
// whoever opens the page (without tips); the rest are for `records.tips`. A section the role may
// not see is not rendered at all, never greyed (plan §5 "Roles").
import type { ReactNode } from 'react'

/** The part 2 sections, in the page's order. */
export const NIGHT_SECTION_ACCESS = {
  payments: 'records.night',
  money_alerts: 'records.tips',
  refunds: 'records.tips',
  disputes: 'records.tips',
} as const

/** One part 2 section. */
export type NightSectionId = keyof typeof NIGHT_SECTION_ACCESS

/** A part 2 section: its jump-link label and its content (a whole section with its heading). */
export interface NightSectionSlot {
  readonly id: NightSectionId
  readonly label: string
  readonly node: ReactNode
}

/** What part 2 hands the page. */
export interface NightSlots {
  /** The "card payments are stopped" flag (#1290), at the top of the page; absent for none. */
  readonly flag?: ReactNode
  /** More rows in "To fix" (a payment captured with no receipt number, …). */
  readonly fix: ReactNode
  /** How many rows `fix` holds, for the section's count. */
  readonly fixCount: number
  /** Sections 3–6, in order, whichever it has. */
  readonly sections: readonly NightSectionSlot[]
  /** More rows in "Totals" (payments, captured, tips: `records.money` only). */
  readonly totals: ReactNode
}

/** Nothing from part 2 yet. */
export const NO_SLOTS: NightSlots = { fix: null, fixCount: 0, sections: [], totals: null }

/** The part 2 sections a role may see: whoever doesn't see the tips gets only the payments. */
export function visibleSections(
  sections: readonly NightSectionSlot[],
  full: boolean,
): readonly NightSectionSlot[] {
  return sections.filter(
    (section) =>
      section.node !== null && (full || NIGHT_SECTION_ACCESS[section.id] === 'records.night'),
  )
}
