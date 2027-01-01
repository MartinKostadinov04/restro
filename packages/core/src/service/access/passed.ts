// The proof a command hands to the writers of `core/apply` it calls (the permissions plan, §4), made
// inside the command's own transaction. A command's own check opens the same as one permission of the
// new list, so the proof says which one, and nothing is asked twice. For the engine alone
// (dependency-cruiser: `passed-proof-only-from-engine`).

import type { Can, SystemReason, VenueKey, Where, Who } from '../../access'
import { passedCan } from '../../access/closed'
import type { ServiceActor } from '../context'

/** The permission a command's proof names, and the reason of a job's command. */
export interface CommandProof {
  readonly key: VenueKey
  /** Further permissions the same check opens, for a command that may change what each of them covers. */
  readonly also?: readonly VenueKey[]
  /** Only for a command of the worker's, which no person sends. */
  readonly reason?: Exclude<SystemReason, 'seed'>
}

/** Every permission a command may show a proof of. */
export const provenKeys = ({ key, also = [] }: CommandProof): readonly VenueKey[] => [key, ...also]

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

/** The proof of the command that is running, which must be for a permission its own check stands for. */
export function proofOfCommand<K extends VenueKey>(
  proof: CommandProof | undefined,
  key: K,
  at: { readonly tenantId: string; readonly venueId: string },
  actor: ServiceActor,
): Can<K> {
  const checked = proof !== undefined && provenKeys(proof).includes(key)
  const who = checked ? whoOf(actor, proof.reason) : null
  if (who === null) throw new Error(`this command does not check ${key}`)
  return passedCan(key, at as Where<K> & { readonly tenantId: string }, who)
}
