// The guest API's one deep module (D121; design `2026-10-20-guest-api-design.md` §1–§8; tickets
// #75, #76). The routes `GET /api/guest/state` and `POST /api/guest/actions` are thin adapters:
// they read the headers and the body, call `guestState` or `guestAct`, and send what comes back.
// This module owns the order of the checks:
//
// 1. the code's shape, before the database (a wrong shape is `code_retired` at once);
// 2. the code's table, through the pinned lookup (`guestTableByCodeHash`), remembered for 30 s
//    as a hint only: the tenant it names is re-checked in every transaction against the code's
//    hash, so a re-issued or hidden code fails at once;
// 3. the table code's request rate (20 a second), and for a command the phone's own limits
//    (`guest-limits.ts`); a Send's first answer is looked up before them and before Turnstile;
// 4. for a located command (D118, D121, D122 §4: one that adds or changes an on-the-bill line, a
//    Send with on-the-bill lines, the phone's own "Allow location"): a location pass that holds,
//    or the position checked in memory and dropped, then a fresh pass. A Send also needs Turnstile
//    (fail closed; open only when siteverify itself is down, and counted). Removing a line and
//    Undo are never located, and neither is paying;
// 5. for a command: the action id's first answer, the tap's age, the code again, the pass's
//    sitting, the table's rate and the command itself, all inside `applyService`. A Send (#77)
//    first reads the table's menu (`loadSendMenu`) to price its lines, and an accepted one queues
//    the worker's `order-send` for the table (the sweep queues it again if that fails). An add is
//    refused before all that when its item isn't one of the venue's (`itemsOfVenue`);
// 6. the answer: the server's view projected to what a phone may see (`GuestTableState`), run
//    through the forbidden-values walk (rule 3) before it leaves. Where the venue checks location,
//    a phone without a pass that holds sees no order, no sent orders and no bill.
//
// The position is never written, logged, returned or passed on: it lives in this request's memory
// for the circle test and nothing else.
//
// Time alone changes the order too (an Undo closing, an idle order set aside): a read past the
// order's next change runs `order.tidy` first, so every phone sees it at its next poll (design §6,
// `next_change_at`). The web never calls a POS: opening the bill queues a fresh reading for the
// worker when the shared one is older than 15 s (`wantsFreshReading`, #74).
//
// Paying (#110, D127): `pay.start` takes the phone's limits (one Pay per 15 s, five per 10 minutes,
// one open payment), then Turnstile, then the engine; its answer carries a fresh payment handle,
// of which only the sha-256 goes further. `pay.returned` and `pay.cancel` name the payment by that
// handle. Each queues the worker's next step. `guestPayment` answers the paying phone alone: the
// form's values, the one provider value a guest answer carries, are in no other answer (the walk).
//
// Sharing the bill by amount (#543, D160 §3): `share.start` and `share.hold` take the same limits and
// Turnstile as a Pay. The share belongs to the table, not to a phone: its start's handle is made and
// dropped. Each hold gets its own handle, which `share.withdraw` and `share.returned` name.
// The state answer carries the share to every phone of the table and of its linked group, where
// sharing and paying are on, and to a phone holding a part of it whatever they say since (#596);
// `guestShare` answers the same for the pages loaded before that. The form's values go only to the
// phone holding that hold's handle.

import { createHash, randomBytes, randomUUID } from 'node:crypto'

import {
  billReadings,
  type DbPool,
  guestTableByCodeHash,
  paymentHolds,
  paymentLines,
  paymentRefunds,
  paymentSteps,
  payments,
  type ReadTx,
  sentOrders,
  sittings,
  tableOrders,
  venues,
  withTenant,
  withTenantAtOneMoment,
} from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
} from 'drizzle-orm'

import { itemsOfVenue } from '../apply/unplaced'
import { type GuestEventInput, recordEvents } from '../events'
import { TABLE_TOKEN_PATTERN } from '../guest-files'
import { isId } from '../ids'
import { type LegalDetails, readLegalDetails } from '../legal-details'
import { GROUP_LABEL_MAX, GROUP_TABLES_MAX } from '../linked-group-limits'
import type { Locale, LocalizedText } from '../locales'
import {
  type GuestPosition,
  LOCATION_CONSENT_VERSION,
  locationPassExpiry,
  locationVerdict,
} from '../location-check'
import { shareRestMinor, sumSignedMinor } from '../money'
import { type OrderingSettings, readOrderingSettings } from '../ordering-settings'
import { readPayFirstSettings } from '../pay-first-settings'
import { CARD_FLOOR_MINOR, readPayingSettings, smallestCardMinor } from '../paying-settings'
import { FAST_POLL_MS } from '../poll-cadence'
import { hashTableCode } from '../qr'
import { serviceDate, wallClock } from '../service-day'
import { type GuestNight, guestNight, tableNight } from '../service-hours'
import { orderFromRow, UNDO_WINDOW_MS } from '../table-order'
import type { CallWaiterKind } from '../theme'
import { applyService } from './apply-service'
import {
  type BillView,
  billBackendValues,
  forbiddenPaths,
  parseStoredBills,
  wantsFreshReading,
} from './bill'
import type { ServiceContext } from './context'
import {
  claimedOf,
  partOf,
  pays,
  SHARE_ACTIVE_HOLD_STATES,
  SHARE_REFUNDED,
  shareShort,
} from './group-payment'
import { GuestLimiter, type GuestLimitName, type LimitAnswer } from './guest-limits'
import { type GuestHoldStop, type GuestStop, paymentStop, shareStop } from './guest-stopped'
import {
  type LocationPassClaims,
  openLocationPass,
  passHolds,
  sealLocationPass,
} from './location-pass'
import { paidTwice } from './paid-twice'
import { chargedAfterLetGo, isFinalPaymentState, moneyTaken, type PAY_REFUSALS } from './pay'
import { type PayFirstState, type PayingState, payingStateOf } from './pay-first'
import { loadPayingConnection } from './payment-connection'
import { tablePaymentOnly } from './payment-kind'
import { paymentNumberOf } from './payment-number'
import { newPricesOfPayment, type PriceChangedWhilePaying } from './price-while-paying'
import {
  type GroupRead,
  readTableState,
  sharingOffered,
  type TableStateRead,
  type TableStateUnchanged,
} from './read'
import {
  cardRefundsHeldSql,
  refundHeld,
  refundMadeInFull,
  refundNotKnown,
  refundResultColumns,
  refundsHeldSql,
  standingAnswer,
} from './refund-result'
import type { PriceChange, Refused, ServiceResult } from './results'
import { loadSendMenu } from './send-menu'
import { cardRefundFailed, cardRefundNotKnown } from './share-refund-state'
import { readTableCapabilities } from './table-capabilities'

/** The screens a phone polls from (design §6): the menu polls slower than the order and the bill. */
export const GUEST_VIEWS = ['menu', 'order', 'bill'] as const

/** One screen. */
export type GuestView = (typeof GUEST_VIEWS)[number]

/** The poll cadence (D121, design §6): 2 s on the order and the bill or while a Send is in flight. */
export const GUEST_POLL_MS = { fast: FAST_POLL_MS, menu: 10_000 } as const

/**
 * How long a sent order that ended stays in the state (D122 §2: 15 minutes). One waiting for the
 * bar's approval has not ended for the guest: its card stays, as Restro sets no time limit (D116).
 */
const ENDED_SENT_ORDER_MS = 15 * 60_000

/** How long a waiter call that ended (handled, lapsed) stays in the state, so a phone sees it. */
const ENDED_WAITER_CALL_MS = 5 * 60_000

/** One line of the order as a phone sees it: no price, no name. */
export interface GuestOrderLine {
  readonly id: string
  readonly itemId: string
  readonly optionIds: readonly string[]
  readonly qty: number
  readonly note: string
  readonly rev: number
  /** Paid with the table's bill or before it is sent (pay first, part 2). */
  readonly mode: 'on_bill' | 'pay_first'
  /** The payment that holds the line, or null. */
  readonly held: string | null
}

/**
 * Where the phone stands with the location check (#76): `off` at a venue without it, `held` with a
 * pass that holds, `needed` without one (the order and the bill are then left out).
 */
export type GuestLocationState = 'off' | 'needed' | 'held'

/** The location part of a phone's state. */
export interface GuestLocation {
  readonly state: GuestLocationState
  /** Seconds the pass still lasts, or null without one. */
  readonly passSeconds: number | null
  /** Seconds to the end of the venue's service day: how long a phone remembers its consent. */
  readonly dayEndsInSeconds: number
  /** The venue's name, which the consent text names ("[Venue] and Restro check…"). */
  readonly venueName: string
  /**
   * The venue's privacy notice, a full `https://` link, where the venue checks location: the
   * consent text ends with it (D119, D121), whatever paying is (`payingLegal` is another thing:
   * it travels only while paying is offered). Null without one (the venue has not filled in its
   * legal details) or where the venue does not check.
   */
  readonly privacyUrl: string | null
}

/** What a phone may see of its table (design §3, with D122's words). */
export interface GuestTableState {
  readonly unchanged: false
  readonly version: number
  /** Milliseconds to the next poll. */
  readonly next: number
  readonly table: { readonly label: string }
  /** The open sitting's id while the phone is let see it, else null (#569). */
  readonly sitting?: string | null
  /** The table's share of the bill (#596); absent where it has none. */
  readonly share?: GuestTableShare
  /**
   * `notesAndOptions`: notes and options reach the POS's ticket (#78); else the template draws no
   * note field, and items that must have options are ordered from the waiter.
   */
  readonly ordering: {
    readonly state: 'on' | 'paused' | 'closed'
    /**
     * Staff moved the party away from this table (P22): its bill stayed here. The phone says so
     * and shows no amount. Absent otherwise; no ids, the table's own label is in `table`.
     */
    readonly movedAway?: true
    /**
     * The bill here was paid by a payment made at another table of the party (#545, D160 §2): the
     * phone says it was paid, not that nothing was ordered. Absent otherwise; no ids, no payer.
     */
    readonly paidTogether?: true
    readonly notesAndOptions: boolean
    /** A tip can be given when paying here (D127: the POS records it on the receipt); else none. */
    readonly tips: boolean
    /**
     * The bill can be shared by amount here (D160 2.8): the table's POS closes one bill with
     * several card payments and guests here don't pay before they order. The phone offers "Split
     * the amount" only then.
     */
    readonly sharing: boolean
    /** An email for the venue's electronic receipt can be given when paying here (D127, #186). */
    readonly receiptEmail: boolean
    /**
     * The table's night (#82, #1338): "Last orders at 04:30", "closed for tonight", opening later,
     * or not open at all. A table staff opened outside opening hours reads `open`.
     */
    readonly night: GuestNight
    /** Whether pay-first items can be paid at Send here now (#113, #114); no ids. */
    readonly payFirst: PayFirstState
    /**
     * Paying on the bill (#114): `on`, `paused` or `off`, with no ids; the phone shows Pay greyed
     * or "Ask your waiter to pay" from it. The server refuses a Pay either way.
     */
    readonly paying: PayingState
    /** The provider's kind (a public word) when paying is offered, so the screen names it. */
    readonly payingProvider: string | null
    /**
     * The venue's legal details while paying is offered (#198, D127 log 1.6): who the payment is
     * processed for. Public fields only: the legal name, ЕИК, registered address and the privacy
     * notice link.
     */
    readonly payingLegal: LegalDetails | null
    /** The smallest card payment here, in minor units: Pay is greyed below it. */
    readonly minCardMinor: number
  }
  readonly location: GuestLocation
  /** The table's order; null without a pass where the venue checks location (D122 §4). */
  readonly order: {
    readonly lines: readonly GuestOrderLine[]
    /** Removed lines while their Undo lasts. */
    readonly removed: readonly {
      readonly id: string
      readonly itemId: string
      readonly optionIds: readonly string[]
      readonly qty: number
      readonly note: string
      readonly undoSeconds: number
    }[]
    /** The order set aside when it went idle ("Earlier order · Restore"), or null. */
    readonly earlier: {
      /** What `order.restore` names (milliseconds since the epoch). */
      readonly setAsideAt: number
      readonly setAsideAgoSeconds: number
      readonly lines: readonly Omit<GuestOrderLine, 'rev' | 'held'>[]
    } | null
  } | null
  /** The sitting's sent orders in flight or ended in the last 15 minutes, newest first. */
  readonly sentOrders: readonly {
    readonly id: string
    readonly state: 'sending' | 'awaiting_approval' | 'added' | 'not_sent' | 'unconfirmed'
    readonly reason: string | null
    /** The short reference a waiter reads (K7Q). */
    readonly ref: string
    /** What was sent, for "Show this to your waiter" (the face names the items from the menu). */
    readonly lines: readonly {
      readonly itemId: string
      readonly optionIds: readonly string[]
      readonly qty: number
      /** The POS said this item ran out, so the order ended Not sent (#80). */
      readonly outOfStock?: true
    }[]
    /**
     * The POS's new prices beside the ones the guest saw, where the order ended Not sent for them
     * (`price_changed`, D222): what the phone asks before it sends again.
     */
    readonly priceChanges?: readonly PriceChange[]
    /** Seconds since it was sent. */
    readonly sentAgoSeconds: number
    /** Seconds since the sent order settled (the POS took it, or it ended); null while in flight. */
    readonly settledAgoSeconds: number | null
    /** When it was sent on the venue's clock ("19:42"), for "Show this to your waiter". */
    readonly sentClock: string
    /** A pay-first sent order that is on the POS but whose card was not charged ("No receipt", #114). */
    readonly unpaid?: true
  }[]
  /**
   * The table's latest waiter call while it is open, and for a few minutes after it was handled
   * or lapsed; null otherwise (#81). Not hidden by the location check: a call is not located.
   */
  readonly waiterCall: {
    readonly id: string
    readonly state: 'open' | 'done' | 'lapsed'
    /** What the table asked for (#180), in the venue's list order. */
    readonly kinds: readonly CallWaiterKind[]
    readonly calledAgoSeconds: number
  } | null
  /**
   * The key of the table's linked group (#319): it changes whenever the group's bill may have, and
   * is 0 where the table is in no group. A phone holding another key asks for the whole state.
   */
  readonly groupKey: number
  /** The table's bill as the last complete reading showed it, or null. */
  readonly bill: {
    readonly readAgoSeconds: number
    /** When the reading was made, on the server's clock (an ISO instant), for the phone to compare with a payment's `paidAt` (#586). */
    readonly readAt?: string
    readonly complete: boolean
    readonly currency: string | null
    readonly totalMinor: number
    readonly paidMinor: number
    readonly owedMinor: number
    readonly parts: readonly GuestBillPart[]
    /** The lines paid in the app in this sitting (D127 1.2): never who paid. */
    readonly paidLines: readonly GuestPaidLine[]
    /**
     * The party's prepaid credit (D180), minor units: paying in the app leaves at least this much
     * of the party's open lines for the waiter's bill. Only the amount (rule 3). Absent is none.
     */
    readonly prepaidMinor?: number
    /**
     * The credit comes off the bill when the picked lines are worth at least it (D181): the phone
     * shows "Prepaid at booking" taken off, and the amount less it. Only a flag. Absent is not.
     */
    readonly prepaidOffBill?: true
  } | null
  /**
   * The linked group's bill where the table is in one (#319, D160 §1): every member table's lines
   * under its own heading and one total. Beside `bill`, not in it, so it shows while this table
   * has no reading of its own yet; `bill` stays what this table's Pay reads (each table still pays
   * its own). Null where the table is in no group or the phone may not see the bill.
   */
  readonly group: GuestGroupBill | null
}

/** One POS bill of a table as a phone sees it. */
export interface GuestBillPart {
  readonly id: string
  readonly beingPaid: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  readonly lines: readonly {
    readonly id: string
    /** Our item's name; null is "Other item", worded by the shell. */
    readonly name: LocalizedText | null
    readonly quantity: string
    readonly amountMinor: number
    /** In a payment that isn't final (D127 2.4): no payer, amount or timer. */
    readonly beingPaid: boolean
  }[]
}

/** A line paid in the app in a sitting (D127 1.2): never who paid. */
export interface GuestPaidLine {
  /** The line's name per language; null is "Other item", worded by the shell. */
  readonly name: LocalizedText | null
  readonly quantity: string
  readonly amountMinor: number
  /** Restro's own refund of the line (148): being sent, refunded, or did not go through. */
  readonly refund?: 'sending' | 'refunded' | 'failed'
}

/** One member table of a linked group's bill, under its own heading. No id: nothing acts on it. */
export interface GuestGroupTable {
  /** The table's name, as its own phone shows it. */
  readonly label: string
  /** The table this phone is at. */
  readonly own: boolean
  /**
   * False when its latest reading failed, or nothing was read yet in its sitting (rule 6): its
   * last lines, if any, show as updating, and the group's total is not final.
   */
  readonly complete: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  readonly owedMinor: number
  readonly parts: readonly GuestBillPart[]
  readonly paidLines: readonly GuestPaidLine[]
}

/** A linked group's bill: grouped by table, one total, nothing attributed to a person (D139). */
export interface GuestGroupBill {
  /** False while a member table's bill is not known well: the total is not final (log 1.8). */
  readonly complete: boolean
  readonly totalMinor: number
  readonly paidMinor: number
  readonly owedMinor: number
  /**
   * One payment may cover lines of several member tables (#542, D160 §2): "The whole bill" and
   * each table's lines can be picked together. False where the POS splits a bill off on its own
   * table: each phone pays its own table, one table at a time.
   */
  readonly paysAcross: boolean
  /** Every member table, this one included, in the order of their names. */
  readonly tables: readonly GuestGroupTable[]
}

/** "Nothing changed since your version." */
export interface GuestUnchanged {
  readonly unchanged: true
  readonly version: number
  readonly next: number
  /** The phone asks for the whole state again when this differs from the one it holds. */
  readonly location: GuestLocationState
  /** Likewise for the night (#82): time alone changes it, under an unchanged version. */
  readonly night: GuestNight['state']
  /** Likewise for the linked group (#319): another member table's change leaves this version. */
  readonly groupKey: number
  /** The table's share as it stands now (#596): its parts move under an unchanged version. */
  readonly share?: GuestTableShare
}

/** A command's answer as a phone gets it. */
export interface GuestCommandResult {
  readonly actionId: string | null
  readonly status: 'accepted' | 'rejected'
  readonly code: string | null
  /** What the command made or acted on (the line an add made). */
  readonly subjectId: string | null
  readonly ref: string | null
  /**
   * An accepted "Send and pay" whose pay-first part alone was refused (#293, DA-1): the code the
   * face words ("below_minimum", "rate_limited"). Null for every other answer.
   */
  readonly payFirstRefused: string | null
  /**
   * A part of a group payment refused against the shared amount (`above_share`,
   * `rest_below_minimum`, D160 2.12): what was left to claim when the server read the holds, so
   * the phone words the amount as it is now, not as it saw it before the race (#987 item 7). Left
   * out of every other answer.
   */
  readonly leftMinor?: number | null
}

/** Why a guest is answered with no state at all. */
export type GuestRefusal = 'code_retired'

/** A request answered with no state: an unknown code, or a table code past its request rate. */
export type GuestStateless =
  | { readonly ok: false; readonly code: GuestRefusal }
  | { readonly ok: false; readonly code: 'rate_limited'; readonly retryAfter: number }

/** Thrown when an answer would carry a backend value: a bug, answered 500 and never sent. */
export class ForbiddenValueError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`a guest answer carries backend values at ${paths.join(', ')}`)
  }
}

/** Where a code leads, as the lookup said. */
interface CodeTarget {
  readonly tenantId: string
  readonly venueId: string
  readonly tableId: string
  readonly hash: string
  /**
   * The code's generation. Fixed for the life of a hash: a re-issue gives a new code (a new hash)
   * and raises the generation in one transaction, so the memo never holds a stale generation for
   * a code that still works.
   */
  readonly codeGeneration: number
}

/** How long the code → table memo trusts an answer (design §2: a hint only). */
const MEMO_MS = 30_000
const MEMO_SIZE = 4_000
const memo = new Map<string, { readonly target: CodeTarget | null; readonly until: number }>()

/** The request limits of this process: counts in memory only, never stored (D122 §4). */
const limiter = new GuestLimiter()

/** Forgets every remembered code and every limit's counts (tests). */
export function forgetGuestCodes(): void {
  memo.clear()
  limiter.clear()
}

async function targetOf(pool: DbPool, code: string): Promise<CodeTarget | null> {
  if (!TABLE_TOKEN_PATTERN.test(code)) return null
  const hash = await hashTableCode(code)
  const now = Date.now()
  const known = memo.get(hash)
  if (known !== undefined && known.until > now) return known.target
  const found = await guestTableByCodeHash(pool, hash)
  const target =
    found === null || found.state !== 'live'
      ? null
      : {
          tenantId: found.tenantId,
          venueId: found.venueId,
          tableId: found.tableId,
          hash,
          codeGeneration: found.codeGeneration,
        }
  // Bounded: a full memo starts again (it is a hint, so forgetting costs one lookup each).
  if (memo.size >= MEMO_SIZE) memo.clear()
  memo.set(hash, { target, until: now + MEMO_MS })
  return target
}

/** What the guards need to know of the venue and the table, read once per request. */
interface GuardRead {
  readonly venueName: string
  /** The venue's privacy notice from its legal details, or null until they are filled in. */
  readonly privacyUrl: string | null
  readonly settings: OrderingSettings
  readonly timezone: string
  readonly dayEndsAt: string
  /** The table's open sitting, or null. */
  readonly sittingId: string | null
  /** When that sitting opened (ms since the epoch), or null with no sitting. */
  readonly sittingOpenedAt: number | null
  /** Whether staff opened that sitting outside opening hours, after confirming it (#1338). */
  readonly sittingOutsideHours: boolean
}

async function readGuard(pool: DbPool, target: CodeTarget): Promise<GuardRead | null> {
  return withTenant(pool, target.tenantId, async (tx) => {
    const [venue] = await tx
      .select({
        name: venues.name,
        settings: venues.settings,
        timezone: venues.timezone,
        dayEndsAt: venues.serviceDayEndsAt,
      })
      .from(venues)
      .where(eq(venues.id, target.venueId))
    if (venue === undefined) return null
    const [open] = await tx
      .select({
        id: sittings.id,
        openedAt: sittings.openedAt,
        openedOutsideHours: sittings.openedOutsideHours,
      })
      .from(sittings)
      .where(and(eq(sittings.tableId, target.tableId), isNull(sittings.endedAt)))
    return {
      venueName: venue.name,
      privacyUrl: readLegalDetails(venue.settings)?.privacyUrl ?? null,
      settings: readOrderingSettings(venue.settings),
      timezone: venue.timezone,
      dayEndsAt: venue.dayEndsAt,
      sittingId: open?.id ?? null,
      sittingOpenedAt: open?.openedAt.getTime() ?? null,
      sittingOutsideHours: open?.openedOutsideHours ?? false,
    }
  })
}

/** The claims of a presented pass that holds at this table now, or null. */
function heldClaims(
  pass: string | undefined,
  passKey: string | null | undefined,
  target: CodeTarget,
  sittingId: string | null,
  now: number,
): LocationPassClaims | null {
  if (pass === undefined || passKey == null) return null
  const claims = openLocationPass(pass, passKey)
  if (claims === null) return null
  return passHolds(claims, {
    venueId: target.venueId,
    codeGeneration: target.codeGeneration,
    sittingId,
    now: new Date(now),
  })
    ? claims
    : null
}

/** The location part of the answer. */
function locationOf(
  guard: GuardRead,
  claims: LocationPassClaims | null,
  now: number,
): GuestLocation {
  const dayEnds = locationPassExpiry(new Date(now), 24 * 60, guard.timezone, guard.dayEndsAt)
  const dayEndsInSeconds = seconds(dayEnds.getTime() - now)
  if (!guard.settings.locationCheck) {
    return {
      state: 'off',
      passSeconds: null,
      dayEndsInSeconds,
      venueName: guard.venueName,
      privacyUrl: null,
    }
  }
  return {
    state: claims === null ? 'needed' : 'held',
    passSeconds: claims === null ? null : seconds(claims.expiresAt - now),
    dayEndsInSeconds,
    venueName: guard.venueName,
    privacyUrl: guard.privacyUrl,
  }
}

const SENT_ORDER_STATES: Readonly<Record<string, GuestTableState['sentOrders'][number]['state']>> =
  {
    waiting: 'sending',
    sending: 'sending',
    checking: 'sending',
    awaiting_approval: 'awaiting_approval',
    added: 'added',
    not_sent: 'not_sent',
    unconfirmed: 'unconfirmed',
  }

/** A pay-first sent order's states the phone hears of only through its payment (#113). */
const PAY_FIRST_UNSHOWN: readonly string[] = ['waiting', 'not_sent', 'unconfirmed']

const seconds = (ms: number) => Math.max(0, Math.ceil(ms / 1000))

/** The poll cadence for a screen: fast on the order and the bill, and while a Send is in flight. */
function cadence(view: GuestView, inFlight: boolean): number {
  return view === 'menu' && !inFlight ? GUEST_POLL_MS.menu : GUEST_POLL_MS.fast
}

/** An instant on the venue's clock, "19:42". */
function clockIn(at: Date, timeZone: string): string {
  const { hour, minute } = wallClock(at, timeZone)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** The location part when the caller gives none (a venue that doesn't check). */
const NIGHT_OPEN: GuestNight = { state: 'open', at: null }

/** The table's night as a phone is told it, at `now` (milliseconds): what Send answers by. */
function nightOf(guard: GuardRead, now: number): GuestNight {
  const at = new Date(now)
  if (guard.sittingOpenedAt === null) {
    return guestNight(guard.settings, guard.timezone, guard.dayEndsAt, at)
  }
  return tableNight(
    {
      timeZone: guard.timezone,
      dayEndsAt: guard.dayEndsAt,
      hours: guard.settings.serviceHours,
    },
    at,
    {
      openedOutsideHours: guard.sittingOutsideHours,
      openedAt: new Date(guard.sittingOpenedAt),
    },
  )
}

const LOCATION_OFF: GuestLocation = {
  state: 'off',
  passSeconds: null,
  dayEndsInSeconds: 0,
  venueName: '',
  privacyUrl: null,
}

/**
 * The server's view of the table as a phone may see it (rule 3: our ids and names only). Where the
 * venue checks location, a phone without a pass that holds (`location.state` `needed`) gets no
 * order, no sent orders and no bill (D122 §4).
 */
export function projectGuestState(
  read: TableStateRead,
  view: GuestView,
  location: GuestLocation = LOCATION_OFF,
  night: GuestNight = NIGHT_OPEN,
  timeZone = 'UTC',
): GuestTableState {
  const now = read.now.getTime()
  const sees = location.state !== 'needed'
  const order =
    read.sitting === null || read.order === null
      ? null
      : orderFromRow({ ...read.order, earlier: read.order.earlier })
  const pastEndedWindow = (sent: { readonly settledAt: Date | null }) =>
    sent.settledAt !== null && now - sent.settledAt.getTime() > ENDED_SENT_ORDER_MS
  const sentOrders = (sees ? read.sentOrders : []).flatMap((sent) => {
    const state = SENT_ORDER_STATES[sent.state]
    if (state === undefined) return []
    // A pay-first sent order not on the bill (#113): waiting for its payment, Not sent or unconfirmed,
    // the payment's own screen speaks for it, never a word of a sent order's. So does it for one that
    // ended for a new price (D222): `GuestPaymentView.priceChanged`, for the phone that paid.
    if (sent.kind === 'pay_first' && PAY_FIRST_UNSHOWN.includes(sent.state)) return []
    const ended = sent.state !== 'awaiting_approval' && pastEndedWindow(sent)
    return ended
      ? []
      : [
          {
            id: sent.id,
            state,
            reason: sent.reason,
            ref: sent.reference,
            lines: sent.lines,
            ...(sent.priceChanges === undefined ? {} : { priceChanges: sent.priceChanges }),
            sentAgoSeconds: seconds(now - sent.createdAt.getTime()),
            settledAgoSeconds:
              sent.settledAt === null ? null : seconds(now - sent.settledAt.getTime()),
            sentClock: clockIn(sent.createdAt, timeZone),
            ...(sent.unpaid ? { unpaid: true as const } : {}),
          },
        ]
  })
  // The fast poll follows an approval for the 15 minutes it always did; after that only the card
  // stays, or a bar that never answers would keep the phone on it all night.
  const inFlight =
    sentOrders.some((sent) => sent.state === 'sending') ||
    (sees &&
      read.sentOrders.some((sent) => sent.state === 'awaiting_approval' && !pastEndedWindow(sent)))
  const bill = sees ? read.bill : null
  // An item paid first at this table (#113): the face sends it with Pay, or offers it through
  // the waiter while pay-first is off.
  const modeOf = (itemId: string) =>
    read.payFirst.items.has(itemId) ? ('pay_first' as const) : ('on_bill' as const)
  return {
    unchanged: false,
    version: read.version,
    next: cadence(view, inFlight),
    table: { label: read.table.label },
    sitting: sees ? (read.sitting?.id ?? null) : null,
    groupKey: read.group?.key ?? 0,
    ordering: {
      state: read.sitting === null ? 'closed' : read.pauses.length > 0 ? 'paused' : 'on',
      ...(read.sitting === null && read.movedAway === true ? { movedAway: true as const } : {}),
      ...(read.sitting === null && read.paidTogether === true
        ? { paidTogether: true as const }
        : {}),
      notesAndOptions: read.notesAndOptions,
      tips: read.tips,
      sharing: read.sharing,
      receiptEmail: read.receiptEmail,
      payFirst: read.sitting === null ? 'off' : read.payFirst.state,
      paying: read.sitting === null ? 'off' : read.paying.state,
      payingProvider: read.paying.state === 'off' ? null : read.paying.provider,
      payingLegal: read.paying.state === 'off' ? null : read.paying.legal,
      minCardMinor: read.paying.minCardMinor,
      night,
    },
    location,
    order: !sees
      ? null
      : {
          lines: (order?.lines ?? [])
            .filter((line) => line.removedAt === null)
            .map((line) => ({
              id: line.id,
              itemId: line.itemId,
              optionIds: line.optionIds,
              qty: line.qty,
              note: line.note,
              rev: line.rev,
              mode: modeOf(line.itemId),
              held: line.heldBy,
            })),
          removed: (order?.lines ?? []).flatMap((line) =>
            line.removedAt === null || now - line.removedAt > UNDO_WINDOW_MS
              ? []
              : [
                  {
                    id: line.id,
                    itemId: line.itemId,
                    optionIds: line.optionIds,
                    qty: line.qty,
                    note: line.note,
                    undoSeconds: seconds(UNDO_WINDOW_MS - (now - line.removedAt)),
                  },
                ],
          ),
          earlier:
            order?.earlier == null
              ? null
              : {
                  setAsideAt: order.earlier.at,
                  setAsideAgoSeconds: seconds(now - order.earlier.at),
                  lines: order.earlier.lines.map((line) => ({
                    id: line.id,
                    itemId: line.itemId,
                    optionIds: line.optionIds,
                    qty: line.qty,
                    note: line.note,
                    mode: modeOf(line.itemId),
                  })),
                },
        },
    sentOrders,
    waiterCall:
      read.sitting === null ||
      read.waiterCall === null ||
      (read.waiterCall.endedAt !== null &&
        now - read.waiterCall.endedAt.getTime() > ENDED_WAITER_CALL_MS)
        ? null
        : {
            id: read.waiterCall.id,
            state: read.waiterCall.state,
            kinds: read.waiterCall.kinds,
            calledAgoSeconds: seconds(now - read.waiterCall.calledAt.getTime()),
          },
    bill:
      bill === null
        ? null
        : {
            readAgoSeconds: seconds(now - bill.readAt.getTime()),
            readAt: bill.readAt.toISOString(),
            complete: bill.complete,
            currency: bill.currency,
            totalMinor: bill.totalMinor,
            paidMinor: bill.paidMinor,
            owedMinor: bill.owedMinor,
            parts: partsOf(bill),
            paidLines: paidLinesOf(bill),
            ...(read.prepaidMinor === undefined ? {} : { prepaidMinor: read.prepaidMinor }),
            ...(read.prepaidOffBill === true ? { prepaidOffBill: true as const } : {}),
          },
    group: !sees || read.group === null ? null : groupBillOf(read.group),
  }
}

/** A bill's POS bills as a phone sees them. */
function partsOf(bill: BillView): GuestBillPart[] {
  return bill.bills.map((part) => ({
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

/** A bill's lines paid in the app, as a phone sees them. */
function paidLinesOf(bill: BillView): GuestPaidLine[] {
  return bill.paidLines.map((line) => ({
    name: line.name,
    quantity: shownQuantity(line.quantity),
    amountMinor: line.amountMinor,
    ...(line.refund === undefined ? {} : { refund: line.refund }),
  }))
}

/**
 * The linked group's bill (#319, D160 §1): every member table under its own heading and one
 * total over them, signed through the money module (rule 8). A member whose reading failed keeps
 * its last lines, marked not complete, and the total is not final (rule 6, log 1.8). A group of
 * more than `GROUP_TABLES_MAX` tables carries this phone's table and the first others by name,
 * its total over those alone and not final; a name longer than `GROUP_LABEL_MAX` is cut. Pure.
 */
export function groupBillOf(group: GroupRead): GuestGroupBill {
  const cut = group.tables.length > GROUP_TABLES_MAX
  const tables = (cut ? cappedTables(group.tables) : group.tables).map(
    (member): GuestGroupTable => {
      const bill = member.bill
      return {
        label: member.label.slice(0, GROUP_LABEL_MAX),
        own: member.own,
        complete: member.reading === 'complete' && bill !== null && bill.complete,
        totalMinor: bill?.totalMinor ?? 0,
        paidMinor: bill?.paidMinor ?? 0,
        owedMinor: bill?.owedMinor ?? 0,
        parts: bill === null ? [] : partsOf(bill),
        paidLines: bill === null ? [] : paidLinesOf(bill),
      }
    },
  )
  return {
    complete: !cut && !group.unread && tables.every((member) => member.complete),
    totalMinor: sumSignedMinor(tables.map((member) => member.totalMinor)),
    paidMinor: sumSignedMinor(tables.map((member) => member.paidMinor)),
    owedMinor: sumSignedMinor(tables.map((member) => member.owedMinor)),
    // A group cut to its first tables can't be paid across: some of its lines aren't shown.
    paysAcross: group.paysAcross && !cut,
    tables,
  }
}

/** This phone's table and the first others by name, `GROUP_TABLES_MAX` in all, in name order. */
function cappedTables(tables: GroupRead['tables']): GroupRead['tables'] {
  const others = tables.filter((member) => !member.own).slice(0, GROUP_TABLES_MAX - 1)
  const kept = new Set([...tables.filter((member) => member.own), ...others])
  return tables.filter((member) => kept.has(member))
}

/** Throws unless `answer` is free of every backend value the read knows of (rule 3). */
function walked<T>(answer: T, read: TableStateRead | null): T {
  const paths = forbiddenPaths(answer, read?.backendValues ?? new Set())
  if (paths.length > 0) throw new ForbiddenValueError(paths)
  return answer
}

/** A limit's refusal as the route sends it. */
function limited(answer: Extract<LimitAnswer, { ok: false }>): GuestStateless {
  return { ok: false, code: 'rate_limited', retryAfter: Math.max(1, seconds(answer.retryAfterMs)) }
}

/** What a read of the state needs from its caller. */
export interface GuestStateInput {
  /** The table code from the `Authorization: Table <code>` header. */
  readonly code: string
  /** The version the phone has, or undefined for the whole state. */
  readonly since?: number
  readonly view: GuestView
  /** The location pass the phone holds, from its header, or undefined. */
  readonly pass?: string
  /** `GUEST_PASS_KEY`, or null when the app has none (no pass then holds). */
  readonly passKey?: string | null
  /** The request's id, for the provenance of the changes time made. */
  readonly jobId?: string
  /** The limits' counts; this process's own unless a test passes another. */
  readonly limiter?: GuestLimiter
  /** The phone's hold handle from `X-Restro-Payment`, when it holds one: never logged or stored. */
  readonly handle?: string
  /** Queues the worker's next step when the share waits on it (recovery after a lost job). */
  readonly queuePayment?: QueuePayment
  /** Queues a fresh reading of the table's bill (the web's job queue); errors are the caller's. */
  readonly queueReading?: (target: {
    readonly tenantId: string
    readonly venueId: string
    readonly tableId: string
  }) => Promise<void>
}

/** Reads a table's state for a phone. */
export async function guestState(
  pool: DbPool,
  input: GuestStateInput,
): Promise<
  { readonly ok: true; readonly answer: GuestTableState | GuestUnchanged } | GuestStateless
> {
  const target = await targetOf(pool, input.code)
  if (target === null) return { ok: false, code: 'code_retired' }
  const codeLimit = (input.limiter ?? limiter).take(target.hash, ['codeRequests'], Date.now())
  if (!codeLimit.ok) return limited(codeLimit)
  const guard = await readGuard(pool, target)
  if (guard === null) return { ok: false, code: 'code_retired' }
  const now = Date.now()
  const claims = guard.settings.locationCheck
    ? heldClaims(input.pass, input.passKey, target, guard.sittingId, now)
    : null

  const read = (since?: number) =>
    readTableState(pool, {
      tenantId: target.tenantId,
      tableId: target.tableId,
      tableCodeHash: target.hash,
      ...(since === undefined ? {} : { since }),
    })

  let state: TableStateRead | TableStateUnchanged | null = await read(input.since)
  if (state === null) return { ok: false, code: 'code_retired' }
  if (state.nextChangeAt !== null && state.nextChangeAt.getTime() <= state.now.getTime()) {
    // Time made the change, not the guest: it runs as the system, like the worker's tick.
    await applyService(
      pool,
      { type: 'order.tidy', tableId: target.tableId },
      {
        tenantId: target.tenantId,
        venueId: target.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: input.jobId ?? `guest-read-${randomUUID()}`,
      },
    )
    state = await read(input.since)
    if (state === null) return { ok: false, code: 'code_retired' }
  }
  // The sitting may have ended between the guard's read and this one: the pass holds only for the
  // sitting the state shows.
  const holds = claims !== null && (state.unchanged || state.sitting?.id === claims.sittingId)
  const location = locationOf(guard, holds ? claims : null, now)

  // A poll on the bill asks for a fresh reading on both paths: a reading that found the same bill
  // leaves the version, so most bill polls are answered unchanged. Only a phone that may see it.
  // On a linked group's bill (#319) every other member is read fresh the same way: the phone shows
  // them all, so a stale one would hold back the group's total.
  const open = state.unchanged ? state.open : state.sitting !== null
  if (input.view === 'bill' && open && location.state !== 'needed' && input.queueReading) {
    const others = state.unchanged
      ? (state.group?.others ?? [])
      : (state.group?.tables ?? [])
          .filter((member) => !member.own)
          .map((member) => ({ tableId: member.tableId, readAt: member.bill?.readAt ?? null }))
    const own = {
      tableId: target.tableId,
      readAt: state.unchanged ? state.billReadAt : (state.bill?.readAt ?? null),
    }
    const queue = input.queueReading
    await Promise.all(
      [own, ...others]
        .filter((table) => wantsFreshReading(table.readAt, state.now))
        .map((table) =>
          queue({ tenantId: target.tenantId, venueId: target.venueId, tableId: table.tableId }),
        ),
    )
  }
  // The table's share travels in the state (#596), so a phone polls one address. A whole read says
  // itself where sharing and paying stand (paused counts: a share may be on, D72); an unchanged one
  // does not, so the share's read asks. A misshapen handle names no part, as an unknown one.
  const offered = state.unchanged ? null : state.sharing && state.paying.state !== 'off'
  const handleHash =
    input.handle !== undefined && HANDLE_PATTERN.test(input.handle)
      ? hashPaymentHandle(input.handle)
      : null
  // A phone with no handle at a table that offers no share has nothing to read.
  const share =
    handleHash === null && offered === false
      ? null
      : await readShare(pool, target, { handleHash, queuePayment: input.queuePayment, offered })
  if (state.unchanged) {
    return {
      ok: true,
      answer: withShare(
        {
          unchanged: true,
          version: state.version,
          next: cadence(input.view, false),
          location: location.state,
          night: nightOf(guard, now).state,
          groupKey: state.group?.key ?? 0,
        },
        share,
      ),
    }
  }
  return {
    ok: true,
    answer: withShare(
      walked(
        projectGuestState(state, input.view, location, nightOf(guard, now), guard.timezone),
        state,
      ),
      share,
    ),
  }
}

/**
 * The answer with the table's share, where it has one: left out otherwise, never null. A share not
 * yet final keeps the phone on the fast poll, on any screen; an `unconfirmed` one is not final to a
 * phone, as a manager's answer still moves it (D127 3.5). One no card of which will be charged any
 * more (#1290) has said its last to every phone, so the screen's own pace is enough.
 */
function withShare<T extends GuestTableState | GuestUnchanged>(
  answer: T,
  share: GuestTableShare | null,
): T {
  if (share === null) return answer
  const ended = isFinalPaymentState(share.state) && share.state !== 'unconfirmed'
  const next = ended || share.stopped === 'uncharged' ? answer.next : GUEST_POLL_MS.fast
  return { ...answer, next, share }
}

function guestContext(
  target: CodeTarget,
  jobId: string | undefined,
  located: LocationPassClaims | null,
): ServiceContext {
  return {
    tenantId: target.tenantId,
    venueId: target.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: jobId ?? `guest-${randomUUID()}`,
    tableCodeHash: target.hash,
    ...(located === null
      ? {}
      : { sittingId: located.sittingId, consentVersion: located.consentVersion }),
  }
}

/**
 * The refusal code a phone gets: a Send over the venue's cap (D118) says so (`over_phone_limit`),
 * so the guest learns the waiter takes it; past the pace it stays `guard_tripped` (lane 3 S10).
 */
function guestCode(result: Refused): string {
  return result.code === 'guard_tripped' && result.details.guard === 'cap'
    ? 'over_phone_limit'
    : result.code
}

/** The answer a phone gets for a service result. */
export function guestResult(
  result: ServiceResult,
  /** The pay-first part's own refusal where the bill lines went without it (#293, DA-1). */
  payFirstRefused: string | null = null,
): GuestCommandResult {
  // The line an add made, the sent order a Send made or repeats (#78), the item a refused Send
  // names, or the payment a Pay made.
  const subject =
    result.details.lineId ??
    result.details.sentOrderId ??
    result.details.duplicateOf ??
    result.details.itemId ??
    result.details.paymentId
  return {
    actionId: result.actionId,
    status: result.status === 'accepted' ? 'accepted' : 'rejected',
    code: result.status === 'refused' ? guestCode(result) : null,
    subjectId: typeof subject === 'string' ? subject : null,
    ref: result.status === 'accepted' ? result.ref : null,
    // Only an accepted Send carries it: a refused command's own code says everything.
    payFirstRefused:
      result.status !== 'accepted'
        ? null
        : (payFirstRefused ??
          (typeof result.details.payFirstRefused === 'string'
            ? result.details.payFirstRefused
            : null)),
    // Only a refused part of a group payment carries it (#987 item 7); every other answer leaves it out.
    ...(result.status === 'refused' && typeof result.details.leftMinor === 'number'
      ? { leftMinor: result.details.leftMinor }
      : {}),
    // Only a Send refused for a changed price carries it (D222): the items the guest is asked about.
    ...(result.status === 'refused' && result.priceChanges !== undefined
      ? { priceChanges: result.priceChanges }
      : {}),
  }
}

/** What Turnstile's siteverify said of a token (the web's call; design §5). */
export type HumanCheckVerdict = 'passed' | 'failed' | 'unavailable'

/**
 * What a token was made for: a Send, a Pay, or a request from the booking page (#577); each widget
 * names its own action.
 */
export type HumanCheckUse = 'send' | 'pay' | 'booking' | 'booking_cancel'

/** Calls siteverify for `token` with `actionId` as its idempotency key. */
export type HumanCheck = (
  token: string,
  actionId: string,
  use: HumanCheckUse,
) => Promise<HumanCheckVerdict>

/** A payment's id with its venue: what the worker's payment jobs name. */
export interface PaymentTarget {
  readonly tenantId: string
  readonly venueId: string
  readonly paymentId: string
}

/**
 * Queues the worker's next step of a payment (#110): `prepare` prices it and makes the hold, or
 * cancels it; `check` reads the hold from the provider. Errors are the caller's.
 */
export type QueuePayment = (target: PaymentTarget, job: 'prepare' | 'check') => Promise<void>

/** A guard that stopped a command, or Turnstile let through while down: counted, never the position. */
export interface GuardEvent {
  readonly kind:
    | 'location_failed'
    | 'phone_limited'
    | 'code_limited'
    | 'human_check_failed'
    | 'human_check_open'
  readonly venueId: string
  readonly tableId: string
}

/** What the page adds to a command: the position, the consent and Turnstile's token. */
export interface GuestCheck {
  /** Checked in memory and dropped: never written, logged or passed on. */
  readonly location?: GuestPosition
  /** The consent text version the guest allowed (`LOCATION_CONSENT_VERSION`). */
  readonly consentVersion?: string
  /** Turnstile's token, at Send. */
  readonly humanToken?: string
}

/** What a command needs from its caller. */
export interface GuestActInput {
  readonly code: string
  /** The guest's command as the shell's schema parsed it, renamed to the service's `type`. */
  readonly command: { readonly type: string; readonly actionId: string } & Record<string, unknown>
  /** Milliseconds since the guest's tap. */
  readonly ageMs: number
  readonly view: GuestView
  /** The random value the page made at load: the per-phone limits' key, never stored. */
  readonly phone: string
  /** The location pass the phone holds, or undefined. */
  readonly pass?: string
  readonly check?: GuestCheck
  /** `GUEST_PASS_KEY`; without it no pass is issued or held, and located commands are refused. */
  readonly passKey?: string | null
  /** Turnstile's siteverify; without it a Send is refused `human_check` (fail closed). */
  readonly humanCheck?: HumanCheck
  /** The payment handle from `X-Restro-Payment` (`pay.returned`, `pay.cancel`); never logged. */
  readonly handle?: string
  /** Queues the worker's next step of a payment; without it the phone's poll queues it. */
  readonly queuePayment?: QueuePayment
  /** Counts a guard's trip (the web logs it with the venue and the table, nothing else). */
  readonly onGuard?: (event: GuardEvent) => void
  readonly jobId?: string
  /** The limits' counts; this process's own unless a test passes another. */
  readonly limiter?: GuestLimiter
  /** Queues the worker's Send for the table (the web's job queue); errors are the caller's. */
  readonly queueSend?: (target: {
    readonly tenantId: string
    readonly venueId: string
    readonly tableId: string
  }) => Promise<void>
}

/** What `guestAct` answers when it reached the table. */
export interface GuestActed {
  readonly ok: true
  readonly result: GuestCommandResult
  readonly state: GuestTableState | null
  /** A fresh location pass for the phone to keep, or null. */
  readonly pass: string | null
  /** Seconds the phone should wait before it tries again (a rate trip), or null. */
  readonly retryAfter: number | null
  /**
   * The payment handle, only in the answer to a `pay.start`, or a Send with pay-first lines
   * (#113), that made or repeats a payment.
   */
  readonly handle: string | null
}

/**
 * The guest commands that reach the engine, each with its tap's age. A Send is guarded here
 * (limits, location, Turnstile) before it reaches the engine, and the phone's own location check is
 * answered here; anything else the shell knows (paying) is answered `not_built` until its ticket.
 * The shell's `service.request` is a call for a waiter (#81).
 */
const GUEST_COMMAND_TYPES: ReadonlySet<string> = new Set([
  'order.add',
  'order.change',
  'order.remove',
  'order.undo',
  'order.restore',
  'order.send',
  'waiter.call',
])

/** The guest's pay commands (#110): guarded here, then the engine. Never located (D122 §4). */
const PAY_TYPES: ReadonlySet<string> = new Set([
  'pay.start',
  'pay.returned',
  'pay.cancel',
  // #543: sharing the bill by amount, guarded as a Pay.
  'share.start',
  'share.hold',
  'share.withdraw',
  'share.returned',
])

/** The pay commands that may start something at the provider: the phone's limits and Turnstile. */
const PAY_STARTS: ReadonlySet<string> = new Set(['pay.start', 'share.start', 'share.hold'])

/** The commands this module answers without the engine: "Allow location". */
const GUARDED_HERE: ReadonlySet<string> = new Set(['location.check'])

/**
 * True for a command that must come from a phone at the venue (D121, D122 §4): one that adds or
 * changes a line, a Send with on-the-bill lines, and the phone's own check. Removing a line and
 * Undo never are (a change that takes a line to nothing is a removal: `changeRemovesLine`). A Send
 * of pay-first lines alone is not (#113): it is paid before it goes. An addition is located
 * whatever its item: the order does not know yet how it will be sent.
 */
function isLocated(command: GuestActInput['command'], type: string): boolean {
  if (type === 'order.send') return !Array.isArray(command.lines) || command.lines.length > 0
  return (
    type === 'order.add' ||
    type === 'order.change' ||
    type === 'order.restore' ||
    type === 'location.check'
  )
}

/**
 * True when an `order.change` takes a line of the sitting's order to nothing, which removes it
 * (`order.remove` by another name), so it needs no location (D122 §7). Read before the engine's
 * lock, which is safe: a negative change can only take away, never add, whatever the line holds by
 * then. A line this order does not hold is no removal: the check stays.
 */
async function changeRemovesLine(
  pool: DbPool,
  target: CodeTarget,
  sittingId: string | null,
  command: GuestActInput['command'],
): Promise<boolean> {
  if (command.type !== 'order.change' || sittingId === null) return false
  const { delta, lineId } = command
  if (typeof delta !== 'number' || delta >= 0) return false
  const row = await withTenant(pool, target.tenantId, async (tx) => {
    const [found] = await tx.select().from(tableOrders).where(eq(tableOrders.sittingId, sittingId))
    return found ?? null
  })
  if (row === null) return false
  const line = orderFromRow(row).lines.find((other) => other.id === lineId)
  return line !== undefined && line.removedAt === null && line.qty + delta <= 0
}

/** The pay-first part of a Send as the shell's schema parsed it (#113), or null. */
function payFirstOf(command: GuestActInput['command']): {
  readonly lines: unknown
  readonly tipMinor: unknown
  readonly tipPercent: unknown
} | null {
  const part = command.payFirst
  return typeof part === 'object' && part !== null && 'lines' in part
    ? (part as { lines: unknown; tipMinor: unknown; tipPercent: unknown })
    : null
}

/** The per-phone limits a command counts against. */
function phoneLimits(command: GuestActInput['command'], withPosition: boolean): GuestLimitName[] {
  const names: GuestLimitName[] = withPosition ? ['locationTries'] : []
  const addition =
    command.type === 'order.add' ||
    command.type === 'order.restore' ||
    (command.type === 'order.change' && typeof command.delta === 'number' && command.delta > 0)
  if (addition) names.push('additions')
  if (command.type === 'order.send') names.push('sendGap', 'sends')
  // A Send that pays (#113) counts as a Pay too.
  if (command.type === 'order.send' && payFirstOf(command) !== null) names.push('payGap', 'pays')
  return names
}

/** The limits a Send spends only when it goes out (RR-26): the others count every try. */
const SEND_SPENDS: ReadonlySet<GuestLimitName> = new Set(['sendGap', 'sends', 'payGap', 'pays'])

/** The limits that belong to the Pay inside a Send, not to the Send itself (#293, DA-1). */
const PAY_LIMITS: ReadonlySet<GuestLimitName> = new Set(['payGap', 'pays'])

/**
 * The Pay refusals the guest fixes on the phone and sends again at once, so they give back the
 * 15 s `payGap`: the bill moved under the phone (a line changed, or another phone is paying it),
 * the pick is below the venue's smallest card payment, or it would leave less than the party
 * prepaid (D180: fewer lines can still go). Every other refusal keeps the gap.
 */
const PAY_GAP_GIVEN_BACK: ReadonlySet<string> = new Set<(typeof PAY_REFUSALS)[number]>([
  'bill_changed',
  'being_paid',
  'below_minimum',
  'prepayment_reserved',
])

/** Whether a Send also carries on-the-bill lines, which can go without its pay-first part. */
function sendsOnBill(command: GuestActInput['command']): boolean {
  return Array.isArray(command.lines) && command.lines.length > 0
}

/**
 * Lets go of the phone's last Send when it came back Not sent (the POS said an item ran out, or
 * ordering paused): nothing of it reached the bill, so "Send the other 4" goes at once. Read only
 * when a limit is full. A pay-first part keeps its Pay: its payment did start.
 */
async function freeCameBackSend(
  pool: DbPool,
  target: CodeTarget,
  limits: GuestLimiter,
  subject: string,
): Promise<void> {
  const last = limits.lastSend(subject)
  if (last === null) return
  const [sent] = await withTenant(pool, target.tenantId, (tx) =>
    tx
      .select({ state: sentOrders.state })
      .from(sentOrders)
      .where(eq(sentOrders.id, last.sentOrderId)),
  )
  if (sent?.state !== 'not_sent') return
  limits.giveBack(subject, ['sendGap', 'sends'], last.at)
  limits.forgetLastSend(subject)
}

/** True when a Send with this action id already made a sent order (its first answer wins). */
async function sentOrderMade(pool: DbPool, target: CodeTarget, actionId: string): Promise<boolean> {
  return withTenant(pool, target.tenantId, async (tx) => {
    const [made] = await tx
      .select({ id: sentOrders.id })
      .from(sentOrders)
      .where(eq(sentOrders.actionId, actionId))
    return made !== undefined
  })
}

/** Applies one guest command and answers with the fresh state. */
export async function guestAct(
  pool: DbPool,
  input: GuestActInput,
): Promise<GuestActed | GuestStateless> {
  const target = await targetOf(pool, input.code)
  if (target === null) return { ok: false, code: 'code_retired' }
  const { actionId } = input.command
  // The shell's request is a call for a waiter: its kind goes on and its note goes no further
  // (D122 §4: no text from the guest), and it is never located.
  const type = input.command.type === 'service.request' ? 'waiter.call' : input.command.type
  const reject = (code: string): GuestActed => ({
    ok: true,
    result: {
      actionId,
      status: 'rejected',
      code,
      subjectId: null,
      ref: null,
      payFirstRefused: null,
    },
    state: null,
    pass: null,
    retryAfter: null,
    handle: null,
  })
  const count = (kind: GuardEvent['kind']) =>
    input.onGuard?.({ kind, venueId: target.venueId, tableId: target.tableId })

  const codeLimit = (input.limiter ?? limiter).take(target.hash, ['codeRequests'], Date.now())
  if (!codeLimit.ok) {
    count('code_limited')
    return limited(codeLimit)
  }
  if (PAY_TYPES.has(type)) return payAct(pool, input, target, count)
  if (!GUEST_COMMAND_TYPES.has(type) && !GUARDED_HERE.has(type)) return reject('not_built')

  // A Send's first answer comes before every guard, Turnstile's siteverify above all (its token
  // works once): a repeat skips the phone's limits, the location and Turnstile, and the engine
  // answers it with the sent order it made.
  const payFirst = type === 'order.send' ? payFirstOf(input.command) : null
  const repeatSend =
    type === 'order.send' &&
    ((await sentOrderMade(pool, target, actionId)) ||
      (payFirst !== null && (await paymentByAction(pool, target, actionId)) !== null))

  const limits = input.limiter ?? limiter
  const subject = `${target.hash}:${input.phone}`
  const guarded = (
    part: ReturnType<typeof payFirstOf>,
    payRefused: string | null,
  ): Promise<GuestActed | GuestStateless> =>
    guardedAct(pool, input, {
      target,
      type,
      reject,
      count,
      limits,
      subject,
      payFirst: part,
      payRefused,
      repeatSend,
    })
  if (repeatSend) return guarded(payFirst, null)

  // A "Send and pay" whose on-the-bill lines can go on their own (#293, DA-1; Martin 11-01): the
  // Pay's limits are taken apart from the Send's, so a phone that already has a payment open, or
  // that paid in the last 15 s, still sends the bill lines and keeps its pay-first lines in the bag.
  let part = payFirst
  let payRefused: string | null = null
  const mayDropPay = type === 'order.send' && payFirst !== null && sendsOnBill(input.command)
  // One open payment per phone, as at Pay (D127 §Limits).
  if (part !== null) {
    const open = limits.openPayment(subject)
    if (open !== null && !(await paymentEnded(pool, target, open))) {
      if (!mayDropPay) return reject('rate_limited')
      part = null
      payRefused = 'rate_limited'
    }
  }

  // A Send's limits are taken here, before anything waits, so two Sends at once can't both pass;
  // they stay spent only if the Send goes out (RR-26, D122 §4). A request that throws keeps them:
  // whether it went out is unknown.
  const names = phoneLimits(input.command, input.check?.location !== undefined).filter(
    (name) => part !== null || !PAY_LIMITS.has(name),
  )
  const payNames = mayDropPay ? names.filter((name) => PAY_LIMITS.has(name)) : []
  const sendNames = mayDropPay ? names.filter((name) => !PAY_LIMITS.has(name)) : names
  let takenAt = Date.now()
  let phoneLimit = limits.take(subject, sendNames, takenAt)
  if (!phoneLimit.ok && type === 'order.send') {
    await freeCameBackSend(pool, target, limits, subject)
    takenAt = Date.now()
    phoneLimit = limits.take(subject, sendNames, takenAt)
  }
  if (!phoneLimit.ok) {
    count('phone_limited')
    return limited(phoneLimit)
  }
  let spent = sendNames
  if (payNames.length > 0) {
    const payLimit = limits.take(subject, payNames, takenAt)
    if (payLimit.ok) spent = [...sendNames, ...payNames]
    else {
      part = null
      payRefused = 'rate_limited'
    }
  }
  const answer = await guarded(part, payRefused)
  if (type !== 'order.send') return answer
  if (answer.ok && answer.result.status === 'accepted') {
    const sentOrderId = answer.result.subjectId
    if (sentOrderId !== null) limits.setLastSend(subject, { sentOrderId, at: takenAt })
    // The bill lines went and the pay part did not (#293, DA-1): no payment was made, so the Pay's
    // own hits go back and the guest can pay at the Pay screen without waiting out the gap.
    if (answer.result.payFirstRefused !== null) limits.giveBack(subject, payNames, takenAt)
  } else {
    limits.giveBack(
      subject,
      spent.filter((name) => SEND_SPENDS.has(name)),
      takenAt,
    )
  }
  return answer
}

/** What `guardedAct` needs from `guestAct`, which has taken the phone's limits. */
interface GuardedCommand {
  readonly target: CodeTarget
  readonly type: string
  readonly reject: (code: string) => GuestActed
  readonly count: (kind: GuardEvent['kind']) => void
  readonly limits: GuestLimiter
  readonly subject: string
  readonly payFirst: ReturnType<typeof payFirstOf>
  /** The pay-first part's refusal where `guestAct` dropped it and the bill lines go on (DA-1). */
  readonly payRefused: string | null
  readonly repeatSend: boolean
}

/** A command past the phone's limits: its guards, the engine, and what follows. */
async function guardedAct(
  pool: DbPool,
  input: GuestActInput,
  {
    target,
    type,
    reject,
    count,
    limits,
    subject,
    payFirst,
    payRefused,
    repeatSend,
  }: GuardedCommand,
): Promise<GuestActed | GuestStateless> {
  const { actionId } = input.command
  const position = input.check?.location
  const guard = await readGuard(pool, target)
  if (guard === null) return { ok: false, code: 'code_retired' }
  const now = Date.now()
  const checks = guard.settings.locationCheck
  let claims = checks ? heldClaims(input.pass, input.passKey, target, guard.sittingId, now) : null
  let pass: string | null = null
  const located =
    checks &&
    isLocated(input.command, type) &&
    !repeatSend &&
    !(await changeRemovesLine(pool, target, guard.sittingId, input.command))

  if (located && claims === null) {
    if (position === undefined || input.check?.consentVersion !== LOCATION_CONSENT_VERSION) {
      return reject('location_needed')
    }
    if (input.passKey == null) throw new Error('GUEST_PASS_KEY is not set: no location pass')
    // The position's one use: the circle test. It goes nowhere else.
    if (locationVerdict(position, guard.settings.spot, guard.settings.radiusMetres) !== 'inside') {
      count('location_failed')
      return reject('location_failed')
    }
    if (guard.sittingId === null) return reject('table_not_open')
    const fresh: LocationPassClaims = {
      v: 1,
      venueId: target.venueId as LocationPassClaims['venueId'],
      sittingId: guard.sittingId as LocationPassClaims['sittingId'],
      codeGeneration: target.codeGeneration,
      expiresAt: locationPassExpiry(
        new Date(now),
        guard.settings.passMinutes,
        guard.timezone,
        guard.dayEndsAt,
      ).getTime(),
      consentVersion: LOCATION_CONSENT_VERSION,
    }
    claims = fresh
    pass = sealLocationPass(fresh, input.passKey)
  }

  if (type === 'order.send' && !repeatSend) {
    // Turnstile at every Send (D119, D121), one token for both of its parts (#113). A failed check
    // reaches nothing past here, and its own limit is taken first: the phone that keeps failing
    // stops costing a siteverify (RR-26).
    const humanFail = limits.take(subject, ['humanFails'], now)
    if (!humanFail.ok) {
      count('phone_limited')
      return limited(humanFail)
    }
    const token = input.check?.humanToken
    const verdict =
      token === undefined || input.humanCheck === undefined
        ? 'failed'
        : await input.humanCheck(token, actionId, 'send')
    if (verdict === 'failed') {
      count('human_check_failed')
      return { ...reject('human_check'), pass }
    }
    limits.giveBack(subject, ['humanFails'], now)
    if (verdict === 'unavailable') count('human_check_open')
  }

  if (type === 'location.check') {
    if (!checks) {
      return {
        ok: true,
        result: {
          actionId,
          status: 'accepted',
          code: null,
          subjectId: null,
          ref: null,
          payFirstRefused: null,
        },
        state: null,
        pass: null,
        retryAfter: null,
        handle: null,
      }
    }
    if (claims === null) return reject('table_not_open')
    const state = await readTableState(pool, {
      tenantId: target.tenantId,
      tableId: target.tableId,
      tableCodeHash: target.hash,
    })
    if (state === null) return { ok: false, code: 'code_retired' }
    const holds = !state.unchanged && state.sitting?.id === claims.sittingId
    return {
      ok: true,
      result: holds
        ? {
            actionId,
            status: 'accepted',
            code: null,
            subjectId: null,
            ref: null,
            payFirstRefused: null,
          }
        : {
            actionId,
            status: 'rejected',
            code: 'location_needed',
            subjectId: null,
            ref: null,
            payFirstRefused: null,
          },
      state: state.unchanged
        ? null
        : walked(
            projectGuestState(
              state,
              input.view,
              locationOf(guard, holds ? claims : null, now),
              nightOf(guard, now),
              guard.timezone,
            ),
            state,
          ),
      pass: holds ? pass : null,
      retryAfter: null,
      handle: null,
    }
  }

  if (type === 'order.add') {
    // An add is refused when its item isn't one of the venue's; whether it is on the menu or sold
    // out is not asked here. A line's options are checked at Send.
    const { itemId } = input.command
    const ours =
      isId('nd', itemId) &&
      (await itemsOfVenue(pool, target.tenantId, target.venueId, [itemId])).has(itemId)
    if (!ours) return { ...reject('invalid_command'), pass }
  }

  // A Send that pays gets a fresh handle, a repeat too: the engine stores its hash (#113).
  const handle = payFirst === null ? null : randomBytes(16).toString('base64url')
  // The phone's own pay-first part (its lines and tip, no handle hash) never reaches the engine:
  // the one below is built here. Where `guestAct` dropped the part (#293, DA-1) the Send goes
  // without it, rather than carrying a part the Send's schema refuses as `invalid_command`.
  const { payFirst: _phonePayFirst, ...sent } = input.command
  const command =
    type === 'waiter.call'
      ? {
          type,
          actionId,
          tableId: target.tableId,
          kind: input.command.request,
          ageMs: input.ageMs,
        }
      : {
          ...sent,
          tableId: target.tableId,
          ageMs: input.ageMs,
          ...(payFirst === null || handle === null
            ? {}
            : {
                payFirst: {
                  lines: payFirst.lines,
                  tip: tipOfCommand(payFirst),
                  handleHash: hashPaymentHandle(handle),
                },
              }),
        }
  // A Send prices its lines from the table's menu, read before the transaction; the pass's consent
  // version goes on the sent order with the pass's sitting (D119).
  const sendMenu =
    type === 'order.send' && !repeatSend
      ? await loadSendMenu(pool, {
          tenantId: target.tenantId,
          venueId: target.venueId,
          tableId: target.tableId,
        })
      : null
  const { result, state } = await applyService(
    pool,
    command,
    guestContext(target, input.jobId, located ? claims : null),
    sendMenu === null ? {} : { sendMenu },
  )
  if (result.status === 'refused' && result.code === 'code_retired') {
    return { ok: false, code: 'code_retired' }
  }
  if (
    type === 'order.send' &&
    result.status === 'accepted' &&
    typeof result.details.sentOrderId === 'string' &&
    input.queueSend !== undefined
  ) {
    await input.queueSend({
      tenantId: target.tenantId,
      venueId: target.venueId,
      tableId: target.tableId,
    })
  }
  // The Send's payment (#113): the worker prices it and makes the hold, as after a Pay.
  const paymentId = result.details.paymentId
  const paying = result.status === 'accepted' && typeof paymentId === 'string'
  if (paying) {
    limits.setOpenPayment(subject, paymentId)
    await input.queuePayment?.(
      { tenantId: target.tenantId, venueId: target.venueId, paymentId },
      'prepare',
    )
  }
  // The engine refuses a located command whose pass names a sitting that has since ended.
  const lost = result.status === 'refused' && result.code === 'location_needed'
  const holds =
    !lost &&
    claims !== null &&
    (state === null || state.unchanged || state.sitting?.id === claims.sittingId)
  const projected =
    state === null || state.unchanged
      ? null
      : walked(
          projectGuestState(
            state,
            input.view,
            locationOf(guard, holds ? claims : null, now),
            nightOf(guard, now),
            guard.timezone,
          ),
          state,
        )
  return {
    ok: true,
    result: guestResult(result, payRefused),
    state: projected,
    pass: holds ? pass : null,
    retryAfter: result.status === 'refused' && result.code === 'rate_limited' ? 10 : null,
    handle: paying ? handle : null,
  }
}

// ---------------------------------------------------------------------------------------------
// Paying (#110)

/** The sha-256 of a payment handle, hex: all that is stored of it (D127 2.2). */
export function hashPaymentHandle(handle: string): string {
  return createHash('sha256').update(handle, 'utf8').digest('hex')
}

/** A payment handle's shape: 16 random bytes, base64url (the shell's `PAYMENT_HANDLE_PATTERN`). */
const HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/

/** How long the paying phone waits between polls of its payment. */
const PAYMENT_POLL_MS = 2_000

/**
 * The same once Restro will never charge it (#1290): the phone already says so, and only the hold's
 * release is still to come, which a provider that refuses Restro's access can put off for long.
 */
const LET_GO_POLL_MS = 10_000

/** The payment a `pay.start` with this action id made at this table, or null. */
async function paymentByAction(
  pool: DbPool,
  target: CodeTarget,
  actionId: string,
): Promise<{ readonly id: string } | null> {
  return withTenant(pool, target.tenantId, async (tx) => {
    const [made] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.actionId, actionId), eq(payments.tableId, target.tableId)))
    return made ?? null
  })
}

/** The hold a `share.hold` with this action id made at this venue, or null. */
async function holdByAction(
  pool: DbPool,
  target: CodeTarget,
  actionId: string,
): Promise<{ readonly id: string } | null> {
  return withTenant(pool, target.tenantId, async (tx) => {
    const [made] = await tx
      .select({ id: paymentHolds.id })
      .from(paymentHolds)
      .where(and(eq(paymentHolds.actionId, actionId), eq(paymentHolds.venueId, target.venueId)))
    return made ?? null
  })
}

/** True when the payment is final (or gone): the phone may start another. */
async function paymentEnded(pool: DbPool, target: CodeTarget, paymentId: string): Promise<boolean> {
  return withTenant(pool, target.tenantId, async (tx) => {
    const [found] = await tx
      .select({ state: payments.state })
      .from(payments)
      .where(eq(payments.id, paymentId))
    return found === undefined || isFinalPaymentState(found.state)
  })
}

/** The tip a `pay.start` (or a Send's pay-first part) names, in the engine's words: zero first (D127). */
function tipOfCommand(command: Readonly<Record<string, unknown>>) {
  const { tipMinor, tipPercent } = command
  if (typeof tipMinor === 'number' && tipMinor > 0) return { kind: 'amount', minor: tipMinor }
  if (typeof tipPercent === 'number') return { kind: 'percent', percent: tipPercent }
  return { kind: 'none' }
}

/** A pay command: the phone's guards, the engine, and the worker's next step. */
async function payAct(
  pool: DbPool,
  input: GuestActInput,
  target: CodeTarget,
  count: (kind: GuardEvent['kind']) => void,
): Promise<GuestActed | GuestStateless> {
  const { type, actionId } = input.command
  const reject = (code: string): GuestActed => ({
    ok: true,
    result: {
      actionId,
      status: 'rejected',
      code,
      subjectId: null,
      ref: null,
      payFirstRefused: null,
    },
    state: null,
    pass: null,
    retryAfter: null,
    handle: null,
  })
  const limits = input.limiter ?? limiter
  const subject = `${target.hash}:${input.phone}`
  let handle: string | null = null
  let command: { readonly type: string; readonly actionId: string } & Record<string, unknown>
  /** When this Pay took `payGap`; null when it took none (a repeat, or not a start). */
  let payTakenAt: number | null = null
  // A Pay that starts no payment for a reason the guest can fix (Turnstile, or one of
  // PAY_GAP_GIVEN_BACK) gives back its 15 s `payGap`, as a refused Send does (RR-26, D122 §4; screen
  // review 11-18, C2), so the guest retries at once. Any other refusal keeps the gap: a stale or
  // crafted Pay sent again and again waits like a real one (#502's review). `pays` (5 in 10 minutes)
  // stays spent either way: it is the ceiling on Turnstile checks and engine writes a phone can
  // cause. A Pay refused for the phone's own open payment keeps both, and a request that throws
  // keeps them too: whether a payment started is unknown. A declined card is not a refusal here:
  // that Pay was accepted, and the guest's next Pay comes well after its gap.
  const giveBackPay = () => {
    if (payTakenAt !== null) limits.giveBack(subject, ['payGap'], payTakenAt)
  }

  if (PAY_STARTS.has(type)) {
    // A repeat of the same tap (its answer was lost) skips the guards: its Turnstile token is
    // spent, and the payment is already counted. The engine gives it a fresh handle.
    const repeat =
      type === 'share.hold'
        ? await holdByAction(pool, target, actionId)
        : await paymentByAction(pool, target, actionId)
    if (repeat === null) {
      const takenAt = Date.now()
      const phoneLimit = limits.take(subject, ['payGap', 'pays'], takenAt)
      if (!phoneLimit.ok) {
        count('phone_limited')
        return limited(phoneLimit)
      }
      payTakenAt = takenAt
      const open = limits.openPayment(subject)
      if (open !== null && !(await paymentEnded(pool, target, open))) return reject('rate_limited')
      // Turnstile at every Pay (D127 §Limits): fail closed, open only when siteverify is down. Its
      // own limit is taken first, as at Send: the phone that keeps failing stops costing a
      // siteverify once the Pay's hits are given back.
      const humanFail = limits.take(subject, ['humanFails'], takenAt)
      if (!humanFail.ok) {
        giveBackPay()
        count('phone_limited')
        return limited(humanFail)
      }
      const token = input.check?.humanToken
      const verdict =
        token === undefined || input.humanCheck === undefined
          ? 'failed'
          : await input.humanCheck(token, actionId, 'pay')
      if (verdict === 'failed') {
        giveBackPay()
        count('human_check_failed')
        return reject('turnstile')
      }
      limits.giveBack(subject, ['humanFails'], takenAt)
      if (verdict === 'unavailable') count('human_check_open')
    }
    handle = randomBytes(16).toString('base64url')
    command =
      type === 'share.start'
        ? {
            type,
            actionId,
            tableId: target.tableId,
            ageMs: input.ageMs,
            // The share is the table's: its handle is made and dropped, never sent to a phone.
            handleHash: hashPaymentHandle(handle),
            pick: input.command.pick,
            seen: input.command.seen,
            ...seenPrepaidOf(input),
          }
        : type === 'share.hold'
          ? {
              type,
              actionId,
              tableId: target.tableId,
              ageMs: input.ageMs,
              handleHash: hashPaymentHandle(handle),
              paymentId: input.command.paymentId,
              part: input.command.part,
              tip: tipOfCommand(input.command),
            }
          : payStartCommand(input, target, type, actionId, handle)
    if (type === 'share.start') handle = null
  } else {
    if (input.handle === undefined || !HANDLE_PATTERN.test(input.handle)) {
      return reject('unknown_payment')
    }
    command = {
      type,
      actionId,
      tableId: target.tableId,
      ageMs: input.ageMs,
      handleHash: hashPaymentHandle(input.handle),
    }
  }

  const { result, state } = await applyService(
    pool,
    command,
    guestContext(target, input.jobId, null),
  )
  if (result.status === 'refused' && PAY_GAP_GIVEN_BACK.has(result.code)) giveBackPay()
  if (result.status === 'refused' && result.code === 'code_retired') {
    return { ok: false, code: 'code_retired' }
  }
  const paymentId = result.details.paymentId
  if (result.status === 'accepted' && typeof paymentId === 'string') {
    const paid = { tenantId: target.tenantId, venueId: target.venueId, paymentId }
    const next = result.details.state
    if (type === 'pay.start') limits.setOpenPayment(subject, paymentId)
    // The worker takes it from here; a job that can't be queued is queued again by the phone's
    // poll of its payment (`guestPayment`, `guestShare`). A share's start is priced, a hold asked
    // for or let go by the prepare step; a guest back from the card form is read by the check.
    const job =
      type === 'pay.start' ||
      type === 'share.start' ||
      type === 'share.hold' ||
      type === 'share.withdraw' ||
      next === 'cancelling'
        ? 'prepare'
        : next === 'awaiting_guest'
          ? 'check'
          : null
    if (job !== null) await input.queuePayment?.(paid, job)
  }

  // Paying is never located: the state is drawn as the phone's pass allows (D122 §4).
  const guard = await readGuard(pool, target)
  if (guard === null) return { ok: false, code: 'code_retired' }
  const now = Date.now()
  const claims = guard.settings.locationCheck
    ? heldClaims(input.pass, input.passKey, target, guard.sittingId, now)
    : null
  const holds =
    claims !== null && (state === null || state.unchanged || state.sitting?.id === claims.sittingId)
  const projected =
    state === null || state.unchanged
      ? null
      : walked(
          projectGuestState(
            state,
            input.view,
            locationOf(guard, holds ? claims : null, now),
            nightOf(guard, now),
            guard.timezone,
          ),
          state,
        )
  return {
    ok: true,
    result: guestResult(result),
    state: projected,
    pass: null,
    retryAfter: null,
    handle: result.status === 'accepted' ? handle : null,
  }
}

/**
 * The party's prepaid credit as the phone was shown it (D180): the shell's `prepaidMinor`, the
 * engine's `seenPrepaidMinor`; and whether it showed it taken off (D181): `prepaidDeducts`, the
 * engine's `seenPrepaidDeducts`. Absent is none; the engine's schema checks the values.
 */
function seenPrepaidOf(input: GuestActInput): {
  readonly seenPrepaidMinor?: unknown
  readonly seenPrepaidDeducts?: unknown
} {
  return {
    ...(input.command.prepaidMinor === undefined
      ? {}
      : { seenPrepaidMinor: input.command.prepaidMinor }),
    ...(input.command.prepaidDeducts === undefined
      ? {}
      : { seenPrepaidDeducts: input.command.prepaidDeducts }),
  }
}

/** A `pay.start`'s command for the engine, with its fresh handle's hash. */
function payStartCommand(
  input: GuestActInput,
  target: CodeTarget,
  type: string,
  actionId: string,
  handle: string,
): { readonly type: string; readonly actionId: string } & Record<string, unknown> {
  return {
    type,
    actionId,
    tableId: target.tableId,
    ageMs: input.ageMs,
    handleHash: hashPaymentHandle(handle),
    pick: input.command.pick,
    seen: input.command.seen,
    ...seenPrepaidOf(input),
    tip: tipOfCommand(input.command),
    // The guest's email for the venue's electronic receipt (D127, #186): the engine's schema
    // checks it, and refuses it where the connector declares no electronic receipt.
    ...(input.command.receiptEmail === undefined
      ? {}
      : { receiptEmail: input.command.receiptEmail }),
  }
}

/** What the paying phone sees of its payment (the shell's `GuestPaymentAnswer`). */
export interface GuestPaymentView {
  readonly id: string
  /** `pay_first`: the payment of a sent order paid at Send; `bill`: lines of the table's bill. */
  readonly mode: 'bill' | 'pay_first'
  /** The short number the guest shows the waiter on the Paid screen (`paymentNumberOf`). */
  readonly number: string
  /** The sitting it was made in (#569): a phone drops a payment of an ended sitting. */
  readonly sitting?: string
  readonly state: string
  readonly reason: string | null
  readonly currency: string
  readonly amountMinor: number | null
  readonly tipMinor: number
  readonly lines: readonly {
    /** The line's name per language; null is "Other item", worded by the shell. */
    readonly name: LocalizedText | null
    readonly quantity: string
    readonly amountMinor: number
  }[]
  /**
   * The money is the venue's: captured, or taken before a close the POS did not confirm (D202),
   * which the phone shows as paid while staff close it on the till.
   */
  readonly taken: boolean
  /** When it was captured (an ISO instant), or null: the Payment confirmation's time. */
  readonly paidAt: string | null
  /**
   * The guest's electronic receipt, once paid (D127, #186): `sent` where Restro sent the POS's
   * file, `requested` where the POS sends it itself; null where none went out and the waiter
   * brings paper (the guest gave no email, or no receipt was issued).
   */
  readonly receiptEmailed: 'sent' | 'requested' | null
  /** The venue's time zone (IANA): the confirmation shows the time there (D127 1.4). */
  readonly timeZone: string
  /** The card form: only while the payment awaits the guest. */
  readonly form: {
    readonly provider: string
    readonly values: Readonly<Record<string, string>>
    readonly confirmSeconds: number
  } | null
  /** Paying stopped before this payment was settled: how its money stands (#1290). */
  readonly stopped?: GuestStop
  /** All of what was taken is refunded (#1388): it no longer reads paid. */
  readonly refundedInFull?: true
  /** The bill was also paid another way, and this card is still to be refunded (D221). */
  readonly paidTwice?: true
  /**
   * A pay-first payment that ended for a new price (D222, #1479): what its guest is asked, and how
   * far their card had come. Only once it ended: until then the card may still hold the amount.
   */
  readonly priceChanged?: PriceChangedWhilePaying
  readonly next: number
}

/** What `guestPayment` needs from its caller. */
export interface GuestPaymentInput {
  /** The table code from `Authorization: Table <code>`. */
  readonly code: string
  /** The payment handle from `X-Restro-Payment`: never logged, never stored. */
  readonly handle: string
  readonly limiter?: GuestLimiter
  /** Queues the worker's next step when the payment waits on it (recovery after a lost job). */
  readonly queuePayment?: QueuePayment
}

/** The states the worker moves on: a poll that finds one queues the step again. */
const WORKER_STEP: Readonly<Record<string, 'prepare'>> = {
  requested: 'prepare',
  priced: 'prepare',
  cancelling: 'prepare',
  // The route after the hold (#111).
  held: 'prepare',
  queued: 'prepare',
  isolated: 'prepare',
  // A pay-first sent order on the payment table (#113), after its entry or a manager's "On the till".
  entered: 'prepare',
  checked: 'prepare',
  closed: 'prepare',
}

/** An unconfirmed close a manager or owner answered: the worker captures or puts the lines back. */
const ANSWERED = ['receipt_printed', 'no_receipt']

/**
 * The worker job a payment waits on, or null where it waits on the guest, staff or nothing. The
 * phone's poll queues it, and so does whoever moved the payment there (a manager's answer: "On the
 * till" leaves it `entered`, "Not on the till" `cancelling`), so the worker never waits for
 * recovery.
 */
export function paymentWorkerJob(payment: {
  readonly state: string
  readonly reason: string | null
}): 'prepare' | null {
  const step = WORKER_STEP[payment.state]
  if (step !== undefined) return step
  return payment.state === 'unconfirmed' && ANSWERED.includes(payment.reason ?? '')
    ? 'prepare'
    : null
}

/** A decimal quantity as the bill shows it: "2.000000" is "2", "0.500000" is "0.5". */
function shownQuantity(quantity: string): string {
  return quantity.includes('.') ? quantity.replace(/\.?0+$/, '') : quantity
}

/**
 * Reads the paying phone's own payment (`GET /api/guest/payment`, #110). The handle names it, and
 * the table's code must still lead to its table. The answer is walked against every backend value
 * of the table's bill and the payment; the form's values are the one provider value it carries.
 */
export async function guestPayment(
  pool: DbPool,
  input: GuestPaymentInput,
): Promise<
  | { readonly ok: true; readonly answer: GuestPaymentView }
  | GuestStateless
  | { readonly ok: false; readonly code: 'unknown_payment' }
> {
  const target = await targetOf(pool, input.code)
  if (target === null) return { ok: false, code: 'code_retired' }
  const codeLimit = (input.limiter ?? limiter).take(target.hash, ['codeRequests'], Date.now())
  if (!codeLimit.ok) return limited(codeLimit)
  if (!HANDLE_PATTERN.test(input.handle)) return { ok: false, code: 'unknown_payment' }
  const handleHash = hashPaymentHandle(input.handle)

  const found = await withTenantAtOneMoment(pool, target.tenantId, async (tx) => {
    const [payment] = await tx
      .select({ ...getTableColumns(payments), heldMinor: refundsHeldSql })
      .from(payments)
      .where(
        and(
          eq(payments.handleHash, handleHash),
          eq(payments.tableId, target.tableId),
          eq(payments.venueId, target.venueId),
        ),
      )
    if (payment === undefined) return null
    const lines = await tx
      .select({
        ref: paymentLines.posLineRef,
        name: paymentLines.name,
        quantity: paymentLines.quantity,
        amountMinor: paymentLines.posAmountMinor,
        closedQuantity: paymentLines.closedQuantity,
        closedMinor: paymentLines.closedMinor,
      })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, payment.id))
      .orderBy(asc(paymentLines.position))
    const [reading] = await tx
      .select({ bills: billReadings.bills })
      .from(billReadings)
      .where(eq(billReadings.tableId, target.tableId))
    const [venue] = await tx
      .select({ timezone: venues.timezone })
      .from(venues)
      .where(eq(venues.id, target.venueId))
    // What went out is what the worker recorded at the close (`receiptEmail` step): the file was
    // sent by Restro (`file_sent`) or the POS was asked to send it (`pos_sent`).
    const newPrices = await newPricesOfPayment({ tx, venueId: target.venueId }, payment)
    const [receiptStep] = await tx
      .select({ outcome: paymentSteps.outcome, answer: paymentSteps.answer })
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, payment.id), eq(paymentSteps.step, 'receiptEmail')))
      .orderBy(desc(paymentSteps.seq))
      .limit(1)
    return {
      // Found through the phone's table: a prepayment (#582) has none, so it is never this one.
      payment: tablePaymentOnly(payment),
      lines,
      receiptStep,
      newPrices,
      stop: await paymentStop({ tx, venueId: target.venueId }, payment),
      now: new Date(),
      bills: reading?.bills,
      timeZone: venue?.timezone ?? 'Europe/Sofia',
    }
  })
  if (found === null) return { ok: false, code: 'unknown_payment' }
  const { payment, lines } = found

  const step = paymentWorkerJob(payment)
  const overdue =
    payment.state === 'awaiting_guest' &&
    payment.confirmBy !== null &&
    payment.confirmBy.getTime() <= found.now.getTime()
  const job = step ?? (overdue ? 'check' : null)
  if (job !== null) {
    await input.queuePayment?.(
      { tenantId: target.tenantId, venueId: target.venueId, paymentId: payment.id },
      job,
    )
  }

  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(payment.formValues ?? {})) {
    if (typeof value === 'string') values[key] = value
  }
  const answer: GuestPaymentView = {
    id: payment.id,
    mode: payment.kind === 'pay_first' ? 'pay_first' : 'bill',
    number: paymentNumberOf(payment.id),
    sitting: payment.sittingId,
    state: payment.state,
    reason: payment.reason,
    currency: payment.currency,
    amountMinor: payment.amountMinor,
    tipMinor: payment.tipMinor,
    // A captured payment shows the lines the POS closed, at what it closed them for, so the lines
    // plus the tip are the total (#197); before that, the lines the guest confirmed.
    lines: lines.flatMap((line) => {
      if (payment.state !== 'captured') {
        return [
          {
            name: line.name,
            quantity: shownQuantity(line.quantity),
            amountMinor: line.amountMinor,
          },
        ]
      }
      return line.closedMinor === null || line.closedQuantity === null
        ? []
        : [
            {
              name: line.name,
              quantity: shownQuantity(line.closedQuantity),
              amountMinor: line.closedMinor,
            },
          ]
    }),
    taken: moneyTaken(payment),
    paidAt: moneyTaken(payment) ? (payment.settledAt?.toISOString() ?? null) : null,
    // A captured payment whose paper receipt is not to be brought had its electronic one go out
    // (the worker passes that at the capture, #186, #200).
    receiptEmailed:
      payment.state === 'captured' &&
      payment.receiptToBringAt === null &&
      found.receiptStep?.outcome === 'done'
        ? found.receiptStep.answer === 'file_sent'
          ? 'sent'
          : found.receiptStep.answer === 'pos_sent'
            ? 'requested'
            : null
        : null,
    timeZone: found.timeZone,
    form:
      payment.state === 'awaiting_guest' && payment.formValues !== null
        ? {
            provider: payment.providerKind,
            values,
            confirmSeconds: seconds(
              (payment.confirmBy?.getTime() ?? found.now.getTime()) - found.now.getTime(),
            ),
          }
        : null,
    ...(found.stop === undefined ? {} : { stopped: found.stop }),
    // A refund that the provider still holds isn't made: the guest keeps reading what they read
    // before it (#1398).
    ...(moneyTaken(payment) && refundMadeInFull(payment) ? { refundedInFull: true as const } : {}),
    ...(paidTwice(payment) && !refundMadeInFull(payment) ? { paidTwice: true as const } : {}),
    ...(found.newPrices === null ? {} : { priceChanged: found.newPrices }),
    next: found.stop === undefined || found.stop === 'checking' ? PAYMENT_POLL_MS : LET_GO_POLL_MS,
  }
  // Every value of the bill and the payment that is the backend's, the provider's reference and
  // the form's values among them: none may appear outside the form (rule 3).
  const backend = billBackendValues(parseStoredBills(found.bills))
  for (const line of lines) if (line.ref !== null) backend.add(line.ref)
  if (payment.providerPaymentRef !== null) backend.add(payment.providerPaymentRef)
  for (const value of Object.values(values)) backend.add(value)
  const paths = forbiddenPaths({ ...answer, form: null }, backend)
  if (paths.length > 0) throw new ForbiddenValueError(paths)
  return { ok: true, answer }
}

// ---------------------------------------------------------------------------------------------
// Sharing the bill by amount (#543, D160 §3)

/** How long an ended share stays on the table's phones, so each reads why it ended. */
const SHARE_SHOWN_AFTER_MS = 10 * 60_000

/** What every phone of the table, and of its linked group, sees of a share of the bill. */
export interface GuestTableShare {
  readonly id: string
  /** The short number the guests show the waiter (`paymentNumberOf`). */
  readonly number: string
  /** `awaiting_guest` while the guests' cards gather; then the payment's own states. */
  readonly state: string
  /** Why it ended (`expired`, `cancelled`, `withdrawn`, `bill_changed`…), or null. */
  readonly reason: string | null
  readonly currency: string
  /** The amount shared: the ticked lines, or the whole bill. */
  readonly sharedMinor: number
  /** The parts the guests' cards hold now, tips aside. */
  readonly heldMinor: number
  /** The parts asked for, at the card form or held, tips aside: "the rest" is what is left. */
  readonly claimedMinor: number
  readonly leftMinor: number
  /** The smallest part, and the smallest rest a part may leave (D160 2.6). */
  readonly minimumMinor: number
  /** When everything is let go if the share is not covered (an ISO instant), from the first hold. */
  readonly endsAt: string | null
  /** How many guests' cards count towards it now. */
  readonly holds: number
  readonly lines: readonly {
    /** The line's name per language; null is "Other item", worded by the shell. */
    readonly name: LocalizedText | null
    readonly quantity: string
    readonly amountMinor: number
  }[]
  /** This phone's own hold, named by its handle; null without one. */
  readonly mine: {
    readonly state: string
    /**
     * Why it ended, or `refund_failed` while the card is charged and its refund did not go through
     * (`cardRefundFailed`), until the venue has given the money back; or `refund_unknown` while
     * nobody knows whether it did (`cardRefundNotKnown`).
     */
    readonly reason: string | null
    /** The part with its tip. */
    readonly amountMinor: number
    readonly tipMinor: number
    /** The card form: only while the hold awaits the guest. */
    readonly form: {
      readonly provider: string
      readonly values: Readonly<Record<string, string>>
      readonly confirmSeconds: number
    } | null
    /** Paying stopped before this guest's part was settled: how their own money stands (#1290). */
    readonly stopped?: GuestHoldStop
    /** What their card was charged, tip included; only while `stopped` is `charged`. */
    readonly chargedMinor?: number
    /**
     * This guest's card was charged, and all of it is refunded, whether or not the bill is paid yet
     * (#1388). Their own phone's fact only: another guest's phone never learns it.
     */
    readonly refundedInFull?: true
    /** The bill was also paid another way, and this card is still to be refunded (D221). */
    readonly paidTwice?: true
  } | null
  /** Paying stopped before the bill was paid: how its money stands for the whole table (#1290). */
  readonly stopped?: 'checking' | 'uncharged'
  /** The venue's time zone (IANA). */
  readonly timeZone: string
}

/** The share as `guestShare` answers it, with its own poll's pace. */
export interface GuestShareView extends GuestTableShare {
  readonly next: number
}

/** What `guestShare` needs from its caller. */
export interface GuestShareInput {
  /** The table code from `Authorization: Table <code>`. */
  readonly code: string
  /** The phone's hold handle from `X-Restro-Payment`, when it holds one: never logged or stored. */
  readonly handle?: string
  readonly limiter?: GuestLimiter
  /** Queues the worker's next step when the share waits on it (recovery after a lost job). */
  readonly queuePayment?: QueuePayment
}

/**
 * `guestShare`'s answer, for the pages loaded before the state carried the share (#596): the same
 * share under the same per-code limit, and `unknown_payment` for a handle that names no part of it.
 */
export async function guestShare(
  pool: DbPool,
  input: GuestShareInput,
): Promise<
  | { readonly ok: true; readonly answer: GuestShareView | null }
  | GuestStateless
  | { readonly ok: false; readonly code: 'unknown_payment' }
> {
  const target = await targetOf(pool, input.code)
  if (target === null) return { ok: false, code: 'code_retired' }
  const codeLimit = (input.limiter ?? limiter).take(target.hash, ['codeRequests'], Date.now())
  if (!codeLimit.ok) return limited(codeLimit)
  if (input.handle !== undefined && !HANDLE_PATTERN.test(input.handle)) {
    return { ok: false, code: 'unknown_payment' }
  }
  const handleHash = input.handle === undefined ? null : hashPaymentHandle(input.handle)
  const share = await readShare(pool, target, {
    handleHash,
    queuePayment: input.queuePayment,
    offered: true,
  })
  // A phone with a hold's handle whose share or part is not this table's.
  if (handleHash !== null && (share === null || share.mine === null)) {
    return { ok: false, code: 'unknown_payment' }
  }
  return { ok: true, answer: share === null ? null : { ...share, next: PAYMENT_POLL_MS } }
}

/** Whether sharing and paying are both on at the table now: what a whole state read would say. */
async function sharingStands(tx: ReadTx, target: CodeTarget): Promise<boolean> {
  const capabilities = await readTableCapabilities(tx, target.tableId)
  const [venue] = await tx
    .select({ settings: venues.settings })
    .from(venues)
    .where(eq(venues.id, target.venueId))
  if (!sharingOffered(capabilities, readPayFirstSettings(venue?.settings ?? {}).itemMode)) {
    return false
  }
  return payingStateOf(await loadPayingConnection(tx, target.venueId), false) !== 'off'
}

/**
 * Reads the table's share of the bill for any of its phones (#543): the latest group payment
 * covering the table (#542: any table of its linked group), still open or ended in the last ten
 * minutes. Every phone sees what is held and what is left; the phone holding a hold's handle sees
 * its own hold and card form. A handle counts only among the holds of that payment, so one from
 * another table or venue is as unknown. Where sharing or paying is off, only a phone holding a part
 * is answered: its card may be held. Nothing here is a local success (D72): each figure is the
 * engine's.
 */
async function readShare(
  pool: DbPool,
  target: CodeTarget,
  input: {
    readonly handleHash: string | null
    readonly queuePayment: QueuePayment | undefined
    /** Whether sharing and paying are on here; null where the caller has not seen. */
    readonly offered: boolean | null
  },
): Promise<GuestTableShare | null> {
  const { handleHash } = input
  const now = new Date()

  const found = await withTenantAtOneMoment(pool, target.tenantId, async (tx) => {
    const [payment] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.venueId, target.venueId),
          isNotNull(payments.sharedMinor),
          or(
            eq(payments.tableId, target.tableId),
            inArray(
              payments.id,
              tx
                .select({ id: paymentLines.paymentId })
                .from(paymentLines)
                .where(eq(paymentLines.tableId, target.tableId)),
            ),
          ),
          or(
            isNull(payments.settledAt),
            gt(payments.settledAt, new Date(now.getTime() - SHARE_SHOWN_AFTER_MS)),
          ),
        ),
      )
      .orderBy(desc(payments.createdAt))
      .limit(1)
    if (payment === undefined) return null
    const readHolds = () =>
      tx
        .select({ ...getTableColumns(paymentHolds), heldMinor: cardRefundsHeldSql })
        .from(paymentHolds)
        .where(eq(paymentHolds.paymentId, payment.id))
        .orderBy(asc(paymentHolds.createdAt), asc(paymentHolds.id))
    let holds = handleHash === null ? null : await readHolds()
    const holder = holds?.some((hold) => hold.handleHash === handleHash) === true
    // Asked only once there is a share to show: most polls find none.
    if (!holder && !(input.offered ?? (await sharingStands(tx, target)))) return null
    holds ??= await readHolds()
    const lines = await tx
      .select({
        ref: paymentLines.posLineRef,
        name: paymentLines.name,
        quantity: paymentLines.quantity,
        amountMinor: paymentLines.posAmountMinor,
      })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, payment.id))
      .orderBy(asc(paymentLines.position))
    const [reading] = await tx
      .select({ bills: billReadings.bills })
      .from(billReadings)
      .where(eq(billReadings.tableId, target.tableId))
    const [venue] = await tx
      .select({ timezone: venues.timezone, settings: venues.settings })
      .from(venues)
      .where(eq(venues.id, target.venueId))
    const mine =
      handleHash === null ? null : (holds.find((hold) => hold.handleHash === handleHash) ?? null)
    // Only a card that is given back in full has such a refund: one charged after it was let go, or
    // one of a share that ended after some cards were charged.
    const refunds =
      mine === null ||
      !(chargedAfterLetGo(mine) || (mine.state === 'captured' && payment.reason === SHARE_REFUNDED))
        ? []
        : await tx
            .select({
              holdId: paymentRefunds.holdId,
              ...refundResultColumns,
            })
            .from(paymentRefunds)
            .where(
              and(eq(paymentRefunds.holdId, mine.id), eq(paymentRefunds.origin, 'share_ended')),
            )
    const givenBack =
      mine !== null &&
      (refunds.some(
        (row) =>
          row.failedAt === null &&
          !refundHeld(row) &&
          !refundNotKnown(row) &&
          (row.providerRefundRef !== null || standingAnswer(row) === 'refunded'),
      ) ||
        refundMadeInFull(mine))
    const refundFailed = mine !== null && cardRefundFailed(mine, refunds)
    const refundUnknown = mine !== null && cardRefundNotKnown(mine, refunds)
    const stop = await shareStop({ tx, venueId: target.venueId }, payment, holds, mine)
    return {
      payment,
      holds,
      mine,
      givenBack,
      refundFailed,
      refundUnknown,
      stop,
      lines,
      bills: reading?.bills,
      venue,
    }
  })
  if (found === null) return null
  const { payment, holds, mine, lines } = found
  const sharedMinor = payment.sharedMinor ?? 0

  // The worker's next step, queued again where a job was lost: a hold to ask for or let go is the
  // prepare step's; a deadline passed is the check's.
  // A share short of one guest's card after its lines moved (D202, #1068) takes parts again, with
  // its own 10 minutes: to the phones it is gathering, so the guest whose card failed sees what is
  // left and Pay, and gets the card form back.
  const short = shareShort(payment)
  const gathering = payment.state === 'awaiting_guest' || short
  const pending = holds.some((hold) => hold.state === 'requested' || hold.state === 'releasing')
  const overdue =
    gathering &&
    ((payment.gatheringEndsAt !== null && payment.gatheringEndsAt <= now) ||
      holds.some(
        (hold) =>
          hold.state === 'awaiting_guest' && hold.confirmBy !== null && hold.confirmBy <= now,
      ))
  const job = pending ? 'prepare' : (paymentWorkerJob(payment) ?? (overdue ? 'check' : null))
  if (job !== null) {
    await input.queuePayment?.(
      { tenantId: target.tenantId, venueId: target.venueId, paymentId: payment.id },
      job,
    )
  }

  const active = holds.filter((hold) => SHARE_ACTIVE_HOLD_STATES.includes(hold.state))
  // A captured card's part stays claimed: it is paid (D202).
  const claimedMinor = claimedOf(holds)
  const heldMinor = sumSignedMinor(holds.filter(pays).map(partOf))
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(mine?.formValues ?? {})) {
    if (typeof value === 'string') values[key] = value
  }
  const answer: GuestTableShare = {
    id: payment.id,
    number: paymentNumberOf(payment.id),
    state: short ? 'awaiting_guest' : payment.state,
    reason: payment.reason,
    currency: payment.currency,
    sharedMinor,
    heldMinor,
    claimedMinor,
    leftMinor: shareRestMinor(sharedMinor, claimedMinor),
    minimumMinor: smallestCardMinor(
      readPayingSettings(found.venue?.settings ?? {}),
      CARD_FLOOR_MINOR,
    ),
    endsAt: payment.gatheringEndsAt?.toISOString() ?? null,
    holds: active.length,
    lines: lines.map((line) => ({
      name: line.name,
      quantity: shownQuantity(line.quantity),
      amountMinor: line.amountMinor,
    })),
    mine:
      mine === null
        ? null
        : {
            // Charged after it was let go: it is being given back until its refund is sent and the
            // provider doesn't hold it (#1398), or the venue has refunded it itself. A share whose end says nothing was charged is not this guest's: their own phone says
            // the venue is checking (`outcome_unknown`), as for any card that was charged (#1290).
            // One charged and refunded in full while paying is stopped reads the same.
            state: !chargedAfterLetGo(mine)
              ? found.stop.mineRefunded === true
                ? 'outcome_unknown'
                : mine.state
              : !found.givenBack
                ? 'releasing'
                : saysUncharged(payment)
                  ? 'outcome_unknown'
                  : 'released',
            reason: found.refundFailed
              ? 'refund_failed'
              : found.refundUnknown
                ? 'refund_unknown'
                : mine.reason,
            amountMinor: mine.amountMinor,
            tipMinor: mine.tipMinor,
            form:
              mine.state === 'awaiting_guest' && mine.formValues !== null
                ? {
                    provider: mine.providerKind,
                    values,
                    confirmSeconds: seconds(
                      (mine.confirmBy?.getTime() ?? now.getTime()) - now.getTime(),
                    ),
                  }
                : null,
            ...(found.stop.mine === undefined ? {} : { stopped: found.stop.mine }),
            ...(found.stop.mine === 'charged' && mine.capturedMinor !== null
              ? { chargedMinor: mine.capturedMinor }
              : {}),
            // A share that ended unpaid says itself that its cards are refunded (D202), and one
            // stopped says what became of the bill (#1290): those words stay.
            ...(mine.state === 'captured' &&
            !chargedAfterLetGo(mine) &&
            found.stop.mineRefunded !== true &&
            payment.reason !== SHARE_REFUNDED &&
            refundMadeInFull(mine)
              ? { refundedInFull: true as const }
              : {}),
            ...(paidTwice(payment) && mine.state === 'captured' && !refundMadeInFull(mine)
              ? { paidTwice: true as const }
              : {}),
          },
    ...(found.stop.share === undefined ? {} : { stopped: found.stop.share }),
    timeZone: found.venue?.timezone ?? 'Europe/Sofia',
  }
  // Every backend value of the bill, the share and its holds, the provider's references and the
  // form's values among them: none may appear outside the phone's own form (rule 3).
  const backend = billBackendValues(parseStoredBills(found.bills))
  for (const line of lines) if (line.ref !== null) backend.add(line.ref)
  for (const hold of holds)
    if (hold.providerPaymentRef !== null) backend.add(hold.providerPaymentRef)
  for (const value of Object.values(values)) backend.add(value)
  const paths = forbiddenPaths(
    { ...answer, mine: answer.mine === null ? null : { ...answer.mine, form: null } },
    backend,
  )
  if (paths.length > 0) throw new ForbiddenValueError(paths)
  return answer
}

/** Whether a phone that follows this group payment is told that nothing was charged. */
function saysUncharged(payment: { readonly state: string; readonly reason: string | null }) {
  if (payment.state === 'not_charged') return true
  const ending = payment.state === 'cancelling' || payment.state === 'released'
  return ending && payment.reason !== SHARE_REFUNDED
}

// ---------------------------------------------------------------------------------------------
// The guest events a phone reports (D142)

/** What a phone reports: a kind it may report, with the age of the tap that made it. */
export type GuestEventReportInput =
  | { readonly kind: 'menu.opened'; readonly ageMs: number }
  | { readonly kind: 'item.opened'; readonly itemId: string; readonly ageMs: number }
  | { readonly kind: 'language.chosen'; readonly locale: Locale; readonly ageMs: number }

/** What a report of guest events needs from its caller. */
export interface GuestEventsInput {
  /** The table code from the `Authorization: Table <code>` header. */
  readonly code: string
  /** The batch, already parsed against the wire shape (`GuestEventsRequestSchema`). */
  readonly events: readonly GuestEventReportInput[]
  readonly limiter?: GuestLimiter
  readonly jobId?: string
}

/** How far apart this server's clock and the database's may be when a held event is placed. */
const CLOCK_GRACE_MS = 5_000

/**
 * Records what a phone reports of its own side of the night (`POST /api/guest/events`, D142): the
 * menu opened, an item opened, a language chosen. The table's code says where it belongs — the
 * venue, the table, the table's open sitting and the venue's service day are read here, never
 * taken from the body — and `recordEvents()` writes it. The three kinds are all a phone may
 * report: an unknown kind, an unknown field or an oversized batch is refused by the wire shape
 * before this, and refused again by core's own union, so a tampered phone can never invent a
 * conversion, a payment or a waiter call.
 *
 * The moment is the server's clock less the age the phone reported for its tap, so a batch a phone
 * held while it was offline lands at the time it happened. Nothing personal is read or written:
 * there is no field for it, and the phone's own value in `X-Restro-Phone` is not asked for here.
 */
export async function reportGuestEvents(
  pool: DbPool,
  input: GuestEventsInput,
): Promise<{ readonly ok: true; readonly recorded: number } | GuestStateless> {
  const target = await targetOf(pool, input.code)
  if (target === null) return { ok: false, code: 'code_retired' }
  const codeLimit = (input.limiter ?? limiter).take(target.hash, ['codeRequests'], Date.now())
  if (!codeLimit.ok) return limited(codeLimit)
  const guard = await readGuard(pool, target)
  if (guard === null) return { ok: false, code: 'code_retired' }

  const now = Date.now()
  // Each event is filed under the service day of its own time, and under the open sitting only when
  // it happened in it: a tap held over 07:00, or from before the table was opened, is not tonight's
  // or this sitting's (screen review 11-18, C5).
  const groups = new Map<
    string,
    { serviceDate: string; inSitting: boolean; batch: GuestEventInput[] }
  >()
  for (const report of input.events) {
    // The phone's own tap, placed back by the age it reported; never ahead of the server's clock.
    const at = new Date(now - Math.max(0, report.ageMs))
    let event: GuestEventInput
    switch (report.kind) {
      case 'menu.opened':
        event = { kind: 'menu.opened', at }
        break
      case 'item.opened':
        event = { kind: 'item.opened', itemId: report.itemId, at }
        break
      case 'language.chosen':
        event = { kind: 'language.chosen', locale: report.locale, at }
        break
      default:
        // A new kind of event fails the build here until it is filed (screen review 11-18, C5).
        report satisfies never
        continue
    }
    const day = serviceDate(at, guard.timezone, guard.dayEndsAt)
    // The sitting's start is the database's clock and `at` this server's: a few seconds of grace.
    const inSitting =
      guard.sittingOpenedAt !== null && at.getTime() >= guard.sittingOpenedAt - CLOCK_GRACE_MS
    const key = `${day}:${inSitting}`
    const group = groups.get(key) ?? { serviceDate: day, inSitting, batch: [] }
    group.batch.push(event)
    groups.set(key, group)
  }
  if (groups.size === 0) return { ok: true, recorded: 0 }

  const jobId = input.jobId ?? `guest-events-${randomUUID()}`
  const written = await withTenantWrite(pool, target.tenantId, async (tx) => {
    let count = 0
    // A Map keeps its insertion order: the groups go in the order of their first event in the
    // phone's list, so `seq` follows it except where a day or sitting boundary splits the list.
    for (const group of groups.values()) {
      const seqs = await recordEvents(
        tx,
        {
          tenantId: target.tenantId,
          venueId: target.venueId,
          tableId: target.tableId,
          serviceDate: group.serviceDate,
          sittingId: group.inSitting ? guard.sittingId : null,
          source: 'guest',
          actor: 'guest',
          jobId,
        },
        group.batch,
      )
      count += seqs.length
    }
    return count
  })
  return { ok: true, recorded: written }
}
