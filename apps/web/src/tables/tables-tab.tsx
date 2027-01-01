// The Table manager, a server component (U4): it reads the venue's tables and draws their QR codes
// in one go and hands the panel plain data. Nothing here writes; the writes are the server actions
// in server/tables/actions.ts. What the person holds at the venue decides what is drawn, each
// control by its own permission (D212), however old their sign-in, and every action asks again. It
// reveals no codes (#70): the panel asks the worker for them once the page is up, so the refresh
// after each action waits on no worker and writes no Log entry. Payment tables (the bars still
// without one) are added to the view where a connector can take payments.
import type { Venue } from '@restro/db'
import { notFound } from 'next/navigation'

import { standingToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { defaultQrBaseUrl } from '@/server/env'
import { heldAt } from '@/server/held-keys'
import { loadTablesView } from '@/server/tables/service'
import { TABLES_KEYS } from '@/server/tables/view'

import { TablesPanel } from './tables-panel'

export async function TablesTab({
  tenantId,
  venue,
  email,
}: {
  tenantId: string
  venue: Venue
  /** The signed-in person's email, for the password again. */
  email: string
}) {
  const standing = await standingToShow()
  const see = standing.access.check('tables.see', { venueId: venue.id })
  if (see === null) notFound()
  const held = heldAt(standing, venue.id, TABLES_KEYS)
  const view = await loadTablesView(
    { pool: getPool(), tenantId, see, venue, held, email },
    defaultQrBaseUrl(),
  )
  return <TablesPanel view={view} />
}
