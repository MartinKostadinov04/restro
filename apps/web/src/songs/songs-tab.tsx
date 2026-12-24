// The DJ's screen, a server component (U4): it reads the night through the service read side as the
// signed-in account (a booth's shared device sees what its role holds) and hands the screen plain
// data. Nothing here writes; the writes are server actions that `applyService` checks again.
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { loadDjView } from '@/server/songs/load'
import { signedInActor } from '@/server/staff/acting'
import { factsOfSignIn } from '@/server/staff/facts'
import { DjScreen } from './dj-screen'

export async function SongsTab({
  tenantId,
  venue,
  userId,
  sessionId,
}: {
  tenantId: string
  venue: Venue
  userId: string
  sessionId: string
}) {
  const t = await getTranslations('songs')
  const signIn = { tenantId, userId, sessionId }
  const read = await loadDjView({
    tenantId,
    venueId: venue.id,
    actor: await signedInActor(signIn),
    facts: await factsOfSignIn(signIn),
  })
  if (!read.ok) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{t('title')}</EmptyTitle>
          <EmptyDescription>{t('noAccess')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  return <DjScreen venueId={venue.id} initial={read.view} />
}
