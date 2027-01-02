// Somebody adds a passkey to the account they sign in to with an email, or removes one from it
// (#1280). The passkey is the account's and no organisation's, but each one the person works in has a
// line about it in its Log. So it is one transaction over all of them: every organisation is locked
// and written first, in the order of their ids, then the passkey, and last the alerts it ends. Where
// one is busy or refuses, none has a line and the passkey is as it was.
//
// The passkey's own row is taken after every organisation because a sign-in with it writes that row
// too, and would otherwise wait for the busy organisation as well. The alerts end after the passkey so
// that a device added while this waited ends too. Nobody waits for this with one of those devices
// locked: a venue's command locks it last, and every other writer locks the organisation first.
//
// For an account of Restro's team the same transaction queues the message to the team (#1541), so
// the change and its message are saved together or not at all.

import type { DbPool } from '@restro/db'
import { withTenantsWrite } from '@restro/db/write'
import { z } from 'zod'

import { type QueueExecutor, queueExecutorOf } from '../../apply/queue-executor'
import type { TeamPasskeyJob } from '../../jobs'
import { EndpointHash } from '../alerts'
import { isFreshSignIn, provenanceOf } from '../context'
import { holdsOperatorGrant } from '../grants'
import { endPhonesOf } from '../leaving'
import { endMyPasskey, logMyPasskey, myPasskey, saveMyPasskey } from '../own-phones'
import { NewPasskeySchema } from '../phone-codes'
import { accepted, refused, type ServiceResult } from '../results'
import { allOrNothing, lockedOrganization, undoIfRefused } from './apply'
import type { OrganizationContext } from './context'

const MyPasskeyChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('add'), passkey: NewPasskeySchema }),
  z.strictObject({
    type: z.literal('remove'),
    passkeyId: z.string().min(1).max(64),
    /** The browser asking, where its alerts are on: they stay, unless it signed in with this one. */
    alertsHere: EndpointHash.nullable(),
  }),
])

/** What somebody changes, once the web app has checked that a new passkey is the device's. */
export type MyPasskeyChange = z.input<typeof MyPasskeyChangeSchema>

/** Whose it is: their own sign-in, and every organisation they are in, which may be none. */
interface Mine {
  readonly actor: Extract<OrganizationContext, { origin: 'staff' }>['actor']
  readonly organizations: readonly string[]
  readonly signedInAt: Date
  readonly jobId: string
  /** Queues the message about a team account's passkey on this transaction (`team-passkey`). */
  readonly tellTeam: (queue: QueueExecutor, news: TeamPasskeyJob) => Promise<unknown>
}

/** Adds or removes it: accepted with the kind of device, or refused with a code and nothing written. */
export async function applyMyPasskey(
  pool: DbPool,
  changeInput: MyPasskeyChange,
  { actor, organizations, signedInAt, jobId, tellTeam }: Mine,
): Promise<ServiceResult> {
  const parsed = MyPasskeyChangeSchema.safeParse(changeInput)
  if (!parsed.success) return refused(null, 'invalid_command')
  const change = parsed.data
  if (!isFreshSignIn(signedInAt, new Date())) return refused(null, 'sign_in_again')
  if (actor.kind !== 'user') return refused(null, 'own_sign_in_required')
  const { userId } = actor
  const sender = { origin: 'staff', actor, signedInAt, jobId } as const

  return allOrNothing(() =>
    withTenantsWrite(pool, organizations, async (tx, inEach) => {
      const old = change.type === 'remove' ? await myPasskey(tx, change.passkeyId, actor) : null
      if (change.type === 'remove' && old === null) return refused(null, 'phone_missing')
      const line =
        change.type === 'add'
          ? ({ step: 'passkey_added', device: change.passkey.device } as const)
          : ({ step: 'passkey_removed', device: old?.device ?? null } as const)

      await inEach(async (tenantId) => {
        const otx = await lockedOrganization(
          tx,
          { origin: 'staff', own: true },
          { ...sender, tenantId },
        )
        undoIfRefused(await logMyPasskey(otx, line))
      })

      if (change.type === 'add') {
        undoIfRefused(await saveMyPasskey(tx, userId, change.passkey))
      } else if (old !== null) {
        undoIfRefused(await endMyPasskey(tx, change.passkeyId, old))
        // An alert device's row doesn't say which sign-in it is from, so once the passkey has signed
        // anybody in, none stays on that could be one of its own.
        if (old.used) {
          const keep = old.ofThisSignIn ? null : change.alertsHere
          const stx = { tx, provenance: provenanceOf(sender) }
          await inEach(async () => {
            await endPhonesOf(stx, userId, keep)
          })
        }
      }
      if (await holdsOperatorGrant(tx, userId)) {
        await tellTeam(queueExecutorOf(tx), {
          userId,
          step: change.type === 'add' ? 'added' : 'removed',
          device: line.device,
          at: new Date().toISOString(),
        })
      }
      return accepted(null, { details: { device: line.device } })
    }),
  )
}
