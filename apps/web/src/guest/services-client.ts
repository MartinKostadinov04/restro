// The guest page's services client (D121; design `2026-10-20-guest-api-design.md` §6, §8; #75):
// the only code that fetches the guest API. It keeps the table's state for the face:
//
// - It polls `GET /api/guest/state` with the version it has (`since`), waiting what the server
//   says (`next`: 2 s on the order and the bill, 10 s on the menu). A failed poll backs off 4, 8,
//   16, then 30 s, each with a little jitter; a 429 waits its `Retry-After`. After about 10 s
//   without an answer the state says `offline`, so the face can say so. A 401 (`code_retired`)
//   stops it: the table's code is no longer the table's. Every request (a poll, a payment's poll, an
//   action) is aborted after about 10 s (`REQUEST_TIMEOUT_MS`), and a watch turns `offline` on at
//   the 10 s mark even when no request ends (RR-51). While offline, Send and Pay are refused
//   (`offline`), never queued (D121); an edit still goes (the bag stays editable, D120).
// - The screen the face has open (`setScreen`, RR-52): the bag asks `view=order`, the bill
//   `view=bill` (which makes the server queue a fresh reading of a bill older than 15 s), and the
//   menu the default (`order` while the order has lines, else `menu`).
// - A Send whose answer is lost (the request threw, timed out, came back 5xx or unreadable; RR-50,
//   D120) is answered `pending` with `answer_lost` and shown as `state.sendLost`: the order may
//   already be in the POS, so no second Send goes out for `LOST_SEND_HOLD_MS` and a poll that
//   answered since (the table's sent orders carry no action id: another phone's order cannot be
//   told from this one's, so the time limit alone lets go).
// - "Stop location check" (`location.stop`, D119) drops the pass and remembers "declined".
// - An order edit (`order.add`, `.change`, `.remove`, `.undo`, `.restore`) is drawn at once
//   (optimistic: the shared reducer of `@restro/core`, with the same new line id the server will
//   give) and sent with its tap's age. The server's answer replaces it: its state when accepted,
//   the edit taken back when refused. A lost answer takes the edit back too, and the next poll
//   shows what really happened (D72: no local success). Anything else, a Send above all, is never
//   drawn before the server answers.
// - The location check (#76, D122 §4): where the venue checks, the server answers an addition from
//   a phone without a pass `location_needed`. The first time in a service day the client asks the
//   face for the consent screen and keeps the edit; "Allow" locates the phone (its position goes
//   only into that one request) and sends the edit again with it. Once allowed, later checks run
//   without asking. "Not now", or a browser that blocks location, is remembered for the day, in the
//   durable memory (once per phone, D119); the guest's own "Allow location" tap asks again. The
//   pass the server hands back is kept in the tab's session storage and sent in
//   `X-Restro-Pass`; every command carries `X-Restro-Phone`, the value made at load. A Send asks
//   the page for Turnstile's token first.
// - Paying (#110, #114, D127): the payment handle comes in the answer to the phone's `pay.start` (or
//   to its `order.send` with pay-first lines, #258) and is kept in the tab's session storage (never
//   in an address), so a closed or reloaded page comes back to where the payment stands. While it is not final the client polls `GET
//   /api/guest/payment` with it and the face sees the payment as `state.payment`; the provider's
//   form values stay here (`formValues`) for the page to fill the form slot. `pay.returned` and
//   `pay.cancel` carry the handle in `X-Restro-Payment`. After a redirect back from the card form
//   the page has set a marker, and the client sends `pay.returned` once.
// - A group payment of the table (#544, D160 §3): the state answer carries the table's share to
//   every phone (#596), so a guest who opens the table's link sees the share the others started
//   and a phone polls one address. A phone that has taken a part holds that hold's own handle
//   (kept like the payment's, its own key) and sends it in `X-Restro-Payment` with its polls and
//   with `share.withdraw` and `share.returned`; the card form's values for its part come with its
//   own answer. Nothing here is a local success (D72): every figure, and the end of the share, is
//   the engine's.
// - The fast polls carry a little jitter, so a table's phones do not poll in step (#596).
// - Send (#77, D122 §5): the table's sent orders come with the state, and the client marks the ones
//   this phone's Sends made (`mine`, from the accepted answer's subject), so only this phone shows
//   "Sending…". The mark lives in this page's memory: a reload shows them as any phone's.
//
// Pure TypeScript with its timers, clock and fetch passed in, so tests drive it without a page.

import {
  applyOrderEdit,
  FAST_POLL_MS,
  type GuestPosition,
  idleGap,
  LOCATE_TIMEOUT_MS,
  LOCATION_CONSENT_VERSION,
  type OrderEdit,
  orderLineIdFor,
  sumSignedMinor,
  type TableOrderDraft,
  type TableOrderLine,
  UNDO_WINDOW_MS,
} from '@restro/core'
import {
  ANSWER_LOST_CODE,
  type CommandResult,
  EMPTY_SERVICE_STATE,
  type GroupBillView,
  GUEST_NIGHT_HEADER,
  GUEST_NIGHT_KNOWN,
  GUEST_PASS_HEADER,
  GUEST_PAYMENT_HEADER,
  GUEST_PHONE_HEADER,
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  type GuestActionAnswer,
  GuestActionAnswerSchema,
  type GuestApiView,
  type GuestCheck,
  type GuestCommand,
  type GuestPaymentAnswer,
  GuestPaymentAnswerSchema,
  type GuestScreen,
  GuestStateAnswerSchema,
  type GuestTableShare,
  type GuestTableState,
  HOST_ANSWER_TIMEOUT_MS,
  LOST_SEND_HOLD_MS,
  type LocationControls,
  type LocationView,
  OFFLINE_CODE,
  type OrderLineView,
  PAYMENT_HANDLE_PATTERN,
  type PayingView,
  type PaymentView,
  paymentIsFinal,
  payScreen,
  prepaidOffOf,
  type RequestView,
  type SentOrderView,
  type ServiceState,
  type ShareView,
  shareScreen,
  TABLE_AUTH_SCHEME,
  type TableBillPartView,
  type TableBillView,
  TURNSTILE_PAY_ACTION,
  TURNSTILE_SEND_ACTION,
} from '@restro/shell'

import { processorName } from '../connectors/card-forms'

/** The back-off after failed polls, in milliseconds; the last one repeats. */
export const POLL_BACKOFF_MS = [4_000, 8_000, 16_000, 30_000] as const

/** Without an answer for this long, the state says `offline`. */
export const OFFLINE_AFTER_MS = 10_000

/**
 * On the bill, a reading older than this is read again by the server (core's `FRESH_READING_MS`,
 * #74); a reading that finds the same bill leaves the version, so it comes back `unchanged` with no
 * age. The phone then asks for the whole state at most this often, so the age it shows resets with
 * each new reading (lane 3 S7, D121): a new reading shows at the next whole request, up to 15 s
 * after the server took it.
 */
export const BILL_AGE_REFRESH_MS = 15_000

/**
 * A request that has not answered after this long is aborted (D121: "about 10 seconds"), and the
 * command is answered `pending` with `answer_lost`. It is the shell's own number, so a face's wait
 * for the host can be set from it and stay longer than it (DA-2).
 */
export const REQUEST_TIMEOUT_MS = HOST_ANSWER_TIMEOUT_MS

/** What the client needs from the page; tests pass their own. */
export interface TableServicesDeps {
  /** The table's code, sent in `Authorization: Table <code>`. */
  readonly code: string
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /** Milliseconds since the epoch. */
  readonly now: () => number
  /**
   * Starts a timer and returns its cancel. `kind` is `'guard'` for the client's own watchdogs (a
   * request's timeout, the offline watch) as opposed to the polls: a host may treat them alike.
   */
  readonly setTimer: (run: () => void, ms: number, kind?: 'guard') => () => void
  /** 0 ≤ x < 1, for the jitter. */
  readonly random?: () => number
  /** Where the API lives (the page's own origin by default). */
  readonly base?: string
  /** The random value the page made at load (`newPhoneValue`): the per-phone limits' key. */
  readonly phone: string
  /** The tab's session storage, or none; failures inside are the page's to swallow. */
  readonly memory?: SessionMemory
  /**
   * The browser's local storage for what must outlive the tab for the sitting: the payment handle
   * and the last payment (see `PAY_HANDLE_KEY`). Falls back to `memory` when absent.
   */
  readonly durable?: SessionMemory
  /** The phone's position, or null when the guest refused it or it took too long. */
  readonly locate?: () => Promise<GuestPosition | typeof LOCATION_BLOCKED | null>
  /** Turnstile's token for a Send, or null when the widget gave none. */
  readonly humanToken?: (action: string) => Promise<string | null>
}

/** What the client keeps in the tab's session storage. */
export interface SessionMemory {
  readonly get: (key: string) => string | null
  readonly set: (key: string, value: string) => void
  readonly remove: (key: string) => void
}

/** The session storage key of the location pass. */
export const PASS_KEY = 'restro.locationPass'

/**
 * The durable key of this phone's payment handle (D127 2.2, log 2.2): in the browser's local
 * storage for the sitting, so a page closed and opened again finds its payment; never in an
 * address. One per table code, ending with the service day. A device with no local storage keeps
 * nothing.
 */
export const PAY_HANDLE_KEY = 'restro.payHandle'

/** The key of one table's handle. */
export const payHandleKey = (code: string): string => `${PAY_HANDLE_KEY}.${code}`

/** Set by the page when it came back from a redirect of the card form: send `pay.returned` once. */
export const PAY_RETURNED_KEY = 'restro.payReturned'

/** The last payment this phone was paid for: `<id>:<amountMinor>:<at ms>`, durable like the handle. */
export const PAY_RECENT_KEY = 'restro.payRecent'

/** The key of one table's last payment. */
export const payRecentKey = (code: string): string => `${PAY_RECENT_KEY}.${code}`

/**
 * The address this phone gave for the venue's electronic receipt (#186), durable like the handle and
 * removed with it: the server erases its copy at the close, so the Paid screen's "sent to …" line
 * is worded from this one, kept only in the guest's own browser and never sent again.
 */
export const PAY_EMAIL_KEY = 'restro.payEmail'

/** The key of one table's receipt address. */
export const payEmailKey = (code: string): string => `${PAY_EMAIL_KEY}.${code}`

/**
 * The durable key of this phone's share hold (#544): its own handle, kept like the payment's, so a
 * page closed and opened again finds the part this phone took. One per table code.
 */
export const SHARE_HANDLE_KEY = 'restro.shareHandle'

/** The key of one table's share handle. */
export const shareHandleKey = (code: string): string => `${SHARE_HANDLE_KEY}.${code}`

/** When a day has no end the server named, a handle is kept this long (hours). */
const DEFAULT_KEEP_HOURS = 6

/**
 * The durable memory's key of the guest's consent answer, one per venue (the consent is to the venue
 * it names, D119), kept until the service day ends. It outlives the tab: "once per phone per
 * service day".
 */
export const CONSENT_KEY = 'restro.locationConsent'

/** The answer to a request for the phone's position that the browser refused or can't give. */
export const LOCATION_BLOCKED = 'blocked'

/** What the browser's location API needs to be here (`navigator.geolocation`). */
type PositionSource = Pick<Geolocation, 'getCurrentPosition'>

/**
 * The phone's position, precise, within about 10 s. `blocked` when the browser refuses it or has no
 * location at all, which counts as a refusal (D119); null when this try just got no answer (no fix,
 * too slow), which says nothing of what the guest wants.
 */
export function locateWith(
  source: PositionSource | undefined,
): Promise<GuestPosition | typeof LOCATION_BLOCKED | null> {
  return new Promise((resolve) => {
    if (source === undefined) {
      resolve(LOCATION_BLOCKED)
      return
    }
    source.getCurrentPosition(
      (position) =>
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracyM: position.coords.accuracy,
        }),
      (error) => resolve(error.code === error.PERMISSION_DENIED ? LOCATION_BLOCKED : null),
      { enableHighAccuracy: true, timeout: LOCATE_TIMEOUT_MS, maximumAge: 0 },
    )
  })
}

/** A fresh phone value from 16 random bytes: base64url, 22 characters. */
export function newPhoneValue(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** The client a page holds for one table. */
export interface TableServices {
  readonly getState: () => ServiceState
  readonly subscribe: (listener: () => void) => () => void
  readonly dispatch: (command: GuestCommand) => Promise<CommandResult>
  /** The answers to the location screens. */
  readonly location: LocationControls
  /** The screen the face has open: sets the polls' cadence and what they ask for (RR-52). */
  readonly setScreen: (screen: GuestScreen) => void
  /**
   * Asks for the state now ("Try again" on a table whose bill could not be read, #542): on the bill
   * the server queues a fresh reading of every table older than 15 s.
   */
  readonly refresh: () => void
  /** This phone's payment: the provider's form values while it awaits the card, or null. */
  readonly formValues: () => PayFormValues | null
  /** "Back to the bill": forgets the payment's screen (and its handle) once it is final. */
  readonly dismissPayment: () => void
  /** "Back to the bill" on a share that has ended: forgets its screen, never the share itself. */
  readonly dismissShare: () => void
  /** Starts polling (again): when the page shows. */
  readonly start: () => void
  /** Stops polling: when the page hides or goes away. */
  readonly stop: () => void
}

/** What the page needs to fill the card form: which provider's and its values. Never a face's. */
export interface PayFormValues {
  /** Whose form it is: the phone's own payment, or its part of the table's share (#544). */
  readonly kind: 'payment' | 'share'
  readonly provider: string
  readonly values: Readonly<Record<string, string>>
}

/**
 * The table's bill as the face draws it (our ids and the POS's own amounts). `at` is when the answer
 * that carried it came: the reading's time is fixed from it, so its age grows on every later draw
 * rather than staying at the age the answer gave (lane 3 S7).
 */
function tableBillOf(bill: GuestTableState['bill'], at: number, now: number): TableBillView | null {
  if (bill === null) return null
  const readAt = at - bill.readAgoSeconds * 1000
  return {
    readAgoSeconds: Math.max(bill.readAgoSeconds, Math.floor((now - readAt) / 1000)),
    readAt,
    ...(bill.readAt === undefined ? {} : { serverReadAt: Date.parse(bill.readAt) }),
    complete: bill.complete,
    currency: 'EUR',
    totalMinor: bill.totalMinor,
    paidMinor: bill.paidMinor,
    owedMinor: bill.owedMinor,
    parts: partsOf(bill.parts),
    paidLines: bill.paidLines,
    ...(bill.prepaidMinor === undefined ? {} : { prepaidMinor: bill.prepaidMinor }),
    ...(bill.prepaidOffBill === true ? { prepaidOffBill: true as const } : {}),
  }
}

/**
 * The party's prepaid credit a Pay or a split carries (D180), and whether this phone showed it
 * taken off the picked lines (D181).
 */
interface PrepaidSeen {
  readonly prepaidMinor: number
  readonly prepaidDeducts: boolean
}

/** The table's linked group's bill as the face draws it (#319), or null in none. */
function tableGroupOf(group: GuestTableState['group']): GroupBillView | null {
  if (group === null) return null
  return {
    complete: group.complete,
    totalMinor: group.totalMinor,
    paidMinor: group.paidMinor,
    owedMinor: group.owedMinor,
    paysAcross: group.paysAcross,
    tables: group.tables.map((table) => ({
      label: table.label,
      own: table.own,
      complete: table.complete,
      totalMinor: table.totalMinor,
      paidMinor: table.paidMinor,
      owedMinor: table.owedMinor,
      parts: partsOf(table.parts),
      paidLines: table.paidLines,
    })),
  }
}

/** A table's POS bills as the face draws them. */
function partsOf(parts: NonNullable<GuestTableState['bill']>['parts']): TableBillPartView[] {
  return parts.map((part) => ({
    id: part.id,
    beingPaid: part.beingPaid,
    totalMinor: part.totalMinor,
    paidMinor: part.paidMinor,
    lines: part.lines.map((line) => ({
      id: line.id,
      name: line.name,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
      beingPaid: line.beingPaid,
    })),
  }))
}

/** The paying phone's payment as the face sees it: the provider's form values stay behind. */
function paymentViewOf(answer: GuestPaymentAnswer, receiptEmail: string | null): PaymentView {
  return {
    id: answer.id,
    mode: answer.mode,
    number: answer.number,
    state: answer.state,
    reason: answer.reason,
    currency: answer.currency as PaymentView['currency'],
    amountMinor: answer.amountMinor,
    tipMinor: answer.tipMinor,
    lines: answer.lines,
    paidAt: answer.paidAt,
    taken: answer.taken,
    receiptEmailed: answer.receiptEmailed,
    receiptEmail,
    timeZone: answer.timeZone,
    form: answer.form === null ? null : { confirmSeconds: answer.form.confirmSeconds },
    ...(answer.stopped === undefined ? {} : { stopped: answer.stopped }),
    ...(answer.refundedInFull === undefined ? {} : { refundedInFull: answer.refundedInFull }),
    ...(answer.paidTwice === undefined ? {} : { paidTwice: answer.paidTwice }),
    ...(answer.priceChanged === undefined ? {} : { priceChanged: answer.priceChanged }),
  }
}

/**
 * The table's share of the bill as the face draws it (#544, D160 §3). The provider and its form
 * values stay here, as a payment's do: a face sees only that a form is to be filled.
 */
export function shareViewOf(answer: GuestTableShare): ShareView {
  const mine = answer.mine
  return {
    id: answer.id,
    number: answer.number,
    state: answer.state,
    reason: answer.reason,
    currency: answer.currency as ShareView['currency'],
    sharedMinor: answer.sharedMinor,
    heldMinor: answer.heldMinor,
    claimedMinor: answer.claimedMinor,
    leftMinor: answer.leftMinor,
    minimumMinor: answer.minimumMinor,
    endsAt: answer.endsAt,
    holds: answer.holds,
    lines: answer.lines,
    mine:
      mine === null
        ? null
        : {
            state: mine.state,
            reason: mine.reason,
            amountMinor: mine.amountMinor,
            tipMinor: mine.tipMinor,
            form: mine.form === null ? null : { confirmSeconds: mine.form.confirmSeconds },
            ...(mine.stopped === undefined ? {} : { stopped: mine.stopped }),
            ...(mine.chargedMinor === undefined ? {} : { chargedMinor: mine.chargedMinor }),
            ...(mine.refundedInFull === undefined ? {} : { refundedInFull: mine.refundedInFull }),
            ...(mine.paidTwice === undefined ? {} : { paidTwice: mine.paidTwice }),
          },
    timeZone: answer.timeZone,
    ...(answer.stopped === undefined ? {} : { stopped: answer.stopped }),
  }
}

/** A screen the guest sent away: what it was of, how that stood, and the ending it showed. */
interface Dismissed {
  readonly id: string
  readonly facts: string
  readonly end: string | null
  /** Card payments had stopped in the middle of it. */
  readonly stopped: boolean
}

/** How a payment, or a share, stands as far as its screen goes. */
function dismissed(
  answer: { readonly id: string; readonly state: string; readonly stopped?: string | undefined },
  screen: { readonly kind: string; readonly end?: string },
  mine?: string,
): Dismissed {
  return {
    id: answer.id,
    // A payment the guest sent away as paid has news once it is refunded in full (#1388).
    facts: [
      answer.state,
      answer.stopped ?? '',
      mine ?? '',
      screen.kind === 'refunded' ? 'refunded' : '',
    ].join('|'),
    end: screen.kind === 'ended' ? (screen.end ?? null) : null,
    stopped: answer.stopped !== undefined || mine !== undefined,
  }
}

/**
 * The screen the guest sent away has nothing new to say: nothing moved, or a stopped payment only
 * finished letting go of the card and would read the same ending again (#1290).
 */
function saysNothingNew(before: Dismissed | null, now: Dismissed): boolean {
  if (before === null || before.id !== now.id) return false
  if (before.facts === now.facts) return true
  return before.stopped && before.end !== null && before.end === now.end
}

/** Card payments stopped and this money is let go (#1290): only the bank's release is left. */
function letGo(stopped: string | undefined): boolean {
  return stopped === 'uncharged' || stopped === 'uncharged_held'
}

/** The kinds drawn before the server answers. */
const OPTIMISTIC = new Set([
  'order.add',
  'order.change',
  'order.remove',
  'order.undo',
  'order.restore',
])

type Pending = { readonly actionId: string; readonly edit: OrderEdit }

/** The commands the server may answer `location_needed`: additions, changes and a Send. */
const LOCATED = new Set(['order.add', 'order.change', 'order.restore', 'order.send', 'pay.start'])

/** The commands that name the phone's payment by its handle. */
const BY_HANDLE = new Set(['pay.returned', 'pay.cancel'])

/** The commands that name this phone's part of the table's share by its own handle (#544). */
const BY_SHARE_HANDLE = new Set(['share.withdraw', 'share.returned'])

/** The commands Turnstile answers for as paying (D127, D160 §2.8): a payment or a share's part. */
const PAY_LIKE = new Set(['pay.start', 'share.start', 'share.hold'])

type Consent = LocationView['consent']

/** An order edit as the shared reducer takes it. */
function editOf(command: GuestCommand): OrderEdit | null {
  switch (command.kind) {
    case 'order.add':
      return {
        type: 'order.add',
        itemId: command.itemId,
        optionIds: command.optionIds,
        qty: command.qty,
        note: command.note,
      }
    case 'order.change':
      return { type: 'order.change', lineId: command.lineId, delta: command.delta }
    case 'order.remove':
      return { type: 'order.remove', lineId: command.lineId }
    case 'order.undo':
      return { type: 'order.undo', lineId: command.lineId }
    case 'order.restore':
      return { type: 'order.restore', setAsideAt: command.setAsideAt }
    default:
      return null
  }
}

/** The server's order as the shared reducer holds it, at the phone's `now`. */
export function draftOf(
  order: NonNullable<GuestTableState['order']>,
  now: number,
): TableOrderDraft {
  const line = (
    from: { id: string; itemId: string; optionIds: readonly string[]; qty: number; note: string },
    extra: Partial<TableOrderLine>,
  ): TableOrderLine => ({
    id: from.id,
    itemId: from.itemId,
    optionIds: [...from.optionIds],
    qty: from.qty,
    note: from.note,
    rev: 0,
    heldBy: null,
    removedAt: null,
    ...extra,
  })
  return {
    lines: [
      ...order.lines.map((live) => line(live, { rev: live.rev, heldBy: live.held })),
      ...order.removed.map((gone) =>
        line(gone, { removedAt: now - (UNDO_WINDOW_MS - gone.undoSeconds * 1000) }),
      ),
    ],
    earlier:
      order.earlier === null
        ? null
        : { at: order.earlier.setAsideAt, lines: order.earlier.lines.map((l) => line(l, {})) },
    idleExpiresAt: null,
  }
}

/** The face's view of the order: the server's, with the edits still on their way drawn on it. */
export function orderView(
  server: NonNullable<GuestTableState['order']>,
  pending: readonly Pending[],
  now: number,
): NonNullable<ServiceState['order']> {
  let draft = draftOf(server, now)
  for (const { actionId, edit } of pending) {
    const outcome = applyOrderEdit(draft, edit, { now, newLineId: orderLineIdFor(actionId) })
    if (outcome.ok) draft = outcome.order
  }
  const known = new Map<string, NonNullable<GuestTableState['order']>['lines'][number]>(
    server.lines.map((line) => [line.id, line]),
  )
  const modeOf = (id: string) =>
    known.get(id)?.mode ??
    server.earlier?.lines.find((line) => line.id === (id as typeof line.id))?.mode ??
    'on_bill'
  const lines: OrderLineView[] = draft.lines
    .filter((line) => line.removedAt === null)
    .map((line) => ({
      id: line.id,
      itemId: line.itemId as OrderLineView['itemId'],
      optionIds: line.optionIds as OrderLineView['optionIds'],
      qty: line.qty,
      note: line.note,
      mode: modeOf(line.id),
      held: line.heldBy !== null,
      pending: known.get(line.id)?.qty !== line.qty,
    }))
  const removed = draft.lines.flatMap((line) =>
    line.removedAt === null || now - line.removedAt >= UNDO_WINDOW_MS
      ? []
      : [
          {
            id: line.id,
            itemId: line.itemId as OrderLineView['itemId'],
            optionIds: line.optionIds as OrderLineView['optionIds'],
            qty: line.qty,
            note: line.note,
            mode: modeOf(line.id),
            undoSeconds: Math.ceil((UNDO_WINDOW_MS - (now - line.removedAt)) / 1000),
          },
        ],
  )
  return {
    lines,
    removed,
    earlier:
      draft.earlier === null
        ? null
        : {
            setAsideAt: draft.earlier.at,
            lines: draft.earlier.lines.map((line) => ({
              id: line.id,
              itemId: line.itemId as OrderLineView['itemId'],
              optionIds: line.optionIds as OrderLineView['optionIds'],
              qty: line.qty,
              note: line.note,
              mode: modeOf(line.id),
            })),
          },
  }
}

/**
 * The table's waiter call as the face's requests (#81, #180): one call per table holds the kinds
 * its guests asked for, so the shell sees one request per kind, each with the call's status and the
 * call's id as its action id (the sheet then shows them as the open request). A call nobody
 * answered in time is one the team could not take ("Ask your waiter").
 */
function requestsOf(call: NonNullable<GuestTableState['waiterCall']>): RequestView[] {
  const status: RequestView['status'] =
    call.state === 'open' ? 'sent' : call.state === 'done' ? 'done' : 'rejected'
  return call.kinds.map((kind) => ({
    id: `${call.id}:${kind}`,
    actionId: call.id,
    kind,
    status,
    note: '',
  }))
}

/** A client for one table. Call `start()` to begin polling. */
export function createTableServices(deps: TableServicesDeps): TableServices {
  const random = deps.random ?? Math.random
  const base = deps.base ?? ''
  const listeners = new Set<() => void>()
  let server: GuestTableState | null = null
  /** When `server` came: its bill's `readAgoSeconds` was the age then, so the age grows from it. */
  let serverAt = 0
  /** When the bill screen last asked for the whole state for its reading's age, or null. */
  let ageAskedAt: number | null = null
  let pending: Pending[] = []
  let retired = false
  let lastAnswerAt = deps.now()
  /** When the oldest request still without an answer went out, or null: nothing is outstanding. */
  let awaitingSince: number | null = null
  /** Counts the location stops: a poll that went out before one has its answer discarded. */
  let generation = 0
  /** Turns `offline` on at the 10 s mark when no request ends to compute it (RR-51). */
  let cancelWatch: (() => void) | null = null
  /**
   * A Send of this phone whose answer was lost, and when. The table's sent orders carry no action id,
   * so this phone's order cannot be told from another's: only the hold's time limit lets go.
   */
  let lost: { readonly at: number } | null = null
  /** The screen the face says is open, or null: the default cadence. */
  let screen: GuestScreen | null = null
  let failures = 0
  /** The gap of the last `unchanged` answer of an idle table (P25); 0 after a change or a tap. */
  let idleMs = 0
  let running = false
  let cancelTimer: (() => void) | null = null
  let polling = false
  let state: ServiceState = EMPTY_SERVICE_STATE
  /** The next poll asks for the whole state: the location changed under an unchanged version. */
  let whole = false
  let pass: string | null = deps.memory?.get(PASS_KEY) ?? null
  const durable = deps.durable ?? deps.memory
  /** This phone's payment handle and what the last poll of its payment answered. */
  let handle: string | null = readHandle()
  // An address outlives no handle: one whose handle expired or never held is forgotten at once
  // (the memory cannot list its keys, so another table's stale address waits for its own visit).
  if (handle === null) durable?.remove(payEmailKey(deps.code))
  /** The address this phone gave with its payment, for the Paid screen's line (#186). */
  let receiptEmail: string | null =
    handle === null ? null : (durable?.get(payEmailKey(deps.code)) ?? null)
  /** A payment not over yet whose screen the guest sent away with "Back to the bill". */
  let hidden: Dismissed | null = null
  let payment: GuestPaymentAnswer | null = null
  let cancelPayTimer: (() => void) | null = null
  let payPolling = false
  let recentNoted: string | null = null
  /** This phone's handle on its part of the table's share. */
  let shareHandle: string | null = readShareHandle()
  /** The table's share as the last state answer carried it (#596), or null. */
  let share: GuestTableShare | null = null
  /** Counts the share commands answered: a poll that went out before one knows nothing of it. */
  let shareCommands = 0
  /** The share the guest sent away with "Back to the bill", while it has not moved since. */
  let shareHidden: Dismissed | null = null
  let prompt: LocationView['prompt'] = 'none'
  /** The sent orders this phone's Sends made. */
  const mine = new Set<string>()
  /** The edit kept while the consent screen is up, with its tap's time. */
  let waiting: { readonly command: GuestCommand; readonly tappedAt: number } | null = null

  /** The guest's answer this service day (kept with its end and the consent text's version). */
  function consent(): Consent {
    const key = consentKey()
    const kept = key === null ? null : durable?.get(key)
    if (key === null || kept == null) return 'unknown'
    const [answer, version, until] = kept.split(':')
    if (version !== LOCATION_CONSENT_VERSION || !(Number(until) > deps.now())) {
      durable?.remove(key)
      return 'unknown'
    }
    return answer === 'allowed' || answer === 'declined' ? answer : 'unknown'
  }

  /** The answer's key at this venue; none before the server has named the venue. */
  function consentKey(): string | null {
    return server === null ? null : `${CONSENT_KEY}:${server.location.venueName}`
  }

  function remember(answer: 'allowed' | 'declined'): void {
    const key = consentKey()
    if (key === null) return
    const dayEnds = deps.now() + (server?.location.dayEndsInSeconds ?? 0) * 1000
    durable?.set(key, `${answer}:${LOCATION_CONSENT_VERSION}:${dayEnds}`)
  }

  function keepPass(next: string | null): void {
    pass = next
    if (next === null) deps.memory?.remove(PASS_KEY)
    else deps.memory?.set(PASS_KEY, next)
  }

  // Offline is about 10 s without an answer to a request that went out (or keeps failing), never the
  // idle gap before the next scheduled poll.
  const offline = () =>
    running && awaitingSince !== null && deps.now() - awaitingSince > OFFLINE_AFTER_MS

  /** Notes an answer from the server: nothing is awaited any more, and the watch is let go. */
  function answered(): void {
    lastAnswerAt = deps.now()
    awaitingSince = null
    cancelWatch?.()
    cancelWatch = null
  }

  function armWatch(): void {
    cancelWatch?.()
    cancelWatch = running
      ? deps.setTimer(
          () => {
            cancelWatch = null
            recompute()
          },
          OFFLINE_AFTER_MS + 1,
          'guard',
        )
      : null
  }

  /**
   * Waits for `work` at most `REQUEST_TIMEOUT_MS`: after that it gives up (and calls `abort`) even
   * when the request ignores the abort, so nothing waits on a stalled connection for a minute.
   */
  function guarded<T>(work: Promise<T>, abort: () => void = () => {}): Promise<T> {
    let cancel = () => {}
    const timedOut = new Promise<never>((_, reject) => {
      cancel = deps.setTimer(
        () => {
          abort()
          reject(new Error('no answer in time'))
        },
        REQUEST_TIMEOUT_MS,
        'guard',
      )
    })
    return Promise.race([work, timedOut]).finally(cancel)
  }

  /** A request of the guest API that gives up after about 10 s. */
  function request(url: string, init: RequestInit): Promise<Response> {
    // The first request with no answer yet starts the clock, and the watch turns offline on with it.
    if (awaitingSince === null) {
      awaitingSince = deps.now()
      armWatch()
    }
    const controller = new AbortController()
    return guarded(deps.fetch(url, { ...init, signal: controller.signal }), () =>
      controller.abort(),
    )
  }

  /** A response's JSON, with the same limit: the body can stall after the headers came. */
  const readJson = (response: Response): Promise<unknown> => guarded(response.json())

  /** Lets go of a lost Send once its hold is over and a poll answered since (or it showed up). */
  function releaseLost(): void {
    if (lost !== null && deps.now() - lost.at >= LOST_SEND_HOLD_MS && lastAnswerAt > lost.at) {
      lost = null
    }
  }

  /** The handle kept for this table, unless the service day it was kept for has ended. */
  function readHandle(): string | null {
    const kept = durable?.get(payHandleKey(deps.code))
    if (kept == null) return null
    const [value, until] = kept.split('|')
    if (value === undefined || !(Number(until) > deps.now())) {
      durable?.remove(payHandleKey(deps.code))
      return null
    }
    return PAYMENT_HANDLE_PATTERN.test(value) ? value : null
  }

  /** The last payment this phone was paid for, from the durable memory. */
  function recent(): PayingView['recent'] {
    const kept = durable?.get(payRecentKey(deps.code))
    if (kept == null) return null
    const [, amount, at, billPaid] = kept.split(':')
    const amountMinor = Number(amount)
    const startedAt = Number(at)
    if (!Number.isSafeInteger(amountMinor) || !Number.isFinite(startedAt)) return null
    const billPaidAt = Number(billPaid)
    return {
      amountMinor,
      agoSeconds: Math.max(0, Math.round((deps.now() - startedAt) / 1000)),
      ...(Number.isFinite(billPaidAt) && billPaidAt > 0 ? { billPaidAt } : {}),
    }
  }

  function payingView(from: GuestTableState): PayingView {
    return {
      state: from.ordering.paying,
      minCardMinor: from.ordering.minCardMinor,
      processor: processorName(from.ordering.payingProvider),
      venueName: from.location.venueName,
      legal: from.ordering.payingLegal,
      electronicReceipt: from.ordering.receiptEmail,
      recent: recent(),
    }
  }

  /** Keeps the handle until the service day ends, or forgets it. */
  function keepHandle(next: string | null): void {
    handle = next
    hidden = null
    if (next === null) {
      durable?.remove(payHandleKey(deps.code))
      durable?.remove(payEmailKey(deps.code))
      receiptEmail = null
      return
    }
    const hours = DEFAULT_KEEP_HOURS * 3_600
    const seconds = Math.max(60, server?.location.dayEndsInSeconds ?? hours)
    durable?.set(payHandleKey(deps.code), `${next}|${deps.now() + seconds * 1000}`)
  }

  /** Notes the payment once it is paid, for the "same amount" check (D127). */
  function noteRecent(answer: GuestPaymentAnswer): void {
    if (answer.amountMinor === null || answer.state !== 'captured') return
    if (recentNoted === answer.id) return
    recentNoted = answer.id
    // A whole-bill payment also keeps when it was confirmed, so the header keeps "settling" after
    // the receipt is dismissed (#586).
    const confirmed = answer.mode === 'bill' ? Date.parse(answer.paidAt ?? '') : Number.NaN
    const billPaid = Number.isFinite(confirmed) ? confirmed : 0
    durable?.set(
      payRecentKey(deps.code),
      `${answer.id}:${answer.amountMinor}:${deps.now()}:${billPaid}`,
    )
  }

  /** How this phone's payment stands, for the screen the guest sent away. */
  function paymentShown(answer: GuestPaymentAnswer): Dismissed {
    return dismissed(answer, payScreen(paymentViewOf(answer, receiptEmail)))
  }

  /** The payment is the one the guest sent away, and it has nothing new to say since. */
  function isHidden(answer: GuestPaymentAnswer): boolean {
    return saysNothingNew(hidden, paymentShown(answer))
  }

  function schedulePay(ms: number): void {
    cancelPayTimer?.()
    cancelPayTimer = running && handle !== null ? deps.setTimer(pollPayment, ms) : null
  }

  /** Reads this phone's payment by its handle until it is final. */
  async function pollPayment(): Promise<void> {
    if (!running || retired || payPolling || handle === null) return
    payPolling = true
    let wait: number | null = null
    try {
      const response = await request(`${base}/api/guest/payment`, {
        method: 'GET',
        headers: { ...headers(), [GUEST_PAYMENT_HEADER]: handle },
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      // Any answer below 500, a refusal too, means the phone is online (D121, C3).
      if (response.status < 500) answered()
      if (response.status === 401) {
        retired = true
      } else if (response.status === 404) {
        // The payment is not known (its day ended, or another table's): the phone forgets it.
        payment = null
        keepHandle(null)
      } else if (!response.ok) {
        wait = backoff(retryAfterOf(response))
      } else {
        const answer = GuestPaymentAnswerSchema.parse(await readJson(response))
        failures = 0
        payment = answer
        noteRecent(answer)
        if (paymentIsFinal(paymentViewOf(answer, receiptEmail))) {
          schedule(0)
          // The guest already read this ending while the card was being let go (#1290): it is over.
          if (isHidden(answer)) {
            payment = null
            keepHandle(null)
          }
        }
        // Unconfirmed is read on: a manager's answer moves it to captured or released.
        else wait = jitter(answer.next)
      }
    } catch {
      wait = backoff(null)
    } finally {
      payPolling = false
    }
    recompute()
    if (wait !== null) schedulePay(wait)
  }

  /** The handle of this phone's part of the share, unless the day it was kept for has ended. */
  function readShareHandle(): string | null {
    const kept = durable?.get(shareHandleKey(deps.code))
    if (kept == null) return null
    const [value, until] = kept.split('|')
    if (value === undefined || !(Number(until) > deps.now())) {
      durable?.remove(shareHandleKey(deps.code))
      return null
    }
    return PAYMENT_HANDLE_PATTERN.test(value) ? value : null
  }

  /** Keeps the share's handle until the service day ends, or forgets it. */
  function keepShareHandle(next: string | null): void {
    shareHandle = next
    if (next === null) {
      durable?.remove(shareHandleKey(deps.code))
      return
    }
    const hours = DEFAULT_KEEP_HOURS * 3_600
    const seconds = Math.max(60, server?.location.dayEndsInSeconds ?? hours)
    durable?.set(shareHandleKey(deps.code), `${next}|${deps.now() + seconds * 1000}`)
  }

  /** How the table's share stands, for the screen the guest sent away. */
  function shareShown(answer: GuestTableShare): Dismissed {
    return dismissed(answer, shareScreen(shareViewOf(answer)), answer.mine?.stopped)
  }

  /** The share is the one the guest sent away, and it has nothing new to say since. */
  function isShareHidden(answer: GuestTableShare): boolean {
    return saysNothingNew(shareHidden, shareShown(answer))
  }

  /** The table's share as a state answer carries it (#596): absent means the table has none. */
  function takeShare(next: GuestTableShare | undefined): void {
    share = next ?? null
    if (share === null) shareHidden = null
    // No share, or none of ours in it: the part this phone held is not known any more (its day
    // ended, or another table's).
    if (share?.mine == null && shareHandle !== null) keepShareHandle(null)
  }

  /**
   * A final payment made in a sitting that is no longer the table's open one (#569): its receipt is
   * somebody else's, so the phone lets it go. Nothing is said of an ended sitting without the
   * server's own sitting to compare, and a payment still moving is never dropped.
   */
  function ofEndedSitting(answer: GuestPaymentAnswer): boolean {
    const open = server?.sitting
    return (
      open != null &&
      answer.sitting !== undefined &&
      answer.sitting !== open &&
      paymentIsFinal(paymentViewOf(answer, receiptEmail))
    )
  }

  function recompute(): void {
    const now = deps.now()
    releaseLost()
    if (payment !== null && ofEndedSitting(payment)) {
      payment = null
      keepHandle(null)
      cancelPayTimer?.()
      cancelPayTimer = null
    }
    state = {
      ...EMPTY_SERVICE_STATE,
      revision: server?.version ?? 0,
      tableBill: server === null ? null : tableBillOf(server.bill, serverAt, now),
      tableGroup: server === null ? null : tableGroupOf(server.group),
      paying: server === null || retired ? null : payingView(server),
      payment: payment === null || isHidden(payment) ? null : paymentViewOf(payment, receiptEmail),
      share: share === null || isShareHidden(share) ? null : shareViewOf(share),
      order: server?.order == null ? null : orderView(server.order, pending, now),
      requests: server?.waiterCall == null ? [] : requestsOf(server.waiterCall),
      ordering: retired
        ? { state: 'closed', retired: true }
        : server === null
          ? null
          : {
              state: server.ordering.state,
              notesAndOptions: server.ordering.notesAndOptions,
              payFirst: server.ordering.payFirst,
              tips: server.ordering.tips,
              sharing: server.ordering.sharing,
              night: server.ordering.night,
              ...(server.ordering.movedAway === true ? { movedAway: true as const } : {}),
            },
      offline: offline(),
      sendLost: lost === null ? null : { ref: null },
      sentOrders: (server?.sentOrders ?? []).map(
        (sent): SentOrderView => ({
          id: sent.id,
          state: sent.state,
          reason: sent.reason,
          ref: sent.ref,
          lines: sent.lines,
          sentAt: now - sent.sentAgoSeconds * 1000,
          settledAt: sent.settledAgoSeconds == null ? null : now - sent.settledAgoSeconds * 1000,
          sentClock: sent.sentClock,
          mine: mine.has(sent.id),
          ...(sent.unpaid === true ? { unpaid: true as const } : {}),
          ...(sent.priceChanges === undefined ? {} : { priceChanges: sent.priceChanges }),
        }),
      ),
      location:
        server === null || server.location.state === 'off'
          ? null
          : {
              state: server.location.state,
              prompt,
              consent: consent(),
              venueName: server.location.venueName,
              privacyUrl: server.location.privacyUrl,
            },
    }
    for (const listener of listeners) listener()
  }

  function headers(): Record<string, string> {
    return {
      Authorization: `${TABLE_AUTH_SCHEME} ${deps.code}`,
      [GUEST_NIGHT_HEADER]: GUEST_NIGHT_KNOWN,
      [GUEST_STOPS_HEADER]: GUEST_STOPS_KNOWN,
      ...(pass === null ? {} : { [GUEST_PASS_HEADER]: pass }),
    }
  }

  /**
   * The screen the polls are for: what the face says is open (the bill, the bag), else the order's
   * cadence while anyone at the table is ordering.
   */
  function view(): GuestApiView {
    if (screen === 'bill') return 'bill'
    if (screen === 'bag') return 'order'
    return (server?.order?.lines.length ?? 0) > 0 || pending.length > 0 ? 'order' : 'menu'
  }

  function accept(next: GuestTableState): void {
    if (server !== null && next.version < server.version) return
    server = next
    serverAt = deps.now()
    // The server saw no pass that holds: the one kept is dead (its sitting ended, or the code).
    if (next.location.state === 'needed' && pass !== null) keepPass(null)
  }

  /**
   * A sent order of this table is on its way to the POS, a share of its bill is on (its parts move under
   * an unchanged version), or this phone's edit or payment is out.
   */
  function busy(): boolean {
    if (pending.length > 0) return true
    if (
      payment !== null &&
      !letGo(payment.stopped) &&
      !paymentIsFinal(paymentViewOf(payment, receiptEmail))
    ) {
      return true
    }
    // A share's states are a payment's, and final where a payment's is.
    if (
      share !== null &&
      !isShareHidden(share) &&
      !letGo(share.stopped) &&
      !paymentIsFinal({ state: share.state } as PaymentView)
    ) {
      return true
    }
    return (
      server?.sentOrders.some((o) => o.state === 'sending' || o.state === 'awaiting_approval') ===
      true
    )
  }

  function schedule(ms: number): void {
    cancelTimer?.()
    cancelTimer = running ? deps.setTimer(poll, ms) : null
  }

  /** ±10% on a fast poll's wait (#596): a table's phones would else ask in step. */
  function jitter(ms: number): number {
    return ms > 0 && ms <= FAST_POLL_MS ? ms * (0.9 + random() * 0.2) : ms
  }

  function backoff(retryAfterSeconds: number | null): number {
    const step = POLL_BACKOFF_MS[Math.min(failures, POLL_BACKOFF_MS.length - 1)] ?? 30_000
    failures += 1
    const jittered = step * (0.8 + random() * 0.4)
    return Math.max(jittered, (retryAfterSeconds ?? 0) * 1000)
  }

  /**
   * On the bill, whether this poll asks for the whole state for the reading's age (lane 3 S7): the
   * reading shown is older than core's `FRESH_READING_MS`, past which the server reads the bill
   * again, and no whole answer came for it in as long. An `unchanged` answer carries no age, so
   * without it a new reading of the same bill never shows. A failed ask leaves nothing stamped,
   * so the next poll asks again.
   */
  function ageDue(asked: GuestApiView): boolean {
    if (asked !== 'bill' || server?.bill == null) return false
    const now = deps.now()
    const age = now - (serverAt - server.bill.readAgoSeconds * 1000)
    if (age <= BILL_AGE_REFRESH_MS) return false
    return ageAskedAt === null || now - ageAskedAt >= BILL_AGE_REFRESH_MS
  }

  async function poll(): Promise<void> {
    if (!running || retired || polling) return
    polling = true
    let wait: number
    const asked = view()
    const born = generation
    try {
      const forAge = server !== null && !whole && ageDue(asked)
      const since = server === null || whole || forAge ? '' : `&since=${server.version}`
      whole = false
      const sharesBefore = shareCommands
      const response = await request(`${base}/api/guest/state?view=${asked}${since}`, {
        method: 'GET',
        headers: {
          ...headers(),
          ...(shareHandle === null ? {} : { [GUEST_PAYMENT_HEADER]: shareHandle }),
        },
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      if (response.status === 401) {
        retired = true
        recompute()
        return
      }
      if (!response.ok) {
        // A refusal is an answer; only a 5xx or no answer at all counts toward offline (C3).
        if (response.status < 500) answered()
        wait = backoff(retryAfterOf(response))
      } else {
        const answer = GuestStateAnswerSchema.parse(await readJson(response))
        failures = 0
        answered()
        // Stamped only once the whole answer came: a failed ask is asked again at the next poll.
        if (forAge) ageAskedAt = deps.now()
        if (born !== generation) {
          // The location check was stopped while this poll was out: its answer is of the old pass,
          // so it is dropped and the whole state is asked for again at once.
          whole = true
          wait = 0
        } else {
          // An edit on its way brings its own fresh state; a poll from before it would draw it twice.
          if (!answer.unchanged && pending.length === 0) accept(answer)
          if (!answer.unchanged) idleMs = 0
          // A share command answered while this poll was out: its share is of before, and would
          // drop the part just taken. The next one, at once, knows of it.
          const stale = sharesBefore !== shareCommands
          if (!stale) takeShare(answer.share)
          if (
            answer.unchanged &&
            server !== null &&
            (answer.location !== server.location.state ||
              answer.night !== server.ordering.night.state ||
              answer.groupKey !== server.groupKey)
          ) {
            whole = true
            wait = 0
          } else {
            // The face opened another screen while this one was out: ask again for that one at once.
            wait = view() === asked && !stale ? answer.next : 0
            // Nothing changed and nothing is in flight: each quiet answer doubles the gap, up to 15 s.
            if (answer.unchanged && wait > 0 && !busy()) {
              idleMs = idleGap(idleMs, wait)
              wait = idleMs
            } else {
              idleMs = 0
            }
          }
        }
      }
    } catch {
      wait = backoff(null)
    } finally {
      polling = false
    }
    recompute()
    schedule(jitter(wait))
  }

  /**
   * A Pay or a split carries the party's prepaid credit as this phone was shown it (D180), and
   * whether it showed it taken off the picked lines (D181, `prepaidOffOf` on the lines it saw): the
   * server's knock refuses `bill_changed` where either moved since. The face never sets them.
   */
  function withPrepaid(command: GuestCommand): GuestCommand | (GuestCommand & PrepaidSeen) {
    if (command.kind !== 'pay.start' && command.kind !== 'share.start') return command
    const bill = server?.bill ?? null
    const itemsMinor = sumSignedMinor(command.seen.map((line) => line.amountMinor))
    return {
      ...command,
      prepaidMinor: bill?.prepaidMinor ?? 0,
      prepaidDeducts: prepaidOffOf(bill, itemsMinor) > 0,
    }
  }

  async function post(command: GuestCommand, ageMs: number, check: GuestCheck): Promise<Response> {
    return request(`${base}/api/guest/actions`, {
      method: 'POST',
      headers: {
        ...headers(),
        ...(BY_HANDLE.has(command.kind) && handle !== null
          ? { [GUEST_PAYMENT_HEADER]: handle }
          : {}),
        ...(BY_SHARE_HANDLE.has(command.kind) && shareHandle !== null
          ? { [GUEST_PAYMENT_HEADER]: shareHandle }
          : {}),
        [GUEST_PHONE_HEADER]: deps.phone,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        command: withPrepaid(command),
        ageMs,
        view: view(),
        ...(Object.keys(check).length === 0 ? {} : { check }),
      }),
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
  }

  /** Sends one command, with the phone's position when it has one for it. */
  async function send(
    command: GuestCommand,
    tappedAt: number,
    position: GuestPosition | null,
  ): Promise<CommandResult> {
    const edit = OPTIMISTIC.has(command.kind) ? editOf(command) : null
    if (edit !== null) {
      pending = [...pending, { actionId: command.actionId, edit }]
      recompute()
    }
    const settle = (result: CommandResult): CommandResult => {
      pending = pending.filter((entry) => entry.actionId !== command.actionId)
      recompute()
      return result
    }
    const answer = (
      status: CommandResult['status'],
      code: string | null,
      extra: Partial<CommandResult> = {},
    ): CommandResult => ({
      actionId: command.actionId,
      status,
      message: null,
      ref: null,
      code,
      ...extra,
    })

    /** The outcome is unknown: for a Send the order may already be in the POS (D120). */
    const unknown = (): CommandResult => {
      if (command.kind === 'order.send') {
        lost = { at: deps.now() }
      }
      return settle(answer('pending', ANSWER_LOST_CODE))
    }

    if (retired) return settle(answer('rejected', 'code_retired'))
    // A payment is named by the handle only this phone holds: without one there is nothing to name.
    if (BY_HANDLE.has(command.kind) && handle === null) {
      return settle(answer('rejected', 'unknown_payment'))
    }
    // The same for a part of the share: only the phone holding its handle can name it.
    if (BY_SHARE_HANDLE.has(command.kind) && shareHandle === null) {
      return settle(answer('rejected', 'unknown_payment'))
    }
    const check: { location?: GuestPosition; consentVersion?: string; humanToken?: string } = {}
    if (position !== null) {
      check.location = position
      check.consentVersion = LOCATION_CONSENT_VERSION
    }
    if ((command.kind === 'order.send' || PAY_LIKE.has(command.kind)) && deps.humanToken) {
      const action = PAY_LIKE.has(command.kind) ? TURNSTILE_PAY_ACTION : TURNSTILE_SEND_ACTION
      const token = await deps.humanToken(action).catch(() => null)
      if (token !== null) check.humanToken = token
    }
    let response: Response
    try {
      response = await post(command, Math.max(0, deps.now() - tappedAt), check)
    } catch {
      // The answer was lost: the edit may or may not be in. The next poll shows which.
      schedule(0)
      return unknown()
    }
    if (response.status === 401) {
      retired = true
      return settle(answer('rejected', 'code_retired'))
    }
    // A refusal below 500 is an answer (D121: offline means no answer; screen review 11-18, C3): the
    // phone is not offline, and Send and Pay stay open.
    if (response.status === 429) {
      answered()
      // The limit is this command's (a Pay's lasts up to 10 minutes): the poll keeps its own pace,
      // and a poll the table's own rate refuses waits out its own Retry-After.
      return settle(answer('rejected', 'rate_limited'))
    }
    if (!response.ok) {
      schedule(0)
      if (response.status >= 500) return unknown()
      answered()
      return settle(answer('rejected', null))
    }
    let body: GuestActionAnswer
    try {
      body = GuestActionAnswerSchema.parse(await readJson(response))
    } catch {
      schedule(0)
      return unknown()
    }
    answered()
    if (body.pass !== null) keepPass(body.pass)
    if (
      command.kind === 'order.send' &&
      body.result.status === 'accepted' &&
      body.result.subjectId !== null
    ) {
      mine.add(body.result.subjectId)
    }
    if (body.state !== null) accept(body.state)
    // The payment this phone started, by a Pay or by a Send with pay-first lines (#258, D113): its
    // handle is kept, and its payment is read until it is final.
    if (
      (command.kind === 'pay.start' ||
        (command.kind === 'order.send' && command.payFirst !== undefined)) &&
      body.handle !== null
    ) {
      keepHandle(body.handle)
      // The address the guest gave, kept as long as the handle (the line after Paid names it). A
      // Send takes none: the pay-first payment has no receipt field.
      receiptEmail = command.kind === 'pay.start' ? (command.receiptEmail ?? null) : null
      if (receiptEmail === null) durable?.remove(payEmailKey(deps.code))
      else durable?.set(payEmailKey(deps.code), receiptEmail)
      payment = null
      recentNoted = null
      schedulePay(0)
    } else if (command.kind === 'pay.returned' || command.kind === 'pay.cancel') {
      schedulePay(0)
    }
    // The part this phone took of the share (#544): its own handle comes with the accepted answer.
    // A command's answer carries no share, so every share command is followed by a poll at once
    // (a poll still out asks again when it comes back).
    if (command.kind.startsWith('share.')) {
      if (command.kind === 'share.hold' && body.handle !== null) keepShareHandle(body.handle)
      shareCommands += 1
      shareHidden = null
      if (running && !polling) schedule(0)
    }
    return settle(
      answer(body.result.status, body.result.code, {
        ref: body.result.ref,
        subjectId: body.result.subjectId,
        // An accepted Send whose pay-first part alone was refused (#293, DA-1).
        payFirstRefused: body.result.payFirstRefused,
        // A part of the share refused against what is left now (#987 item 7).
        ...(body.result.leftMinor == null ? {} : { leftMinor: body.result.leftMinor }),
        ...(body.result.priceChanges === undefined
          ? {}
          : { priceChanges: body.result.priceChanges }),
      }),
    )
  }

  /** Locates the phone and sends `command` again with its position; the failed screen on a miss. */
  async function locateAndSend(command: GuestCommand, tappedAt: number): Promise<CommandResult> {
    prompt = 'checking'
    recompute()
    const position = await (deps.locate?.() ?? Promise.resolve(null)).catch(() => null)
    if (position === null || position === LOCATION_BLOCKED) {
      // A browser that blocks location counts as a refusal: not asked again today (D119). The
      // guest's own "Allow location" tap still asks.
      if (position === LOCATION_BLOCKED) remember('declined')
      prompt = 'failed'
      recompute()
      return {
        actionId: command.actionId,
        status: 'rejected',
        message: null,
        ref: null,
        code: 'location_failed',
      }
    }
    const result = await send(command, tappedAt, position)
    prompt = result.code === 'location_failed' ? 'failed' : 'none'
    recompute()
    return result
  }

  async function dispatch(command: GuestCommand): Promise<CommandResult> {
    const refused = (status: CommandResult['status'], code: string): CommandResult => ({
      actionId: command.actionId,
      status,
      message: null,
      ref: null,
      code,
    })
    // Send and Pay are blocked while the phone is offline, never queued (D121); the bag stays editable.
    if ((command.kind === 'order.send' || command.kind === 'pay.start') && offline()) {
      return refused('rejected', OFFLINE_CODE)
    }
    // A Send whose answer was lost may be in the POS already: no second one until it shows up (D120).
    releaseLost()
    if (command.kind === 'order.send' && lost !== null) return refused('pending', ANSWER_LOST_CODE)
    const tappedAt = deps.now()
    // Any tap of the guest brings the fast gap back (P25).
    idleMs = 0
    if (running && !polling && !retired) schedule(FAST_POLL_MS)
    const result = await send(command, tappedAt, null)
    if (result.code !== 'location_needed' || !LOCATED.has(command.kind)) return result
    // The server needs the phone's location for this one (D122 §4).
    switch (consent()) {
      case 'allowed':
        return locateAndSend(command, tappedAt)
      case 'unknown':
        waiting = { command, tappedAt }
        prompt = 'consent'
        recompute()
        return result
      case 'declined':
        return result
    }
  }

  const location: LocationControls = {
    async allow() {
      remember('allowed')
      const kept = waiting
      waiting = null
      if (kept !== null) return locateAndSend(kept.command, kept.tappedAt)
      const check: GuestCommand = { kind: 'location.check', actionId: crypto.randomUUID() }
      const result = await locateAndSend(check, deps.now())
      return result.status === 'rejected' && result.code === 'location_failed' ? result : null
    },
    decline() {
      remember('declined')
      waiting = null
      prompt = 'none'
      recompute()
    },
    reopen() {
      // The answer is kept for the phone and the service day, but the pass is the tab's own (RR-89):
      // a new tab of a phone that already allowed has no pass, and its tap on "Allow location" only
      // finds the position again, with no second consent screen. After "Not now" or "Stop location
      // check" the screen comes back, as D122 says.
      if (consent() === 'allowed') {
        void location.allow()
        return
      }
      prompt = 'consent'
      recompute()
    },
    dismiss() {
      waiting = null
      prompt = 'none'
      recompute()
    },
    stop() {
      // "Stop location check" (D119): the pass goes, the choice is kept for the day as "Not now" is,
      // and the order and bill are hidden at once, as a phone with no pass has them (the next poll
      // asks for the whole state without the pass and confirms it).
      keepPass(null)
      remember('declined')
      generation += 1
      waiting = null
      prompt = 'none'
      if (server !== null) {
        server = {
          ...server,
          location: { ...server.location, state: 'needed', passSeconds: null },
          order: null,
          bill: null,
          sentOrders: [],
        }
      }
      whole = true
      schedule(0)
      recompute()
    },
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispatch,
    location,
    setScreen(next) {
      if (screen === next) return
      const before = view()
      screen = next
      // A screen that asks differently is asked for now (opening the bill reads it fresh, D111).
      idleMs = 0
      if (running && view() !== before && !polling) schedule(0)
      recompute()
    },
    refresh() {
      idleMs = 0
      if (running && !polling) schedule(0)
    },
    formValues() {
      if (payment?.form != null) {
        const { provider, values } = payment.form
        return { kind: 'payment', provider, values }
      }
      const mine = share?.mine?.form ?? null
      return mine === null ? null : { kind: 'share', provider: mine.provider, values: mine.values }
    },
    dismissPayment() {
      // "The venue is checking the payment" is not an end: the handle stays and the payment is read
      // on, and its screen comes back when the manager's answer moves it. The same for a payment
      // whose ending is said while its card is still being let go (#1290): a later truth must reach
      // the phone.
      if (
        payment !== null &&
        (payment.state === 'unconfirmed' ||
          (payment.stopped !== undefined && !paymentIsFinal(paymentViewOf(payment, receiptEmail))))
      ) {
        hidden = paymentShown(payment)
        recompute()
        return
      }
      payment = null
      keepHandle(null)
      cancelPayTimer?.()
      cancelPayTimer = null
      recompute()
    },
    dismissShare() {
      // The share is the table's, not this phone's: only its screen goes. It comes back by itself
      // when it moves (D72), and the polls go on, so the one another phone starts still shows.
      // A share still taking parts is never hidden here: hidden, the guest could not come back to it
      // until it moved. The face sets it aside itself and keeps "Back to paying together" on the bill as the
      // way back (#987 item 5). One whose card payments stopped takes no more parts (#1290).
      if (share === null) return
      const stopped = share.stopped !== undefined || share.mine?.stopped !== undefined
      if (share.state === 'awaiting_guest' && !stopped) return
      shareHidden = shareShown(share)
      recompute()
    },
    start() {
      if (running || retired) return
      running = true
      idleMs = 0
      answered()
      schedule(0)
      if (handle !== null) schedulePay(0)
      // Back from a redirect of the card form: the phone's word is a nudge (D127). It says which
      // form it was, so a part of the share is nudged with its own command.
      const returned = deps.memory?.get(PAY_RETURNED_KEY)
      const nudge =
        returned === 'share'
          ? shareHandle === null
            ? null
            : ('share.returned' as const)
          : returned == null || handle === null
            ? null
            : ('pay.returned' as const)
      // A word with no handle to go with it is left where it is: this tab holds no payment of its
      // own to nudge, and the page's own cleaning of the address is what wrote it.
      if (nudge !== null) {
        deps.memory?.remove(PAY_RETURNED_KEY)
        void dispatch({ kind: nudge, actionId: crypto.randomUUID() })
      }
    },
    stop() {
      running = false
      awaitingSince = null
      cancelWatch?.()
      cancelWatch = null
      cancelTimer?.()
      cancelTimer = null
      cancelPayTimer?.()
      cancelPayTimer = null
      recompute()
    },
  }
}

function retryAfterOf(response: Response): number | null {
  const value = Number(response.headers.get('retry-after'))
  return Number.isFinite(value) && value > 0 ? value : null
}
