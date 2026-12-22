// How a signed-in person's changes are recorded (D211, #1226). An account of Restro's team is
// written down as such at the moment of the change, `operator:<id>`: the grant can end or start
// again later, so nothing can work it out afterwards. Everyone else stays `user:<id>`.
//   - `actor` goes to the writes that store who made them (the menu, its design, a publish).
//   - `trace` goes to the writes that store nobody (menus, tables, areas, venues, the
//     organisation, its systems): a line in the Log, for the team only. The venue's own people
//     leave no line there, as before.
// This decides how a change is written down and nothing about who may make it: every action keeps
// its own check of the role. A shared device is never the team's own sign-in, whoever's account it
// was paired with, so what is done there stays the account's.
import { newId, type PersonActor } from '@restro/core'
import type { ChangeTrace } from '@restro/core/apply'
import { restroTrace } from '@restro/core/service'

import { isOperator } from './staff/service'
import { onSharedDevice } from './staff/shared-device'

/** How one action of a signed-in person is written down. */
export interface PersonRecord {
  /** Who made it, as the menu's own rows store it. */
  readonly actor: PersonActor
  /** The Log's line for a change that stores nobody; undefined unless it is Restro's team. */
  readonly trace: ChangeTrace | undefined
}

/** How this sign-in's changes in the organisation are written down. */
export async function personRecord(input: {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
}): Promise<PersonRecord> {
  const { tenantId, userId, sessionId } = input
  if (!(await isOperator(userId)) || (await onSharedDevice({ tenantId, sessionId }))) {
    return { actor: `user:${userId}`, trace: undefined }
  }
  return { actor: `operator:${userId}`, trace: restroTrace({ userId, jobId: newId('jb') }) }
}
