// The wire shapes of a guest's report on his own song request (#530; row 1.18): what the page
// sends when he taps a reason, and what the server answers. Schemas and types only, with no words:
// the reason list, the button and every sentence the guest reads are Menu design's (D105) and
// arrive with the face, in `strings.ts`.
//
// **Nothing here can promise a time** (row 1.18): the answer has no deadline, no estimate and no
// "respond by", so no string has anything to state one from.
//
// Its refusals are its own list. They are not `GUEST_SONG_REFUSALS`, which the screen's words are
// keyed to: a code added there would need a sentence in both languages before it could be built.
// `songReportRefusalText` is the one place that turns a code of this list into a sentence a guest
// reads, and it writes none of its own: it picks from `strings.ts`, where Menu design's words are.

import {
  idSchema,
  type Locale,
  SONG_REPORT_REASONS,
  SONG_REPORT_REPLY_MAX,
  SONG_REPORT_STATES,
  type SongReportReason,
  type SongReportState,
} from '@restro/core'
import { z } from 'zod'
import { stringsFor } from './strings'

export {
  SONG_REPORT_REASONS,
  SONG_REPORT_REPLY_MAX,
  SONG_REPORT_STATES,
  type SongReportReason,
  type SongReportState,
}

/** The reasons as a schema: exactly the four codes, nothing else. */
export const SongReportReasonSchema = z.enum(SONG_REPORT_REASONS)

/** Why a report was not taken. */
export const SONG_REPORT_REFUSALS = [
  /** He already reported this request: while it is open, and after it is closed. */
  'report_open',
  /** The reason cannot be a fact about this request (the screen's list never offers it). */
  'reason_not_applicable',
  /** No such request of his. */
  'request_missing',
  'rate_limited',
  'invalid_request',
  'unavailable',
] as const

export type SongReportRefusal = (typeof SONG_REPORT_REFUSALS)[number]

/** A command's refusal code as this endpoint names it; anything else is `unavailable`. */
export function songReportRefusalOf(code: string): SongReportRefusal {
  return (SONG_REPORT_REFUSALS as readonly string[]).includes(code)
    ? (code as SongReportRefusal)
    : 'unavailable'
}

/**
 * `POST /api/songs/report`: one reason against his own request. One tap, one action id: the same
 * tap again is the same report. No free text, and no table (D170).
 */
export const SongReportRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  actionId: z.uuid(),
  songRequestId: idSchema('sq'),
  reason: SongReportReasonSchema,
})

export type SongReportRequest = z.output<typeof SongReportRequestSchema>

/** The answer of `POST /api/songs/report`: filed, or why not (D72: no local success). */
export const SongReportReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    songRequestId: idSchema('sq'),
    /** Where the report stands: filed. Nothing says when anyone will answer. */
    state: z.literal('open'),
  }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(SONG_REPORT_REFUSALS) }),
])

export type SongReportReply = z.output<typeof SongReportReplySchema>

/**
 * His own report on one of his requests, as `GET /api/songs` reads it back on that request's row
 * (#530). The reply is the staff's written answer, kept only once the report is closed; nothing
 * here says when anyone will answer, because the report has no such field at all.
 */
export const SongGuestReportSchema = z.strictObject({
  state: z.enum(SONG_REPORT_STATES),
  reason: SongReportReasonSchema,
  reply: z.string().max(SONG_REPORT_REPLY_MAX).nullable(),
})

export type SongGuestReport = z.output<typeof SongGuestReportSchema>

/**
 * The sentence a guest reads when his report was not taken, in his own language. The one place that
 * decides, so no face maps a code to words of its own:
 *
 * - `report_open` is about **this request** — he has already reported it and the reply will show on
 *   its row — so it has its own sentence in the report's words;
 * - `rate_limited` and `unavailable` are the song screen's own two lines for those codes, which say
 *   the same thing here as everywhere else on the screen;
 * - `request_missing`, `reason_not_applicable` and `invalid_request` take the guest surface's
 *   general refusal (`services.refusedOther`). The song screen's own lines for the nearest codes
 *   would each say something untrue of a report: "That request is already over" contradicts the row
 *   he is reporting (a request that ended is exactly what he reports), a reason that cannot apply
 *   is not a connection problem, and a report types nothing to check. The screen never offers an
 *   impossible reason, so `reason_not_applicable` cannot come from it at all.
 */
export function songReportRefusalText(code: SongReportRefusal, locale: Locale): string {
  const words = stringsFor(locale)
  if (code === 'report_open') return words.songs.report.alreadyReported
  if (code === 'rate_limited' || code === 'unavailable') return words.songs.refusal[code]
  return words.services.refusedOther
}
