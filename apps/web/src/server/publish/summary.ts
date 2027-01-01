// The Publish bar's read (brief S4, D96): every menu of the venue (D88, D90: each has its own
// draft and published version) with its name, the areas it is routed to (D95), what a publish
// would change and why it cannot be published. Reads only, every query in `withTenant`.
//
// Each menu's draft is built exactly as a publish would (`loadDraft`) and compared with that
// menu's published version; a draft that cannot be built reports why (`blocked`), it never throws
// the whole summary away. `loadVenuePublishState` also reads what the warnings under the venue
// header need (held publishes, the pause, the address) in the same pass, and the page reads it
// once per request (`venuePublishState`). Every read takes the proof that the person may see how
// the menus stand (access.ts), and the venue is the proof's own.
import { guestMenuPath, type NodeId, serviceDate } from '@restro/core'
import {
  areaNamesByMenu,
  listMenusForPublishing,
  loadCurrentSnapshot,
  loadDraftStamp,
  organizationAddressIn,
  type PublishStateProof,
  placeOfPublishing,
} from '@restro/core/apply'
import { type DbPool, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import { cache } from 'react'

import { getPool } from '../db'
import { logError } from '../log'
import { comparisonMemory } from './comparison-memory'
import {
  buildDraft,
  changesOf,
  heldViewOf,
  loadHeldRows,
  readBusy,
  readLastRun,
  readPaused,
  type ViewDeps,
  venueIndexServed,
} from './load'
import {
  type BusyView,
  type ChangesView,
  type DraftView,
  type HeldView,
  type PublishRunView,
  type PublishSummary,
  type PublishSummaryMenu,
  publishBlock,
  type RefusalCode,
  targetOf,
} from './view'

/** One menu with everything the bar and the warnings need. */
export interface MenuPublishState extends PublishSummaryMenu {
  readonly published: boolean
  readonly list: ChangesView | null
  readonly busy: BusyView
  /** The newest publish V11 holds for this menu, or null. */
  readonly held: HeldView | null
}

/** The venue's publishing as the page header shows it. */
export interface VenuePublishState {
  readonly venueId: string
  readonly menus: readonly MenuPublishState[]
  readonly paused: boolean
  readonly addressServed: boolean
  readonly lastRun: PublishRunView | null
}

/** A draft that could not be built, as the refusal the bar words. */
function refusalOf(view: DraftView): RefusalCode {
  if (view.state === 'nothing_visible') return 'no_visible_items'
  if (view.state === 'outside_sections') return 'no_items_in_sections'
  if (view.state === 'blocked') return 'menu_blocked'
  return 'other'
}

/** What comparing a menu's draft with its published version says to the header. */
interface Comparison {
  readonly list: ChangesView | null
  readonly blocked: RefusalCode | null
  readonly published: boolean
  readonly held: HeldView | null
}

const comparisons = comparisonMemory<Comparison>()

/** Builds the draft as a publish would and compares it: reads the whole menu and both bodies. */
async function compare(
  pool: DbPool,
  can: PublishStateProof,
  menuId: NodeId,
  deps: ViewDeps,
): Promise<Comparison> {
  const [current, outcome, heldRows] = await Promise.all([
    loadCurrentSnapshot(pool, can, menuId),
    buildDraft(pool, can, menuId, deps),
    loadHeldRows(pool, can, menuId),
  ])
  const live = current?.body ?? null
  const list = outcome.kind === 'built' ? changesOf(live, outcome.draft.snapshot) : null
  const draftHash = outcome.kind === 'built' ? outcome.draft.snapshot.snapshot.hash : null
  const newestHeld = heldRows[0]
  return {
    list,
    blocked: outcome.kind === 'built' ? null : refusalOf(outcome.view),
    published: current !== null,
    held: newestHeld === undefined ? null : heldViewOf(newestHeld, live, draftHash),
  }
}

/**
 * `compare`, or its kept result while the stamp of everything it hangs on has not moved (#1203). The
 * stamp is taken before the comparison, so a change made meanwhile is compared again next time. A
 * publisher's refusal is a result and is kept; a failure (`other`) never is, and a stamp that
 * cannot be read keeps nothing.
 */
async function comparisonOf(
  pool: DbPool,
  can: PublishStateProof,
  menuId: NodeId,
  day: string,
  deps: ViewDeps,
): Promise<Comparison> {
  const stamp = await loadDraftStamp(pool, can, menuId).then(
    (read) => JSON.stringify([read.published, read.held, day, read.inputs]),
    (error: unknown) => {
      logError('draft_stamp_failed', error)
      return null
    },
  )
  const menu = { ...placeOfPublishing(can), menuId }
  const kept = stamp === null ? undefined : comparisons.kept(menu, stamp)
  if (kept !== undefined) return kept
  const made = await compare(pool, can, menuId, deps)
  if (stamp !== null && made.blocked !== 'other') comparisons.keep(menu, stamp, made)
  return made
}

/** One menu: its draft against its published version, its held publish and its jobs. */
async function menuState(
  pool: DbPool,
  can: PublishStateProof,
  menu: { readonly id: NodeId; readonly name: string; readonly live: boolean },
  areas: readonly string[],
  day: string,
  deps: ViewDeps,
): Promise<MenuPublishState> {
  const [{ list, blocked, published, held }, busy] = await Promise.all([
    comparisonOf(pool, can, menu.id, day, deps),
    readBusy(pool, can, menu.id),
  ])
  return {
    menuId: menu.id,
    name: menu.name,
    live: menu.live,
    areas,
    changes: list === null ? null : list.total,
    identical: list?.identical ?? false,
    blocked,
    published,
    list,
    busy,
    held,
  }
}

/**
 * Every menu of the venue (in the venue's order, binned ones left out) with its draft compared to
 * its published version, its held publish and its jobs; the venue's pause, whether its address is
 * served, and how the last publish run ended. A venue the tenant does not have has no menus.
 */
export async function loadVenuePublishState(
  pool: DbPool,
  can: PublishStateProof,
  deps: ViewDeps = {},
): Promise<VenuePublishState> {
  const { tenantId, venueId } = placeOfPublishing(can)
  const [venue] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({
        name: venues.name,
        publicId: venues.publicId,
        timezone: venues.timezone,
        dayEndsAt: venues.serviceDayEndsAt,
      })
      .from(venues)
      .where(eq(venues.id, venueId)),
  )
  if (venue === undefined) {
    return { venueId, menus: [], paused: false, addressServed: true, lastRun: null }
  }
  const [menus, areas, paused, lastRun] = await Promise.all([
    listMenusForPublishing(pool, can),
    areaNamesByMenu(pool, can),
    readPaused(pool, can),
    readLastRun(pool, can),
  ])
  const day = serviceDate(deps.now ?? new Date(), venue.timezone, venue.dayEndsAt)
  const states = await Promise.all(
    menus.map((menu) =>
      menuState(
        pool,
        can,
        { id: menu.id, name: menu.name ?? venue.name, live: menu.live },
        areas.get(menu.id) ?? [],
        day,
        deps,
      ),
    ),
  )
  // The address is the live menu's: nothing published there, nothing to serve.
  const liveMenu = states.find((menu) => menu.live)
  const addressServed =
    liveMenu === undefined || !liveMenu.published
      ? true
      : await (deps.addressServed ?? venueIndexServed)({ id: venueId, publicId: venue.publicId })
  return { venueId, menus: states, paused, addressServed, lastRun }
}

/** True when a publish of at least one menu would do something (see `PublishSummary`). */
export function anythingToPublish(state: VenuePublishState): boolean {
  return state.menus.some(
    (menu) =>
      publishBlock(
        targetOf(menu, {
          canPublish: true,
          paused: state.paused,
          addressServed: state.addressServed,
        }),
        false,
      ) === null,
  )
}

/** The summary rows of a state (the pinned shape, without what only the page needs). */
export function summaryOf(state: VenuePublishState): PublishSummary {
  return {
    canPublish: anythingToPublish(state),
    addressServed: state.addressServed,
    menus: state.menus.map((menu) => ({
      menuId: menu.menuId,
      name: menu.name,
      live: menu.live,
      areas: menu.areas,
      changes: menu.changes,
      identical: menu.identical,
      blocked: menu.blocked,
    })),
  }
}

/**
 * The Publish bar's dropdown: one row per menu of the venue with its name (the header name, else
 * the venue's), its routed areas, its change count and why it is blocked (D96). `canPublish` says
 * whether a publish of any menu would do something now; the role is the caller's to check.
 */
export async function loadPublishSummary(
  pool: DbPool,
  can: PublishStateProof,
  deps: ViewDeps = {},
): Promise<PublishSummary> {
  return summaryOf(await loadVenuePublishState(pool, can, deps))
}

/**
 * The page's read of `loadVenuePublishState`, once per request: the header's bar and the warnings
 * under it share it, by the one proof the request holds (`publishStateToShow`).
 */
export const venuePublishState = cache(
  (can: PublishStateProof): Promise<VenuePublishState> => loadVenuePublishState(getPool(), can),
)

/**
 * The venue's guest address `/m/<organisation>/<venue>` (D84), or null when the organisation has
 * no address name (the address cannot be made). It takes no proof: it is what the venue's printed
 * codes say, and the frame of every screen shows it, to a tablet and to somebody with one screen too.
 */
export async function guestPathOf(
  pool: DbPool,
  tenantId: string,
  venueSlug: string,
): Promise<string | null> {
  const organization = await withTenant(pool, tenantId, (tx) => organizationAddressIn(tx, tenantId))
  if (organization === null) return null
  try {
    return guestMenuPath({ organization: organization.slug, venue: venueSlug })
  } catch {
    return null
  }
}
