// Settings › Paying, a server component (U4, #116): it reads the venue's payment account, what is
// still missing and the owner's paying choices, and hands the panel plain data. Nothing here
// writes; the writes are the server actions in server/settings/paying-actions.ts, which the
// service write path checks again.
import type { Venue } from '@restro/db'

import { accountToShow } from '@/server/composer/access'
import { loadPayingView } from '@/server/settings/paying-view'
import { SectionFailed } from '@/service/section-notices'
import { PayingPanel } from './paying-panel'

export async function PayingSection({
  tenantId,
  venue,
  canConnect,
  canMinimum,
  canLegal,
  canPayFirst,
  email,
  connection,
}: {
  tenantId: string
  venue: Venue
  canConnect: boolean
  canMinimum: boolean
  canLegal: boolean
  canPayFirst: boolean
  email: string
  /** `?connection=`: the provider's form sent the owner back (`return`), or its link ran out. */
  connection: 'return' | 'refresh' | undefined
}) {
  const can = await accountToShow(venue.id)
  const view = await loadPayingView({
    tenantId,
    can,
    venue,
    canConnect,
    canMinimum,
    canLegal,
    canPayFirst,
    email,
  }).catch(() => null)
  // No provider to name (none set for this deployment): there is nothing to connect to.
  if (view === null || view.provider === '') return <SectionFailed what="settings" />
  return <PayingPanel view={view} connection={connection} />
}
