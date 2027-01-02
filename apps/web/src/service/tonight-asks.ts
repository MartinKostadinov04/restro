// What the controls of Tonight, the Log and the end of the night ask for (D212): one name for each
// permission, so a control is drawn for whoever its own action lets through. The list's own file
// stays out of the browser; `tonight-asks.test.ts` holds the two facts copied here to it.
import type { PermissionKey, VenueKey } from '@restro/core'

interface Ask {
  readonly key: VenueKey
  /** Nobody does it on a shared device before a PIN names them: the control is there, and asks. */
  readonly pin: boolean
  /** The Staff role comes with it, so the PIN asked for is simply the person's own. */
  readonly staff: boolean
}

export const TONIGHT_ASKS = {
  openClose: { key: 'tonight.table_open', pin: false, staff: true },
  newGuests: { key: 'tonight.new_guests', pin: false, staff: true },
  tableAll: { key: 'tonight.table_all', pin: true, staff: true },
  cancelShare: { key: 'tonight.share_cancel', pin: false, staff: true },
  resume: { key: 'tonight.table_resume', pin: true, staff: true },
  pause: { key: 'tonight.pause', pin: false, staff: true },
  lift: { key: 'tonight.pause_lift', pin: true, staff: false },
  answerCall: { key: 'calls.answer', pin: false, staff: true },
  receipt: { key: 'calls.receipt', pin: false, staff: true },
  receiptNumber: { key: 'calls.receipt_number', pin: false, staff: true },
  push: { key: 'calls.push', pin: false, staff: true },
  alertDone: { key: 'calls.alert_done', pin: true, staff: true },
  orderFound: { key: 'calls.order_found', pin: true, staff: true },
  soldOut: { key: 'menu.item_sold_out', pin: true, staff: true },
  refundLine: { key: 'payments.refund_line', pin: true, staff: true },
  moneyTodo: { key: 'payments.todo_see', pin: false, staff: false },
  answerMoney: { key: 'payments.answer', pin: true, staff: false },
  storno: { key: 'payments.storno', pin: true, staff: false },
  evidence: { key: 'payments.dispute', pin: true, staff: false },
  recordMoney: { key: 'booking_money.rule', pin: true, staff: false },
  deducted: { key: 'booking_money.till', pin: false, staff: true },
  endNight: { key: 'bookings.end_night', pin: true, staff: false },
  // What a row of the end of the night or the Log opens, and the lists behind "Show all".
  openPayment: { key: 'payments.see', pin: false, staff: true },
  todaysOrders: { key: 'tonight.orders_see', pin: false, staff: true },
  earlierNights: { key: 'records.past', pin: false, staff: true },
  readLog: { key: 'records.log', pin: true, staff: false },
} as const satisfies Record<string, Ask>

export type TonightAsk = keyof typeof TONIGHT_ASKS

/** What the reader's account may do here. */
export type Can = Readonly<Record<TonightAsk, boolean>>

const NAMES = Object.keys(TONIGHT_ASKS) as TonightAsk[]

/** What somebody who holds these may do, `keys` as the night's reads give them. */
export function canOf(keys: readonly PermissionKey[]): Can {
  return Object.fromEntries(
    NAMES.map((name) => [name, keys.includes(TONIGHT_ASKS[name].key)]),
  ) as Record<TonightAsk, boolean>
}

/**
 * Whether the control is drawn: for whoever may use it, and on a shared device where the PIN says
 * who does it. Nobody else sees it: never a control the server would refuse.
 */
export const offered = <A extends TonightAsk>(
  view: { readonly device: boolean; readonly can: Pick<Can, A> },
  ask: A,
): boolean => view.can[ask] || (view.device && TONIGHT_ASKS[ask].pin)

/** Whose PIN the sheet asks for: the person's own, or that of somebody whose role includes it. */
export const pinFor = (...asks: readonly TonightAsk[]): 'own' | 'includes' =>
  asks.every((ask) => TONIGHT_ASKS[ask].staff) ? 'own' : 'includes'
