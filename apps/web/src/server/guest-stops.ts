// What a page may be told about card payments that stopped in the middle (#1290). Every answer to a
// guest is a strict object, so a page loaded before these facts existed refuses an answer that
// carries one and stops reading its own payment. Such a page sends no `X-Restro-Stops`: the facts
// are left out for it, and it reads as it always did until it is loaded again. A page that sends the
// first version of that header knows the stops, and not yet that a payment was refunded in full
// (#1388): that fact is left out for it, and so are a bill that was paid twice (D221) for a page that
// sends the second, the new prices that ended a payment (#1479) for one that sends the third, and a
// prepayment charged after it had ended (#1290) for one that sends the fourth.

import {
  type BookingPaymentReply,
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  type GuestPaymentAnswer,
  type GuestTableShare,
  type SongsState,
} from '@restro/shell'

/** What a page sends that knows the stops alone (#1290). */
const STOPS_ALONE = '1'

/** What a page sends that knows the stops and the refunds (#1388). */
const STOPS_AND_REFUNDS = '2'

/** What a page sends that knows those and a bill paid twice (D221). */
const STOPS_TO_PAID_TWICE = '3'

/** What a page sends that knows those and the new prices that ended a payment (#1479). */
const STOPS_TO_NEW_PRICES = '4'

/** The page that asked knows how a payment stands once card payments stopped. */
export function knowsStops(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === STOPS_ALONE || knowsRefunds(request)
}

/** The page that asked knows a payment refunded in full too (#1388). */
export function knowsRefunds(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === STOPS_AND_REFUNDS || knowsPaidTwice(request)
}

/** The page that asked knows a bill that was paid twice too (D221). */
function knowsPaidTwice(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === STOPS_TO_PAID_TWICE || knowsNewPrices(request)
}

/** The page that asked knows the new prices that ended its payment too (#1479). */
function knowsNewPrices(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === STOPS_TO_NEW_PRICES || knowsLateCharge(request)
}

/** The page that asked knows a prepayment that was charged after it had ended too (#1290). */
export function knowsLateCharge(request: Request): boolean {
  return request.headers.get(GUEST_STOPS_HEADER) === GUEST_STOPS_KNOWN
}

/** The answer without the facts of its own that the page that asked cannot read. */
export function readableBy<
  T extends {
    readonly stopped?: unknown
    readonly refundedInFull?: unknown
    readonly paidTwice?: unknown
    readonly priceChanged?: unknown
  },
>(
  request: Request,
  answer: T,
): Omit<T, 'stopped' | 'refundedInFull' | 'paidTwice' | 'priceChanged'> {
  const { stopped, refundedInFull, paidTwice, priceChanged, ...rest } = answer
  return {
    ...rest,
    ...(stopped !== undefined && knowsStops(request) ? { stopped } : {}),
    ...(refundedInFull !== undefined && knowsRefunds(request) ? { refundedInFull } : {}),
    ...(paidTwice !== undefined && knowsPaidTwice(request) ? { paidTwice } : {}),
    ...(priceChanged !== undefined && knowsNewPrices(request) ? { priceChanged } : {}),
  }
}

/** A phone's payment as the page that asked can read it. */
export function paymentFor(request: Request, answer: GuestPaymentAnswer): GuestPaymentAnswer {
  return readableBy(request, answer)
}

/**
 * A booking's prepayment as the page that asked can read it: one too old for `charged` is told that
 * it couldn't be confirmed, which asks for nothing either.
 */
export function prepaymentFor(request: Request, answer: BookingPaymentReply): BookingPaymentReply {
  const readable = readableBy(request, answer)
  return answer.state === 'charged' && !knowsLateCharge(request)
    ? { ...readable, state: 'checking' }
    : readable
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
