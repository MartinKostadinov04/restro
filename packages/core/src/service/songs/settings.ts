// The venue's song-request settings and its prices (ticket #521; D162, D169, D171).
//
// D171 lists ten settings and their defaults, and D193 adds an eleventh: the limit on how many
// free requests one guest may have waiting. Two of the eleven are not on one screen with the
// rest:
//
// - **The size of the awaiting-play set is the DJ's too**: "adjustable from the DJ's own screen as
//   well, because the person who knows the number is the DJ." So it has a command of its own under
//   his key (`songs.queue`), while everything else is settings-class under the owner's.
// - **Who may open and close requests is not a setting** at all: it reuses the roles that already
//   hold the ordering pause, so no key and no row stands for it.
//
// The price is a **list with one current row**, not a column (D162 point 4: "a price change
// mid-night does not re-price the requests already waiting"). A change ends the row that is current
// and writes a new one; every request keeps the `price_id` it was taken at, so what a guest agreed
// to is a fact on his own row and not something a later change can rewrite. Money is integer minor
// units throughout (rule 8): there is no decimal and no multiplication by a hundred anywhere here.
//
// Prices are settings-class and ask for the password again after a stale sign-in (D122 §7): the
// price of a request is money, so a PIN on a shared device never reaches it.

import { songPrices, songSettings } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'

import { newId } from '../../ids'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  fillAwaitingSet,
  lockCurrentSongPrice,
  lockSongNight,
  lockSongSettingsOrCreate,
} from './rows'

/** D171's settings, except the price and the set's size: each one left out keeps what it was. */
export interface SetSongSettingsRequest {
  readonly requestsOn?: boolean
  readonly freeRequestsOn?: boolean
  readonly autoStopMinutes?: number
  readonly sameSongMinutes?: number
  readonly releaseMinutes?: number
  readonly tiedGreetingsOn?: boolean
  readonly freeStandingGreetingsOn?: boolean
  /** Whether a greeting of that kind may be given at no charge (D196); both off by default. */
  readonly freeTiedGreetingsOn?: boolean
  readonly freeStandaloneGreetingsOn?: boolean
  readonly showGuestNames?: boolean
  readonly freeRequestsPerGuest?: number
}

/** The DJ's own control over how many requests sit with him (D171, D164). */
export interface SetAwaitingSetSizeRequest {
  readonly awaitingSetSize: number
}

/** The venue's prices, all three at once: a change writes one new current row (D162 point 4). */
export interface SetSongPricesRequest {
  readonly requestMinor: number
  /** The price of a greeting tied to a song, or null where the venue takes none (D169). */
  readonly tiedGreetingMinor: number | null
  /** The price of a free-standing greeting, or null where the venue takes none (D169). */
  readonly freeGreetingMinor: number | null
}

/** Writes the venue's song settings, leaving out whatever the call does not name. */
export async function setSongSettings(
  stx: ServiceTx,
  command: SetSongSettingsRequest,
): Promise<ServiceResult> {
  const settings = await lockSongSettingsOrCreate(stx)
  const changed: Record<string, string | number | boolean | null> = {}
  const set: Partial<typeof songSettings.$inferInsert> = {}
  const take = <K extends keyof SetSongSettingsRequest>(key: K): void => {
    const value = command[key]
    if (value === undefined || value === (settings as Record<string, unknown>)[key]) return
    Object.assign(set, { [key]: value })
    changed[key] = value
  }
  take('requestsOn')
  take('freeRequestsOn')
  take('autoStopMinutes')
  take('sameSongMinutes')
  take('releaseMinutes')
  take('tiedGreetingsOn')
  take('freeStandingGreetingsOn')
  take('freeTiedGreetingsOn')
  take('freeStandaloneGreetingsOn')
  take('showGuestNames')
  take('freeRequestsPerGuest')
  // Requests turn on with no price set: a venue that has set none takes every request free (D196),
  // so the queue it publishes is one every guest can join. Nothing here reads the price.
  if (Object.keys(set).length === 0) return accepted(null, { details: { changed: 0 } })

  await stx.tx
    .update(songSettings)
    .set({ ...set, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(songSettings.venueId, stx.venueId))
  await stx.log({
    kind: 'song_settings.changed',
    toState: 'settings',
    details: changed,
  })
  return accepted(null, { details: { changed: Object.keys(set).length } })
}

/**
 * The DJ's own control: how many requests sit with him at once (D171, D164). It fills the set
 * straight away when he makes it bigger, so the cards appear as he taps rather than at the next
 * request somebody sends.
 */
export async function setAwaitingSetSize(
  stx: ServiceTx,
  command: SetAwaitingSetSizeRequest,
): Promise<ServiceResult> {
  const night = await lockSongNight(stx, stx.serviceDate)
  const settings = await lockSongSettingsOrCreate(stx)
  if (settings.awaitingSetSize === command.awaitingSetSize) {
    return accepted(null, { details: { awaitingSetSize: command.awaitingSetSize } })
  }
  await stx.tx
    .update(songSettings)
    .set({
      awaitingSetSize: command.awaitingSetSize,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songSettings.venueId, stx.venueId))
  await stx.log({
    kind: 'song_settings.changed',
    toState: 'awaiting_set_size',
    details: { from: settings.awaitingSetSize, to: command.awaitingSetSize },
  })
  // A set made smaller keeps the cards already with the DJ: he is in the middle of them, and D164
  // gives him free choice inside the set. It simply takes nothing new until it is under the number.
  if (night !== null && command.awaitingSetSize > settings.awaitingSetSize) {
    await fillAwaitingSet(stx, night, { ...settings, awaitingSetSize: command.awaitingSetSize })
  }
  return accepted(null, { details: { awaitingSetSize: command.awaitingSetSize } })
}

/**
 * Sets the venue's prices. The current row is ended and a new one written, so a request already
 * waiting keeps the price it was taken at (D162 point 4) and the venue's own history of its
 * prices stays readable.
 */
export async function setSongPrices(
  stx: ServiceTx,
  command: SetSongPricesRequest,
): Promise<ServiceResult> {
  const current = await lockCurrentSongPrice(stx)
  const same =
    current !== null &&
    current.requestMinor === command.requestMinor &&
    current.tiedGreetingMinor === command.tiedGreetingMinor &&
    current.freeGreetingMinor === command.freeGreetingMinor &&
    current.currency === stx.venue.currency
  if (same) {
    return accepted(null, { details: { priceId: current.id, unchanged: true } })
  }
  if (current !== null) {
    await stx.tx
      .update(songPrices)
      .set({ endedAt: sql`now()`, ...stx.provenance })
      .where(and(eq(songPrices.id, current.id), isNull(songPrices.endedAt)))
  }
  const priceId = newId('pl')
  await stx.tx.insert(songPrices).values({
    id: priceId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    requestMinor: command.requestMinor,
    tiedGreetingMinor: command.tiedGreetingMinor,
    freeGreetingMinor: command.freeGreetingMinor,
    currency: stx.venue.currency,
    ...stx.provenance,
  })
  await stx.log({
    kind: 'song_settings.changed',
    toState: 'prices',
    details: {
      priceId,
      requestMinor: command.requestMinor,
      tiedGreetingMinor: command.tiedGreetingMinor,
      freeGreetingMinor: command.freeGreetingMinor,
      currency: stx.venue.currency,
    },
  })
  return accepted(null, { details: { priceId } })
}

/**
 * Takes the venue's price away, so every request it takes from now on is free (D196, #991).
 *
 * The current row is ended and **no successor is written**: that single absence is the whole
 * difference from `setSongPrices`. A cleared price cannot be a row of its own — `song_prices`
 * requires `request_minor > 0`, and a guardrail is never weakened to suit a command (D67) — so a
 * venue with no price is a venue with nothing current, which the partial unique index allows
 * because it forbids two current rows and not none.
 *
 * What was already asked keeps the price it was asked at (D162 point 4): the ended row stays, and
 * each request froze its own `is_free`, `amount_minor`, `currency` and `price_id` when it was
 * taken.
 */
export async function clearSongPrices(stx: ServiceTx): Promise<ServiceResult> {
  const current = await lockCurrentSongPrice(stx)
  // Nothing to take away, so nothing to write: the same answer a second tap of the button gets,
  // as `setSongPrices` answers the price it already stands at.
  if (current === null) {
    return accepted(null, { details: { unchanged: true } })
  }
  await stx.tx
    .update(songPrices)
    .set({ endedAt: sql`now()`, ...stx.provenance })
    .where(and(eq(songPrices.id, current.id), isNull(songPrices.endedAt)))
  // Its own state, so the Log says the price was taken away rather than that prices changed, the
  // way every other removal and switch-off in the Log reads. The detail names the row that ended;
  // nothing says "cleared", because the sentence itself does.
  await stx.log({
    kind: 'song_settings.changed',
    toState: 'price_removed',
    details: { priceId: current.id },
  })
  return accepted(null, { details: { priceId: current.id } })
}
