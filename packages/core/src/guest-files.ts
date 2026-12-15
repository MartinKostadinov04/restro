// The shapes of the small public files that lead a guest to a menu (brief S3-03, D84, D95; doc
// "Files on the CDN"). They live in core, which runs in the browser too, because the guest page
// reads them with these schemas; the publish store (packages/assets) and the worker write them
// with the same.
//
//   o/<organisation slug>.json  the organisation's venues by address name (current and old names,
//                               each venue's internal code and live menu), or, under an old
//                               organisation name, {redirect_to}: where `/m/<organisation>/<venue>`
//                               starts (D84)
//   v/<venue public code>.json  {venue_id, menu_id, slug, organization}  what the old address
//                               `/m/<slug>-<code>` shows, and where it redirects to (D68 → D84)
//   t/<code's SHA-256>.json     {venue_public_id, venue_slug, organization_slug, table_label, menu_id}
//                               what a table's QR code means and which menu it opens (D95)
//   m/<menu>/<venue>/current.json  {snapshot_id, version, hash}  which snapshot is current
//   b/<venue id>.json           what the venue's booking page shows (#577): its name, whether it
//                               takes online bookings, its clock, weekly hours and closed dates;
//                               written for every published venue, whatever its modules, so it
//                               also carries the venue's own privacy notice address (#1136)
//   q/<venue id>.json           the venue's song queue as the room reads it (#525): tonight's
//                               requests with the DJ and waiting, with their places
//
// All are public by design and hold nothing internal (rule 3). The code is the venue's random
// public code (`public-id.ts`), an internal key of the CDN since D84; the slugs are the current
// readable names, which the guest page uses to correct the address bar. Files of the older shape,
// `v/<slug>.json` and token files without `venue_public_id`, were test data only: they are not
// migrated and no reader accepts them (a path or shape that does not fit is simply "unknown").
// The CDN keeps these small files for 30 seconds: a renamed organisation or venue reaches guests
// who typed the old address within that time, through the redirect entries.

import { z } from 'zod'

import { idSchema } from './ids'
import { isHttpsLink, LEGAL_PRIVACY_URL_MAX } from './legal-details'
import { WEEKDAYS, type Weekday } from './ordering-settings'
import { PUBLIC_ID_PATTERN } from './public-id'
import { PLAN_GRID, SPOT_SHAPES, SPOT_SYMBOLS } from './spot-shapes'
import { VENUE_WEBSITES_MAX, WebsiteOriginSchema } from './website-origin'

/** Venue slugs: lower-case kebab-case, 1 to 63 characters (`demo-club`). */
export const VENUE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** The longest venue slug. */
export const MAX_VENUE_SLUG_LENGTH = 63

/**
 * Organisation slugs (D84): the first part of `/m/<organisation>/<venue>`, Better Auth's
 * `auth_organization.slug`, unique platform-wide; the same shape as a venue slug.
 */
export const ORGANIZATION_SLUG_PATTERN = VENUE_SLUG_PATTERN
/** The longest organisation slug. */
export const MAX_ORGANIZATION_SLUG_LENGTH = MAX_VENUE_SLUG_LENGTH

/** True for a string that can be an organisation slug. */
export function isOrganizationSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_ORGANIZATION_SLUG_LENGTH &&
    ORGANIZATION_SLUG_PATTERN.test(value)
  )
}

/** True for a string that can be a venue slug. */
export function isVenueSlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_VENUE_SLUG_LENGTH &&
    VENUE_SLUG_PATTERN.test(value)
  )
}

/** A venue slug as a schema (`demo-club`): lower-case kebab-case, 1 to 63 characters. */
export const VenueSlugSchema = z
  .string()
  .min(1)
  .max(MAX_VENUE_SLUG_LENGTH)
  .regex(VENUE_SLUG_PATTERN, 'a venue slug (lower-case kebab-case)')

/** A venue's public code as a schema: 12 characters of `a-z0-9`. */
export const PublicIdSchema = z
  .string()
  .regex(PUBLIC_ID_PATTERN, 'a venue public code (12 characters of a-z and 0-9)')

/** A table token: opaque and URL-safe, 8 to 128 characters (S3-07 decides how tokens are made). */
export const TABLE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

/**
 * A table code's SHA-256, lower-case hex (`hashTableCode`): what its published file is named by
 * (`t/<hash>.json`) and the database looks it up by (D122 §9). The code itself is never a file name.
 */
export const TABLE_CODE_HASH_PATTERN = /^[0-9a-f]{64}$/

/** An organisation slug as a schema (`demo-club`): lower-case kebab-case, 1 to 63 characters. */
export const OrganizationSlugSchema = z
  .string()
  .min(1)
  .max(MAX_ORGANIZATION_SLUG_LENGTH)
  .regex(ORGANIZATION_SLUG_PATTERN, 'an organisation slug (lower-case kebab-case)')

/**
 * `v/<public code>.json`: the venue and the menu a code shows, and the venue's current slug (the
 * guest page corrects a stale or missing slug in the address bar from it). Since D84 the file
 * also names the organisation, so the old address `/m/<slug>-<code>` leads to the new one,
 * `/m/<organisation>/<slug>`; a file from before carries no organisation and is shown in place.
 */
export const VenueIndexSchema = z.strictObject({
  venue_id: idSchema('vn'),
  menu_id: idSchema('nd'),
  slug: VenueSlugSchema,
  organization: OrganizationSlugSchema.optional(),
})
/** The content of `v/<public code>.json`. */
export type VenueIndex = z.output<typeof VenueIndexSchema>

/** One venue in an organisation's index: what `/m/<organisation>/<venue>` needs to start. */
export const OrganizationVenueEntrySchema = z.strictObject({
  venue_id: idSchema('vn'),
  /** The venue's live menu (D88); the menu whose files the page reads unless a table says otherwise. */
  menu_id: idSchema('nd'),
  /** The venue's public code: the key of its `v/` file, and what a table's file is matched against. */
  public_id: PublicIdSchema,
  /**
   * Present (true) only where the venue has song requests on: its module is switched on and the
   * venue takes requests (#524). The menu's entry to the song page is drawn from it, so the menu
   * never reads the database (rule 4). Left out where it is off, so an index without song
   * requests is the bytes it always was.
   */
  song_requests: z.literal(true).optional(),
})
/** One venue in an organisation's index. */
export type OrganizationVenueEntry = z.output<typeof OrganizationVenueEntrySchema>

/**
 * `o/<organisation slug>.json` under the organisation's CURRENT slug: its venues that are live
 * (published and not unpublished or deleted, D86) by address name, and the old names of its venues
 * with the current name each leads to. Nothing internal beyond the ids every other file carries.
 */
export const OrganizationIndexSchema = z.strictObject({
  organization_id: idSchema('tn'),
  /** The organisation's current slug: the file's own name, so a reader can tell a stale copy. */
  slug: OrganizationSlugSchema,
  venues: z.record(VenueSlugSchema, OrganizationVenueEntrySchema),
  /** An earlier venue name → the current one (empty when nothing was renamed). */
  old_names: z.record(VenueSlugSchema, VenueSlugSchema),
})
/** The content of `o/<organisation slug>.json` for a current organisation slug. */
export type OrganizationIndex = z.output<typeof OrganizationIndexSchema>

/** `o/<old organisation slug>.json`: the organisation was renamed; its index is under `redirect_to`. */
export const OrganizationRedirectSchema = z.strictObject({
  redirect_to: OrganizationSlugSchema,
})
/** The content of `o/<slug>.json` under an old organisation slug. */
export type OrganizationRedirect = z.output<typeof OrganizationRedirectSchema>

/** Whatever `o/<slug>.json` holds: the index, or a redirect to it. */
export const OrganizationFileSchema = z.union([OrganizationIndexSchema, OrganizationRedirectSchema])
/** The content of `o/<slug>.json`. */
export type OrganizationFile = z.output<typeof OrganizationFileSchema>

/** `t/<code hash>.json`: the venue a table code belongs to, how its table is called, and which menu it shows. */
export const TableTokenFileSchema = z.strictObject({
  /** The venue's public code: what `/t/<token>` and the guest page match the table against. */
  venue_public_id: PublicIdSchema,
  /** The venue's slug when the file was written; only decoration in the address it leads to. */
  venue_slug: VenueSlugSchema,
  /**
   * The organisation's slug when the file was written (D84): `/t/<token>` leads to
   * `/m/<organisation>/<venue>` with it. Absent in files from before: the old address then.
   */
  organization_slug: OrganizationSlugSchema.optional(),
  /** Shown in the guest page's banner: "12", "VIP 3". */
  table_label: z.string().trim().min(1).max(40),
  /**
   * The menu this table shows (D95: the table's own, else its area's, else the venue's live menu;
   * resolved by the publisher). Absent in files from before the routing: the live menu then.
   */
  menu_id: idSchema('nd').optional(),
})
/** The content of `t/<code hash>.json`. */
export type TableTokenFile = z.output<typeof TableTokenFileSchema>

/** `m/<menu>/<venue>/current.json`: which snapshot is current. */
export const CurrentPointerSchema = z.strictObject({
  snapshot_id: idSchema('sn'),
  version: z.int().min(1),
  hash: z.string().min(1).max(128),
})
/** The content of `current.json`. */
export type CurrentPointer = z.output<typeof CurrentPointerSchema>

/** A wall-clock time as the booking file publishes it, `HH:MM`. */
const BookingTimeSchema = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)

/** One weekday's opening and closing on the booking page. */
const BookingDayHoursSchema = z.strictObject({
  opens: BookingTimeSchema,
  closes: BookingTimeSchema,
})

/** The most closed dates a booking file lists (the venue's own list is capped at 500). */
export const BOOKING_FILE_CLOSED_DATES_MAX = 500

/**
 * What a guest may do on the booking page (#580; D136): ask for a night, choose an Area, or pick his
 * own spot. The venue's stored choice (`GUEST_MAY_VALUES`, core/service) is these same values.
 */
export const BOOKING_GUEST_MAY = ['night', 'area', 'spot'] as const

/** The most plans, and spots on one plan, a booking file carries (#580). */
export const BOOKING_FILE_PLANS_MAX = 20
export const BOOKING_FILE_SPOTS_MAX = 400
/** The most Areas a booking file offers. */
export const BOOKING_FILE_AREAS_MAX = 100
/** The most spots one guest picks for one request (#580). */
export const BOOKING_SPOTS_PICKED_MAX = 10

/** A spot's place on its plan, in the plan's own grid (the shape folder's numbers, `spot-shapes`). */
const GridNumber = z.int().min(0).max(PLAN_GRID)

/**
 * One spot as the booking page draws it (#580): its prefixed id, its name, its kind's symbol (a
 * name our own components draw), its seats, the offered Area its Table belongs to, and its
 * drawing. Never its Table, its kind's own label, or anything internal (rule 3).
 */
const BookingSpotSchema = z.strictObject({
  id: idSchema('sp'),
  name: z.string().min(1).max(120),
  symbol: z.enum(SPOT_SYMBOLS),
  seats: z.int().min(1).max(100).nullable(),
  area: idSchema('ar').nullable(),
  shape: z.enum(SPOT_SHAPES),
  x: GridNumber,
  y: GridNumber,
  width: GridNumber,
  height: GridNumber,
  rotation: z.int().min(0).max(359),
})

/** One floor plan as the booking page draws it: its name and its spots. */
const BookingPlanSchema = z.strictObject({
  id: idSchema('fp'),
  name: z.string().min(1).max(120),
  spots: z.array(BookingSpotSchema).max(BOOKING_FILE_SPOTS_MAX),
})

/** An Area a guest may ask for: a visible one that holds at least one spot. */
const BookingAreaSchema = z.strictObject({
  id: idSchema('ar'),
  name: z.string().min(1).max(120),
})

/**
 * `b/<venue id>.json`: what the venue's booking page shows (#577; spec #322 Implementation
 * Decisions 1, rule 4). The page draws everything from the published files: this one, and the
 * venue's menu files for its Style and languages. Public by design: the venue's own name, whether it
 * takes online bookings, its clock, the opening and closing of each weekday (never last orders or
 * anything else of the ordering settings) and its one-off closed dates from today on; and, where
 * the venue offers them (#580), its Areas and its floor plans with their spots. No POS id, no
 * tenant id, no table id, no person (rule 3; the publisher runs the forbidden-values walk on it).
 */
export const BookingFileSchema = z.strictObject({
  venue_id: idSchema('vn'),
  /** The venue's name, as the booking page heads it. */
  name: z.string().trim().min(1).max(120),
  /** False: the page says the club takes no online bookings, and links nowhere. */
  on: z.boolean(),
  time_zone: z.string().min(1).max(64),
  /** When the venue's service day ends, `HH:MM`. */
  day_ends_at: BookingTimeSchema,
  hours: z.strictObject(
    Object.fromEntries(WEEKDAYS.map((day) => [day, BookingDayHoursSchema.nullable()])) as {
      [D in Weekday]: z.ZodNullable<typeof BookingDayHoursSchema>
    },
  ),
  /** One-off closed service days from today on, oldest first. */
  closed_dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(BOOKING_FILE_CLOSED_DATES_MAX),
  /**
   * What a guest may do beyond the night (#580): ask for the night only, choose an Area, or pick
   * his own spot. A file published before #580 has none, and reads as the night only.
   */
  guest_may: z.enum(BOOKING_GUEST_MAY).default('night'),
  /** The Areas a guest may ask for, in the venue's order; empty unless Areas are offered. */
  areas: z.array(BookingAreaSchema).max(BOOKING_FILE_AREAS_MAX).default([]),
  /** The floor plans a guest picks his spot on, the current one first; empty unless offered. */
  plans: z.array(BookingPlanSchema).max(BOOKING_FILE_PLANS_MAX).default([]),
  /**
   * The prepayment a booking asks for (#582; D136): its amount in minor units of the venue's
   * currency, and the club's own prepayment and refund wording per language, which the page shows
   * before the guest pays. Null where none is asked: the switch is off, the platform's gate is
   * closed (`prepaymentsAllowed`), or the venue's account cannot take a payment now. A file
   * published before #582 has none.
   */
  prepayment: z
    .strictObject({
      amount_minor: z.int().min(1).max(1_000_000),
      currency: z.string().regex(/^[A-Z]{3}$/),
      wording: z.record(z.string().regex(/^[a-z]{2}$/), z.string().max(2000)),
      refund_wording: z.record(z.string().regex(/^[a-z]{2}$/), z.string().max(2000)),
      /**
       * The venue can send the prepayment's receipt by email (#585): the page offers "Email me
       * the receipt". A file published before #585 has none, and offers no tick.
       */
      receipt_email: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  /**
   * The club's own websites (#609): up to three `https://` origins that may show the booking page
   * in a frame, besides its own origin and the sites configuration names (#581). The booking
   * page's `frame-ancestors` reads them from here, never from the database (rule 4). Public by
   * nature: the header names them to anyone who asks. Left out where the venue names none, so a
   * file without websites is the bytes it always was.
   */
  websites: z.array(WebsiteOriginSchema).min(1).max(VENUE_WEBSITES_MAX).optional(),
  /**
   * The venue's own privacy notice (#1136): the `https://` address of its legal details, public by
   * nature (every guest screen that names it links to it). The song and booking pages link it
   * beside Restro's own notice, and Restro's notice page `/legal/privacy?venue=<public code>` links
   * it on its top line: all of them read it from here, never from the database (rule 4). Every
   * published venue has this file, whatever its modules, so a venue with neither bookings nor song
   * requests carries its notice here too. Left out where the venue gave no legal details, so a file
   * without it is the bytes it always was.
   */
  privacy_url: z
    .string()
    .max(LEGAL_PRIVACY_URL_MAX)
    .refine((value) => isHttpsLink(value), 'expected a full https:// link')
    .optional(),
})
/** The content of `b/<venue id>.json`. */
export type BookingFile = z.output<typeof BookingFileSchema>
/** What a guest may do on a venue's booking page beyond the night (#580). */
export type BookingGuestMay = BookingFile['guest_may']

/** The most waiting requests `q/<venue id>.json` lists; the count beside it says how many there are. */
export const SONG_QUEUE_FILE_WAITING_MAX = 100
/** The most requests with the DJ the file lists (the venue's set is far smaller, D164). */
export const SONG_QUEUE_FILE_WITH_DJ_MAX = 20

/**
 * One song request as the room reads it (#525; rules 3 and 4, D165, D166): what song it is, where
 * it stands, how many guests have asked for it, and the name its guest chose to show.
 *
 * **Public fields only.** There is no amount, no currency, no payment state, no session hash, no
 * greeting text (nothing a guest typed reaches the room before the DJ has seen it, D167), no POS id
 * and no internal field. `name` is null unless the venue shows names (D171) *and* that guest chose
 * to give one (D162): a name nobody opted into is never published.
 *
 * `place` is a fact and the only number here that orders anything (D165): null while the request is
 * with the DJ (that set has no order inside it, D164) and null on a free request (it queues behind
 * every paid one, so a number would promise what cannot move, D162). **Nothing in this file implies
 * a clock** (decision log row 1.11): no estimate, no "asked at", no countdown.
 */
export const SongQueueEntrySchema = z.strictObject({
  id: idSchema('sq'),
  title: z.string().min(1).max(300),
  artist: z.string().min(1).max(300),
  /**
   * How many distinct guests have asked for it: what the queue is ordered by (D166), never money.
   */
  supporters: z.int().min(1).max(10_000),
  /** Where it stands among the waiting; null with the DJ now and on a free request (D165). */
  place: z.int().min(1).max(SONG_QUEUE_FILE_WAITING_MAX).nullable(),
  /** The name that guest chose to show, or null: never a name he did not give (D162, D171). */
  name: z.string().min(1).max(40).nullable(),
})

/** One request of the public queue. */
export type SongQueueEntry = z.output<typeof SongQueueEntrySchema>

/**
 * `q/<venue id>.json`: the venue's song queue as every phone in the room reads it (#525, spec #520
 * feature set 5). Five hundred phones read this file, never the database (rule 4), exactly as they
 * read the menu's own published files; a guest's own requests and his own money stay on D121's
 * endpoint, which only his phone may read.
 *
 * It holds the night it is of, the requests with the DJ (in a neutral order, because that set has
 * none of its own, D164) and the requests waiting with their places. Nothing else: no amount, no
 * name a guest did not give, no greeting text, no POS id, no internal field (rule 3; the publisher
 * walks the file for forbidden values before it is written).
 */
export const SongQueueFileSchema = z.strictObject({
  venue_id: idSchema('vn'),
  /** The service day this queue is of (D45): a date, which is a fact and not a clock. */
  service_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** The requests with the DJ now, in a neutral order: the set has no order inside it (D164). */
  with_dj: z.array(SongQueueEntrySchema).max(SONG_QUEUE_FILE_WITH_DJ_MAX),
  /** The requests behind the set, in queue order (D166), at most `SONG_QUEUE_FILE_WAITING_MAX`. */
  waiting: z.array(SongQueueEntrySchema).max(SONG_QUEUE_FILE_WAITING_MAX),
  /** How many wait in all, however many of them `waiting` lists. */
  waiting_total: z.int().min(0),
})

/** The content of `q/<venue id>.json`. */
export type SongQueueFile = z.output<typeof SongQueueFileSchema>
