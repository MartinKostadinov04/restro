// The person on a shared device (D141 12.11; ticket #324). On a device nobody owns, typing the PIN
// starts that person's own short session on it rather than authorising one action, so a run of
// record work is typed once: the next write takes the person from the device, not from a second
// PIN. The device forgets them once it has been idle for a few minutes, which is how a POS front
// end does it and never cuts somebody off mid-task. There is no second rule counting actions on
// top of the permissions: while the session is there, the person's own role decides, exactly as if
// they had typed the PIN again.
//
// Two columns of `shared_devices` hold it (migration 0047): who, and when they last acted. The
// clock is the person's last write, not the start of the session, so a long run of record work
// never expires under their hands. A person archived since (they left) has no session: the join
// below drops them, and their next PIN finds nobody. Nor has one whose PIN was replaced since: a
// session lasts only as long as the PIN that began it (`PIN_STILL_THEIRS`), on every device.

import { sharedDevices, staffMembers } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, exists, gt, isNull, type SQL, sql } from 'drizzle-orm'

import type { Provenance } from './context'

/** The read side of a transaction. */
type ReadOnly = Pick<WriteTx, 'select'>

/** The write side of a transaction. */
type WriteOnly = Pick<WriteTx, 'update'>

/**
 * How long a shared device keeps the person after their last write, in seconds. Three minutes: a
 * POS front end returns to its passcode screen after a short idle stretch — Toast's is
 * configurable, Eats365 and Lightspeed sign out on idle, and a POS vendor's own glossary puts the
 * usual setting between one and five minutes. Three is the middle of that range: long enough for a
 * party to be seated and its booking written, short enough that a tablet left on the bar is not
 * somebody's open session. The web app may pass a shorter window, which only its tests do.
 */
export const SHARED_DEVICE_IDLE_SECONDS = 180

/** The person whose session is on the device. */
export interface DevicePerson {
  readonly deviceId: string
  readonly staffMemberId: string
  /** Their name, for the toast that answers their write (D123, RR-58). */
  readonly name: string
}

/**
 * True while the PIN the person on the device typed is still their PIN: it was set before they last
 * acted there. For a statement that reads a device beside the person on it.
 */
export const PIN_STILL_THEIRS: SQL<boolean> = sql<boolean>`(${staffMembers.pinSetAt} is not null and ${staffMembers.pinSetAt} <= ${sharedDevices.personAt})`

/**
 * Starts the person's session on the device: called when a PIN names them (`identifyStaffByPin`).
 * A device holds one person at a time, so a different PIN takes the device over.
 */
export async function keepDevicePerson(
  tx: WriteOnly,
  input: {
    readonly venueId: string
    /** The device's own session (Better Auth), which is what names the device. */
    readonly sessionId: string
    readonly staffMemberId: string
    readonly at: Date
    readonly provenance: Provenance
  },
): Promise<void> {
  await tx
    .update(sharedDevices)
    .set({
      personStaffMemberId: input.staffMemberId,
      personAt: input.at,
      ...input.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(sharedDevices.sessionId, input.sessionId),
        eq(sharedDevices.venueId, input.venueId),
        isNull(sharedDevices.revokedAt),
      ),
    )
}

/**
 * Pushes the session of the person on the device forward: called on every write they make (the
 * engine). It only ever lengthens their own session: it starts none, takes no device over from
 * somebody else and brings none back whose PIN has changed. Nor does it while their row is being
 * changed, by a new PIN that is still being saved perhaps: it waits for nothing, and at worst they
 * type their PIN again a little sooner. A change that begins after waits for this write, and its new
 * PIN is then the later of the two.
 */
export async function extendDevicePerson(
  tx: WriteOnly & ReadOnly,
  input: Parameters<typeof keepDevicePerson>[1],
): Promise<void> {
  const theirs = and(
    eq(sharedDevices.sessionId, input.sessionId),
    eq(sharedDevices.venueId, input.venueId),
    isNull(sharedDevices.revokedAt),
    eq(sharedDevices.personStaffMemberId, input.staffMemberId),
  )
  // The device before the person, as every command locks the two.
  const [device] = await tx
    .select({ id: sharedDevices.id })
    .from(sharedDevices)
    .where(theirs)
    .for('update')
  if (device === undefined) return
  const [person] = await tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(eq(staffMembers.id, input.staffMemberId))
    .for('share', { skipLocked: true })
  if (person === undefined) return
  await tx
    .update(sharedDevices)
    .set({ personAt: input.at, ...input.provenance, updatedAt: sql`now()` })
    .where(
      and(
        theirs,
        exists(
          tx
            .select({ id: staffMembers.id })
            .from(staffMembers)
            .where(and(eq(staffMembers.id, person.id), PIN_STILL_THEIRS)),
        ),
      ),
    )
}

/**
 * The person still on the live shared device signed in with `sessionId` at this venue, or null:
 * nobody is on it, the device has been idle longer than the window, the session is no shared
 * device of this venue, the person has left, or their PIN has changed. The caller may then ask for
 * a PIN.
 */
export async function devicePersonOf(
  tx: ReadOnly,
  input: {
    readonly venueId: string
    readonly sessionId: string
    readonly now: Date
    /** How long an idle device keeps the person; `SHARED_DEVICE_IDLE_SECONDS` by default. */
    readonly idleSeconds?: number
  },
): Promise<DevicePerson | null> {
  const idleSeconds = input.idleSeconds ?? SHARED_DEVICE_IDLE_SECONDS
  const since = new Date(input.now.getTime() - idleSeconds * 1000)
  const [row] = await tx
    .select({
      deviceId: sharedDevices.id,
      staffMemberId: staffMembers.id,
      name: staffMembers.displayName,
    })
    .from(sharedDevices)
    .innerJoin(
      staffMembers,
      and(
        eq(staffMembers.tenantId, sharedDevices.tenantId),
        eq(staffMembers.id, sharedDevices.personStaffMemberId),
      ),
    )
    .where(
      and(
        eq(sharedDevices.sessionId, input.sessionId),
        eq(sharedDevices.venueId, input.venueId),
        isNull(sharedDevices.revokedAt),
        isNull(staffMembers.archivedAt),
        gt(sharedDevices.personAt, since),
        PIN_STILL_THEIRS,
      ),
    )
  return row ?? null
}
