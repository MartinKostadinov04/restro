// The proof a command hands to the writers of `core/apply` it calls (the permissions plan, §4), made
// inside the command's own transaction. Most commands' check of today opens the same as one
// permission of the new list, so the proof says which one, and nothing is asked twice. A command
// whose check of today opens more is asked for the permission itself (`asked`). For the engine alone
// (dependency-cruiser: `passed-proof-only-from-engine`).

import type { Can, SystemReason, VenueKey, Where, Who } from '../../access'
import { passedCan } from '../../access/closed'
import type { ServiceActor } from '../context'
import type { RefusalCode } from '../results'
import type { ReadOnly } from './facts'
import { type StandingInput, standingIn } from './index'

/** The permission a command's proof names, and the reason of a job's command. */
export interface CommandProof {
  readonly key: VenueKey
  /** Further permissions the same check opens, for a command that may change what each of them covers. */
  readonly also?: readonly VenueKey[]
  /** Only for a command of the worker's, which no person sends. */
  readonly reason?: Exclude<SystemReason, 'seed'>
  /**
   * The engine asks the person for `key` too, beside the command's own permission: needed where that
   * permission is held by somebody who does not hold `key`. Left out: the two open the same.
   * It asks for `key` alone, never for `also`.
   */
  readonly asked?: true
}

/** Every permission a command may show a proof of. */
export const provenKeys = ({ key, also = [] }: CommandProof): readonly VenueKey[] => [key, ...also]

/** What asking for a proof's permission answered. */
export type AskedProof =
  | { readonly ok: true; readonly can: Can<VenueKey> }
  | { readonly ok: false; readonly code: RefusalCode }

/** Asks the person for the permission itself, as they stand inside this transaction. */
export async function askForProof(
  tx: ReadOnly,
  key: VenueKey,
  venueId: string,
  person: StandingInput,
): Promise<AskedProof> {
  const { access, whyNot } = await standingIn(tx, person)
  const can = access.check(key, { venueId })
  if (can !== null) return { ok: true, can }
  const [first = 'not_allowed', ...more] = whyNot(key, { venueId })
  // Entering a password again opens nothing for somebody whose roles don't have it.
  const code = first === 'not_allowed' || more.includes('not_allowed') ? 'permission_denied' : first
  return { ok: false, code }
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

/**
 * The proof of the command that is running, which must be for a permission it names: the one it was
 * asked for, or what its own check stands for.
 */
export function proofOfCommand<K extends VenueKey>(
  proof: CommandProof | undefined,
  key: K,
  at: { readonly tenantId: string; readonly venueId: string },
  actor: ServiceActor,
  asked: Can<VenueKey> | undefined,
): Can<K> {
  if (proof?.asked === true) {
    if (asked?.key !== key) throw new Error(`this command does not check ${key}`)
    return asked as Can<K>
  }
  const checked = proof !== undefined && provenKeys(proof).includes(key)
  const who = checked ? whoOf(actor, proof.reason) : null
  if (who === null) throw new Error(`this command does not check ${key}`)
  return passedCan(key, at as Where<K> & { readonly tenantId: string }, who)
}
