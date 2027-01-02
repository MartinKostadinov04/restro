// Whether the signed-in person's Settings are read from a shared device's own account (#87). A read
// through the service read side; every command checks the rights again inside its transaction.
import { type ActorFacts, readVenueAccess } from '@restro/core/service'

import { getPool } from '../db'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'

/** What the Settings tab needs to know about the sign-in. */
export interface SettingsAccess {
  /** True on a shared device, where settings never open with a PIN (D122 §7). */
  readonly sharedDevice: boolean
}

/** False when the read is refused. */
export async function loadSettingsAccess(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<SettingsAccess> {
  const [actor, facts] = await Promise.all([signedInActor(input), factsOfSignIn(input)])
  const access = await readVenueAccess(getPool(), {
    tenantId: input.tenantId,
    venueId: input.venueId,
    actor,
    facts,
  })
  return { sharedDevice: access.ok && access.device }
}
