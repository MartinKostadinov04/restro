// What a page may be told about card payments that stopped in the middle (#1290). Every answer to a
// guest is a strict object, so a page loaded before these facts existed refuses an answer that
// carries one and stops reading its own payment. Such a page sends no `X-Restro-Stops`: the facts
// are left out for it, and it reads as it always did until it is loaded again. A page that sends the
// first version of that header knows the stops, and not yet that a payment was refunded in full
// (#1388): that fact alone is left out for it.

import {
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  type GuestPaymentAnswer,
  type GuestTableShare,
  type SongsState,
} from '@restro/shell'

/** What a page sends that knows the stops alone (#1290). */
const STOPS_ALONE = '1'

/** The page that asked knows how a payment stands once card payments stopped. */
export function knowsStops(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === STOPS_ALONE || knowsRefunds(request)
}

/** The page that asked knows a payment refunded in full too (#1388). */
export function knowsRefunds(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === GUEST_STOPS_KNOWN
}

/** The answer without the facts of its own that the page that asked cannot read. */
export function readableBy<
  T extends { readonly stopped?: unknown; readonly refundedInFull?: unknown },
>(request: Request, answer: T): Omit<T, 'stopped' | 'refundedInFull'> {
  const { stopped, refundedInFull, ...rest } = answer
  return {
    ...rest,
    ...(stopped !== undefined && knowsStops(request) ? { stopped } : {}),
    ...(refundedInFull !== undefined && knowsRefunds(request) ? { refundedInFull } : {}),
  }
}

/** A phone's payment as the page that asked can read it. */
export function paymentFor(request: Request, answer: GuestPaymentAnswer): GuestPaymentAnswer {
  return readableBy(request, answer)
}

/** The table's group payment as the page that asked can read it. */
export function shareFor(request: Request, share: GuestTableShare): GuestTableShare {
  const rest = readableBy(request, share)
  if (rest.mine === null) return rest
  const mine = readableBy(request, rest.mine)
  if (knowsStops(request)) return { ...rest, mine }
  const { chargedMinor: _chargedMinor, ...known } = mine
  return { ...rest, mine: known }
}

/** The song page's state as the page that asked can read it. */
export function songsFor(request: Request, state: SongsState): SongsState {
  return { ...state, mine: state.mine.map((row) => readableBy(request, row)) }
}
