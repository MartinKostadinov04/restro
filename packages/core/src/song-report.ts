// A guest's report on his own song request (#530; row 1.18 of the song-requests decision log).
// Pure: the fixed reasons, the states a report passes through and the one limit on a reply, shared
// by the command that files and answers a report and by the shell's wire shapes. No words: what a
// guest reads for each reason is Menu design's (D105), not a constant of this file.

/**
 * What went wrong, as a fixed list the guest taps from (row 1.18: no free typing). The codes are
 * Menu design's own; the words for them live with the face, never here.
 */
export const SONG_REPORT_REASONS = ['song', 'greeting', 'money', 'other'] as const

/** One reason a guest may report. */
export type SongReportReason = (typeof SONG_REPORT_REASONS)[number]

/** Where a report stands: filed, being looked at, or closed with a written reply. */
export const SONG_REPORT_STATES = ['open', 'reviewing', 'closed'] as const

/** One state of a report. */
export type SongReportState = (typeof SONG_REPORT_STATES)[number]

/** The longest reply staff write when they close a report, in characters. */
export const SONG_REPORT_REPLY_MAX = 500
