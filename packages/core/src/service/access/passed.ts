// The proof a command hands to the writers of `core/apply` it calls (the permissions plan, §4). The
// engine has checked the command inside this same transaction, so nothing is asked twice: the proof
// says which permission of the new list that check stands for, and at which venue. For the engine
// alone (dependency-cruiser: `passed-proof-only-from-engine`).

import type { Can, SystemReason, VenueKey, Where, Who } from '../../access'
import { passedCan } from '../../access/closed'
import type { ServiceActor } from '../context'

/** What a command's own check stands for: the permission, and the reason of a job's command. */
export interface CommandProof {
  readonly key: VenueKey
  /** Only for a command of the worker's, which no person sends. */
  readonly reason?: Exclude<SystemReason, 'seed'>
}

function whoOf(actor: ServiceActor, reason: CommandProof['reason']): Who | null {
  switch (actor.kind) {
    case 'user':
      return { kind: 'person', staffMemberId: null, userId: actor.userId }
    case 'staff':
      return { kind: 'person', staffMemberId: actor.staffMemberId, userId: null }
    case 'operator':
      return { kind: 'restro', userId: actor.userId }
    // The worker's commands: a job of ours, or one that names the POS connection it reads.
    case 'system':
    case 'integration':
      return reason === undefined ? null : { kind: 'system', reason }
    default:
      return null
  }
}

/** The proof of the command that is running, which must be for the permission it says it checked. */
export function proofOfCommand<K extends VenueKey>(
  proof: CommandProof | undefined,
  key: K,
  at: { readonly tenantId: string; readonly venueId: string },
  actor: ServiceActor,
): Can<K> {
  const who = proof?.key === key ? whoOf(actor, proof.reason) : null
  if (who === null) throw new Error(`this command does not check ${key}`)
  return passedCan(key, at as Where<K> & { readonly tenantId: string }, who)
}
