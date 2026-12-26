// What a page may be told about card payments that stopped in the middle (#1290). Every answer to a
// guest is a strict object, so a page loaded before these facts existed refuses an answer that
// carries one and stops reading its own payment. Such a page sends no `X-Restro-Stops`: the facts
// are left out for it, and it reads as it always did until it is loaded again.

import {
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  type GuestPaymentAnswer,
  type GuestTableShare,
  type SongsState,
} from '@restro/shell'

/** The page that asked knows the facts. */
export function knowsStops(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === GUEST_STOPS_KNOWN
}

/** The answer without its own `stopped`. */
export function withoutStop<T extends { readonly stopped?: unknown }>(
  answer: T,
): Omit<T, 'stopped'> {
  const { stopped: _stopped, ...rest } = answer
  return rest
}

/** A phone's payment as the page that asked can read it. */
export function paymentFor(request: Request, answer: GuestPaymentAnswer): GuestPaymentAnswer {
  return knowsStops(request) ? answer : withoutStop(answer)
}

/** The table's group payment as the page that asked can read it. */
export function shareFor(request: Request, share: GuestTableShare): GuestTableShare {
  if (knowsStops(request)) return share
  const rest = withoutStop(share)
  if (rest.mine === null) return rest
  const { chargedMinor: _chargedMinor, ...mine } = withoutStop(rest.mine)
  return { ...rest, mine }
}

/** The song page's state as the page that asked can read it. */
export function songsFor(request: Request, state: SongsState): SongsState {
  return knowsStops(request) ? state : { ...state, mine: state.mine.map(withoutStop) }
}
