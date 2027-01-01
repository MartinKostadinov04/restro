import type { Can, VenueKey } from '../access'
import type { ServiceTx } from './definition'

/**
 * The running command's proof for each permission its change needs, as the settings writers of
 * `core/apply` take them. A change that touches nothing shows the command's `usual` one.
 */
export function proofsOf<K extends VenueKey>(
  stx: Pick<ServiceTx, 'proof'>,
  needs: readonly K[],
  usual: K,
): { readonly can: Can<K>; readonly more: readonly Can<K>[] } {
  const [first = usual, ...more] = needs
  return { can: stx.proof(first), more: more.map((key) => stx.proof(key)) }
}
