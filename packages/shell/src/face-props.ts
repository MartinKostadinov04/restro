// What every face receives from its host besides the view model (doc "The visualization shell",
// section 9: the host props of the reference face). One type for all faces, so the guest page can
// hand the same props to whichever face the venue picked.

import type { Locale } from '@restro/core'

import type { ServiceBinding } from './services'
import type { ViewModel } from './view-model'

/** What every face receives from its host besides the view model. */
export interface FaceHostProps {
  readonly view: ViewModel
  /** Where `/a/…` image paths live. */
  readonly assetBase?: string
  /** The menu's languages for the switch; fewer than two hides it. */
  readonly languages?: readonly Locale[]
  readonly onLanguageChange?: (locale: Locale) => void
  /** The confirmed table's label ("12"), or null. */
  readonly tableLabel?: string | null
  /** Font family name → self-hosted font stack. */
  readonly fontStacks?: Readonly<Record<string, string>>
  /** Forced colour scheme; `auto` follows the guest's screen. */
  readonly scheme?: 'auto' | 'light' | 'dark'
  /** The face's own presentation options as published (unvalidated; the face falls back to its defaults). */
  readonly options?: Readonly<Record<string, string | boolean>>
  /**
   * The services of the page (bag, bill, waiter, pay, receipt): the host's state to draw and the
   * way to send a command (D72). A face draws a service control only when this is bound and the
   * view model's `features` has the service on (R15). Not bound in Stage 3.
   */
  readonly services?: ServiceBinding
  /**
   * Where the guest's own choice of layout is kept for the visit: a key of the venue's own (its
   * public code), so one venue's choice never reaches another. Only the guest page passes it.
   * Without it (the admin's previews) the layout switch still works, but the choice lasts only
   * while the face is drawn, gives way when the menu's own layout changes, and never reads or
   * writes what a guest's tab kept.
   */
  readonly layoutMemory?: string
  /**
   * Told the dish page the guest has open (its item id, as the address names it) each time it
   * changes, and null once it closes or the template goes away. `opened` is true only for a dish
   * the guest opens (a tap, a shared link, back or forward to it from the menu), not for one that
   * shows again from under a sheet: the guest page reports those opens (D142) and names the tab
   * after whatever dish is open.
   */
  readonly onOpenDishChange?: (itemId: string | null, opened: boolean) => void
  /**
   * Venue-level pages beside the menu, each a path the host serves, present only where the venue
   * has that page on (read from the published files and the context, rule 4). They name no table:
   * the entry works with or without a table code (D170). The paths carry our prefixed ids only
   * (rule 3). A face draws an entry for a link that is present and none for one that is not.
   */
  readonly venueLinks?: VenueLinks
}

/** The venue-level pages a menu may link to (a typed field per page, never free links). */
export interface VenueLinks {
  /** The venue's song requests: `/m/<organisation>/<venue>/songs` (#524). */
  readonly songRequests?: string
}
