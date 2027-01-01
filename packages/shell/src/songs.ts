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

import { formatMoney, idSchema, type Locale, type SongQueueFile } from '@restro/core'
import { z } from 'zod'
import { type AmountChange, AmountChangedRefusalSchema } from './amount-change'
import { GUEST_SONG_REFUSALS, type GuestSongRefusal } from './guest-song-refusals'
import type { VenueLegal } from './legal-links'
import { PAYMENT_STOPS } from './service-vocabulary'
import type { PayFormSlot } from './services'
import { type SongMoneyOutcome, songMoneyOutcome } from './song-money'
import { SongGuestReportSchema, type SongReportReason, type SongReportRefusal } from './song-report'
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

/** One mark's file for each colour scheme the guest page draws. */
export interface SongSourceFiles {
  readonly light: string
  readonly dark: string
}

/**
 * Every mark this app can actually draw, with its files. A key must be one the provider publishes
 * (`SongSourceMark`, so a typo is a compile error), and its files must be in `public/provider/`.
 *
 * `Partial` is the point: the provider publishes three marks, and only the one whose files we hold
 * can be shown. To add another, download its files to `apps/web/public/provider/`, add its entry
 * here, and add it to `ARTWORK` in `apps/web/src/guest/provider-artwork.test.ts`, which pins the
 * PNG bytes, dimensions and sha256 of what the provider published.
 */
const MARK_FILES = {
  developed_with: {
    // Google names these files after the logo's own ink colour, not the background: `-dark.png` is
    // the near-black wordmark rgb(40,40,40), `-light.png` the white one. So the LIGHT scheme gets
    // `-dark.png` and the DARK scheme `-light.png`; the other way round is white on white.
    light: '/provider/developed-with-youtube-dark.png',
    dark: '/provider/developed-with-youtube-light.png',
  },
} as const satisfies Partial<Record<SongSourceMark, SongSourceFiles>>

/** A mark this app can draw: one the provider publishes, whose files are in the repo. */
export type DrawableSongSourceMark = keyof typeof MARK_FILES

/**
 * What must stand next to the song results. `mark` is the one in use: the guidelines' own test
 * ("removing the functionality would render the application nonfunctional or not useful") points
 * to *developed with* for this screen (D182 point 6). Which mark, and where on the screen, are
 * Martin's to settle; this is the reading the first build uses.
 */
export const SONG_SOURCE = {
  /** The provider's name as its own marks write it. */
  name: 'YouTube',
  /** Only a mark whose files are here: `DrawableSongSourceMark` refuses one we cannot draw. */
  mark: 'developed_with' satisfies DrawableSongSourceMark,
  /** Each mark's file, served from this app's own `public/provider/` and never from a venue's assets. */
  markFiles: MARK_FILES,
  /**
   * The mark's size on the page. The file is 700x250 with the provider's clear space baked in
   * (2.80:1), so 227 wide draws their wordmark at about 160x20, over the brand site's 20 dp
   * minimum. 81 rounds 81.07; the face draws `height: auto`, so the rounding distorts nothing.
   */
  markSize: { width: 227, height: 81 },
  /** The mark links back to the provider (Developer Policies F.2(a)). */
  markHref: 'https://www.youtube.com',
  /** A link to the provider's Terms of Service, shown with the results (III.A.1). */
  termsHref: 'https://www.youtube.com/t/terms',
} as const

/** The provider's mark, its link and its terms' link, as the screen draws them. */
export interface SongSourceView {
  readonly name: string
  readonly mark: {
    /** The file for the light scheme. */
    readonly src: string
    /** The file for the dark scheme. */
    readonly srcDark: string
    readonly width: number
    readonly height: number
  }
  readonly markHref: string
  readonly termsHref: string
}

/** The one piece every host draws beside the song results. */
export function songSourceView(): SongSourceView {
  return {
    name: SONG_SOURCE.name,
    mark: {
      src: SONG_SOURCE.markFiles[SONG_SOURCE.mark].light,
      srcDark: SONG_SOURCE.markFiles[SONG_SOURCE.mark].dark,
      ...SONG_SOURCE.markSize,
    },
    markHref: SONG_SOURCE.markHref,
    termsHref: SONG_SOURCE.termsHref,
  }
}

// ─── The wire ─────────────────────────────────────────────────────────────────────────────────

/** The largest request body a song endpoint reads, in bytes. */
export const SONG_API_MAX_BYTES = 4 * 1024

/**
 * The longest name a guest may give, a greeting, and the address he may leave for the payment
 * provider's own confirmation of the payment (the command's own limits; the address is the provider
 * seam's 254, D189).
 */
export const SONG_LIMITS = { name: 40, greeting: 200, email: 254 } as const

/**
 * The address a guest may leave on the pay step so the **payment provider** sends him its own
 * confirmation of the payment (D189 points 1 and 2). One valid address, trimmed, and nothing else;
 * the same shape the provider seam accepts (`z.email().max(254)`).
 *
 * It is **optional and never required**: a request with no address goes through exactly as it does
 * without one. Nothing is withheld, delayed, disabled or marked for want of it.
 */
export const SongReceiptEmailSchema = z.string().trim().pipe(z.email().max(SONG_LIMITS.email))

/**
 * True when what the guest has typed in the address field is something but not an address, so the
 * screen may say so. Empty is never wrong: the way out of the error is to leave the field empty.
 * Pure, and the same judgement the server makes (`SongReceiptEmailSchema`).
 */
export function songEmailLooksWrong(typed: string): boolean {
  return typed.trim() !== '' && !SongReceiptEmailSchema.safeParse(typed).success
}

/** `GET /api/songs`, `GET /api/songs/payment`: the venue the page is of (its address's own ids). */
export const SongVenueQuerySchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
})

/** The provider's id of a recording, as a search hands it to the page and back. */
export const SongProviderRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)

/**
 * `POST /api/songs/ask`: one song and their optional name. No table. A greeting is its own order
 * and its own route (D203).
 */
export const SongAskRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  /** One per tap: the same tap again is the same request (the page keeps it until it is answered). */
  actionId: z.uuid(),
  providerRef: SongProviderRefSchema,
  guestName: z.string().trim().min(1).max(SONG_LIMITS.name).optional(),
  /**
   * The address the payment provider sends its own confirmation of the payment to, where he left
   * one (D189). Left out for none, which is the ordinary case; one that is not an address is
   * refused with the step's own refusal and never stored (`invalid_request`).
   */
  receiptEmail: SongReceiptEmailSchema.optional(),
  /**
   * The guest chose a free request at a venue that has set a price (D162's second door, #992).
   * Left out for the ordinary ask; the command refuses it where the venue has not opened the
   * door. A greeting has no second door of its own: where the venue has set no greeting price it
   * gives greetings away or takes none (D196, D203).
   */
  free: z.boolean().optional(),
  /**
   * What the page showed for the request, in minor units, 0 where it showed it as free: compared with what it
   * costs now and never charged (D222 point 6). A page that sends none is refused as out of date.
   */
  seenMinor: z.int().nonnegative().optional(),
})

export type SongAskRequest = z.output<typeof SongAskRequestSchema>

/** `POST /api/songs/withdraw`: his own request, while it is still waiting. */
export const SongWithdrawRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  songRequestId: idSchema('sq'),
})

export type SongWithdrawRequest = z.output<typeof SongWithdrawRequestSchema>

/**
 * `POST /api/songs/support` (#528, spec #520 feature set 8): a request somebody else already asked
 * for, asked for again at the venue's current price (row 1.5, D197). It names the request and
 * the amount the page showed, which the command only compares (D222): what is charged is the venue's
 * own price. No table (D170).
 */
export const SongSupportRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  /** One per tap: the same tap again is the same second ask, and takes money once (D58). */
  actionId: z.uuid(),
  songRequestId: idSchema('sq'),
  guestName: z.string().trim().min(1).max(SONG_LIMITS.name).optional(),
  /** The address the provider sends its own confirmation to, where he left one (D189). */
  receiptEmail: SongReceiptEmailSchema.optional(),
  /**
   * What the page showed for the join, in minor units, 0 where it showed it as free: compared with what it
   * costs now and never charged (D222 point 6). A page that sends none is refused as out of date.
   */
  seenMinor: z.int().nonnegative().optional(),
})

export type SongSupportRequest = z.output<typeof SongSupportRequestSchema>

/**
 * Why an ask, a join or a greeting was not taken: a code the screen has a sentence for, or a price
 * that changed, with both amounts for the guest to confirm (D222 point 6).
 */
const GuestSongRefusedSchema = z.discriminatedUnion('refusal', [
  z.strictObject({ ok: z.literal(false), refusal: z.enum(GUEST_SONG_REFUSALS) }),
  AmountChangedRefusalSchema,
])

/** The answer of `POST /api/songs/support`: his own payment on that request, or why not (D72). */
export const SongSupportReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    songRequestId: idSchema('sq'),
    /** His own card step, as the ask's is: a handle of his own, never the asker's (D127 2.2). */
    payment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).nullable(),
  }),
  GuestSongRefusedSchema,
])

export type SongSupportReply = z.output<typeof SongSupportReplySchema>

export { GUEST_SONG_REFUSALS, type GuestSongRefusal }

/** A command's refusal code as the screen's words know it; anything else is `unavailable`. */
export function guestSongRefusalOf(code: string): GuestSongRefusal {
  switch (code) {
    case 'requests_off':
    case 'requests_closed':
      return 'not_taking'
    case 'no_payment_handle':
      return 'paying_unavailable'
    case 'not_supporting':
    // A request his phone read from the published file and the venue no longer holds: for him it
    // is over, and nothing says whether it was ever another venue's (#528).
    case 'request_missing':
      return 'request_settled'
    default:
      return (GUEST_SONG_REFUSALS as readonly string[]).includes(code)
        ? (code as GuestSongRefusal)
        : 'unavailable'
  }
}

/** The answer of `POST /api/songs/ask`: the request taken, or why not (D72: no local success). */
export const SongAskReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    songRequestId: idSchema('sq'),
    /** They joined a request that was already made, at the venue's current price (row 1.5, D166, D197). */
    supported: z.boolean(),
    /**
     * The DJ already has this song, so nothing was taken for it and a greeting is what is offered
     * in its place (D200). It is the one thing the screen cannot work out for itself: a published
     * queue row carries no song id, so a guest's page cannot tell that the song it opened is one
     * the DJ holds until the command answers.
     */
    withDj: z.boolean(),
    /** The handle of the card form's payment, which the page keeps in its tab. Null on a free one. */
    payment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).nullable(),
  }),
  GuestSongRefusedSchema,
])

export type SongAskReply = z.output<typeof SongAskReplySchema>

/** The answer of `POST /api/songs/withdraw`. */
export const SongWithdrawReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(GUEST_SONG_REFUSALS) }),
])

export type SongWithdrawReply = z.output<typeof SongWithdrawReplySchema>

/**
 * `POST /api/songs/order-greeting` (D203): a greeting of its own — the words, and at most one of
 * the guest's own songs tonight to be read with. What a greeting costs is the command's
 * own read of the venue's price when it runs (D197): the amount the page showed is sent only to be
 * compared with it (D222). No table (D170).
 *
 * One route for every way a guest reaches it, the offer carried back by a tap on a song the DJ
 * already has included (D200): there is one greeting order, so there is one request shape.
 */
export const SongOrderGreetingRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  /** One per tap: the same tap again is the same greeting, and takes money once (D58). */
  actionId: z.uuid(),
  greetingText: z.string().trim().min(1).max(SONG_LIMITS.greeting),
  /**
   * One of the guest's own song requests tonight, to be read with (D203). Left out for a greeting
   * read on its own. It changes nothing about the price: the attachment is a request to the DJ.
   */
  attachedToId: idSchema('sq').optional(),
  /**
   * The address the payment provider sends its own confirmation of the payment to, where they left
   * one (D189 points 1 and 2) — the ask's own field, on this step too, because a guest ordering a
   * greeting pays real money and the receipt is the only record they get. Left out for none, which
   * is the ordinary case; one that is not an address is refused with the step's own refusal and
   * never stored. **Never sent on to the provider for a greeting the venue gives away**, which the
   * command decides and not this page (D196, D189 point 8a).
   */
  receiptEmail: SongReceiptEmailSchema.optional(),
  /**
   * What the page showed for the greeting, in minor units, 0 where it showed it as free: compared with what it
   * costs now and never charged (D222 point 6). A page that sends none is refused as out of date.
   */
  seenMinor: z.int().nonnegative().optional(),
})

export type SongOrderGreetingRequest = z.output<typeof SongOrderGreetingRequestSchema>

/**
 * The answer of `POST /api/songs/order-greeting`: the greeting taken, with the handle of the card
 * step it opened — or null where the venue gives greetings away and nothing is held (D196, D72).
 */
export const SongOrderGreetingReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    songRequestId: idSchema('sq'),
    payment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).nullable(),
  }),
  GuestSongRefusedSchema,
])

export type SongOrderGreetingReply = z.output<typeof SongOrderGreetingReplySchema>

/** One request of his own, as the page reads it back. */
export const SongGuestRequestSchema = z.strictObject({
  id: idSchema('sq'),
  kind: z.enum(['song', 'greeting']),
  title: z.string().nullable(),
  artist: z.string().nullable(),
  /**
   * Whether the **request** is free, which is what gives it its block in the queue and so its place
   * number (D162). A song asked for free that a later guest paid for is a paid request, and the
   * guest who asked for it still owes nothing (D199): `ownFree` is the one to read about money.
   */
  isFree: z.boolean(),
  /**
   * Whether **this guest's own ask** on it is free: their own row's kind, which no later guest's tap
   * rewrites (D199). Every money line reads this one — the card step, a hold that can have failed,
   * what the ended line says — because a guest who asked for nothing to be taken is told nothing
   * about money.
   */
  ownFree: z.boolean(),
  status: z.string(),
  place: z.int().min(1).nullable(),
  /**
   * On a greeting of their own: the song they asked it to be read with (D203), which is a row of
   * this same list — they asked for that song or joined it. Null on a greeting read on its own and
   * on every song.
   */
  attachedToId: idSchema('sq').nullable(),
  /** A greeting only: how many greetings ordered before it still wait to be read (D203). */
  ahead: z.int().min(0).nullable(),
  moneyState: z.string().nullable(),
  /** The Log says this guest's own payment was held at some point: the proof that a release is a real one (#770). */
  moneyWasHeld: z.boolean(),
  reason: z.string().nullable(),
  amountMinor: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/),
  canWithdraw: z.boolean(),
  withdrawn: z.boolean(),
  /**
   * His own report on this request, and the venue's reply once it is closed (#530, row 1.18). It is
   * read back only on a request they asked for themselves: on one they only added an ask to it is
   * always null, because the report is the asker's (the read's own rule, `readGuestSongs`).
   */
  report: SongGuestReportSchema.nullable(),
  /** He may report this request: his own ask, with no report on it yet. */
  canReport: z.boolean(),
  /** Card payments stopped before their own payment was settled: how its money stands (#1290). */
  stopped: z.enum(PAYMENT_STOPS).optional(),
  /** All of what their own card was charged is refunded (#1388). */
  refundedInFull: z.literal(true).optional(),
})

export type SongGuestRequest = z.output<typeof SongGuestRequestSchema>

/** `GET /api/songs`: what the venue takes, at what price, and his own requests. */
export const SongsStateSchema = z.strictObject({
  venueName: z.string(),
  door: z.enum(['open', 'closed', 'off']),
  /**
   * What one order costs: the song's price, and the greeting's own. **No second greeting price**
   * (D203): a greeting is one order whether a song of theirs is named with it or not, so the phone
   * is told one greeting price and the song it is read with changes nothing about the money.
   */
  price: z
    .strictObject({
      requestMinor: z.int().min(1),
      greetingMinor: z.int().min(1).nullable(),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .nullable(),
  /**
   * Whether this venue takes greetings at all: one switch, one flag (D204). This is a yes or no,
   * not a list of greetings.
   */
  greetings: z.boolean(),
  /**
   * Whether a greeting may be given at no charge where the venue has set no greeting price (D196).
   * Off by default. At a venue with a price it changes nothing: there the price decides.
   */
  freeGreetings: z.boolean(),
  /**
   * The venue has opened the second door (D162, #992): a guest may choose a free request although a
   * price is set. Off by default; where there is no price every request is free and this decides
   * nothing.
   */
  freeRequests: z.boolean(),
  /**
   * The provider's ids of the songs that have a **live paid request** tonight — waiting or with the
   * DJ, not withdrawn, played, released or swept. Read only where the second door is open, and
   * empty otherwise. It is how the screen knows to offer **no choice** for such a song: the guest is
   * offered the paid join as today and told nothing about why, because a line saying somebody had
   * paid would tell a guest about another guest's money (D162). Carrying it at all is allowed
   * because D162's rule is about amounts and this holds only provider ids, and because paid against
   * free is already visible in the published queue (a free request has no place, D165). It is not
   * the queue's own data: it is read live and capped separately. The reasoning is at
   * `GuestSongsRead.livePaid` in core.
   */
  livePaid: z.array(SongProviderRefSchema).max(200),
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
  state: z.enum([
    'preparing',
    'form',
    'held',
    'taken',
    'releasing',
    'released',
    'not_charged',
    'outcome_unknown',
  ]),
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

// ─── Tonight's queue, as the room reads it (#528, feature set 8) ───────────────────────────────
// The room's list is the published file `q/<venue id>.json` (#525, rule 4), which the host reads
// and this turns into what the screen draws. It is the one surface a guest can add an ask to
// somebody else's request from, and the file already carries the only two facts that takes: the
// request's own id and how many distinct guests have asked for it (D166). No amount is in the file
// at all.

/** One request of tonight's queue, as the screen draws it. */
export interface SongQueueItem {
  readonly id: string
  readonly title: string
  readonly artist: string
  /**
   * How many distinct guests have asked for it: what the queue is ordered by (D166), never money.
   */
  readonly supporters: number
  /** Where it stands; null with the DJ now and on a free request (D165). Never a time. */
  readonly place: number | null
  /** The name that guest chose to show, or null (D162, D171). */
  readonly name: string | null
  /**
   * This phone has already asked for it — their own ask, or their own second ask. A guest never
   * counts twice (D166 counts distinct guests), so the screen offers them no second ask of it.
   */
  readonly mine: boolean
}

/** Tonight's queue as one phone reads it: the DJ's set, the queue behind it, and how many wait. */
export interface SongQueueView {
  readonly withDj: readonly SongQueueItem[]
  readonly waiting: readonly SongQueueItem[]
  /** How many wait in all, however many of them `waiting` lists. */
  readonly waitingTotal: number
}

/**
 * The published queue file as the screen draws it, marking the entries this phone already asked
 * for, from their own requests (`SongsState.mine`). Pure: it reads no file and no database.
 */
export function songQueueViewOf(
  file: SongQueueFile,
  mine: readonly { readonly id: string; readonly withdrawn: boolean }[],
): SongQueueView {
  const his = new Set(mine.filter((request) => !request.withdrawn).map((request) => request.id))
  const itemOf = (entry: SongQueueFile['waiting'][number]): SongQueueItem => ({
    id: entry.id,
    title: entry.title,
    artist: entry.artist,
    supporters: entry.supporters,
    place: entry.place,
    name: entry.name,
    mine: his.has(entry.id),
  })
  return {
    withDj: file.with_dj.map(itemOf),
    waiting: file.waiting.map(itemOf),
    waitingTotal: file.waiting_total,
  }
}

// ─── What stage a request is at ───────────────────────────────────────────────────────────────

/**
 * The second line of a request whose payment Restro lost access to (#1290), decided once here so no
 * face reads `moneyState`. Absent on every other request.
 *
 * - `notCharged`: the request goes on, and the card will not be charged for it. It stands in place
 *   of the hold's rule, which would say the money is taken when the song plays.
 * - `bankReleases`: the request is over and its hold did stand. The guest's bank lets it go and
 *   Restro does not, so this is never a `SongRelease`.
 * - `askStaff`: nobody can say whether the payment was taken. It never says that the venue is
 *   checking, because nobody there is told.
 *
 * And of a request whose payment is still open while card payments are stopped:
 *
 * - `paused`: Restro will never charge it; `pausedHeld` the same where a hold was made, which the
 *   bank may still show.
 * - `beingChecked`: nobody can say yet that nothing was charged, so do not pay again.
 */
export type SongMoneyNote =
  | 'notCharged'
  | 'bankReleases'
  | 'askStaff'
  | 'paused'
  | 'pausedHeld'
  | 'beingChecked'

/** Where one of his requests stands, in the screen's terms. */
export type SongStage =
  /** The card step is still to do: nothing is held yet, so he has no place yet. */
  | { readonly kind: 'card' }
  /** Held (or free) and waiting: his place where it is a fact, else none. */
  | { readonly kind: 'waiting'; readonly place: number | null; readonly note?: SongMoneyNote }
  /** In the DJ's awaiting-play set (D164): there is no order inside it, so no place. */
  | { readonly kind: 'with_dj'; readonly note?: SongMoneyNote }
  /**
   * Card payments stopped while the card step was open or the request was ending (#1290): no card
   * form, no place and no word that nothing was taken. The note is all there is to say.
   */
  | { readonly kind: 'checking'; readonly note: SongMoneyNote }
  /**
   * The DJ played it (or read the greeting out). `outcome` is which money line is true for a paid
   * request, and null for a free one: a free request has no money, and `songMoneyOutcome` would
   * answer its null payment as `settling` (#762).
   */
  | {
      readonly kind: 'played'
      readonly outcome: SongMoneyOutcome | null
      readonly note?: SongMoneyNote
    }
  /**
   * It ended without a play: which money line is true (a release, never a refund), and where the
   * release itself stands (#770). The headline is true throughout; only the release sub-line cares.
   * `outcome` is null where card payments stopped and that alone ended it: the note says it all.
   */
  | {
      readonly kind: 'ended'
      readonly outcome: SongMoneyOutcome | null
      readonly release: SongRelease
      readonly note?: SongMoneyNote
    }

/**
 * Where the release of an ended request's hold stands, answered once here so no face works it out
 * from `moneyState` (#770): `none` for a free request, `pending` while the
 * payment is still `held` or `cancelling` (the request ends first and the worker lets the hold go
 * after), `done` only when the payment itself says `released`, and `none` for anything else.
 *
 * `done` is the one narrow answer: the payment says `released` and the Log says it was held. The
 * state alone is not enough, because the worker releases an abandoned card form (`awaiting_guest`,
 * `priced`) through the same step as a real hold, and it then reads `released` too; `moneyWasHeld`
 * is what tells the two apart. That answer depends on one Log line: `songHoldChecked` writes
 * `song_request.money` with `toState: 'held'` in the same transaction that sets the payment to
 * `held`, and any later path that sets `held` must write it too, or every release of that payment
 * reads as nothing (`service-rows.test.ts` pins the line). The rule holds over every state a payment can be in
 * (`PAYMENT_STATES` in the database schema) and any added later. `unconfirmed`, `stranded` and
 * `capture_failed` are written by no song code today; if a later step writes them, they are final
 * states where we do not know what became of the hold, and saying nothing about a release is the
 * only true thing to draw. Do not turn this into a list of the states that mean `none`: a list is
 * what lets a new state fall into `done`.
 */
export type SongRelease = 'none' | 'pending' | 'done'

function releaseOf(request: SongGuestRequest): SongRelease {
  // Their own ask, not the request's kind (D199): a guest who asked for nothing to be taken has no
  // hold of theirs for anything to be released from, whoever else has paid for the song since.
  if (request.ownFree) return 'none'
  // `held` is its own proof that a hold stands. Every other state needs the Log's word that one ever
  // did: an abandoned card form is released by the worker too, and reads `released` afterwards.
  if (request.moneyState === 'held') return 'pending'
  if (!request.moneyWasHeld) return 'none'
  if (request.moneyState === 'cancelling') return 'pending'
  return request.moneyState === 'released' ? 'done' : 'none'
}

/**
 * The second line of a request that is over, where Restro lost access to its payment (#1290).
 *
 * The bank has something to let go only where a hold stood. The Log says so, except for a refused
 * second tap on the same card: that hold is read as held at the provider and handed straight to the
 * release (`songHoldChecked`), so its reason is the only word there is that it stood.
 */
function overNoteOf(request: SongGuestRequest): { readonly note?: SongMoneyNote } {
  if (request.moneyState === 'outcome_unknown') return { note: 'askStaff' }
  const stood = request.moneyWasHeld || request.reason === 'same_card'
  if (request.moneyState === 'not_charged' && stood) return { note: 'bankReleases' }
  return {}
}

/** The request statuses that mean it is over without a play. */
const ENDED = ['withdrawn', 'released', 'swept', 'not_played', 'refused']

/** The payment reasons a stop itself writes; any other is the request's own ending. */
const STOP_REASONS = ['paying_paused', 'access_refused']

/**
 * The stage of a request whose payment is open while card payments are stopped (#1290), or null
 * where the lines it always had are true and say all of it.
 *
 * A request that goes on keeps its place while its money is checked. Once Restro will never charge
 * the card there is no money behind it, so it is over for this guest, and it says so without
 * waiting for the hold's release. A request that ended by itself before that, taken back or not
 * played in time, already reads that nothing was taken, and why.
 */
function stoppedStage(request: SongGuestRequest): SongStage | null {
  const { stopped, status, moneyState } = request
  if (stopped === undefined || request.ownFree) return null
  const over = request.withdrawn || ENDED.includes(status)
  if (stopped === 'checking') {
    if (status === 'played') return { kind: 'played', outcome: null, note: 'beingChecked' }
    if (moneyState !== 'held' || over) return { kind: 'checking', note: 'beingChecked' }
    if (status === 'with_dj') return { kind: 'with_dj', note: 'beingChecked' }
    return { kind: 'waiting', place: request.isFree ? null : request.place, note: 'beingChecked' }
  }
  const note = stopped === 'uncharged_held' ? 'pausedHeld' : 'paused'
  const own = request.reason !== null && !STOP_REASONS.includes(request.reason)
  if (status === 'played') {
    const outcome = songMoneyOutcome({ ...request, moneyState: 'released' })
    return { kind: 'played', outcome, ...(own ? {} : { note }) }
  }
  if (over && own) {
    const outcome = songMoneyOutcome({ ...request, moneyState: 'released' })
    return { kind: 'ended', outcome, release: releaseOf(request) }
  }
  return { kind: 'ended', outcome: null, release: 'none', note }
}

/**
 * Which stage a request is at. Pure; never throws, so an unknown word can never blank the screen.
 *
 * **Two kinds are in play and they are not the same one** (D199). `ownFree` is this guest's own ask,
 * and every money answer below reads it: a guest who asked for a song free owes no card step and
 * can have had no hold fail, whoever else has paid for that song since. `isFree` is the request's,
 * and it decides only the place number, which a paid request has and a free one does not (D162) —
 * so the one thing the first asker sees when somebody pays for their song is a place appearing.
 */
export function songStage(request: SongGuestRequest): SongStage {
  const stopped = stoppedStage(request)
  if (stopped !== null) return stopped
  const { status, moneyState, reason } = request
  const view = {
    status,
    moneyState,
    reason,
    moneyWasHeld: request.moneyWasHeld,
    ownFree: request.ownFree,
    refundedInFull: request.refundedInFull,
  }
  if (moneyState === 'captured' || status === 'played') {
    return {
      kind: 'played',
      outcome: request.ownFree ? null : songMoneyOutcome(view),
      ...overNoteOf(request),
    }
  }
  // Two payments Restro lost access to end the request for this guest though others may keep it
  // alive: one nobody can confirm, and one that never stood behind it or was a refused second tap.
  const lostAndOver =
    moneyState === 'outcome_unknown' ||
    (moneyState === 'not_charged' && (!request.moneyWasHeld || reason === 'same_card'))
  if (request.withdrawn || ENDED.includes(status) || lostAndOver) {
    return {
      kind: 'ended',
      outcome: songMoneyOutcome(view),
      release: releaseOf(request),
      ...overNoteOf(request),
    }
  }
  // A hold being let go: the money line is the release's, not the waiting one.
  if (moneyState === 'released' || moneyState === 'cancelling') {
    return {
      kind: 'ended',
      outcome: songMoneyOutcome({ ...view, moneyState: 'released' }),
      release: releaseOf(request),
    }
  }
  // The hold did stand and the request goes on, so it keeps its place (#1290).
  const neverCharged = moneyState === 'not_charged'
  if (!request.ownFree && moneyState !== 'held' && !neverCharged) return { kind: 'card' }
  const note: { readonly note?: SongMoneyNote } = neverCharged ? { note: 'notCharged' } : {}
  if (status === 'with_dj') return { kind: 'with_dj', ...note }
  return { kind: 'waiting', place: request.isFree ? null : request.place, ...note }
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

/** A price that changed before a send of the song screen, and which send it was (D222 point 6). */
export interface SongPriceChange extends AmountChange {
  readonly send: 'ask' | 'greeting' | 'support'
  /** The request a join was for; null for the other two. */
  readonly songRequestId: string | null
}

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
  /**
   * The answer is narrower than usual, and which line says so (#963). `tonight`: it holds until
   * the night is over — the platform's daily ration or this venue's share of it is spent, or the
   * service is away. `forNow`: it lifts on its own well before the night is over, because too many
   * searches have come from this network; how long is not promised, because a busy room can trip
   * that limit again as soon as it lifts. `false`: the search was not narrowed. Never a count of
   * anything (D165).
   */
  readonly narrowed: false | 'tonight' | 'forNow'
  readonly searchWider: () => void
  readonly picked: SongChoice | null
  readonly pick: (song: SongChoice | null) => void
  readonly name: string
  readonly setName: (name: string) => void
  /**
   * The address he typed for the payment provider's own confirmation of the payment, as the name
   * field holds his name (D189 points 1 and 2). Empty for none, which is the ordinary case: nothing
   * about the request waits on it, and Restro sends no payment email of its own.
   */
  readonly email: string
  readonly setEmail: (email: string) => void
  /** The words of the greeting being ordered (D203): one field, one order. */
  readonly greetingWords: string
  readonly setGreetingWords: (words: string) => void
  /**
   * Orders the greeting (D203), with at most one of the guest's own songs tonight to be read with:
   * `attachedToId`, `null` for one read on its own. The song is a request to the DJ and changes
   * nothing about the price. **Left out altogether** (`undefined`) the host puts on the order the
   * request the with-DJ tap recorded (D200), if there is one; a face that shows the dropdown always
   * says which, so a guest who chose "no song" is never given one.
   *
   * It opens the greeting's own card step, and nothing at all where the venue gives greetings away
   * (D196). The greeting shows only once the host reads it back as theirs (D72).
   *
   * `seenMinor`, here and in the two sends below, is the amount the pressed button showed, 0 for
   * free: the server compares it with its own and never charges it (D222 point 6).
   */
  readonly orderGreeting: (attachedToId: string | null | undefined, seenMinor: number) => void
  /** Sends the request; the screen shows it only once the host reads it back as theirs. */
  readonly ask: (options: { readonly free?: boolean; readonly seenMinor: number }) => void
  /**
   * The price of the last send is not the one its button showed (D222 point 6): nothing was sent,
   * and the screen asks with both amounts, where that button was. Sending the same thing again with
   * the new amount confirms it. Null while there is nothing to confirm.
   */
  readonly priceChange: SongPriceChange | null
  /** Closes that question without sending; everything typed stays. */
  readonly stepBack: () => void
  /** A send of this step is in flight: the ask, or the greeting order. */
  readonly asking: boolean
  /** Why the last ask or withdrawal was refused, or null. */
  readonly refusal: GuestSongRefusal | null
  /**
   * The id of the request the last ask joined, or null. The face reads that request's stage to decide
   * whether the note still explains anything (#784); it is held in state, not kept across a reload.
   */
  readonly joined: string | null
  /**
   * The provider's ref of the song the last tap found already in the DJ's set (D200), or null.
   * Nothing was taken for it, and what the screen offers on it instead is a greeting. It is the
   * command's answer and not a local success (D72): the page cannot know it before the tap, a
   * published queue row carrying no song id, and the chosen song stays on the screen while it
   * stands so the offer can be made on that song.
   */
  readonly withDj: string | null
  /**
   * The id of the request that tap recorded (D200), or null: the song the offer's greeting asks to
   * be read with, so the offer can open the greeting with that song already chosen (D203). Like
   * `withDj` it is the command's answer and not a local success (D72).
   */
  readonly withDjRequest: string | null
  readonly withdraw: (songRequestId: string) => void
  /** The id of the request being withdrawn, or null. */
  readonly withdrawing: string | null
  /**
   * Tonight's queue as the whole room reads it (#525's published file), or null while the host has
   * not read it — a venue that has never taken a request has no file, which is not an error.
   */
  readonly queue: SongQueueView | null
  /** Adds an ask to a request somebody else asked for, at the venue's current price (row 1.5, D166, D197). */
  readonly support: (songRequestId: string, seenMinor: number) => void
  /** The id of the request being added to, or null. */
  readonly supporting: string | null
  /**
   * Reports a problem with one of his own requests: one reason from the fixed list, one tap, no free
   * text (#530, row 1.18). The row shows the report only once the host reads it back (D72), and the
   * same tap again is the same report (one action id per request, as `support` keeps one).
   */
  readonly report: (songRequestId: string, reason: SongReportReason) => void
  /** The id of the request whose report is being sent, or null. */
  readonly reporting: string | null
  /**
   * Why the last report was not taken, and which request it was about: the sentence belongs on that
   * request's own row (`songReportRefusalText`), not on the screen's one refusal line, because
   * every code of this list says something about one request.
   */
  readonly reportRefusal: {
    readonly requestId: string
    readonly code: SongReportRefusal
  } | null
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
  /**
   * The venue's public code and its own privacy notice, for the legal links at the foot (#1136).
   * Absent (an admin's preview, a test): Restro's two links only, naming no venue.
   */
  readonly legal?: VenueLegal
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

/**
 * What one order costs, in integer minor units (rule 8): a song's price, or a greeting's. **One
 * order, one amount** (D203) — a song's form never adds a greeting's price to its own, a greeting
 * being its own order with its own card step.
 */
export function songTotalMinor(
  price: { readonly requestMinor: number; readonly greetingMinor: number | null },
  of: 'song' | 'greeting',
): number {
  return of === 'song' ? price.requestMinor : (price.greetingMinor ?? 0)
}
