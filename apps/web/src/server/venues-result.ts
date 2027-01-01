// What `createVenueAction`, `renameVenueSlugAction`, `renameVenueAction`, `deleteVenueAction` and
// `restoreVenueAction` answer. Lives outside venues-actions.ts because a 'use server' file may
// export async functions only.

import type { OpenCardPayment } from '@restro/core/apply'

/** A new venue's time zone and currency: the dialog shows them, the action sends exactly these. */
export const NEW_VENUE_TIMEZONE = 'Europe/Sofia'
export const NEW_VENUE_CURRENCY = 'EUR'

/**
 * - `not_allowed`: the person's role doesn't include `venues.create`;
 * - `invalid`: the request is malformed or asks for something the rules forbid (also a POS
 *   instance, or a venue of it, that is not this organisation's or is not connected);
 * - `taken`: another venue of the organisation holds this address name (D84: one name per
 *   organisation; another organisation may hold the same one). Only a hand-made venue gets it:
 *   a venue made from a POS finds a free name by itself;
 * - `link_taken`: the POS venue serves another venue already, possibly since the dialog was
 *   opened (D87: one POS venue serves one venue);
 * - `failed`: something broke on the server (logged there).
 */
export type CreateVenueError = 'not_allowed' | 'invalid' | 'taken' | 'link_taken' | 'failed'

/** The answer of `createVenueAction`; on success the new venue's id (`vn_…`). */
export type CreateVenueResult =
  | { readonly ok: true; readonly venueId: string }
  | { readonly ok: false; readonly error: CreateVenueError }

/**
 * A venue of a POS instance as the New venue dialog lists it (D85): the POS's own number (`bid`,
 * which only travels between the admin and its server action, never to guests, rule 3), its name
 * there, and the name of our venue it serves already (null = free to be picked).
 */
export interface NewVenueTillVenue {
  readonly bid: number
  readonly name: string
  readonly linkedVenueName: string | null
}

/** An active POS instance of the organisation, with the venues it reports. */
export interface NewVenueInstance {
  /** The instance's `in_` id. */
  readonly id: string
  /** What the owner calls the instance (`integrations.name`); the `{source}` of the wording. */
  readonly name: string
  readonly tillVenues: readonly NewVenueTillVenue[]
}

/**
 * What step 1 and 2 of the New venue dialog show: the active instances and, for a hand-made venue's
 * address preview, the organisation's slug (null when the organisation row cannot be read).
 */
export interface NewVenueSources {
  readonly organizationSlug: string | null
  readonly instances: readonly NewVenueInstance[]
}

/**
 * The answer of `loadNewVenueSourcesAction`: `not_allowed` for a person who may not add a venue
 * (`venues.create`), `failed` when something broke on the server (logged there).
 */
export type NewVenueSourcesResult =
  | { readonly ok: true; readonly sources: NewVenueSources }
  | { readonly ok: false; readonly error: 'not_allowed' | 'failed' }

/** What the venue cards show of a venue (D86); `listVenueCards` reads it. */
export interface VenueCard {
  readonly id: string
  readonly name: string
  /** Draft (never published, or unpublished) or Live; archived venues are not on the cards. */
  readonly state: 'draft' | 'live'
  /** The POS instance the venue's menu comes from (`integrations.name`), or null = made by hand. */
  readonly instanceName: string | null
  /** The venue's name in that POS, or null when it is not linked to one. */
  readonly tillVenueName: string | null
  /** `/m/<organisation>/<venue>` (D84); null only when the organisation's address is unknown. */
  readonly guestPath: string | null
}

/**
 * What `renameVenueSlugAction` can refuse:
 * - `not_allowed`: the person's role doesn't include `venue.name`;
 * - `invalid`: the slug is not lower-case Latin letters, digits and single hyphens, or the venue
 *   is not one of this organisation's;
 * - `taken`: another venue of the organisation holds this address name (D84);
 * - `failed`: something broke on the server (logged there).
 */
export type RenameVenueSlugError = 'not_allowed' | 'invalid' | 'taken' | 'failed' | 'sign_in_again'

/**
 * The answer of `renameVenueSlugAction`. On success the new slug and the new menu path (the code
 * stays); `filesQueued` is false when the job that carries the new slug to the published files
 * could not be queued (the rename is saved; the next publish brings the files up to date).
 */
export type RenameVenueSlugResult =
  | {
      readonly ok: true
      readonly slug: string
      readonly path: string
      readonly filesQueued: boolean
    }
  | { readonly ok: false; readonly error: RenameVenueSlugError }

/**
 * What `renameVenueAction` can refuse:
 * - `not_allowed`: the person's role doesn't include `venue.name`;
 * - `invalid`: the name is empty or over 120 characters, or the venue is not one of this
 *   organisation's;
 * - `venue_archived`: the venue was deleted (in another tab, say);
 * - `failed`: something broke on the server (logged there).
 */
export type RenameVenueError =
  | 'not_allowed'
  | 'invalid'
  | 'venue_archived'
  | 'failed'
  | 'sign_in_again'

/** The answer of `renameVenueAction`: the name as stored (trimmed), and whether it changed. */
export type RenameVenueResult =
  | { readonly ok: true; readonly name: string; readonly changed: boolean }
  | { readonly ok: false; readonly error: RenameVenueError }

/**
 * What `deleteVenueAction` can refuse:
 * - `not_allowed`: the person's role doesn't include `owner.venue_delete`;
 * - `invalid`: the request is malformed, or the venue is not one of this organisation's;
 * - `name_mismatch`: the name typed to confirm is not the venue's name (checked here as well as
 *   in the dialog);
 * - `venue_archived`: the venue was deleted already (in another tab, say);
 * - `card_payment_open`: a card payment at the venue, or a refund of one, has not ended yet
 *   (#1290); the answer names one of them (`open`);
 * - `failed`: something broke on the server (logged there).
 */
export type DeleteVenueError =
  | 'not_allowed'
  | 'invalid'
  | 'name_mismatch'
  | 'venue_archived'
  | 'card_payment_open'
  | 'failed'
  | 'sign_in_again'

/**
 * The answer of `deleteVenueAction`. `filesQueued` is false when the jobs that take the venue's
 * pages and QR codes off the guests' side could not be queued: the venue is deleted all the same
 * (the admin and the sync have stopped), and the guest pages stop working once the files are taken
 * out: the worker's withdraw run does it at its next start or within the hour (#819).
 */
export type DeleteVenueResult =
  | { readonly ok: true; readonly filesQueued: boolean }
  | { readonly ok: false; readonly error: Exclude<DeleteVenueError, 'card_payment_open'> }
  | {
      readonly ok: false
      readonly error: 'card_payment_open'
      readonly open: OpenCardPayment
    }

/**
 * What `restoreVenueAction` can refuse:
 * - `not_allowed`: the person's role doesn't include `owner.venue_delete`;
 * - `invalid`: the request is malformed, or the venue is not one of this organisation's;
 * - `till_taken`: another venue serves the till venue this one had (adjustments V1); `holder`
 *   is that venue's name, and nothing changed;
 * - `failed`: something broke on the server (logged there).
 */
export type RestoreVenueError = 'not_allowed' | 'invalid' | 'till_taken' | 'failed'

/**
 * The answer of `restoreVenueAction`: the venue's name, for the message, and whether its till was
 * linked again (`relinked`). The venue comes back unpublished (D86); the publish brings its
 * address and table codes back.
 */
export type RestoreVenueResult =
  | { readonly ok: true; readonly name: string; readonly relinked: boolean }
  | { readonly ok: false; readonly error: RestoreVenueError; readonly holder?: string }

/**
 * What `unpublishVenueAction` can refuse:
 * - `not_allowed`: the person's role doesn't include `venue.offline`;
 * - `invalid`: the request is malformed, or the venue is not one of this organisation's;
 * - `venue_archived`: the venue is in the bin;
 * - `failed`: something broke on the server (logged there).
 */
export type UnpublishVenueError =
  | 'not_allowed'
  | 'invalid'
  | 'venue_archived'
  | 'failed'
  | 'sign_in_again'

/**
 * The answer of `unpublishVenueAction` (D86): the venue's name, for the message. `filesQueued` is
 * false when the jobs that withdraw its guest files could not be queued (the venue is unpublished
 * in the database; the next job for it withdraws them).
 */
export type UnpublishVenueResult =
  | { readonly ok: true; readonly name: string; readonly filesQueued: boolean }
  | { readonly ok: false; readonly error: UnpublishVenueError }

/**
 * What `purgeVenueAction` ("Delete permanently", D83) can refuse:
 * - `not_allowed`: the person's role doesn't include `owner.venue_delete`;
 * - `invalid`: the request is malformed, or the venue is not one of this organisation's;
 * - `not_deleted`: the venue is not in the bin (delete it first);
 * - `name_mismatch`: the typed name is not the venue's;
 * - `failed`: something broke on the server (logged there).
 */
export type PurgeVenueError =
  | 'not_allowed'
  | 'invalid'
  | 'not_deleted'
  | 'name_mismatch'
  | 'failed'
  | 'sign_in_again'

/**
 * The answer of `purgeVenueAction`: the venue's name, for the message. The erasing itself is the
 * worker's purge job; `queued` is false when it could not be queued (the daily purge erases the
 * venue 30 days after its deletion anyway).
 */
export type PurgeVenueResult =
  | { readonly ok: true; readonly name: string; readonly queued: boolean }
  | { readonly ok: false; readonly error: PurgeVenueError }
