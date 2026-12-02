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

import { idSchema, SONG_REPORT_REASONS, type SongReportReason } from '@restro/core'
import { z } from 'zod'

export { SONG_REPORT_REASONS, type SongReportReason }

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
