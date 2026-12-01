// The guest's song screen (#524; D162, D163, D165, D170, D182): the wire shapes of the three
// guest endpoints, what stage a request is at, and the music provider's brand mark.
//
// Pure: no I/O, no React. The shell reads no database (rule 4) and ships no image. The face draws
// the screen from these shapes and the shell's own words (`stringsFor(locale).songs`); the host
// only reads and writes them over the guest endpoints.
//
// **The request carries no table** (D170, decision log row 1.8). Nothing here names one: the
// venue arrives with the page the guest already has (`organization` and `venue` of the address),
// and his identity is the server's own cookie, never a field of a request.
//
// **No time estimate, ever** (D165): a stage carries a place or none, and nothing in this file
// has a minutes or seconds field for a queue. The one duration that exists is the hold's own
// release time (`releaseMinutes`), which is a rule the venue set and not an estimate.

import { formatMoney, idSchema, type Locale } from '@restro/core'
import { z } from 'zod'

import type { PayFormSlot } from './services'
import { type SongMoneyOutcome, songMoneyOutcome } from './song-money'
import { SONG_REFUSALS, type SongRefusal } from './song-refusals'
import { type SongStrings, stringsFor } from './strings'
import type { ViewModel } from './view-model'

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

/**
 * `POST /api/songs/ask`: one song, his optional name, his optional greeting; or, with no song, a
 * greeting on its own (D169). No table.
 */
export const SongAskRequestSchema = z
  .strictObject({
    organization: idSchema('tn'),
    venue: idSchema('vn'),
    /** One per tap: the same tap again is the same request (the page keeps it until it is answered). */
    actionId: z.uuid(),
    /** Left out for a free-standing greeting, which has no song under it. */
    providerRef: SongProviderRefSchema.optional(),
    guestName: z.string().trim().min(1).max(SONG_LIMITS.name).optional(),
    greetingText: z.string().trim().min(1).max(SONG_LIMITS.greeting).optional(),
  })
  .refine((ask) => ask.providerRef !== undefined || ask.greetingText !== undefined)

export type SongAskRequest = z.output<typeof SongAskRequestSchema>

/** `POST /api/songs/withdraw`: his own request, while it is still waiting. */
export const SongWithdrawRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  songRequestId: idSchema('sq'),
})

export type SongWithdrawRequest = z.output<typeof SongWithdrawRequestSchema>

export { SONG_REFUSALS, type SongRefusal }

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
  /** A free-standing greeting only: how many approved greetings are ahead of it (D169). */
  ahead: z.int().min(0).nullable(),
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
      freeGreetingMinor: z.int().min(1).nullable(),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .nullable(),
  tiedGreetings: z.boolean(),
  freeStandingGreetings: z.boolean(),
  showNames: z.boolean(),
  releaseMinutes: z.int().min(1),
  /** The venue's own time zone (IANA), for the clock times the screen writes. */
  timeZone: z.string().min(1).max(64),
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

// ─── What a face's song screen receives from its host (D72, D105, D71) ──────────────────────────
// The face draws the screen and sends; the host answers. Nothing here is a local success: a request
// shows only once the host's own read of his requests says it is his, and the card form is the
// host's slot (the face loads no provider library). Modelled on `BookingHostProps`.

/** The shortest query the host sends: three letters (the ticket's own number). */
export const SONG_MIN_LETTERS = 3

/**
 * One song a guest may choose, as the search hands it. `providerRef` is the provider's own id of
 * the recording: it travels from the search to the face and back with the pick, and is sent to the
 * ask as it is.
 */
export interface SongChoice {
  readonly providerRef: string
  readonly title: string
  readonly artist: string
}

/** Where the search stands. */
export type SongSearchStatus = 'idle' | 'searching' | 'done' | 'failed' | 'closed'

/** What the host binds for the song screen: its state to draw and the ways to send (D72). */
export interface SongsBinding {
  /** Reading what the venue takes and his requests: loading, failed (the screen offers a retry), ready. */
  readonly stage: 'loading' | 'failed' | 'ready'
  /** What the venue takes and his own requests, as the server last said it; null until read. */
  readonly state: SongsState | null
  readonly retry: () => void
  readonly query: string
  readonly setQuery: (query: string) => void
  readonly searchStatus: SongSearchStatus
  readonly hits: readonly SongChoice[]
  /** The answer is narrower tonight (the ration is spent, or the service is away). */
  readonly narrowed: boolean
  readonly searchWider: () => void
  readonly picked: SongChoice | null
  readonly pick: (song: SongChoice | null) => void
  readonly name: string
  readonly setName: (name: string) => void
  readonly greeting: string
  readonly setGreeting: (greeting: string) => void
  /** The words of a greeting sent on its own, with no song (D169). */
  readonly standaloneGreeting: string
  readonly setStandaloneGreeting: (greeting: string) => void
  /** Sends the greeting on its own; it shows only once the host reads it back as his. */
  readonly askGreeting: () => void
  /**
   * Whether the words of a greeting he sent on its own are still on this phone, so a refusal can
   * offer them back; the server never returns them (D169, row 1.23).
   */
  readonly canResendGreeting: (songRequestId: string) => boolean
  /** Puts those words back in the greeting field for editing; the normal send follows. */
  readonly resendGreeting: (songRequestId: string) => void
  /** Sends the request; the screen shows it only once the host reads it back as his. */
  readonly ask: () => void
  readonly asking: boolean
  /** Why the last ask or withdrawal was refused, or null. */
  readonly refusal: SongRefusal | null
  /** The last ask joined a request somebody else made. */
  readonly joined: boolean
  readonly withdraw: (songRequestId: string) => void
  /** The id of the request being withdrawn, or null. */
  readonly withdrawing: string | null
  /** The card step he is at: the request it is for, and how the server says it stands. */
  readonly payment: { readonly requestId: string; readonly reply: SongPaymentReply | null } | null
  /** The host's card form for the open card step, mounted into the screen (D127). */
  readonly payForm?: PayFormSlot
}

/** What a face's song screen receives from its host. */
export interface SongsHostProps {
  /** The venue's menu, for its Style (theme and design): the screen looks like the menu. */
  readonly view: ViewModel
  readonly songs: SongsBinding
  /** Where `/a/…` image paths live. */
  readonly assetBase?: string
  /** Font family name → self-hosted font stack. */
  readonly fontStacks?: Readonly<Record<string, string>>
  /** Forced colour scheme; `auto` follows the guest's screen. */
  readonly scheme?: 'auto' | 'light' | 'dark'
}

/** The words of the song screen for a locale. */
export function songStringsFor(locale: Locale): SongStrings {
  return stringsFor(locale).songs
}

/** An amount as the screen writes money in the guest's language (rule 8: minor units in, text out). */
export function songAmountText(minor: number, currency: string, locale: Locale): string {
  return formatMoney(minor, currency as Parameters<typeof formatMoney>[1], locale)
}

/**
 * The time a card step must be finished by (the form's own deadline, which the server states), as
 * the venue's clock shows it, in the guest's language: hours and minutes. Not a queue estimate.
 * Null when the instant or the zone is not one: the screen then leaves the line out and never
 * falls back to the phone's own zone.
 */
export function songFormEndsText(endsAt: string, timeZone: string, locale: Locale): string | null {
  const at = new Date(endsAt)
  if (Number.isNaN(at.getTime())) return null
  try {
    return new Intl.DateTimeFormat(locale === 'bg_BG' ? 'bg-BG' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }).format(at)
  } catch {
    return null
  }
}

/** What he pays: the request, and the greeting's own price when he adds one. Integer minor units. */
export function songTotalMinor(
  price: { readonly requestMinor: number; readonly tiedGreetingMinor: number | null },
  withGreeting: boolean,
): number {
  return price.requestMinor + (withGreeting ? (price.tiedGreetingMinor ?? 0) : 0)
}
