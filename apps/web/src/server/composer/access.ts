// What the Studio's reads ask before they answer: that the signed-in person may see this venue's
// menu, and may fill it in from a file. Each answer is a proof for that one venue, which the reads
// themselves need (`listMenus`, `listTags`, `listEnrichmentRuns`), so a screen that skips the
// question does not compile. `venueToShow` asks the same of the venue's own settings
// (`readModulesView`, `loadOrderingView`, `loadAlertsView`), `accountToShow` of its payment
// account (`readPayFirstOverview`, `loadPayingView`). The writes ask again, inside their own
// transaction (`../menu-authority`).
import { type Access, type Can, PERMISSION_KEYS, type VenueKey, type Where } from '@restro/core'
import { readStanding } from '@restro/core/service'
import { notFound } from 'next/navigation'
import { cache } from 'react'

import type { MenuKey } from '@/lib/held'

import { getPool } from '../db'
import { heldAt } from '../held-keys'
import type { SignInAt } from '../menu-authority'
import { requireTenant } from '../session'
import { type SignIn, signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'
import { listVenues } from '../venues'

/** What a person may read of a venue's menu; null for what they may not. */
export interface MenuReads {
  readonly see: Can<'menu.see'> | null
  readonly fill: Can<'menu.fill_from_file'> | null
}

const MENU_KEYS = PERMISSION_KEYS.filter((key): key is MenuKey => key.startsWith('menu.'))

async function accessOf(signIn: SignIn): Promise<Access> {
  const { tenantId } = signIn
  const [actor, facts] = await Promise.all([signedInActor(signIn), factsOfSignIn(signIn)])
  return (await readStanding(getPool(), { tenantId, actor, facts })).access
}

/** Asks both in one read of the person's roles. */
export async function menuReadsOf(signIn: SignInAt): Promise<MenuReads> {
  const { venueId } = signIn
  const access = await accessOf(signIn)
  return {
    see: access.check('menu.see', { venueId }),
    fill: access.check('menu.fill_from_file', { venueId }),
  }
}

/**
 * The proof the parts of one page share, or the page's 404. Read once per request (React's
 * `cache`), so every part holds the same proof and what they cache by it is read once too. Server
 * components only; the page itself is already guarded (`venuePageGuard`).
 */
export const menuToShow = cache(async (venueId: string): Promise<Can<'menu.see'>> => {
  const { organization, user, sessionId, facts } = await requireTenant()
  const { see } = await menuReadsOf({
    tenantId: organization.id,
    userId: user.id,
    sessionId,
    facts,
    venueId,
  })
  return see ?? notFound()
})

export async function accessToShow(): Promise<Access> {
  const { organization, user, sessionId, facts } = await requireTenant()
  return accessOf({ tenantId: organization.id, userId: user.id, sessionId, facts })
}

/** The menu keys the person holds at the venue, for the Studio's screens. */
export const menuKeysToShow = cache(
  async (venueId: string): Promise<MenuKey[]> => heldAt(await accessToShow(), venueId, MENU_KEYS),
)

/** As `menuToShow`, for the venue's settings. */
export const venueToShow = cache(
  async (venueId: string): Promise<Can<'venue.see'>> =>
    (await accessToShow()).check('venue.see', { venueId }) ?? notFound(),
)

/**
 * The first of the organisation's live venues where the person holds `key`: the proof that they see
 * that part of some venue, for a page about the organisation that is open to them too.
 */
async function atSomeVenue<K extends 'venue.see' | 'venue_pos.see'>(
  access: Access,
  key: K,
): Promise<Can<K> | null> {
  const { organization } = await requireTenant()
  for (const venue of await listVenues(organization.id)) {
    const can = access.check(key, { venueId: venue.id } as Where<K>)
    if (can !== null) return can
  }
  return null
}

/** As `menuToShow`, for the organisation's name and address. */
export const organizationToShow = cache(
  async (): Promise<Can<'venues.create'> | Can<'venue.see'>> => {
    const access = await accessToShow()
    return (
      access.check('venues.create', { venueId: null }) ??
      (await atSomeVenue(access, 'venue.see')) ??
      notFound()
    )
  },
)

/** As `menuToShow`, for the organisation's POS connections. */
export const connectionsToShow = cache(
  async (): Promise<Can<'pos.edit'> | Can<'venue_pos.see'>> => {
    const access = await accessToShow()
    return (
      access.check('pos.edit', { venueId: null }) ??
      (await atSomeVenue(access, 'venue_pos.see')) ??
      notFound()
    )
  },
)

/** As `menuToShow`, for the POS a venue's menu comes from. */
export const venuePosToShow = cache(
  async (venueId: string): Promise<Can<'venue_pos.see'>> =>
    (await accessToShow()).check('venue_pos.see', { venueId }) ?? notFound(),
)

/** As `menuToShow`, for the venue's payment account. */
export const accountToShow = cache(
  async (venueId: string): Promise<Can<'account.see'>> =>
    (await accessToShow()).check('account.see', { venueId }) ?? notFound(),
)

/**
 * Which of `keys` a settings section offers the signed-in person at the venue (D212). One that only
 * waits for the password again is offered: the save asks for it.
 */
export async function offeredOn<K extends VenueKey>(
  venueId: string,
  keys: readonly K[],
): Promise<ReadonlySet<K>> {
  const { organization, user, sessionId, facts } = await requireTenant()
  const signIn = { tenantId: organization.id, userId: user.id, sessionId, facts }
  const [actor, read] = await Promise.all([signedInActor(signIn), factsOfSignIn(signIn)])
  const { whyNot } = await readStanding(getPool(), {
    tenantId: organization.id,
    actor,
    facts: read,
  })
  return new Set(
    keys.filter((key) =>
      whyNot(key as VenueKey, { venueId }).every((why) => why === 'sign_in_again'),
    ),
  )
}
