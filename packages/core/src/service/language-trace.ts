// Who changed the venue's menu languages (D218): the list is a venue setting, which stores no
// actor, so each change leaves a line in the venue's Log, whoever made it. The web hands this to
// core/apply's writer, which calls it inside its own transaction, as `restroTrace` is.

import type { LanguageTrace } from '../apply/languages'
import { newId } from '../ids'
import { serviceDate } from '../service-day'
import { provenanceOf } from './context'
import { appendLogEntry } from './log'

/** The record of one person's change of the languages. */
export function languageTrace(by: {
  readonly userId: string
  readonly sessionId: string
  /** The person is one of Restro's team (D211). */
  readonly team: boolean
  /** The moment of the change (tests); now by default. */
  readonly now?: Date
}): LanguageTrace {
  const { userId, sessionId, team } = by
  return async (tx, { venue, change }) => {
    const { kind, ...details } = change
    await appendLogEntry(
      tx,
      {
        tenantId: venue.tenantId,
        venueId: venue.id,
        serviceDate: serviceDate(by.now ?? new Date(), venue.timezone, venue.serviceDayEndsAt),
        provenance: provenanceOf({
          origin: 'staff',
          actor: { kind: team ? 'operator' : 'user', userId, sessionId },
          jobId: newId('jb'),
        }),
        via: null,
      },
      { kind: 'settings.changed', reason: 'languages', details: { change: kind, ...details } },
    )
  }
}
