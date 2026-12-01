// The guest's song screen (#524; D162, D163, D165, D170, D182): the wire shapes of the three
// guest endpoints, what stage a request is at, and the music provider's brand mark.
//
// Pure: no I/O, no React. The shell reads no database (rule 4) and ships no image; the host's
// guest page draws the screen and the words come from the app's message files.
//
// **The request carries no table** (D170, decision log row 1.8). Nothing here names one: the
// venue arrives with the page the guest already has (`organization` and `venue` of the address),
// and his identity is the server's own cookie, never a field of a request.
//
// **No time estimate, ever** (D165): a stage carries a place or none, and nothing in this file
// has a minutes or seconds field for a queue. The one duration that exists is the hold's own
// release time (`releaseMinutes`), which is a rule the venue set and not an estimate.

import { idSchema } from '@restro/core'
import { z } from 'zod'

import { type SongMoneyOutcome, songMoneyOutcome } from './song-money'

// ─── The provider's brand mark (D182 point 6) ─────────────────────────────────────────────────
// The music provider's licence requires, wherever its content is shown (search results here), a
// published brand mark next to them, linking back to the provider, a link to its terms, and a line
// about them in our own terms. This is **an obligation and not a choice**: it lives here, in the
// shell, so that it is one piece every host draws the same way, and `songs.test.ts` fails when the
// piece goes missing or loses a part. The provider's name belongs on this screen and nowhere else
// by design (D182 point 7: the vendor-word guard does not register it).
//
// It is a constant of the guest surface and not a snapshot asset: `viewImage()` builds a view from
// a venue's own assets (an `as_` id, variants, a focal point), and the provider's mark has none.

/** The marks the provider publishes, by what they say. */
export const SONG_SOURCE_MARKS = ['developed_with', 'logo', 'icon'] as const

/** One of the provider's published marks. */
export type SongSourceMark = (typeof SONG_SOURCE_MARKS)[number]

/**
 * What must stand next to the song results. `mark` is the one in use: the guidelines' own test
 * ("removing the functionality would render the application nonfunctional or not useful") points
 * to *developed with* for this screen (D182 point 6). Which mark, and where on the screen, are
 * Martin's to settle; this is the reading the first build uses.
 */
export const SONG_SOURCE = {
  /** The provider's name as its own marks write it. */
  name: 'YouTube',
  mark: 'developed_with' as SongSourceMark,
  /** Each mark's file, served from this app's own `public/provider/` and never from a venue's assets. */
  markFiles: {
    developed_with: '/provider/developed-with-youtube.svg',
    logo: '/provider/youtube-logo.svg',
    icon: '/provider/youtube-icon.svg',
  } satisfies Record<SongSourceMark, string>,
  /** The mark's size on the page (its own proportions; the guidelines forbid distorting it). */
  markSize: { width: 154, height: 24 },
  /** The mark links back to the provider (Developer Policies F.2(a)). */
  markHref: 'https://www.youtube.com',
  /** A link to the provider's Terms of Service, shown with the results (III.A.1). */
  termsHref: 'https://www.youtube.com/t/terms',
} as const

/** The provider's mark, its link and its terms' link, as the screen draws them. */
export interface SongSourceView {
  readonly name: string
  readonly mark: { readonly src: string; readonly width: number; readonly height: number }
  readonly markHref: string
  readonly termsHref: string
}

/** The one piece every host draws beside the song results. */
export function songSourceView(): SongSourceView {
  return {
    name: SONG_SOURCE.name,
    mark: { src: SONG_SOURCE.markFiles[SONG_SOURCE.mark], ...SONG_SOURCE.markSize },
    markHref: SONG_SOURCE.markHref,
    termsHref: SONG_SOURCE.termsHref,
  }
}

// ─── The wire ─────────────────────────────────────────────────────────────────────────────────

/** The largest request body a song endpoint reads, in bytes. */
export const SONG_API_MAX_BYTES = 4 * 1024

/** The longest name a guest may give, and a greeting (the command's own limits). */
export const SONG_LIMITS = { name: 40, greeting: 200 } as const

/** `GET /api/songs`, `GET /api/songs/payment`: the venue the page is of (its address's own ids). */
export const SongVenueQuerySchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
})

/** The provider's id of a recording, as a search hands it to the page and back. */
export const SongProviderRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

/** `POST /api/songs/ask`: one song, his optional name, his optional greeting. No table. */
export const SongAskRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  /** One per tap: the same tap again is the same request (the page keeps it until it is answered). */
  actionId: z.uuid(),
  providerRef: SongProviderRefSchema,
  guestName: z.string().trim().min(1).max(SONG_LIMITS.name).optional(),
  greetingText: z.string().trim().min(1).max(SONG_LIMITS.greeting).optional(),
})

export type SongAskRequest = z.output<typeof SongAskRequestSchema>

/** `POST /api/songs/withdraw`: his own request, while it is still waiting. */
export const SongWithdrawRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  songRequestId: idSchema('sq'),
})

export type SongWithdrawRequest = z.output<typeof SongWithdrawRequestSchema>

/** Why a song request could not be taken, as the screen words it. */
export const SONG_REFUSALS = [
  'not_taking',
  'song_on_cooldown',
  'already_supporting',
  'greetings_off',
  'no_price',
  'paying_unavailable',
  'unknown_song',
  'already_with_dj',
  'request_settled',
  'rate_limited',
  'invalid_request',
  'unavailable',
] as const

export type SongRefusal = (typeof SONG_REFUSALS)[number]

/** A command's refusal code as the screen's words know it; anything else is `unavailable`. */
export function songRefusalOf(code: string): SongRefusal {
  switch (code) {
    case 'requests_off':
    case 'requests_closed':
      return 'not_taking'
    case 'no_greeting_price':
      return 'no_price'
    case 'no_payment_handle':
      return 'paying_unavailable'
    case 'not_supporting':
      return 'request_settled'
    default:
      return (SONG_REFUSALS as readonly string[]).includes(code)
        ? (code as SongRefusal)
        : 'unavailable'
  }
}

/** The answer of `POST /api/songs/ask`: the request taken, or why not (D72: no local success). */
export const SongAskReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    songRequestId: idSchema('sq'),
    /** He joined a request somebody else asked for, at the same price (row 1.5, D166). */
    supported: z.boolean(),
    /** The handle of the card form's payment, which the page keeps in its tab. Null on a free one. */
    payment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).nullable(),
  }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(SONG_REFUSALS) }),
])

export type SongAskReply = z.output<typeof SongAskReplySchema>

/** The answer of `POST /api/songs/withdraw`. */
export const SongWithdrawReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(SONG_REFUSALS) }),
])

export type SongWithdrawReply = z.output<typeof SongWithdrawReplySchema>

/** One request of his own, as the page reads it back. */
export const SongGuestRequestSchema = z.strictObject({
  id: idSchema('sq'),
  kind: z.enum(['song', 'greeting']),
  title: z.string().nullable(),
  artist: z.string().nullable(),
  isFree: z.boolean(),
  status: z.string(),
  place: z.int().min(1).nullable(),
  greeting: z.enum(['waiting', 'approved', 'refused']).nullable(),
  moneyState: z.string().nullable(),
  reason: z.string().nullable(),
  amountMinor: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  canWithdraw: z.boolean(),
  withdrawn: z.boolean(),
})

export type SongGuestRequest = z.output<typeof SongGuestRequestSchema>

/** `GET /api/songs`: what the venue takes, at what price, and his own requests. */
export const SongsStateSchema = z.strictObject({
  venueName: z.string(),
  door: z.enum(['open', 'closed', 'off']),
  price: z
    .strictObject({
      requestMinor: z.int().min(1),
      tiedGreetingMinor: z.int().min(1).nullable(),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .nullable(),
  tiedGreetings: z.boolean(),
  showNames: z.boolean(),
  releaseMinutes: z.int().min(1),
  canPay: z.boolean(),
  mine: z.array(SongGuestRequestSchema).max(50),
})

export type SongsState = z.output<typeof SongsStateSchema>

/** `GET /api/songs/payment`: how one request's payment stands, and the card form while it is open. */
export const SongPaymentReplySchema = z.strictObject({
  state: z.enum(['preparing', 'form', 'held', 'taken', 'released']),
  reason: z.string().nullable(),
  form: z
    .strictObject({
      provider: z.string().min(1).max(40),
      values: z.record(z.string(), z.string()),
      /** When the form's time runs out and the hold is let go (an ISO time). */
      endsAt: z.iso.datetime({ offset: true }),
    })
    .nullable(),
})

export type SongPaymentReply = z.output<typeof SongPaymentReplySchema>

// ─── What stage a request is at ───────────────────────────────────────────────────────────────

/** Where one of his requests stands, in the screen's terms. */
export type SongStage =
  /** The card step is still to do: nothing is held yet, so he has no place yet. */
  | { readonly kind: 'card' }
  /** Held (or free) and waiting: his place where it is a fact, else none. */
  | { readonly kind: 'waiting'; readonly place: number | null }
  /** In the DJ's awaiting-play set (D164): there is no order inside it, so no place. */
  | { readonly kind: 'with_dj' }
  /** The DJ played it and the money was taken (D163: the one path). */
  | { readonly kind: 'played' }
  /** It ended without a play: which money line is true (a release, never a refund). */
  | { readonly kind: 'ended'; readonly outcome: SongMoneyOutcome }

/** The request statuses that mean it is over without a play. */
const ENDED = ['withdrawn', 'released', 'swept', 'not_played', 'refused']

/** Which stage a request is at. Pure; never throws, so an unknown word can never blank the screen. */
export function songStage(request: SongGuestRequest): SongStage {
  const { status, moneyState, reason } = request
  const view = { status, moneyState, reason }
  if (moneyState === 'captured' || status === 'played') return { kind: 'played' }
  if (request.withdrawn || ENDED.includes(status)) {
    return { kind: 'ended', outcome: songMoneyOutcome(view) }
  }
  // A hold being let go: the money line is the release's, not the waiting one.
  if (moneyState === 'released' || moneyState === 'cancelling') {
    return { kind: 'ended', outcome: songMoneyOutcome({ ...view, moneyState: 'released' }) }
  }
  if (!request.isFree && moneyState !== 'held') return { kind: 'card' }
  if (status === 'with_dj') return { kind: 'with_dj' }
  return { kind: 'waiting', place: request.isFree ? null : request.place }
}
