// Who an alert's push goes to (#87; part 2's payment alerts, D120, D122 §7). Each kind of alert
// asks one permission (`alertPermission`), a money alert's phones one of their own
// (`payments.alerts`, #1275): it rings for the people switched on in the Alerts settings whose roles
// at the venue hold that one. The switches never silence an alert for everyone: when nobody
// switched on holds the permission, it rings for every holder who has a device. Only a kind that
// says so (`listedOnly`) then rings nobody. Pure: no I/O.

import type { VenueKey } from '@restro/core'

/** A person who may get a push: their devices, and what they hold at the venue. */
export interface PushRecipient {
  readonly userId: string
  /** Their switch in the Alerts settings is on. */
  readonly switchedOn: boolean
  /** What their roles at the venue, and those for the whole organisation, hold. */
  readonly holds: (key: VenueKey) => boolean
}

/** The people an alert that asks `permission` pushes to; null: nobody at the venue. */
export function pushTargets<R extends PushRecipient>(
  recipients: readonly R[],
  permission: VenueKey | null,
  listedOnly = false,
): R[] {
  if (permission === null) return []
  const holders = recipients.filter((recipient) => recipient.holds(permission))
  const switchedOn = holders.filter((recipient) => recipient.switchedOn)
  return switchedOn.length === 0 && !listedOnly ? holders : switchedOn
}
