// The payment jobs (#110, #111; D127 §Where things run, §The route, 3.1, 3.9; D202; design §4–§6).
//
//   payment-prepare  move one payment on: price it from a fresh reading of its table (`requested`),
//                    make the provider's hold (`priced`), then the route once it is held: wait for a
//                    payment table, move the lines onto it under the real table's turn, the last
//                    check, the capture (a group payment: every guest's hold), then the close
//                    (D202); or put the lines back and cancel it
//   payment-check    read the provider's payment while the guest is at the card form
//                    (`awaiting_guest`): held, still waiting, or past its deadline
//
// Both queues are `short` with one singleton key and group per payment (`prepareJob`,
// `ONE_RUN_PER_GROUP_JOBS`): a send while one waits is the same job, and one sent while a step runs
// waits behind it. (A failed run waiting for its retry is not the waiting job, so it can sit beside
// one, and two fetches in the same instant could then start both: see "Should two runs meet" below.)
// The guest API queues them after each pay command and again from the paying phone's poll; a
// provider notice queues a check. A check that finds the guest still at the form queues itself again for the deadline, under
// a key of its own so a nudge is never swallowed by the waiting deadline check.
//
// What the jobs keep to:
// - Every state change is a compare-and-set through `applyService` (`payment.price`,
//   `payment.hold_created`, `payment.check`, `payment.settle`); a step that finds the payment
//   moved on changes nothing.
// - Every provider write is recorded `attempting` before the call (`payment.step`) and with its
//   outcome after; its idempotency key is the payment's and the step's, so a retry after an
//   unknown outcome makes the provider do it once.
// - The hold is the POS's own line amounts plus the tip, read fresh from the POS (rule 8, D127
//   3.2); a tip only where the connector declares `recordTipOnClose`.
// - An incomplete reading, a paused connection or an unknown outcome concludes nothing: the job
//   throws and pg-boss retries it (the phone's poll queues it again too).
// - A `sim` instance is refused in production before its host is asked. Restro never refunds.
// - The route (#111): every POS write is a `payment.step` too, recorded inside the instance's
//   budget right before the call, so a write that never left is never counted as attempted. An
//   unknown move or undo is read back from the payment table for the read-back window and never
//   sent again inside it (D127 3.4); an unknown close is `unconfirmed` for a manager or owner after
//   D115's read-back window (a later landing is not ruled out, C52), unless, where the connector
//   declares `readClosedBills`, the bill it was sent for reads closed carrying Restro's reference
//   or a receipt number (D127's third proof; an empty payment table is no proof). A close is sent
//   once. The money is taken before it (D202): a close not proven asks a manager "Paid by card,
//   not closed", and nothing is released or refunded on its own. Where the close came first (a
//   payment in flight at D202's change, one card or a group), after a manager's "No receipt" the hold is
//   released only once a fresh read shows the lines back on the real table; otherwise a manager is
//   asked again (#153).
//   An unknown capture is read back from the provider: captured is done; still held is tried
//   again with a new key (`not_landed`); a read that tells nothing, again with the same key; a
//   hold the read shows gone, or a refusal, takes nothing: before the close an on-bill payment's
//   lines go back (`capture_refused`), a pay-first one is `capture_failed`; after a D127 close it is
//   `capture_failed` and the owners are told. A refusal says so only of its own call: where an
//   earlier attempt may have taken the money (`captureUnanswered`), the payment is read back first,
//   and a read that tells nothing records no refusal and is tried again (#1290). Where the provider
//   refuses Restro's access and not the card (`isAccountRefusal`), no new card can work: "never to
//   be charged" is recorded first, then the lines go back (`access_refused`). A group payment's
//   refused access is not a try, and core refuses that record while a card's answer is missing: a
//   hold a read shows gone is an answer, and is recorded as one.
//   A payment Restro recorded it will never charge (`payment.stop_capture`, #1290) is never captured
//   again: the run reads the record before each step, `payment.step` refuses an attempt the record
//   beat, and the payment ends by letting its hold go (`payment.end_stopped`). A bill closed before
//   its capture has no such record: while paying is stopped (`captureWaits`) nothing is asked, and it
//   is captured once paying works again.
// - Pay-first (#113): a `pay_first` payment's lines are not on the POS. It is priced from what the
//   guest saw at Send, and once queued its sent order is entered on the free payment table
//   (`addLines`, a note naming the guest's table where notes reach the ticket). An entry whose
//   outcome stays unknown after the read-back window is `unconfirmed`, never sent again. After
//   it is entered, the check reads the payment table's bill only (`payment.pay_first_checked`),
//   then the capture and the close are the route's own: nothing after the entry releases the hold.
// - Recovery (#112): a hold is asked for once (D127 3.15): one whose outcome is unknown, or that
//   an earlier run left without its state, is cancelled, and the cancel finds and releases it; never
//   asked for again with its key. A cancel ends `released` only on the provider's own `released`
//   (or `not_found`): a declined card reads `failed` there, and its form still takes another (#1215).
//   While the form is open with nothing held, a cancel refused or unanswered is asked again under a
//   new key (`not_landed`) until it lands, a second card held meanwhile included. A release of a
//   standing hold that the provider refused is read back until the provider drops the hold
//   (`payment.expired`), never sent again. A hold that ran out while the payment waited for a table
//   or for a manager's answer settles it `released`, reason `expired`. The close's answer is recorded
//   with its state (`payment.closed`), so a run that finds a recorded answer goes on from it. Every
//   provider call feeds the venue account's breaker (./payment-breaker.ts); a paused account settles
//   a new hold `paying_paused`.
// - One run of a payment at a time: a run takes no new step past `PAYMENT_RUN_MS` and queues the
//   next, and pg-boss gives it longer than that and one step (`PAYMENT_PREPARE_EXPIRE_SECONDS`)
//   before it fails it and runs it again. Should two runs meet anyway, the real table's turn is
//   the payment's until its lease passes, and a close in flight is waited for, not taken for lost.

import {
  accessRemovedAt,
  addMinor,
  type BillAsRead,
  billAsReadOf,
  type ClosedBill,
  ClosedBillSchema,
  CURRENCIES,
  type Currency,
  captureUnanswered,
  closeProof,
  homeLanguage,
  IsolatedBillSchema,
  type IsolatedHandle,
  isAccountRefusal,
  JOB_NAMES,
  type OrderLine,
  type PayAndCloseResult,
  PaymentHoldIdSchema,
  PaymentIdSchema,
  type PaymentJob,
  PaymentJobSchema,
  type PaymentProvider,
  type PaymentRefusal,
  type PosBill,
  type PosRef,
  type ProviderPayment,
  type ProviderRef,
  payingStopped,
  posRef,
  prepareJob,
  prepaymentsAllowed,
  providerRef,
  readingSchema,
  SERVICE_TIMINGS,
  type ServiceConnector,
  type ServiceTimings,
  serviceDayStartsAt,
  sumSignedMinor,
  type TableBills,
  TableBillsSchema,
  type WriteOutcome,
  wholeBillCloseProof,
} from '@restro/core'
import {
  alertLocale,
  applyService,
  BUDGET_WAIT_MS,
  BUSY_ANSWER,
  billClosedUntaken,
  billIdOf,
  billIsSentOrder,
  CAPTURE_STOPPED_STEP,
  CLOSE_PAYMENT_BILL_STEP,
  chargedAfterLetGo,
  EMPTIED_BILL_BUSY,
  EMPTIED_BILL_TRIES,
  emptiedBillCloses,
  givesPaymentTableBack,
  HOLD_READ_TRIES,
  isFinalPaymentState,
  LEASE_MARGIN_MS,
  lastCheck as linesCheck,
  matchSentOrder,
  NO_TRY_ANSWERS,
  onOwnTable,
  orderingPaused,
  PAYMENT_CONFIRM_MS,
  PAYMENT_LONG_WAIT_MS,
  type PAYMENT_STEP_NAMES,
  PAYMENT_UNCONFIRMED_REASONS,
  PAYMENT_WRITE_PAUSE_MS,
  type PayFirstLine,
  type PaymentEndReason,
  type PaymentStepLines,
  PaymentStepLinesSchema,
  PRICE_CHANGED_REASON,
  PRICE_READ_LIMIT_MS,
  type PriceChange,
  payFirstTableNote,
  paymentStanding,
  prepaymentReceiptAsk,
  quantityKey,
  READ_BACK_EVERY_MS,
  RELEASED_HOLD_ANSWER,
  refundResultColumns,
  type ServiceOptions,
  SHARE_CAPTURE_TRIES,
  SHARE_SHORT,
  sentOrderLinesOf,
  shareRefundsEnded,
  shareShort,
  type TablePayment,
  tableIsNotGone,
  tableLabel,
  tablePaymentOf,
  UNDONE_REASONS,
  WHOLE_BILL_CHANGED,
  type WholeBillRoute,
  wholeBillNow,
  wholeBillRoute,
} from '@restro/core/service'
import {
  billReadings,
  type DbPool,
  integrations,
  locks,
  logEntries,
  PAYMENT_HOLD_FINAL_STATES,
  paymentAccounts,
  paymentHolds,
  paymentLines,
  paymentRefunds,
  paymentSteps,
  payments,
  places,
  sentOrderNotes,
  sentOrders,
  sittings,
  sourceLinks,
  venues,
  venueTables,
  withTenant,
} from '@restro/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import type { Job } from 'pg-boss'

import type { SimPolicy } from '../config'
import { ROUTE_RUNS_AT_ONCE, WAITED_FOR_BACKSTOP_SECONDS } from '../connection'
import type { PaymentProviders } from '../connectors'
import { EmailSendError, type EmailSender, RECEIPT_CALL_TIMEOUT_MS } from '../email/sender'
import type { Logger } from '../logger'
import { type AccessProofs, SHARED_ACCESS_PROOFS } from '../payments/access-proof'
import { refusalFields } from '../payments/refusal-log'
import {
  assertSimAllowed,
  ServiceConnectorRefused,
  serviceConnectorFor,
  serviceContext,
} from '../service-connectors'
import type { Limiter } from '../sync/limiter'
import { type Bounded, bounded } from './connection'
import { type PriceCheckLine, pricesChangedAtPos } from './current-prices'
import { connectionPaused, type InstanceBudgets, PosTurn, SHARED_BUDGETS } from './floor'
import { queueOwedJobs } from './guest-email'
import { toOrderLine } from './order-send'
import {
  type AccountToAsk,
  accountToAsk,
  accountUnrecorded,
  type CaptureWaitKit,
  callIdOf,
  captureRefused,
  captureWaits,
  type StepRecorded,
} from './payment-account'
import { type PaymentBreakers, SHARED_PAYMENT_BREAKERS, watchedProvider } from './payment-breaker'
import type { PrepaymentReceiptKit } from './prepayment-receipt'
import { checkPrepayment, type PrepaymentKit, preparePrepayment } from './prepayments'
import { pricesChangedSinceSend } from './price-while-paying'
import { TABLE_READ_MIN_GAP_MS } from './readings'
import { checkSongHold, prepareSongHold, type SongHoldKit } from './song-holds'
import { queueSongQueueJobs } from './song-nights'
import {
  defineJob,
  defineQueue,
  type JobDefinition,
  type JobQueue,
  type WorkerContext,
} from './types'

export type { PaymentProviders }

/** A step that concluded nothing: pg-boss runs the job again. Never carries a provider value. */
export class PaymentStepRetry extends Error {
  override name = 'PaymentStepRetry'
}

/** The most steps one prepare run takes: from `held` to captured and the table freed is about 8. */
const PREPARE_STEPS = 16
/** How soon a payment waiting for a payment table, or for the real table's turn, looks again. */
const WAIT_SECONDS = 2
/** How soon a POS write whose outcome is unknown is read back again. */
const READ_BACK_SECONDS = READ_BACK_EVERY_MS / 1_000

/**
 * How long one prepare run takes new steps: past it, the run queues the next and ends. A run of
 * many steps (each POS call waits for its turn and its answer) would otherwise outlive pg-boss's
 * expiry, which fails a run still going and starts the same payment again beside it.
 */
export const PAYMENT_RUN_MS = 120_000

/** The provider's own limit on one call: the Stripe client's timeout, with no retries of its own. */
const PROVIDER_CALL_MS = 20_000

/** The default waits between a receipt send's tries (a busy service passes in seconds). */
const RECEIPT_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000]

/**
 * The longest the receipt send takes after the close (#186): each try the service's own limit,
 * and the waits between them. It runs inside the close step, so a step's worst case includes it.
 */
export const RECEIPT_SEND_MS =
  (RECEIPT_RETRY_DELAYS_MS.length + 1) * RECEIPT_CALL_TIMEOUT_MS +
  RECEIPT_RETRY_DELAYS_MS.reduce((sum, wait) => sum + wait, 0)

/**
 * The longest one route step takes for these timings: its turn on the POS, the last check's three
 * POS reads and the hold's read at the provider, the pause and the close, each POS call with its
 * turn at the budget.
 */
export function paymentStepMs(timings: ServiceTimings = SERVICE_TIMINGS): number {
  const read = BUDGET_WAIT_MS + timings.readTimeoutMs
  const write = BUDGET_WAIT_MS + timings.writeTimeoutMs
  return (
    BUDGET_WAIT_MS + 3 * read + PROVIDER_CALL_MS + PAYMENT_WRITE_PAUSE_MS + write + RECEIPT_SEND_MS
  )
}

/**
 * How long pg-boss lets one prepare run go before it fails it and runs it again: past the run's
 * deadline and one step begun just before it, with a margin (as `order-send`'s five minutes).
 */
export const PAYMENT_PREPARE_EXPIRE_SECONDS = 6 * 60

export interface PaymentJobDeps {
  readonly sim: SimPolicy
  readonly providers: PaymentProviders
  readonly budgets?: InstanceBudgets
  /** Builds the connector of an instance; tests pass their own. */
  readonly connectorFor?: typeof serviceConnectorFor
  /** The seam's timings; tests shorten them. */
  readonly timings?: ServiceTimings
  /** Waits before a POS write of the route; tests pass a fake. */
  readonly sleep?: (ms: number) => Promise<void>
  /**
   * BILL_ID_KEY: names a payment table's emptied bill in the task that asks staff to close it, and
   * says the table reading jobs run here (#1465). Null or absent: neither is done.
   */
  readonly billIdKey?: string | null
  /** The provider breakers (`SHARED_PAYMENT_BREAKERS`); tests pass their own. */
  readonly breakers?: PaymentBreakers
  /** The proofs of a refused access (`SHARED_ACCESS_PROOFS`, #1290); tests pass their own. */
  readonly accessProofs?: AccessProofs
  /** The step's turn on the POS, among the instance's other chains of calls; set by the run. */
  readonly posTurn?: PosTurn
  /** The real table's write turn, held from one step of a run to the next (D221); set by the run. */
  readonly tableTurn?: TableTurn
  /**
   * Sends the POS's own receipt file to the guest, from the venue's name (#186); null or absent
   * where RECEIPT_FROM_ADDRESS is unset: a connector that returns the file is then never given
   * the guest's email (the waiter brings paper).
   */
  readonly receiptSender?: Pick<EmailSender, 'sendReceipt'> | null
  /** The waits between a receipt send's tries (default 1 s, then 4 s); tests pass zeros. */
  readonly receiptRetryDelaysMs?: readonly number[]
  /** The platform's prepayment gate (#582); read from the environment when not given. */
  readonly prepaymentsAllowed?: boolean
}

export interface PaymentEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  readonly queue: JobQueue
  readonly jobId: string
  /**
   * Called after each provider or POS step is recorded (a test seam: the crash tests stop the
   * worker there, #112). Throwing ends the run as a crash would.
   */
  readonly onStep?: (step: { readonly step: string; readonly outcome: string }) => Promise<void>
}

/** Where a payment stands after a run, or why the run did nothing. */
export type PaymentRunOutcome =
  | { readonly kind: 'at'; readonly state: string }
  | { readonly kind: 'missing' }

/** What one route step did: moved on (run the next), or wait (the job was queued again). */
type StepDone = 'next' | 'wait'

/** A payment as stored: a table's payment or a booking's prepayment (#582). */
type StoredPayment = typeof payments.$inferSelect
/** A table's payment, the only kind this route moves: its table and sitting are set. */
type PaymentRow = TablePayment<StoredPayment>

async function storedPayment(
  env: PaymentEnvironment,
  target: PaymentJob,
): Promise<StoredPayment | null> {
  const [row] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, target.paymentId), eq(payments.venueId, target.venueId))),
  )
  return row ?? null
}

/**
 * The table's payment, or null where there is none. A prepayment is never one (#582): the jobs
 * hand it to `./prepayments.ts` before they read it here.
 */
async function paymentOf(env: PaymentEnvironment, target: PaymentJob): Promise<PaymentRow | null> {
  const row = await storedPayment(env, target)
  return row === null ? null : tablePaymentOf(row)
}

/** The prepayment route's kit (#582): this module's helpers, bound to the job's payment. */
function prepaymentKit(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
): PrepaymentKit {
  return {
    pool: env.pool,
    log: env.log,
    now: env.now,
    target,
    allowed: deps.prepaymentsAllowed ?? prepaymentsAllowed(process.env),
    // The prepayment's commands owe the guest's email (taken, no longer held): queued with them.
    apply: (command) => apply(env, target, command, queueOwedJobs(env.queue)),
    recordStep: (step, key, accountRef) => recordStep(env, target, step, key, null, accountRef),
    latestStep: (step) => latestStep(env, target, step),
    providerKey: (step) => providerKey(env, target, step),
    provider: (kind) => providerFor(env, target, deps, kind),
    unwatchedProvider: (kind) => providerOf(deps, kind),
    account: () => accountOf(env, target),
    accountGone: (payment) => accountGone(env, target, payment),
    captureUnanswered: async () => captureUnanswered(await captureSteps(env, target)),
    currency: (code) => currencyOf({ currency: code }),
    queuePrepare: (afterSeconds) => queuePrepare(env, target, afterSeconds),
    queueCheck: (afterMs) => queueDeadlineCheck(env, target, afterMs),
    retry: (message) => new PaymentStepRetry(message),
    receipt: prepaymentReceiptKit(env, target, deps),
  }
}

/**
 * The song commands that can change the queue the room reads (D207): a hold that stands puts its
 * request in it, and one let go may take it out. Each writes the room's queue file with itself.
 */
const SONG_QUEUE_COMMANDS: readonly string[] = [
  'songs.hold_checked',
  'songs.release_hold',
  'songs.account_gone',
]

/**
 * One guest's song-request hold (#523): the same helpers as the prepayment's, bound to the
 * job's payment. It needs no guest email, no POS and no platform gate — a request the venue's
 * module switch has closed is never asked for, and a hold already made is ended whatever the switch
 * says afterwards (`command-modules.ts`).
 */
function songHoldKit(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
): SongHoldKit {
  return {
    pool: env.pool,
    log: env.log,
    now: env.now,
    target,
    apply: (command) =>
      apply(
        env,
        target,
        command,
        SONG_QUEUE_COMMANDS.includes(command.type)
          ? queueSongQueueJobs(env.queue, target)
          : undefined,
      ),
    recordStep: (step, key, accountRef) => recordStep(env, target, step, key, null, accountRef),
    latestStep: (step) => latestStep(env, target, step),
    providerKey: (step) => providerKey(env, target, step),
    provider: (kind) => providerFor(env, target, deps, kind),
    unwatchedProvider: (kind) => providerOf(deps, kind),
    account: () => accountOf(env, target),
    accountGone: (payment) => accountGone(env, target, payment),
    captureUnanswered: async () => captureUnanswered(await captureSteps(env, target)),
    captureStopped: () => captureIsStopped(env, target),
    answerUnanswered: (asked, paymentRef) => answerUnanswered(env, target, asked, paymentRef, null),
    currency: (code) => currencyOf({ currency: code }),
    queuePrepare: (afterSeconds) => queuePrepare(env, target, afterSeconds),
    queueCheck: (afterMs) => queueDeadlineCheck(env, target, afterMs),
    retry: (message) => new PaymentStepRetry(message),
  }
}

/**
 * The prepayment's receipt (#585): the guest's address read now, the venue's POS that issues the
 * receipt as a sale of its own, and the sender of the POS's file (#186).
 */
function prepaymentReceiptKit(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
): PrepaymentReceiptKit {
  return {
    ask: (payment) =>
      withTenant(env.pool, target.tenantId, (tx) => prepaymentReceiptAsk(tx, payment)),
    withPos: async (use) => {
      const found = await receiptPosOf(env, target, deps)
      if (found === null) return use(null)
      const { integration, connector } = found
      const issue = connector.issuePrepaymentReceipt
      if (issue === undefined) return use(null)
      const turn = new PosTurn(deps.budgets ?? SHARED_BUDGETS)
      if (!(await turn.take(integration.id))) {
        throw new PaymentStepRetry("the POS gave the prepayment's receipt no turn")
      }
      try {
        const timings = deps.timings ?? SERVICE_TIMINGS
        const budgets = deps.budgets ?? SHARED_BUDGETS
        const context = serviceContext(env.now, budgets.paceOf(integration.id, connector), timings)
        const pos = {
          budget: budgets.forInstance(integration.id),
          timings,
          pause: () => (deps.sleep ?? sleepFor)(PAYMENT_WRITE_PAUSE_MS),
        }
        return await use({
          capabilities: connector.capabilities,
          issue: (request) =>
            writePos(env, target, pos, 'issueReceipt', request.ref, () =>
              issue.call(connector, context, request),
            ),
        })
      } finally {
        turn.release()
      }
    },
    canSendFile: (deps.receiptSender ?? null) !== null,
    sendFile: async (email, file) => {
      const [venue] = await withTenant(env.pool, target.tenantId, (tx) =>
        tx.select({ name: venues.name }).from(venues).where(eq(venues.id, target.venueId)),
      )
      return sendReceipt(env, target.paymentId, deps, {
        to: email,
        venueName: venue?.name ?? '',
        file,
        idempotencyKey: `${target.paymentId}-receipt`,
      })
    },
  }
}

/**
 * The first of the venue's POS instances, by id, whose connector declares `prepaymentReceipt` and
 * whose connection is not paused; null where none. An instance with no service connector is
 * passed over.
 */
async function receiptPosOf(env: PaymentEnvironment, target: PaymentJob, deps: PaymentJobDeps) {
  const found = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .selectDistinct({ integration: integrations })
      .from(places)
      .innerJoin(integrations, eq(integrations.id, places.integrationId))
      .innerJoin(venueTables, eq(venueTables.id, places.tableId))
      .where(
        and(
          eq(venueTables.venueId, target.venueId),
          ne(places.state, 'deleted'),
          isNull(integrations.removedAt),
        ),
      ),
  )
  const instances = found.map((row) => row.integration).sort((a, b) => a.id.localeCompare(b.id))
  for (const integration of instances) {
    if (integration.kind === 'sim') assertSimAllowed(deps.sim)
    let connector: ServiceConnector
    try {
      connector = (deps.connectorFor ?? serviceConnectorFor)(integration, deps.sim)
    } catch (error) {
      if (error instanceof ServiceConnectorRefused) continue
      throw error
    }
    if (!connector.capabilities.prepaymentReceipt) continue
    if (await connectionPaused(env.pool, target.tenantId, integration.id)) continue
    return { integration, connector }
  }
  return null
}

/** The venue's account row, as the payment jobs read it. */
interface VenueAccount {
  readonly providerKind: string
  readonly accountRef: string | null
  readonly state: string
  readonly payingPausedAt: Date | null
  /** Whose access was removed, the accounts the venue used earlier among them (`accessRemovedAt`). */
  readonly checks: unknown
}

/** The venue's account with its provider, when it can take a payment now. */
async function accountOf(
  env: PaymentEnvironment,
  target: PaymentJob,
): Promise<VenueAccount | null> {
  const [account] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        state: paymentAccounts.state,
        payingPausedAt: paymentAccounts.payingPausedAt,
        checks: paymentAccounts.checks,
      })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, target.venueId)),
  )
  return account ?? null
}

/**
 * The account to ask about a table's payment, or about one card of a group payment (D213): the one
 * its hold was asked at, whatever the venue's row says now (`accountToAsk`).
 */
function askAbout(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  hold: HoldRow | null = null,
): Promise<AccountToAsk> {
  return accountToAsk(
    {
      account: () => accountOf(env, target),
      latestStep: async (step) =>
        hold === null
          ? latestStep(env, target, step)
          : ((await holdSteps(env, target, hold.id, step))[0] ?? null),
      provider: (kind) => providerFor(env, target, deps, kind),
      unwatchedProvider: (kind) => providerOf(deps, kind),
    },
    {
      providerKind: payment.providerKind,
      providerAccountRef: hold?.providerAccountRef ?? payment.providerAccountRef,
      providerPaymentRef: (hold ?? payment).providerPaymentRef,
    },
  )
}

/** The account a standing hold is at (`askAbout`), or a retry while there is none to ask. */
async function holdAccount(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  hold: HoldRow | null = null,
): Promise<Extract<AccountToAsk, { kind: 'ask' }>> {
  const asked = await askAbout(env, target, payment, deps, hold)
  if (asked.kind !== 'ask') {
    throw new PaymentStepRetry("the venue's account is gone while a hold stands")
  }
  return asked
}

/**
 * True once Restro's access to the account this payment is held at was removed (D213): nothing can
 * be asked or taken there any more, so the payment is ended with what is known. Only the provider's
 * notice about that very account says so, never a refused call. A payment that kept no account is
 * never ended this way.
 */
async function accountGone(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: Pick<PaymentRow, 'providerKind' | 'providerAccountRef'>,
): Promise<boolean> {
  if (payment.providerAccountRef === null) return false
  return accessRemovedAt(await accountOf(env, target), {
    providerKind: payment.providerKind,
    accountRef: payment.providerAccountRef,
  })
}

/**
 * Ends a table's payment whose account is gone (`accountGone`), or takes it one step on where its
 * lines have to go back first. The command judges it all again under its locks. False where the
 * payment did not move: it goes on as it did, and stays open and visible while it can't end; core
 * keeps why on it (#1290), money already taken and an account never written down included.
 */
async function endAtRemovedAccount(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<boolean> {
  const ended = isFinalPaymentState(payment.state) && !billClosedUntaken(payment)
  if (ended) return false
  const unrecorded = () =>
    accountUnrecorded(
      {
        account: () => accountOf(env, target),
        latestStep: (step) => latestStep(env, target, step),
      },
      payment,
    )
  if (!(await accountGone(env, target, payment)) && !(await unrecorded())) return false
  const gone = await apply(env, target, {
    type: 'payment.account_gone',
    paymentId: target.paymentId,
  })
  return gone.code === null && gone.details.changed === true
}

/** Runs one of the worker's payment commands, as the worker. */
async function apply(
  env: PaymentEnvironment,
  target: PaymentJob,
  command: Record<string, unknown> & { readonly type: string },
  /** The jobs the command owes, queued in its transaction (a prepayment's guest email, #582). */
  queueJobs?: ServiceOptions['queueJobs'],
): Promise<{
  readonly state: string | null
  readonly code: string | null
  readonly details: Readonly<Record<string, unknown>>
}> {
  const { result } = await applyService(
    env.pool,
    command,
    {
      tenantId: target.tenantId,
      venueId: target.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: env.jobId,
    },
    queueJobs === undefined ? {} : { queueJobs },
  )
  if (result.status === 'refused') {
    env.log.warn(
      { paymentId: target.paymentId, command: command.type, code: result.code },
      'a payment step was refused',
    )
    return { state: null, code: result.code, details: result.details }
  }
  const state = result.details.state
  return { state: typeof state === 'string' ? state : null, code: null, details: result.details }
}

/** True once Restro will never charge the payment (core's `payment.stop_capture`, #1290). */
async function captureIsStopped(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, CAPTURE_STOPPED_STEP),
        ),
      )
      .limit(1),
  )
  return rows.length > 0
}

/** The states a table's payment that will never be charged is let go from, before its close. */
const STOPPABLE_STATES: readonly string[] = [
  'awaiting_guest',
  'held',
  'queued',
  'isolated',
  'entered',
  'checked',
]

/**
 * Ends a table's payment that will never be charged (core's `payment.end_stopped`), or takes it one
 * step on where its items have to go back first. A group payment with a card charged ends here, so
 * its other cards are let go at once. False where nothing was written: the payment goes on as it did.
 */
async function endStopped(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<boolean> {
  const ended = await apply(env, target, {
    type: 'payment.end_stopped',
    paymentId: target.paymentId,
  })
  if (ended.code !== null || ended.details.changed !== true) return false
  if (ended.state === 'unconfirmed') await releaseUntilGone(env, target, payment, deps)
  return true
}

/** A capture that was not recorded because the payment is never to be charged: it is let go. */
async function letGoStopped(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<StepDone> {
  if (await endStopped(env, target, payment, deps)) return 'next'
  throw new PaymentStepRetry('a payment that is never to be charged was not let go')
}

/** How soon a card let go is tried again there: as often as the recovery looks at a payment. */
const LET_GO_AGAIN_SECONDS = 60
/** How often a payment whose release the provider refused is read back, or asked again (#1215). */
export const RELEASE_READ_BACK_SECONDS = 10 * 60

/**
 * How long a capture waits after the one before it, where that one is asked again only because the
 * provider refused Restro's access or the release of the hold (#1290). One a minute, as often as the
 * recovery comes round: a guest's open phone runs the payment every few seconds, and none of those
 * runs may send the provider another capture.
 */
const CAPTURE_AGAIN_MS = 60_000

/**
 * The cards a group payment let go of, released now, and looked at again while one is left (#1290):
 * the recovery has no step for a payment that waits for a manager or is settled. Where the provider
 * refused every release that is left, only a read or access can change it: as slowly as the recovery
 * looks at a refused release. The look has a key of its own, as the deadline's check has: the queue
 * keeps one waiting job per key, so under the payment's a manager's answer would be dropped until the
 * look was due.
 */
async function releaseUntilGone(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  await releaseLetGo(env, target, payment, deps)
  const left = (await holdsOf(env, target)).filter((card) => card.state === 'releasing')
  if (left.length === 0) return
  let refused = true
  for (const card of left) {
    const [last] = await holdSteps(env, target, card.id, 'release')
    refused &&= last?.outcome === 'refused' && last.answer !== 'not_landed'
  }
  const job = prepareJob(JOB_NAMES.paymentPrepare, target)
  await env.queue.send(JOB_NAMES.paymentPrepare, job.data, {
    singletonKey: `${job.singletonKey}:release`,
    // In the payment's own group: it never runs beside another step of the payment.
    ...(job.group === undefined ? {} : { group: job.group }),
    startAfter: refused ? RELEASE_READ_BACK_SECONDS : LET_GO_AGAIN_SECONDS,
  })
}

/** Records one provider step (D127 3.9): `attempting` before the call, the outcome after. */
function recordStep(
  env: PaymentEnvironment,
  target: PaymentJob,
  step: (typeof PAYMENT_STEP_NAMES)[number],
  idempotencyKey: string,
  /** A move back's lines, recorded on its `attempting` row only (#153). */
  lines: PaymentStepLines | null = null,
  /** The account a hold is asked at, recorded with its `attempting` row only (#1287). */
  providerAccountRef: string | null = null,
) {
  return async (
    outcome: 'attempting' | 'done' | 'refused' | 'unknown',
    answer: string | null = null,
    /** The provider's own id of the call, where it answered it (`callIdOf`, #1290). */
    requestId: string | null = null,
  ): Promise<StepRecorded> => {
    const recorded = await apply(env, target, {
      type: 'payment.step',
      paymentId: target.paymentId,
      step,
      outcome,
      answer,
      idempotencyKey,
      lines: outcome === 'attempting' ? lines : null,
      providerAccountRef: outcome === 'attempting' ? providerAccountRef : null,
      requestId: outcome === 'attempting' ? null : requestId,
    })
    // A capture that must not be made: the call is not made (core's `payment.step`, #1290).
    const refusedCapture = captureRefused(recorded.code)
    if (refusedCapture !== null) return refusedCapture
    if (recorded.code !== null) throw new PaymentStepRetry(`the ${step} step was not recorded`)
    await env.onStep?.({ step, outcome })
    return 'recorded'
  }
}

/** One recorded row of a provider step. */
interface StepRow {
  readonly outcome: string
  readonly answer: string | null
  readonly seq: number
  /** How long ago it was recorded, by the database's clock. */
  readonly ageMs: number
}

const STEP_ROW = {
  outcome: paymentSteps.outcome,
  answer: paymentSteps.answer,
  seq: paymentSteps.seq,
  ageMs: sql<number>`(extract(epoch from now() - ${paymentSteps.at}) * 1000)::float8`,
} as const

/** The latest recorded row of a provider step, or null before the first. */
async function latestStep(
  env: PaymentEnvironment,
  target: PaymentJob,
  step: (typeof PAYMENT_STEP_NAMES)[number],
): Promise<StepRow | null> {
  const [row] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select(STEP_ROW)
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, target.paymentId), eq(paymentSteps.step, step)))
      .orderBy(desc(paymentSteps.seq))
      .limit(1),
  )
  return row ?? null
}

/** Every recorded row of the payment's captures, latest first: its own, or every card's. */
async function captureSteps(env: PaymentEnvironment, target: PaymentJob): Promise<StepRow[]> {
  return withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select(STEP_ROW)
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, target.paymentId), eq(paymentSteps.step, 'capture')))
      .orderBy(desc(paymentSteps.seq)),
  )
}

/**
 * True where a capture was sent less than `CAPTURE_AGAIN_MS` ago and there is nothing to gain from
 * another one yet (#1290): the provider's latest refusal of it was of Restro's access, or the hold it
 * would take from could not be let go. A card's own refusal is tried again as before.
 */
function capturedLately(captures: readonly StepRow[], release: StepRow | null): boolean {
  const refusal = captures.find((row) => row.outcome === 'refused')
  if (!isAccountRefusal(refusal?.answer ?? null) && release?.outcome !== 'refused') return false
  const last = captures.find((row) => row.outcome === 'attempting')
  return last !== undefined && last.ageMs < CAPTURE_AGAIN_MS
}

/**
 * A capture or a release waits because the provider refuses Restro's access (#1290): core tells
 * Restro's team, once per payment and only after 30 minutes. `refusal` is the provider's latest,
 * null where only a read failed.
 */
async function tellAccessWait(
  env: PaymentEnvironment,
  target: PaymentJob,
  step: 'capture' | 'release',
  holdId: string | null,
  refusal: PaymentRefusal | null,
): Promise<void> {
  await apply(env, target, {
    type: 'payment.access_waiting',
    paymentId: target.paymentId,
    holdId,
    step,
    requestId: refusal?.trace?.requestId ?? null,
  })
}

/** True once the last check could not read this payment's hold (`payment.hold_unread`). */
async function holdWentUnread(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  const [row] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ seq: logEntries.seq })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.venueId, target.venueId),
          eq(logEntries.paymentId, target.paymentId),
          eq(logEntries.kind, 'payment.hold_unread'),
        ),
      )
      .limit(1),
  )
  return row !== undefined
}

/**
 * The idempotency key of a capture or a release: the same on every retry, so a call that landed is
 * never made twice; a new one only after a read showed an earlier call left the hold as it was
 * (`not_landed`), because the provider keeps a server error under its key and answers it again.
 * A hold is captured or released once whatever the key, so a late landing of the earlier call
 * only makes the later one refused.
 */
async function providerKey(
  env: PaymentEnvironment,
  target: PaymentJob,
  step: 'capture' | 'release',
): Promise<string> {
  const missed = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, step),
          eq(paymentSteps.answer, 'not_landed'),
        ),
      ),
  )
  const base = `${target.paymentId}:${step}`
  return missed.length === 0 ? base : `${base}:${missed.length + 1}`
}

/**
 * What a read of the provider says about a capture whose outcome is unknown: `gone` is a hold that
 * no longer stands (`isOver`), so no capture can land any more.
 */
function captureAnswer(
  reading: Awaited<ReturnType<PaymentProvider['readPayment']>>,
): 'landed' | 'not_landed' | 'gone' | 'unknown' {
  if (!reading.complete) return 'unknown'
  if (reading.value.status === 'captured') return 'landed'
  if (reading.value.status === 'held') return 'not_landed'
  return isOver(reading.value) ? 'gone' : 'unknown'
}

/**
 * What a read of the provider says about a release whose outcome is unknown. Held, declined or
 * never touched, it did not land: the payment still holds a card or can take one (#1215).
 */
function releaseAnswer(
  reading: Awaited<ReturnType<PaymentProvider['readPayment']>>,
): 'landed' | 'not_landed' | 'unknown' {
  if (!reading.complete || reading.value.status === 'captured') return 'unknown'
  return reading.value.status === 'released' ? 'landed' : 'not_landed'
}

/**
 * The card form is still open with nothing held: no card was tried, the last one was declined
 * (`failed`), or one is at the bank now. Another card can be held on it until the provider cancels
 * the payment, so a payment read like this is never written `released` (#1215).
 */
function formOpen(payment: ProviderPayment): boolean {
  return payment.status === 'awaiting_guest' || payment.status === 'failed'
}

/**
 * The recorded answer of a refused release says that nothing was held when it was refused:
 * `not_landed`, a read right after it found the form open; or `not_held`, the provider's own word (a
 * card was still at the bank, so a read a moment later may already show it held). Any other answer
 * is taken for the refusal of a hold that stood (#1215).
 */
function refusedWithNothingHeld(answer: string | null): boolean {
  return answer === 'not_landed' || answer === 'not_held'
}

/**
 * A release the provider refused is asked again only where the refusal was not a standing hold's
 * (#1215): the form is still open, or a card was held on it after the refusal; or where it was
 * Restro's access that was refused, which says nothing of the hold (#1290). A standing hold's own is
 * read back, never sent again (#112, R3), and money taken is never released.
 */
function asksReleaseAgain(refusal: string | null, now: ProviderPayment): boolean {
  if (formOpen(now)) return true
  return now.status === 'held' && (refusedWithNothingHeld(refusal) || isAccountRefusal(refusal))
}

function currencyOf(payment: Pick<StoredPayment, 'currency'>): Currency {
  const currency = payment.currency as Currency
  if (!CURRENCIES.includes(currency)) {
    throw new PaymentStepRetry(`the payment's currency ${payment.currency} is not one Restro knows`)
  }
  return currency
}

function providerOf(deps: PaymentJobDeps, kind: string): PaymentProvider {
  const provider = deps.providers.get(kind)
  if (provider === undefined) {
    throw new PaymentStepRetry(`this worker has no payment provider ${kind}`)
  }
  return provider
}

/**
 * The provider of `kind`, each of its calls fed to the venue account's breaker (#112). A call
 * refused for the whole account starts the proof of what is wrong, beside the step (#1290).
 */
function providerFor(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
  kind: string,
): PaymentProvider {
  const breakers = deps.breakers ?? SHARED_PAYMENT_BREAKERS
  const ref = { tenantId: target.tenantId, venueId: target.venueId }
  const provider = providerOf(deps, kind)
  const proofs = deps.accessProofs ?? SHARED_ACCESS_PROOFS
  const proof = (accountRef: string) => ({ env, ref, provider, accountRef, breakers })
  return watchedProvider(
    provider,
    (ok) => breakers.record(env, ref, { kind: 'call', ok }),
    (accountRef) => proofs.start(proof(accountRef)),
    (call) => proofs.heard(proof(call.accountRef.provider), call),
  )
}

/** Why a refused hold settles its payment: too small, the account, or the hold itself. */
function holdRefusalReason(code: string | null): PaymentEndReason {
  if (code === 'amount_too_small') return 'below_minimum'
  return isAccountRefusal(code) ? 'paying_paused' : 'hold_refused'
}

/** `requested`: read the table fresh and price the payment (`payment.price`). */
async function price(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const pos = await posOf(env, target, payment, deps)
  const provider = providerFor(env, target, deps, payment.providerKind)
  const currency = currencyOf(payment)

  let lines: { pos: string; quantity: string; amountMinor: number }[] = []
  let tipAllowed = false
  let advanceAllowed = false
  if (pos !== null) {
    if (pos.paused) throw new PaymentStepRetry('the connection is paused')
    // A pay-first sent order is not on the POS yet: priced at Send, it is never read here (#113).
    // Every table it covers (#542: a linked group's), each read fresh.
    if (payment.kind === 'on_bill')
      lines = await sourceLines(await sourcesOf(env, target, payment, pos))
    tipAllowed = pos.connector.capabilities.recordTipOnClose
    // A party's prepayment taken off the close as one discount (D181).
    advanceAllowed = pos.connector.capabilities.advanceDiscountOnClose
  }
  // No POS table (any more): the picked lines are gone, which `payment.price` releases.
  await apply(env, target, {
    type: 'payment.price',
    paymentId: target.paymentId,
    lines,
    providerMinimumMinor: provider.capabilities.minimumMinor(currency),
    tipAllowed,
    advanceAllowed,
  })
}

/** The hold's description: the venue and the table, as the guest's bank may show them. */
async function descriptionOf(env: PaymentEnvironment, target: PaymentJob, payment: PaymentRow) {
  const [row] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ venue: venues.name, name: venueTables.name, number: venueTables.number })
      .from(venueTables)
      .innerJoin(venues, eq(venues.id, venueTables.venueId))
      .where(eq(venueTables.id, payment.tableId)),
  )
  const table = row?.name ?? row?.number ?? null
  const text = [row?.venue, table].filter((part) => part !== undefined && part !== null).join(' · ')
  return (text === '' ? 'Restro' : text).slice(0, 200)
}

/** `priced`: make the provider's hold (`createHold`), then `payment.hold_created`. */
async function hold(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const settle = (reason: PaymentEndReason, code: string | null = null) =>
    apply(env, target, {
      type: 'payment.settle',
      paymentId: target.paymentId,
      from: 'priced',
      reason,
      ...(code === null ? {} : { code }),
    })
  // A hold is asked for once (D127 3.15). A refusal recorded by an earlier run settles as it did;
  // any other earlier call (no answer, an unknown one, or done without its state) may have made a
  // hold: the payment is cancelled, and the cancel finds the hold and releases it. Never asked for
  // again with its key: the description may have changed since, and the provider would refuse it.
  // Looked at before the venue's account (D213): whatever became of that, a hold may stand.
  const earlier = await latestStep(env, target, 'createHold')
  if (earlier !== null) {
    if (earlier.outcome === 'refused') {
      await settle(holdRefusalReason(earlier.answer), earlier.answer)
      return
    }
    await apply(env, target, { type: 'payment.hold_unknown', paymentId: target.paymentId })
    return
  }
  // The POS's prices before any card is held (#1482), and before the account is looked at, so
  // what that says is still fresh when the hold is asked for.
  if (payment.kind === 'pay_first' && (await endedBeforeHold(env, target, payment, deps))) return
  if (await endedAtNewPrice(env, target, payment)) return
  const account = await accountOf(env, target)
  if (
    account === null ||
    account.accountRef === null ||
    account.providerKind !== payment.providerKind
  ) {
    await settle('paying_not_offered')
    return
  }
  // Lost access, or the provider's breaker (#112): paying pauses at the venue, ordering goes on. A
  // payment stopped then is never charged (#1290), so it opens no card form afterwards either.
  if (payingStopped(account) || (await captureIsStopped(env, target))) {
    await settle('paying_paused')
    return
  }
  if (account.state !== 'connected') {
    await settle('paying_not_offered')
    return
  }
  const provider = providerFor(env, target, deps, payment.providerKind)
  const amountMinor = payment.amountMinor
  if (amountMinor === null || amountMinor <= 0) {
    await settle('below_minimum')
    return
  }
  const idempotencyKey = `${payment.id}:hold`
  // The account goes on the payment with the row before the call, so it is known whatever follows.
  const step = recordStep(env, target, 'createHold', idempotencyKey, null, account.accountRef)
  await step('attempting')
  let outcome: Awaited<ReturnType<PaymentProvider['createHold']>>
  try {
    outcome = await provider.createHold({
      paymentId: PaymentIdSchema.parse(payment.id),
      accountRef: providerRef(account.accountRef),
      amountMinor,
      currency: currencyOf(payment),
      idempotencyKey,
      description: await descriptionOf(env, target, payment),
    })
  } catch (error) {
    // A call that threw may have reached the provider: the cancel finds out and releases it.
    env.log.warn({ paymentId: payment.id, err: error }, 'the hold could not be made')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'unknown') {
    await step('unknown', outcome.reason === 'threw' ? 'threw' : 'unknown', callIdOf(outcome))
    await apply(env, target, { type: 'payment.hold_unknown', paymentId: target.paymentId })
    return
  }
  if (outcome.kind === 'refused') {
    const code = outcome.refusal.code
    env.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to make a hold',
    )
    await step('refused', code, callIdOf(outcome))
    await settle(holdRefusalReason(code), code)
    return
  }
  await step('done', null, callIdOf(outcome))
  const made = await apply(env, target, {
    type: 'payment.hold_created',
    paymentId: target.paymentId,
    providerPaymentRef: outcome.result.paymentRef.provider,
    formValues: { ...outcome.result.form },
  })
  if (made.state === 'awaiting_guest') {
    // The confirm deadline's check (design §6): the guest's own return or a notice comes sooner.
    await queueDeadlineCheck(env, target, PAYMENT_CONFIRM_MS)
    // A price read while the hold was made found no open form to end: looked at again here. This
    // run's next step then lets the payment go.
    await endedAtNewPrice(env, target, payment)
  }
}

/**
 * True when Restro has read another price for the order than its guest agreed to (D222, #1479), so
 * the payment ends: nothing is charged and the guest is asked. Only before the card holds anything as
 * far as Restro knows; a hold that lands meanwhile is let go with the payment.
 */
async function endedAtNewPrice(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<boolean> {
  if (payment.kind !== 'pay_first') return false
  const priceChanges = await pricesChangedSinceSend(env, target)
  if (priceChanges.length === 0) return false
  const ended = await route(env, target, {
    type: 'payment.prices_changed',
    priceChanges,
    read: 'menu',
  })
  return ended.state === 'cancelling' || ended.state === 'released'
}

/**
 * True when a pay-first payment is not to be held any more: the POS charges other prices now than
 * the guest saw (#1482, D222 point 5), or the payment ended while the POS was asked. The guest
 * waits for the card form here, so a POS busy with others is waited for only as long as the read
 * itself may take; with no turn, no answer or a paused connection the card is held as on a POS
 * that cannot be asked, and the entry asks again.
 */
async function endedBeforeHold(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<boolean> {
  const goOn = (why: string, err?: unknown) =>
    env.log.warn(
      { paymentId: payment.id, sentOrderId: payment.sentOrderId, why, err },
      'the current prices could not be read: the order goes on',
    )
  let priceChanges: PriceChange[]
  try {
    const found = await placeOf(env, target, payment.tableId)
    if (found === null) return false
    const connector = (deps.connectorFor ?? serviceConnectorFor)(found.integration, deps.sim)
    // No turn is taken at a POS that has nothing to say.
    if (!connector.capabilities.currentPrices) return false
    const pos = await posOf(env, target, payment, deps, PRICE_READ_LIMIT_MS)
    if (pos === null) return false
    if (pos.paused) {
      goOn('paused')
      return false
    }
    const lines = await enterLinesOf(env, target, payment, pos)
    if (lines === null) return false
    priceChanges = await changedPrices(env, target, payment, pos, lines.priced)
  } catch (error) {
    goOn('failed', error)
    return false
  } finally {
    // The POS has no part in the hold: others have their turn meanwhile.
    deps.posTurn?.release()
  }
  if (priceChanges.length > 0) {
    await route(env, target, { type: 'payment.prices_changed', priceChanges })
    return true
  }
  // The guest may have cancelled while the POS was asked: no card is held for that.
  return (await paymentOf(env, target))?.state !== 'priced'
}

/** The sent order's lines whose price at the POS is not the one the guest saw (#1482). */
function changedPrices(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  lines: readonly PriceCheckLine[],
): Promise<PriceChange[]> {
  return pricesChangedAtPos({
    connector: pos.connector,
    budget: pos.budget,
    context: pos.context,
    lines,
    log: env.log.child({ paymentId: target.paymentId, sentOrderId: payment.sentOrderId }),
  })
}

/**
 * `RELEASED_HOLD_ANSWER` where a payment ended for a new price while its card form was open turns out
 * to hold the amount (#1479): its guest confirmed meanwhile, and is told that the bank may show it.
 * Null otherwise. A reading that fails never holds the release back.
 */
async function heldAfterAll(
  env: PaymentEnvironment,
  payment: PaymentRow,
  asked: Pick<Extract<AccountToAsk, { kind: 'ask' }>, 'provider' | 'accountRef'>,
  paymentRef: ProviderRef,
): Promise<string | null> {
  // `queueEndsAt` is set once a hold is recorded: that one is known already.
  if (payment.reason !== PRICE_CHANGED_REASON || payment.queueEndsAt !== null) return null
  try {
    const read = await asked.provider.readPayment(asked.accountRef, paymentRef)
    return read.complete && read.value.status === 'held' ? RELEASED_HOLD_ANSWER : null
  } catch (err) {
    env.log.warn({ paymentId: payment.id, err }, 'a payment could not be read before its release')
    return null
  }
}

/** Asks the provider to let a hold go: an answer that never came, or a call that threw, is unknown. */
async function askRelease(
  env: PaymentEnvironment,
  target: PaymentJob,
  asked: Pick<Extract<AccountToAsk, { kind: 'ask' }>, 'provider' | 'accountRef'>,
  paymentRef: ProviderRef,
  idempotencyKey: string,
): ReturnType<PaymentProvider['release']> {
  try {
    return await asked.provider.release({
      accountRef: asked.accountRef,
      paymentRef,
      idempotencyKey,
    })
  } catch (error) {
    env.log.warn({ paymentId: target.paymentId, err: error }, 'the hold could not be released')
    return { kind: 'unknown', reason: 'threw' }
  }
}

/** `cancelling`: release the provider's payment, if there is one, then settle it `released`. */
async function cancel(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const settle = () =>
    apply(env, target, {
      type: 'payment.settle',
      paymentId: target.paymentId,
      from: 'cancelling',
      reason: 'cancelled',
    })
  // A pay-first sent order that may be on the POS is never released on its own (D127 3.13): without a
  // manager's answer the cancel is turned into a question, before the provider is called.
  if (
    payment.kind === 'pay_first' &&
    payment.reason !== 'no_receipt' &&
    payment.reason !== 'not_on_till' &&
    (await entryAttempted(env, target))
  ) {
    await route(env, target, {
      type: 'payment.entered',
      outcome: 'unknown',
      billRef: null,
      code: 'cancel_after_entry',
    })
    return
  }
  const asked = await askAbout(env, target, payment, deps)
  // No hold was ever asked for: nothing stands anywhere.
  if (asked.kind === 'never_asked') {
    await settle()
    return
  }
  if (asked.kind === 'none') {
    throw new PaymentStepRetry("the venue's account is gone while a hold may stand")
  }
  const { provider, accountRef } = asked
  // "No such payment" ends it only from the account the hold was asked at, and never after a capture
  // that got no answer: the card may have been charged (D213).
  const notFoundEnds = async () =>
    asked.notFoundIsProof && !captureUnanswered(await captureSteps(env, target))
  let paymentRef = payment.providerPaymentRef
  if (paymentRef === null) {
    // The hold's call may have reached the provider before the guest cancelled: ask (D127 3.9).
    const find = recordStep(env, target, 'findByPaymentId', `${payment.id}:find`)
    await find('attempting')
    const found = await provider.findByPaymentId(accountRef, PaymentIdSchema.parse(payment.id))
    if (!found.complete) {
      await find('unknown', 'incomplete', callIdOf(found))
      throw new PaymentStepRetry('the provider could not say whether a hold was made')
    }
    await find('done', found.value === null ? 'none' : 'found', callIdOf(found))
    if (found.value === null && !(await notFoundEnds())) {
      throw new PaymentStepRetry('the hold was not found, which does not prove there is none')
    }
    // Declined (`failed`), it still takes another card: it goes on to the cancel (#1215).
    if (found.value === null || found.value.status === 'released') {
      await settle()
      return
    }
    paymentRef = found.value.ref.provider
  }
  // A hold the last check could not read is read before any release: never released on a guess.
  // Unread, it stays as it is, and the recovery reads it again every 10 minutes (D125, RR-18).
  if (await holdWentUnread(env, target)) {
    const read = await provider.readPayment(accountRef, providerRef(paymentRef))
    if (!read.complete) throw new PaymentStepRetry('the unread hold could not be read back')
    if (read.value.status === 'released') {
      await expire(env, target, read.value.status)
      return
    }
  }
  // A release of a standing hold that the provider refused is never sent again (#112, R3): the hold
  // is read back until the provider drops it (it runs out at its capture deadline at the latest),
  // which settles the payment `released`, reason `expired`. One refused while the card form was open
  // with nothing held is asked again under a new key until it lands, since nothing else ends it
  // (#1215): the payment then keeps its own reason. So is one refused for Restro's access (#1290).
  const lastRelease = await latestStep(env, target, 'release')
  if (lastRelease?.outcome === 'refused' && lastRelease.answer !== 'not_found') {
    const read = await provider.readPayment(accountRef, providerRef(paymentRef))
    if (!read.complete) {
      if (isAccountRefusal(lastRelease.answer)) {
        await tellAccessWait(env, target, 'release', null, null)
      }
      throw new PaymentStepRetry('the refused hold could not be read back')
    }
    if (read.value.status === 'released') {
      if (refusedWithNothingHeld(lastRelease.answer)) await settle()
      else await expire(env, target, read.value.status)
      return
    }
    if (!asksReleaseAgain(lastRelease.answer, read.value)) {
      // The owners and the team are told, once (a run that died before telling them). A hold that
      // reads as captured was charged by hand at the provider, whatever the release was refused for:
      // no payment is cancelled while a capture of Restro's own may have landed.
      const charged = read.value.status === 'captured'
      await apply(env, target, {
        type: 'payment.release_refused',
        paymentId: target.paymentId,
        code: charged ? 'already_captured' : (lastRelease.answer ?? 'unknown'),
      })
      return
    }
    if (lastRelease.answer !== 'not_landed') {
      const refusedKey = await providerKey(env, target, 'release')
      await recordStep(env, target, 'release', refusedKey)('refused', 'not_landed')
    }
  }
  const idempotencyKey = await providerKey(env, target, 'release')
  const step = recordStep(env, target, 'release', idempotencyKey)
  await step('attempting', await heldAfterAll(env, payment, asked, providerRef(paymentRef)))
  const outcome = await askRelease(env, target, asked, providerRef(paymentRef), idempotencyKey)
  if (outcome.kind === 'unknown') {
    // Read back (#111): released is done; still held, or open for a card, is tried again with a new
    // key.
    const answer = releaseAnswer(await provider.readPayment(accountRef, providerRef(paymentRef)))
    await step('unknown', answer, callIdOf(outcome))
    if (answer === 'landed') {
      await settle()
      return
    }
    throw new PaymentStepRetry('the release has an unknown outcome')
  }
  if (outcome.kind === 'refused') {
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    if (outcome.refusal.code === 'not_found') {
      if (!(await notFoundEnds())) {
        throw new PaymentStepRetry('the hold was not found, which does not prove there is none')
      }
      await settle()
      return
    }
    // A refusal may only mean the provider cancelled the payment already: read it back (D127 3.4),
    // and settle a payment that holds nothing and never will.
    const read = await provider.readPayment(accountRef, providerRef(paymentRef))
    if (read.complete && read.value.status === 'released') {
      await settle()
      return
    }
    // Refused with the form open and nothing held: recorded, so the next run asks again under a new
    // key, whatever the guest's next card did meanwhile (#1215).
    if (read.complete && formOpen(read.value)) await step('refused', 'not_landed')
    // The payment stays `cancelling`: the recovery queues the next run, which asks again or, for a
    // hold that stands, reads it back until the provider drops it. The owners and the team are told.
    env.log.error(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to release a payment Restro cancelled',
    )
    await apply(env, target, {
      type: 'payment.release_refused',
      paymentId: target.paymentId,
      code: outcome.refusal.code,
    })
    if (isAccountRefusal(outcome.refusal.code)) {
      await tellAccessWait(env, target, 'release', null, outcome.refusal)
    }
    return
  }
  await step('done', null, callIdOf(outcome))
  await settle()
}

/**
 * True once a pay-first payment's sent order may be on the POS: an `addLines` left with no answer yet,
 * or one that landed or whose outcome is unknown (as core's `enterAttempted`).
 */
async function entryAttempted(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  const steps = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ outcome: paymentSteps.outcome })
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, target.paymentId), eq(paymentSteps.step, 'addLines')))
      .orderBy(desc(paymentSteps.seq)),
  )
  const [latest] = steps
  return (
    latest?.outcome === 'attempting' ||
    steps.some((step) => step.outcome === 'done' || step.outcome === 'unknown')
  )
}

// ---------------------------------------------------------------------------------------------
// The route after the hold (#111)

/** One step of a payment's run. */
type RouteStep = (
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
) => Promise<StepDone>

/** The POS of a payment's table: its connector, its instance's budget and the table's ref. */
interface PaymentPos {
  /** The POS instance: a payment over several tables needs every one served by it (#542). */
  readonly integrationId: string
  readonly connector: ServiceConnector
  readonly budget: Limiter
  readonly table: PosRef
  readonly paused: boolean
  readonly timings: ServiceTimings
  readonly context: ReturnType<typeof serviceContext>
  /** The wait before a write (`PAYMENT_WRITE_PAUSE_MS`). */
  readonly pause: () => Promise<void>
}

/** The POS place of one of the venue's tables (a payment table too), with its instance. */
async function placeOf(env: PaymentEnvironment, target: PaymentJob, tableId: string) {
  return withTenant(env.pool, target.tenantId, async (tx) => {
    const [place] = await tx
      .select({ integrationId: places.integrationId, placeId: places.placeId })
      .from(places)
      .where(and(eq(places.tableId, tableId), ne(places.state, 'deleted')))
    if (place === undefined) return null
    const [integration] = await tx
      .select()
      .from(integrations)
      .where(eq(integrations.id, place.integrationId))
    return integration === undefined || integration.removedAt !== null
      ? null
      : { place, integration }
  })
}

/** The POS of the payment's table, or null when the table has no POS place (any more). */
async function posOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  turnWaitMs: number = BUDGET_WAIT_MS,
): Promise<PaymentPos | null> {
  const found = await placeOf(env, target, payment.tableId)
  if (found === null) return null
  const { integration, place } = found
  if (integration.kind === 'sim') assertSimAllowed(deps.sim)
  if (deps.posTurn !== undefined && !(await deps.posTurn.take(integration.id, turnWaitMs))) {
    throw new PaymentStepRetry('the POS gave the step no turn')
  }
  const timings = deps.timings ?? SERVICE_TIMINGS
  const budgets = deps.budgets ?? SHARED_BUDGETS
  const connector = (deps.connectorFor ?? serviceConnectorFor)(integration, deps.sim)
  return {
    integrationId: integration.id,
    connector,
    budget: budgets.forInstance(integration.id),
    table: posRef(place.placeId),
    paused: await connectionPaused(env.pool, target.tenantId, integration.id),
    timings,
    context: serviceContext(env.now, budgets.paceOf(integration.id, connector), timings),
    pause: () => (deps.sleep ?? sleepFor)(PAYMENT_WRITE_PAUSE_MS),
  }
}

/** The POS ref of the payment's payment table. */
async function paymentTableOf(env: PaymentEnvironment, target: PaymentJob, payment: PaymentRow) {
  if (payment.paymentTableId === null) throw new PaymentStepRetry('the payment has no table')
  const found = await placeOf(env, target, payment.paymentTableId)
  if (found === null) throw new PaymentStepRetry('the payment table has no POS place')
  return posRef(found.place.placeId)
}

/**
 * One table the payment's lines are on: its own, or another table of its linked group (#542). `pos`
 * is the payment's POS at that table, null where the payment's POS instance serves it no more.
 */
interface PaymentSource {
  readonly tableId: string
  readonly pos: PaymentPos | null
}

/** The tables the payment's lines are on, in table-id order (the order of their moves). */
async function sourcesOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
): Promise<PaymentSource[]> {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .selectDistinct({ tableId: paymentLines.tableId })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, payment.id)),
  )
  const ids = [...new Set(rows.map((row) => row.tableId))].sort()
  if (ids.length === 0) ids.push(payment.tableId)
  const sources: PaymentSource[] = []
  for (const tableId of ids) {
    if (tableId === payment.tableId) {
      sources.push({ tableId, pos })
      continue
    }
    const found = await placeOf(env, target, tableId)
    sources.push({
      tableId,
      pos:
        found === null || found.integration.id !== pos.integrationId
          ? null
          : { ...pos, table: posRef(found.place.placeId) },
    })
  }
  return sources
}

/** True when the payment's lines are on another table than its own, or on several (#542). */
function acrossTables(payment: PaymentRow, sources: readonly PaymentSource[]): boolean {
  return sources.length > 1 || sources[0]?.tableId !== payment.tableId
}

/** Every line of the tables the payment's lines are on, read now; a table not served adds none. */
async function sourceLines(sources: readonly PaymentSource[]) {
  const lines: ReturnType<typeof linesOf> = []
  for (const source of sources) {
    if (source.pos !== null) lines.push(...linesOf(await readPos(source.pos, source.pos.table)))
  }
  return lines
}

/** A complete reading of one POS table, or a retry: an incomplete one concludes nothing (rule 6). */
async function readPos(pos: PaymentPos, table: PosRef): Promise<TableBills> {
  const answer = await bounded(pos.budget, pos.timings.readTimeoutMs, () =>
    pos.connector.readTable(pos.context, table),
  )
  if (answer.kind !== 'answered') throw new PaymentStepRetry('the table was not read in time')
  const parsed = readingSchema(TableBillsSchema).safeParse(answer.value)
  if (!parsed.success) throw new PaymentStepRetry('the reading did not have the expected shape')
  if (!parsed.data.complete) throw new PaymentStepRetry('the table reading was not complete')
  return parsed.data.value
}

/** Every line of a reading, as the commands take them. */
function linesOf(bills: TableBills) {
  return bills.bills.flatMap((bill) =>
    bill.lines.map((line) => ({
      pos: line.ref.pos,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
    })),
  )
}

/** The route's POS writes, as `payment.step` records them; and a prepayment's receipt sale (#585). */
type RouteWrite =
  | 'isolateLines'
  | 'undoIsolate'
  | 'payAndClose'
  | 'addLines'
  | 'issueReceipt'
  | typeof CLOSE_PAYMENT_BILL_STEP

/**
 * One POS write of the route. It is recorded `attempting` inside the instance's turn, right before
 * the call, so a write that never left is never counted (a close that never left is no close).
 * Late or thrown after it left: `unknown`.
 */
async function writePos<R>(
  env: PaymentEnvironment,
  target: PaymentJob,
  pos: Pick<PaymentPos, 'budget' | 'timings' | 'pause'>,
  step: RouteWrite,
  ref: string,
  call: () => Promise<WriteOutcome<R>>,
  lines: PaymentStepLines | null = null,
  /** False for the close: its answer is recorded with its state (`payment.closed`, #112). */
  recordAnswer = true,
  /**
   * On the `attempting` row: the POS bill a close closes (`closeProofOf`), the payment table's own
   * bill a move back empties (`closeOwnBill`), or the lines a move takes only part of
   * (`partOfLines`).
   */
  attemptAnswer: string | null = null,
): Promise<WriteOutcome<R>> {
  await pos.pause()
  const record = recordStep(env, target, step, ref, lines)
  let attempted = false
  let answer: Bounded<WriteOutcome<R>>
  try {
    answer = await bounded(pos.budget, pos.timings.writeTimeoutMs, async () => {
      // A close is sent once, a prepayment's receipt sale once (#585), and an entry once unless
      // the POS refused it (nothing written): another run of this payment that got its turn
      // first has sent it.
      if (step === 'payAndClose' || step === 'addLines' || step === 'issueReceipt') {
        // A close is sent once at each table: the guests' own, then a payment table (D221).
        const earlier = await callsOf(env, target, step, step === 'payAndClose' ? ref : undefined)
        if (earlier !== null && (step !== 'addLines' || earlier.outcome !== 'refused')) {
          throw new PaymentStepRetry(`the ${step} was attempted already`)
        }
      }
      await record('attempting', attemptAnswer)
      attempted = true
      return call()
    })
  } catch (error) {
    if (!attempted) throw error
    env.log.warn({ paymentId: target.paymentId, step, err: error }, 'a POS write threw')
    await record('unknown', 'threw')
    return { kind: 'unknown', reason: 'threw' }
  }
  if (answer.kind === 'no_turn') throw new PaymentStepRetry(`no turn at the POS for ${step}`)
  if (answer.kind === 'late') {
    await record('unknown', 'late')
    return { kind: 'unknown', reason: 'late' }
  }
  const outcome = answer.value
  if (outcome.kind === 'unknown') await record('unknown', 'unknown')
  else if (!recordAnswer) return outcome
  else if (outcome.kind === 'done') await record('done')
  else await record('refused', outcome.refusal.code)
  return outcome
}

/**
 * Runs a route command; a refusal concluded nothing and the job runs again. A card's charge core
 * can't record is refused on every run, so Restro's team is told of that one (#1290).
 */
async function route(
  env: PaymentEnvironment,
  target: PaymentJob,
  command: Record<string, unknown> & { readonly type: string },
) {
  const answer = await apply(env, target, { paymentId: target.paymentId, ...command })
  if (command.type === 'share.hold_captured' && answer.code === 'payment_mismatch')
    await tellChargeRefused(env, target, command.holdId)
  if (answer.code !== null)
    throw new PaymentStepRetry(`${command.type} was refused: ${answer.code}`)
  return answer
}

/**
 * Counts the wait that `answer` tells of where it is over `PAYMENT_LONG_WAIT_MS` (#111): the Log's
 * line carries `longWait` too.
 */
function countLongWait(
  env: PaymentEnvironment,
  payment: PaymentRow,
  answer: Awaited<ReturnType<typeof route>>,
  words: string,
): void {
  const { waitedMs } = answer.details
  if (typeof waitedMs !== 'number' || waitedMs <= PAYMENT_LONG_WAIT_MS) return
  env.log.info({ paymentId: payment.id, waitedMs }, words)
}

/**
 * What became of a payment's move or entry at the POS. A long wait for a busy one is counted where
 * the POS then said yes, or where the wait was used up; a payment something else ended tells of none.
 */
async function tellWrite(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  command: Record<string, unknown> & { readonly type: 'payment.isolated' | 'payment.entered' },
): Promise<void> {
  const answer = await route(env, target, command)
  countLongWait(env, payment, answer, 'a payment waited long for a busy POS')
}

/**
 * The provider says a card was charged above its part, which core never records: since when is kept,
 * and Restro's team is told once, after 30 minutes (`payment.charge_refused`, #1290).
 */
async function tellChargeRefused(
  env: PaymentEnvironment,
  target: PaymentJob,
  holdId: unknown,
): Promise<void> {
  await apply(env, target, {
    type: 'payment.charge_refused',
    paymentId: target.paymentId,
    holdId,
  })
}

/**
 * Takes the real table's write turn (the fence), or null while a send holds it. `tableId` names
 * another table the payment's lines are on (#542); left out, the payment's own.
 */
async function takeTurn(
  env: PaymentEnvironment,
  target: PaymentJob,
  tableId?: string,
): Promise<number | null> {
  const taken = await route(env, target, {
    type: 'payment.turn',
    release: null,
    ...(tableId === undefined ? {} : { tableId }),
  })
  const fence = taken.details.fence
  return taken.details.turn === 'taken' && typeof fence === 'number' ? fence : null
}

/**
 * The real table's write turn while a run holds it from one step to the next: a whole bill is
 * decided on, checked, paid and closed on the guests' own table in one turn (D221). A run that died
 * leaves a turn that runs out.
 */
interface TableTurn {
  fence: number | null
}

/**
 * Takes the real table's turn for this run, or holds the one it has for longer. False while
 * something else holds it. A turn that ran out under the run concludes nothing: it starts again
 * from a fresh reading.
 */
async function keepTurn(
  env: PaymentEnvironment,
  target: PaymentJob,
  { tableTurn }: PaymentJobDeps,
): Promise<boolean> {
  if (tableTurn === undefined) throw new Error('a run holds its table turn')
  if (tableTurn.fence === null) {
    tableTurn.fence = await takeTurn(env, target)
    return tableTurn.fence !== null
  }
  const kept = await route(env, target, {
    type: 'payment.turn',
    release: null,
    renew: tableTurn.fence,
  })
  if (kept.details.turn === 'renewed') return true
  tableTurn.fence = null
  throw new PaymentStepRetry("the table's turn ran out")
}

/** Gives the run's turn back, if it holds one. */
async function releaseTurn(
  env: PaymentEnvironment,
  target: PaymentJob,
  { tableTurn }: PaymentJobDeps,
): Promise<void> {
  const fence = tableTurn?.fence ?? null
  if (tableTurn === undefined || fence === null) return
  tableTurn.fence = null
  await route(env, target, { type: 'payment.turn', release: fence })
}

/** Waits for the real table's turn: looked at again in a moment. */
async function waitForTurn(env: PaymentEnvironment, target: PaymentJob): Promise<'wait'> {
  await queuePrepare(env, target, WAIT_SECONDS)
  return 'wait'
}

/** True while the payment's wait (`queueEndsAt`) still runs: it may ask the POS again. */
const timeLeft = (env: PaymentEnvironment, payment: PaymentRow): boolean =>
  payment.queueEndsAt !== null && env.now() < payment.queueEndsAt

/** The POS said no because it is busy: nothing was written, and it may say yes in a moment. */
const isBusy = (answer: { readonly outcome: string; readonly code: string | null }): boolean =>
  (answer.outcome === 'refused' || answer.outcome === 'partly') && answer.code === BUSY_ANSWER

/** The earlier calls of a write whose latest answer was "busy", and what comes of them now. */
type AfterBusy =
  | { readonly next: 'ask' | 'wait' }
  /** Not asked again. `unrefused`: an earlier call may have been done (`callsOf`). */
  | { readonly next: 'end'; readonly unrefused: boolean }

/**
 * Before a write the POS answered "busy" is sent again (#1521): everything that held before the
 * first one has to hold still. `end` once the payment's wait is used up, or where it will never be
 * charged. `wait` while ordering is paused here, as a payment waits for its payment table then.
 * `ask` otherwise, a first call included: what the POS shows now is read by the write itself.
 */
async function afterBusy(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  step: 'isolateLines' | 'addLines',
): Promise<AfterBusy> {
  const calls = await callsOf(env, target, step)
  if (calls?.outcome !== 'refused' || calls.answer !== BUSY_ANSWER) return { next: 'ask' }
  if (
    !timeLeft(env, payment) ||
    (await captureIsStopped(env, target)) ||
    (await accountGone(env, target, payment))
  ) {
    return { next: 'end', unrefused: calls.unrefused }
  }
  const paused = await withTenant(env.pool, target.tenantId, (tx) =>
    orderingPaused({ tx, venueId: target.venueId }, payment.tableId, payment.barId),
  )
  return { next: paused ? 'wait' : 'ask' }
}

/** Where the payment stands with the guests' own bill (D221): only a bill's payment ever takes it. */
async function wholeRouteOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<WholeBillRoute> {
  if (payment.kind !== 'on_bill') return { route: 'none', bill: null }
  return withTenant(env.pool, target.tenantId, (tx) => wholeBillRoute({ tx }, payment.id))
}

/** True while the payment's bill stands on the guests' own table: nothing may have moved (#1510). */
async function stillOnOwnTable(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<boolean> {
  return withTenant(env.pool, target.tenantId, (tx) => onOwnTable({ tx }, payment))
}

/** A table's bills as the whole bill's commands take them. */
function wholeReadings(bills: TableBills) {
  return bills.bills.map((bill) => ({
    pos: bill.ref.pos,
    totalMinor: bill.totalMinor,
    paidMinor: bill.paidMinor,
    paymentInFlight: bill.paymentInFlight,
    lines: bill.lines.map((line) => ({
      pos: line.ref.pos,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
    })),
  }))
}

/**
 * The reference of a payment's close. A bill that changed on the guests' own table was refused there
 * and nothing closed; the close of its paid lines on a payment table is another one (D221).
 */
const closeRefOf = (payment: PaymentRow, { route }: WholeBillRoute): string =>
  route === 'left' ? `${payment.id}-table-close` : `${payment.id}-close`

/** The calls of one POS write so far: how the latest ended, how long ago it and the first left. */
interface StepCalls {
  /** The latest row: `attempting` (no answer recorded yet), `done`, `refused` or `unknown`. */
  readonly outcome: string
  /** The latest row's answer: a refusal's code, or how an unknown ended. */
  readonly answer: string | null
  /** One of the calls, not only the latest, has any answer but a plain no: it may have been done. */
  readonly unrefused: boolean
  readonly lastAgeMs: number
  readonly firstAgeMs: number
}

/**
 * The payment's calls of `step`, or null before the first. Ages are on the database's clock, as
 * the leases' deadlines are, so every worker reads the same window.
 */
async function callsOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  step: RouteWrite,
  /**
   * Only the calls of this reference and its parts (`<ref>-2`, …): one table's move of a payment
   * over several, bill by bill (#542).
   */
  ref?: string,
): Promise<StepCalls | null> {
  const left = sql`${paymentSteps.outcome} = 'attempting'`
  const [row] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({
        outcome: sql<
          string | null
        >`(array_agg(${paymentSteps.outcome} order by ${paymentSteps.seq} desc))[1]`,
        answer: sql<
          string | null
        >`(array_agg(${paymentSteps.answer} order by ${paymentSteps.seq} desc))[1]`,
        // Every call leaves one `attempting` row, and one `refused` where the POS said no to it.
        unrefused: sql<boolean>`count(*) filter (where ${left})
          > count(*) filter (where ${paymentSteps.outcome} = 'refused')`,
        lastAgeMs: sql<string | null>`(extract(epoch from now() - max(${paymentSteps.at})
          filter (where ${left})) * 1000)::text`,
        firstAgeMs: sql<string | null>`(extract(epoch from now() - min(${paymentSteps.at})
          filter (where ${left})) * 1000)::text`,
      })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, step),
          ref === undefined
            ? undefined
            : or(
                eq(paymentSteps.idempotencyKey, ref),
                sql`starts_with(${paymentSteps.idempotencyKey}, ${`${ref}-`})`,
              ),
        ),
      ),
  )
  if (row?.outcome === null || row?.outcome === undefined) return null
  return {
    outcome: row.outcome,
    answer: row.answer ?? null,
    unrefused: row.unrefused,
    lastAgeMs: Number(row.lastAgeMs ?? 0),
    firstAgeMs: Number(row.firstAgeMs ?? 0),
  }
}

/** A write whose latest call may still land: left with no answer, or an unknown one. */
function mayStillLand(calls: StepCalls, timings: ServiceTimings): boolean {
  const open = calls.outcome === 'attempting' || calls.outcome === 'unknown'
  return open && calls.lastAgeMs < timings.readBackWindowMs
}

/**
 * `held`, or `queued` without a table: a payment of the whole bill stays on the guests' own table
 * (D221) and needs no payment table, so it never waits for one; any other asks for one.
 */
const queueStep: RouteStep = async (env, target, payment, deps) => {
  const pos = await posOf(env, target, payment, deps)
  if (pos !== null && (await takesWholeBill(env, target, payment, pos, deps))) return 'next'
  return claimTable(env, target, payment, pos)
}

/**
 * Asks whether the payment takes the guests' whole bill (`payment.whole_bill`), on a reading made
 * in their table's turn, which the run then keeps. Any doubt is a no: the payment goes over a
 * payment table, as ever.
 */
async function takesWholeBill(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  deps: PaymentJobDeps,
): Promise<boolean> {
  const { closeRefusesChangedBill: supported, closeWithSeveralPayments: severalPayments } =
    pos.connector.capabilities
  if (!supported || pos.paused || payment.kind !== 'on_bill') return false
  // Several guests' cards close one bill only where the POS takes a payment per card in one close.
  if (payment.sharedMinor !== null && !severalPayments) return false
  if (!(await keepTurn(env, target, deps))) return false
  const bills = await readPos(pos, pos.table).catch((error: unknown) => {
    if (error instanceof PaymentStepRetry) return null
    throw error
  })
  const answer = await route(env, target, {
    type: 'payment.whole_bill',
    fence: deps.tableTurn?.fence,
    supported,
    severalPayments,
    bills: bills === null ? null : wholeReadings(bills),
  })
  if (answer.details.own === true) return true
  await releaseTurn(env, target, deps)
  return false
}

/**
 * Frees the payment tables whose payments are over and that read empty, then asks for one of the
 * tables read empty (`payment.claim_table`). Waiting, it looks again.
 */
async function claimTable(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos | null,
): Promise<StepDone> {
  const free: string[] = []
  if (pos !== null && !pos.paused) {
    const tables = await withTenant(env.pool, target.tenantId, (tx) =>
      tx
        .select({ id: venueTables.id, placeId: places.placeId, holder: locks.holder })
        .from(venueTables)
        .innerJoin(places, and(eq(places.tableId, venueTables.id), ne(places.state, 'deleted')))
        .leftJoin(
          locks,
          and(
            eq(locks.venueId, venueTables.venueId),
            eq(locks.scope, 'payment_table'),
            eq(locks.key, venueTables.id),
          ),
        )
        .where(
          and(
            eq(venueTables.venueId, target.venueId),
            eq(venueTables.isPaymentTable, true),
            isNull(venueTables.archivedAt),
            // A Payment table gone from the POS's floor (D195) is never offered: lines are never
            // moved to a table the POS no longer lists (#960).
            tableIsNotGone,
            payment.barId === null
              ? isNull(venueTables.barId)
              : eq(venueTables.barId, payment.barId),
          ),
        )
        .orderBy(venueTables.id),
    )
    const holders = tables.flatMap((table) => (table.holder === null ? [] : [table.holder]))
    const held = new Map(
      holders.length === 0
        ? []
        : (
            await withTenant(env.pool, target.tenantId, (tx) =>
              tx
                .select({ id: payments.id, state: payments.state, reason: payments.reason })
                .from(payments)
                .where(inArray(payments.id, holders)),
            )
          ).map((row) => [row.id, row]),
    )
    for (const table of tables) {
      const holder = table.holder === null ? undefined : held.get(table.holder)
      // Held by a payment still on its way, or asked about and not answered yet.
      if (table.holder !== null && (holder === undefined || !givesPaymentTableBack(holder)))
        continue
      const reading = await readPos(pos, posRef(table.placeId))
      if (reading.bills.length > 0) continue
      if (table.holder !== null) {
        await route(
          env,
          { ...target, paymentId: PaymentIdSchema.parse(table.holder) },
          { type: 'payment.table_freed', paymentId: table.holder },
        )
      }
      free.push(table.id)
    }
  }
  const claimed = await route(env, target, { type: 'payment.claim_table', freeTables: free })
  countLongWait(env, payment, claimed, 'a payment waited long for a payment table')
  if (claimed.details.waiting === true) {
    await queuePrepare(env, target, WAIT_SECONDS)
    return 'wait'
  }
  return 'next'
}

/**
 * `queued` with a table: under the real table's write turn, move the payment's lines onto its
 * payment table (`isolateLines`), then `payment.isolated`. Lines already there are an earlier
 * run's move that landed. A POS that is busy is asked again while the payment's wait runs; between
 * two tries the payment keeps its payment table, and nobody's turn (#1521).
 */
const isolateStep: RouteStep = async (env, target, payment, deps) => {
  const isolated = (answer: { readonly outcome: string; readonly code: string | null }) =>
    tellWrite(env, target, payment, { type: 'payment.isolated', ...answer })
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) {
    // No POS to read: after a move it did not plainly refuse, nothing shows that nothing moved.
    const earlier = await callsOf(env, target, 'isolateLines')
    const outcome = earlier?.unrefused === true ? 'partly' : 'refused'
    await isolated({ outcome, code: 'bill_closed' })
    return 'next'
  }
  const again = await afterBusy(env, target, payment, 'isolateLines')
  if (again.next === 'wait') return waitForTurn(env, target)
  // Every move was plainly refused: nothing to look for, so a paused connection is not waited for.
  if (again.next === 'end' && !again.unrefused) {
    await isolated({ outcome: 'refused', code: BUSY_ANSWER })
    return 'next'
  }
  if (pos.paused) throw new PaymentStepRetry('the connection is paused')
  const sources = await sourcesOf(env, target, payment, pos)
  if (again.next === 'end') {
    const outcome = await stopped(true, sources, await ownLines(env, target))
    await isolated({ outcome, code: BUSY_ANSWER })
    return 'next'
  }
  const paymentTable = await paymentTableOf(env, target, payment)
  if (acrossTables(payment, sources)) {
    // One payment over several tables of a linked group (#542): each table's lines, under its turn.
    const outcome = await isolateAcross(env, target, payment, pos, sources, paymentTable)
    if (outcome === 'busy') {
      await queuePrepare(env, target, WAIT_SECONDS)
      return 'wait'
    }
    if (outcome === 'later') {
      await queuePrepare(env, target, READ_BACK_SECONDS)
      return 'wait'
    }
    if (isBusy(outcome) && timeLeft(env, payment)) return waitForTurn(env, target)
    await isolated({ ...outcome })
    return 'next'
  }
  const fence = await takeTurn(env, target)
  if (fence === null) {
    await queuePrepare(env, target, WAIT_SECONDS)
    return 'wait'
  }
  try {
    const outcome = await isolate(env, target, payment, pos, paymentTable)
    if (outcome === 'later') {
      await queuePrepare(env, target, READ_BACK_SECONDS)
      return 'wait'
    }
    if (isBusy(outcome) && timeLeft(env, payment)) return await waitForTurn(env, target)
    await isolated({ ...outcome })
    return 'next'
  } finally {
    await route(env, target, { type: 'payment.turn', release: fence })
  }
}

/** The move landed: the lines are on the payment table. */
const MOVED = { outcome: 'moved', code: null } as const

/**
 * What a move that stopped says (#1429). `refused` says that nothing moved and frees the items, so
 * it needs the POS's plain no to every move sent, or a fresh read that shows every one of the
 * payment's lines on the guests' tables. Otherwise `partly`: the undo decides on its own proof.
 */
async function stopped(
  unrefused: boolean,
  sources: readonly PaymentSource[],
  own: readonly OwnLine[],
): Promise<'refused' | 'partly'> {
  if (!unrefused) return 'refused'
  // A line with no POS reference can't be told from a like one: no line is found under ''.
  const lines = own.map((line) => ({ ...line, pos: line.pos ?? '' }))
  return (await backOnTables(sources, lines)) ? 'refused' : 'partly'
}

/**
 * The move, or `later` while one whose outcome is unknown may still land. At most three reads
 * and one write, all inside the real table's turn (`paymentTurnSeconds`); a fourth read only where
 * a move sent again was refused, with nothing written after it. A no is `refused` or `partly`, as
 * `stopped` says.
 */
async function isolate(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  paymentTable: PosRef,
): Promise<
  { readonly outcome: 'moved' | 'refused' | 'partly'; readonly code: string | null } | 'later'
> {
  // After an earlier move, what is on the payment table is that move, landed. One whose outcome
  // is unknown may land late: inside the read-back window it is read back, never sent again
  // (D127 3.4, design §5.3). Past it, it is sent again only from a real table that still has the
  // lines and an empty payment table. (A first move is not read for: the connector reads the
  // payment table itself, and every read counts towards the POS's calls per second.) Only a bill of
  // the payment's own lines is that move (as `enter`'s `landed`): a waiter's bill there is not.
  const earlier = await callsOf(env, target, 'isolateLines')
  const own = await ownLines(env, target)
  const landedOn = (table: TableBills) => table.bills.some((bill) => wholeOwnBill(bill, own))
  const landed = async () => landedOn(await readPos(pos, paymentTable))
  const unrefused = earlier?.unrefused === true
  const stop = async (code: string) => ({
    outcome: await stopped(unrefused, [{ tableId: payment.tableId, pos }], own),
    code,
  })
  if (earlier !== null) {
    const onPaymentTable = await readPos(pos, paymentTable)
    if (landedOn(onPaymentTable)) return MOVED
    if (mayStillLand(earlier, pos.timings)) return 'later'
    // A waiter's bill on the payment table: nothing is sent, the hold is released, a manager told.
    if (onPaymentTable.bills.length > 0) return stop('payment_table_busy')
  }
  const real = await readPos(pos, pos.table)
  const lines = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({
        position: paymentLines.position,
        pos: paymentLines.posLineRef,
        quantity: paymentLines.quantity,
      })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, payment.id))
      .orderBy(paymentLines.position),
  )
  const picks: { bill: PosRef; line: PosRef; quantity: string }[] = []
  const split: number[] = []
  for (const line of lines) {
    const bill = real.bills.find((b) => b.lines.some((l) => l.ref.pos === line.pos))
    const found = bill?.lines.find((l) => l.ref.pos === line.pos)
    if (bill === undefined || found === undefined) {
      // Gone from the real table after an earlier move: that move may have landed since.
      if (earlier !== null && (await landed())) return MOVED
      return { outcome: unrefused ? 'partly' : 'refused', code: 'line_refused' }
    }
    // The POS's own text for a whole line; the picked part as an exact decimal otherwise.
    const whole = quantityText(found.quantity) === quantityText(line.quantity)
    if (!whole) split.push(line.position)
    picks.push({
      bill: bill.ref,
      line: found.ref,
      quantity: whole ? found.quantity : quantityText(line.quantity),
    })
  }
  if (picks.length === 0) return { outcome: 'refused', code: 'line_refused' }
  const ref = `${payment.id}-isolate`
  const outcome = await writePos(
    env,
    target,
    pos,
    'isolateLines',
    ref,
    () => pos.connector.isolateLines(pos.context, { table: pos.table, picks, paymentTable, ref }),
    null,
    true,
    partOfLines(split),
  )
  if (outcome.kind === 'done') return MOVED
  if (outcome.kind === 'refused') {
    // After an earlier move, a refusal (the payment table busy, a line gone) may be that move.
    if (earlier !== null && (await landed())) return MOVED
    return stop(outcome.refusal.code)
  }
  // Unknown: read it back now, and on the next runs for the window. Nothing on the payment table
  // yet concludes nothing (it may land).
  return (await landed()) ? MOVED : 'later'
}

/** One of the payment's own lines, as `ownLines` reads it. */
type OwnLine = Awaited<ReturnType<typeof ownLines>>[number]

/** True when a bill line may be one of the payment's own (its POS ref, or quantity and amount). */
function mayBeOwn(line: TableBills['bills'][number]['lines'][number], own: OwnLine): boolean {
  return (
    own.pos === line.ref.pos ||
    (quantityKey(own.quantity) === quantityKey(line.quantity) &&
      own.amountMinor === line.amountMinor)
  )
}

/** True when the bill holds each of `lines`, one bill line each. */
function holdsAll(bill: TableBills['bills'][number], lines: readonly OwnLine[]): boolean {
  const left = [...bill.lines]
  for (const mine of lines) {
    const at = left.findIndex((line) => line.ref.pos === mine.pos)
    const found = at >= 0 ? at : left.findIndex((line) => mayBeOwn(line, mine))
    if (found < 0) return false
    left.splice(found, 1)
  }
  return true
}

/**
 * A payment over several tables of a linked group (#542): each table's lines move onto the one
 * payment table, in table-id order, each under its own table's turn, the later ones `into` the
 * bill the first made, so the payment closes once. A table whose lines are there already is an
 * earlier run's move that landed; only after a move of that table was sent is a bill line matched
 * by quantity and amount (as `isolate`): before any move, a bill on the payment table is a
 * waiter's, never the payment's. A table whose lines sit on several POS bills moves bill by bill,
 * each part named by the first of its lines, so a run that stopped between two parts resumes with
 * the rest. `busy` while a table's turn is a send's; `later` while a move whose outcome is unknown
 * may still land; `partly` for a no while the payment's bill is on the payment table (its lines then
 * go back, as after a failed check). With no such bill there, a no is what `stopped` says (#1429).
 */
async function isolateAcross(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  sources: readonly PaymentSource[],
  paymentTable: PosRef,
): Promise<
  | {
      readonly outcome: 'moved' | 'refused' | 'partly'
      readonly code: string | null
    }
  | 'later'
  | 'busy'
> {
  const own = await ownLines(env, target)
  // Whether a move of this payment was ever sent: before one, nothing on the payment table is its.
  const before = await callsOf(env, target, 'isolateLines')
  let sent = before !== null
  let unrefused = before?.unrefused === true
  // The payment's bill on the payment table: every line one of its own. Another bill there is a
  // waiter's, and nothing more is sent onto it.
  const ours = (table: TableBills) =>
    sent ? table.bills.filter((bill) => wholeOwnBill(bill, own) && bill.lines.length > 0) : []
  const stop = async (code: string, onPaymentTable: TableBills) => ({
    outcome: ours(onPaymentTable).length > 0 ? 'partly' : await stopped(unrefused, sources, own),
    code,
  })
  // Whether an earlier run's move without an answer may still land: the latest one sent, inside its
  // read-back window, while the payment's bill does not hold the lines of every table a move was
  // sent for (a table's move is sent only once those before it landed). A no said meanwhile would
  // call items unmoved that then land (#1452).
  const stillLanding = async (bills: TableBills['bills']) => {
    if (before === null || !mayStillLand(before, pos.timings)) return false
    const sentFor: OwnLine[] = []
    for (const [index, source] of sources.entries()) {
      const ref = `${payment.id}-isolate-${index + 1}`
      if ((await callsOf(env, target, 'isolateLines', ref)) === null) break
      sentFor.push(...own.filter((line) => line.tableId === source.tableId))
    }
    return !bills.some((bill) => holdsAll(bill, sentFor))
  }
  // The lines of the tables moved so far. A table's lines have landed when the payment's bill
  // holds them beside these: two tables' lines may be alike (the same item at the same price), so
  // one table's lines alone would match another's that moved first.
  const placed: OwnLine[] = []
  for (const [index, source] of sources.entries()) {
    const mine = own.filter((line) => line.tableId === source.tableId)
    const onPaymentTable = await readPos(pos, paymentTable)
    const bills = ours(onPaymentTable)
    const into = bills[0]
    if (bills.length > 1 || onPaymentTable.bills.length > bills.length) {
      if (await stillLanding(bills)) return 'later'
      return stop('payment_table_busy', onPaymentTable)
    }
    const ref = `${payment.id}-isolate-${index + 1}`
    const earlier = await callsOf(env, target, 'isolateLines', ref)
    if (earlier !== null && into !== undefined && holdsAll(into, [...placed, ...mine])) {
      placed.push(...mine)
      continue
    }
    if (earlier !== null && mayStillLand(earlier, pos.timings)) return 'later'
    if (source.pos === null) return stop('bill_closed', onPaymentTable)
    const at = source.pos
    const fence = await takeTurn(env, target, source.tableId)
    if (fence === null) return 'busy'
    try {
      const real = await readPos(at, at.table)
      const picks: { bill: PosRef; line: PosRef; quantity: string; slot: number }[] = []
      // Lines gone from the real table that the payment's bill holds: an earlier part that landed.
      const arrived: OwnLine[] = []
      for (const [slot, line] of mine.entries()) {
        const bill = real.bills.find((b) => b.lines.some((l) => l.ref.pos === line.pos))
        const found = bill?.lines.find((l) => l.ref.pos === line.pos)
        if (bill === undefined || found === undefined) {
          const landed =
            earlier !== null && into !== undefined && holdsAll(into, [...placed, ...arrived, line])
          if (!landed) return await stop('line_refused', onPaymentTable)
          arrived.push(line)
          continue
        }
        picks.push({ bill: bill.ref, line: found.ref, quantity: found.quantity, slot })
      }
      placed.push(...arrived)
      // The connector takes the picks of one POS bill a call: a table with several bills (a
      // staff bill beside Restro's) moves bill by bill, each into the payment's bill.
      const byBill = new Map<string, typeof picks>()
      for (const pick of picks)
        byBill.set(pick.bill.pos, [...(byBill.get(pick.bill.pos) ?? []), pick])
      let handle: IsolatedHandle | null =
        into === undefined ? null : { ref: into.ref, table: paymentTable }
      for (const group of byBill.values()) {
        const moving = group.map((pick) => mine[pick.slot] as OwnLine)
        // Named by its first line, the same on every run: the table's first line's part is `ref`.
        const first = group[0]?.slot ?? 0
        const partRef = first === 0 ? ref : `${ref}-${first + 1}`
        sent = true
        const outcome = await writePos(env, target, at, 'isolateLines', partRef, () =>
          at.connector.isolateLines(at.context, {
            table: at.table,
            picks: group.map(({ bill, line, quantity }) => ({ bill, line, quantity })),
            paymentTable,
            ...(handle === null ? {} : { into: handle }),
            ref: partRef,
          }),
        )
        if (outcome.kind !== 'refused') unrefused = true
        if (outcome.kind === 'done') {
          handle = outcome.result.isolated
          placed.push(...moving)
          continue
        }
        const back = await readPos(pos, paymentTable)
        const landed = ours(back).some((bill) => holdsAll(bill, [...placed, ...moving]))
        if (landed) {
          const bill = ours(back)[0]
          handle = bill === undefined ? handle : { ref: bill.ref, table: paymentTable }
          placed.push(...moving)
          continue
        }
        if (outcome.kind === 'unknown') return 'later'
        return await stop(outcome.refusal.code, back)
      }
    } finally {
      await route(env, target, { type: 'payment.turn', release: fence, tableId: source.tableId })
    }
  }
  return MOVED
}

/** A decimal quantity without trailing zeros ("2.000000" → "2", "0.500000" → "0.5"). */
function quantityText(quantity: string): string {
  return quantity.includes('.') ? quantity.replace(/\.?0+$/, '') : quantity
}

/** What `payment.entered` takes: the outcome of the entry, the bill it opened, a refusal's code. */
type Entry = {
  readonly outcome: 'entered' | 'refused' | 'unknown'
  /** The POS bill's id, kept in the backend (rule 3). */
  readonly billRef: string | null
  readonly code: string | null
}

/**
 * A pay-first payment `queued` with a table (#113): enter its sent order on the payment table
 * (`addLines`), then `payment.entered`. Only the payment table is written, which the payment
 * holds: the real table's turn is not taken. A POS that is busy is asked again while the payment's
 * wait runs (#1521).
 */
const enterStep: RouteStep = async (env, target, payment, deps) => {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) {
    // Nothing was sent: no POS place for the table any more.
    await route(env, target, {
      type: 'payment.entered',
      outcome: 'refused',
      billRef: null,
      code: 'pos_table_missing',
    })
    return 'next'
  }
  const again = await afterBusy(env, target, payment, 'addLines')
  if (again.next === 'wait') return waitForTurn(env, target)
  if (again.next === 'end') {
    // The latest call is the only one that counts here: one with no answer is never sent again.
    await tellWrite(env, target, payment, {
      type: 'payment.entered',
      outcome: 'refused',
      billRef: null,
      code: BUSY_ANSWER,
    })
    return 'next'
  }
  if (pos.paused) throw new PaymentStepRetry('the connection is paused')
  const paymentTable = await paymentTableOf(env, target, payment)
  const entry = await enter(env, target, payment, pos, paymentTable)
  if (entry === 'later') {
    await queuePrepare(env, target, READ_BACK_SECONDS)
    return 'wait'
  }
  if ('priceChanges' in entry) {
    await route(env, target, { type: 'payment.prices_changed', ...entry })
    return 'next'
  }
  if (isBusy(entry) && timeLeft(env, payment)) return waitForTurn(env, target)
  await tellWrite(env, target, payment, { type: 'payment.entered', ...entry })
  return 'next'
}

/**
 * The entry, or `later` while one whose outcome is unknown may still land. After an earlier call,
 * the payment table's one bill is that call, landed, only when its lines are the sent order's
 * (`billIsSentOrder`): a waiter's bill there is not the sent order. An earlier call not seen there past the
 * read-back window is unknown (it may land later, C52): never sent again, a manager is asked. A
 * first call is sent only to an empty payment table, and only at the prices the guest saw: the POS
 * is asked right before it (#1482), however short the hold took, and other prices end the payment.
 */
async function enter(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  paymentTable: PosRef,
): Promise<Entry | 'later' | { readonly priceChanges: PriceChange[] }> {
  const lines = await enterLinesOf(env, target, payment, pos)
  const sentOrder = lines === null ? null : await sentOrderOf(env, target, lines.items)
  const landed = (bills: TableBills): Entry | null => {
    const [bill] = bills.bills
    if (bills.bills.length !== 1 || bill === undefined || sentOrder === null) return null
    const read = bill.lines.map((line) => ({
      item: line.item?.pos ?? null,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
    }))
    return billIsSentOrder(sentOrder, read)
      ? { outcome: 'entered', billRef: bill.ref.pos, code: null }
      : null
  }
  // The table is read before the calls so far: a run that sees a bill there sees the attempt of
  // the call that made it too (it is recorded before the call leaves).
  const before = await readPos(pos, paymentTable)
  const earlier = await callsOf(env, target, 'addLines')
  if (earlier !== null && earlier.outcome !== 'refused') {
    const found = landed(before)
    if (found !== null) return found
    if (mayStillLand(earlier, pos.timings)) return 'later'
    return { outcome: 'unknown', billRef: null, code: 'not_found' }
  }
  // A waiter's bill on the payment table: nothing is sent, the hold is released.
  if (before.bills.length > 0)
    return { outcome: 'refused', billRef: null, code: 'payment_table_busy' }
  if (lines === null) return { outcome: 'refused', billRef: null, code: 'item_not_on_pos' }
  if (lines.tableNoteDropped) {
    // Staff find the sent order on the payment table without the guest's table named (no guest text).
    env.log.warn(
      { paymentId: payment.id },
      'the table note fits on no line: the sent order goes without it',
    )
  }
  const priceChanges = await changedPrices(env, target, payment, pos, lines.priced)
  if (priceChanges.length > 0) return { priceChanges }
  const { timezone, dayEndsAt } = lines.venue
  const ref = `${payment.id}-enter`
  const outcome = await writePos(env, target, pos, 'addLines', ref, () =>
    pos.connector.addLines(pos.context, {
      table: paymentTable,
      lines: lines.lines,
      ref,
      serviceDayStartsAt: serviceDayStartsAt(env.now(), timezone, dayEndsAt).toISOString(),
      excludeBills: [],
    }),
  )
  if (outcome.kind === 'done' && outcome.result.bill !== null) {
    return { outcome: 'entered', billRef: outcome.result.bill.pos, code: null }
  }
  if (outcome.kind === 'refused') {
    return { outcome: 'refused', billRef: null, code: outcome.refusal.code }
  }
  // Done with no bill named, or unknown: read it back now, and on the next runs for the window.
  return landed(await readPos(pos, paymentTable)) ?? 'later'
}

/**
 * The sent order as it was entered: each line's POS item (`items`, in the sent order's order), with the
 * quantity and the amount the payment keeps for it. Null where the two don't line up.
 */
async function sentOrderOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  items: readonly string[],
): Promise<PayFirstLine[] | null> {
  const lines = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ quantity: paymentLines.quantity, amountMinor: paymentLines.posAmountMinor })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, target.paymentId))
      .orderBy(paymentLines.position),
  )
  if (lines.length !== items.length) return null
  return lines.map((line, index) => ({
    item: items[index] ?? '',
    quantity: line.quantity,
    amountMinor: line.amountMinor,
  }))
}

/**
 * The sent order's lines as the POS takes them, from the payment's sent order: its items' POS links,
 * and the guest's table as a note on the first line where notes reach the ticket. Null where an
 * item has no POS link (nothing is sent).
 */
async function enterLinesOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
): Promise<{
  readonly lines: OrderLine[]
  /** Each line's POS item, in order: what the check matches the bill against. */
  readonly items: readonly string[]
  /** Each line with the price its guest saw: what the POS's current prices are compared with. */
  readonly priced: readonly PriceCheckLine[]
  /** "For Table 7" was due on the ticket and fit on no line (`withTableNote`). */
  readonly tableNoteDropped: boolean
  readonly venue: { readonly timezone: string; readonly dayEndsAt: string }
} | null> {
  const sentOrderId = payment.sentOrderId
  const found = await placeOf(env, target, payment.tableId)
  if (sentOrderId === null || found === null) return null
  const read = await withTenant(env.pool, target.tenantId, async (tx) => {
    const [sent] = await tx
      .select({ lines: sentOrders.lines })
      .from(sentOrders)
      .where(eq(sentOrders.id, sentOrderId))
    const [venue] = await tx
      .select({
        timezone: venues.timezone,
        dayEndsAt: venues.serviceDayEndsAt,
        defaultLocale: venues.defaultLocale,
        settings: venues.settings,
      })
      .from(venues)
      .where(eq(venues.id, target.venueId))
    const [table] = await tx
      .select({ name: venueTables.name, number: venueTables.number })
      .from(venueTables)
      .where(eq(venueTables.id, payment.tableId))
    if (sent === undefined || venue === undefined) return null
    const lines = sentOrderLinesOf(sent.lines)
    const nodeIds = [...new Set(lines.flatMap((line) => [line.itemId, ...line.optionIds]))]
    const links =
      nodeIds.length === 0
        ? []
        : await tx
            .select({ nodeId: sourceLinks.nodeId, externalId: sourceLinks.externalId })
            .from(sourceLinks)
            .where(
              and(
                eq(sourceLinks.integrationId, found.integration.id),
                inArray(sourceLinks.nodeId, nodeIds),
                eq(sourceLinks.state, 'active'),
              ),
            )
    const notes = await tx
      .select({ lineId: sentOrderNotes.lineId, note: sentOrderNotes.note })
      .from(sentOrderNotes)
      .where(eq(sentOrderNotes.sentOrderId, sentOrderId))
    return { lines, venue, table: table ?? null, links, notes }
  })
  if (read === null) return null
  const reach = pos.connector.capabilities.notesReachTicket
  const link = new Map(read.links.map((row) => [row.nodeId, row.externalId]))
  const notes = new Map(read.notes.map((row) => [row.lineId, row.note]))
  const lines: OrderLine[] = []
  const priced: PriceCheckLine[] = []
  for (const line of read.lines) {
    const mapped = toOrderLine(line, link, reach, notes)
    if (mapped === null) return null
    lines.push(mapped)
    priced.push({ ...line, seenUnitMinor: line.unitMinor, pos: mapped })
  }
  if (lines.length === 0) return null
  const items = lines.map((line) => line.item.pos)
  // The note is for the staff at the bar: the venue's home language, not its menu's (D218).
  const locale = alertLocale(homeLanguage(read.venue))
  const label = read.table === null ? null : tableLabel(locale, read.table)
  if (!reach || label === null)
    return { lines, items, priced, tableNoteDropped: false, venue: read.venue }
  const noted = withTableNote(lines, payFirstTableNote(locale, label))
  return {
    lines: noted,
    items,
    priced,
    tableNoteDropped: noted.every((line, index) => line.note === lines[index]?.note),
    venue: read.venue,
  }
}

/** The longest note a POS line takes (`OrderLineSchema`). */
const NOTE_MAX = 200

/**
 * The sent order's lines with the guest's table ("for Table 7") on the first line it fits on, before
 * the guest's own note; never cutting the guest's text. Where it fits on no line, it is left out.
 */
export function withTableNote(lines: readonly OrderLine[], forTable: string): OrderLine[] {
  const noted = (note: string | null) => (note === null ? forTable : `${forTable} · ${note}`)
  const at = lines.findIndex((line) => noted(line.note).length <= NOTE_MAX)
  return lines.map((line, index) => (index === at ? { ...line, note: noted(line.note) } : line))
}

/** True when the payment table's bill is the one the pay-first entry opened, or that is unknown. */
async function enteredBill(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  bill: PosRef,
): Promise<boolean> {
  const sentOrderId = payment.sentOrderId
  if (sentOrderId === null) return true
  const [sent] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ posBillRef: sentOrders.posBillRef })
      .from(sentOrders)
      .where(eq(sentOrders.id, sentOrderId)),
  )
  return sent?.posBillRef === null || sent?.posBillRef === undefined || sent.posBillRef === bill.pos
}

/**
 * D127's third proof of an unknown close, where the connector declares `readClosedBills`: the bill
 * the close was sent for, closed, for the amount, carrying the close's reference or a receipt
 * number (`closeProof`). The table's other closed bills are earlier payments': they prove nothing.
 * Null for everything else, a read that failed too: the close stays unknown. Never throws, so a
 * POS that can't be read never holds back asking a manager. On the guests' own table only the
 * close's own reference proves it (`wholeBillCloseProof`, D221).
 */
async function closeProofOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<{ readonly receiptNumber: string | null; readonly advanceMinor: number | null } | null> {
  if (payment.amountMinor === null) return null
  const { amountMinor } = payment
  const taken = await wholeRouteOf(env, target, payment)
  const read = await closedBillOf(env, target, payment, deps)
  if (read === null) return null
  const ref = closeRefOf(payment, taken)
  if (taken.route === 'own') {
    // A waiter can close the guests' own bill too, for the same amount and with a receipt: only a
    // bill that carries this payment's own reference was closed by it (D221): each card's own, for
    // several guests' cards.
    const refs =
      payment.sharedMinor === null
        ? [ref]
        : chargedCards(await holdsOf(env, target)).map((hold) => hold.id)
    const whole = wholeBillCloseProof(read.bill, { refs, amountMinor })
    return whole === null ? null : { ...whole, advanceMinor: read.bill?.advanceMinor ?? null }
  }
  const proof = closeProof(read.bill, {
    // What Restro puts on a POS line: a sent order's id, a pay-first sent order's or a tip's
    // reference.
    refs: new Set([...read.sentOrders, `${payment.id}-enter`, ref]),
    amountMinor,
  })
  return proof === null ? null : { ...proof, advanceMinor: read.bill?.advanceMinor ?? null }
}

/**
 * The prepayment discount the closed bill shows, read back after a proven close (D181): what
 * `payment.closed` checks against the payment's advance. Null where the payment took none (nothing
 * to check) or the bill could not be read, or its POS does not report it.
 */
async function closedAdvanceOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<number | null> {
  if (payment.advanceMinor === 0) return null
  const read = await closedBillOf(env, target, payment, deps)
  return read?.bill?.advanceMinor ?? null
}

/**
 * The bill the close was sent for (its `attempting` row's answer), read closed where the connector
 * declares `readClosedBills`, with the sitting's sent orders (their ids are Restro's marks on POS
 * lines). Null for everything else, a read that failed too. Never throws.
 */
async function closedBillOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<{ readonly bill: ClosedBill | null; readonly sentOrders: readonly string[] } | null> {
  try {
    const found = await placeOf(env, target, payment.tableId)
    if (found === null) return null
    if (found.integration.kind === 'sim') assertSimAllowed(deps.sim)
    const offered = (deps.connectorFor ?? serviceConnectorFor)(found.integration, deps.sim)
    if (!offered.capabilities.readClosedBills) return null
    const { attempt, sittingSentOrders } = await withTenant(
      env.pool,
      target.tenantId,
      async (tx) => ({
        attempt: (
          await tx
            .select({ answer: paymentSteps.answer })
            .from(paymentSteps)
            .where(
              and(
                eq(paymentSteps.paymentId, target.paymentId),
                eq(paymentSteps.step, 'payAndClose'),
                eq(paymentSteps.outcome, 'attempting'),
              ),
            )
            .orderBy(desc(paymentSteps.seq))
            .limit(1)
        )[0],
        sittingSentOrders: await tx
          .select({ id: sentOrders.id })
          .from(sentOrders)
          .where(eq(sentOrders.sittingId, payment.sittingId)),
      }),
    )
    if (attempt?.answer === null || attempt?.answer === undefined) return null
    const pos = await posOf(env, target, payment, deps)
    const read = pos?.connector.readClosedBill
    if (pos === null || pos.paused || read === undefined) return null
    const { route: taken } = await wholeRouteOf(env, target, payment)
    const handle = {
      ref: posRef(attempt.answer),
      table: taken === 'own' ? pos.table : await paymentTableOf(env, target, payment),
    }
    const answer = await bounded(pos.budget, pos.timings.readTimeoutMs, () =>
      read.call(pos.connector, pos.context, handle),
    )
    if (answer.kind !== 'answered') return null
    const parsed = readingSchema(ClosedBillSchema.nullable()).safeParse(answer.value)
    if (!parsed.success || !parsed.data.complete) return null
    return {
      bill: parsed.data.value,
      sentOrders: sittingSentOrders.map((sentOrder) => sentOrder.id),
    }
  } catch (error) {
    env.log.warn({ paymentId: payment.id, err: error }, 'the closed bills could not be read')
    return null
  }
}

/**
 * `checked` (D202: the money is taken before the close): a close attempted goes on from its
 * outcome (`closeOutcome`); the money taken (one card, or every card of a group payment), the close
 * is sent (`closeStep`); a capture attempted is tried again (`captureStep`, `captureShare`);
 * nothing taken nor tried, the last check runs once more before the capture (`checkAndCapture`: a
 * run that died between them).
 */
const settleStep: RouteStep = async (env, target, payment, deps) => {
  const taken = await wholeRouteOf(env, target, payment)
  // The refused close on the guests' own table is over once the payment left it (D221).
  const close = await callsOf(
    env,
    target,
    'payAndClose',
    taken.route === 'left' ? closeRefOf(payment, taken) : undefined,
  )
  // A close attempted: under D202 after the capture, or under D127's earlier order before it.
  if (close !== null) return closeOutcome(env, target, payment, deps, close, taken)
  if (taken.route === 'left' && payment.capturedMinor !== null) {
    return closeLeft(env, target, payment, deps, taken)
  }
  // The money taken (one card, or every guest's hold of a group payment): the close.
  if (payment.capturedMinor !== null) {
    return taken.route === 'own'
      ? closeWhole(env, target, payment, deps, taken)
      : closeStep(env, target, payment, deps)
  }
  if ((await latestStep(env, target, 'capture')) !== null) {
    if (taken.route === 'own' && !(await keepTurn(env, target, deps))) {
      return waitForTurn(env, target)
    }
    if (taken.route === 'own' && payment.sharedMinor !== null) {
      const bill = await betweenCards(env, target, payment, deps, taken)
      if (bill === 'changed') return closeNotSent(env, target, WHOLE_BILL_CHANGED)
      const done = await captureShare(env, target, payment, deps, {
        unansweredOnly: bill === 'unanswered',
      })
      if (bill === 'unanswered' && (await nextCardDue(env, target))) await queuePrepare(env, target)
      return done
    }
    return captureStep(env, target, payment, deps)
  }
  return checkAndCapture(env, target, payment, deps)
}

/** Whether a charge of one of the group payment's cards still has no answer. */
async function chargeUnanswered(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  for (const hold of await holdsOf(env, target)) {
    if (hold.state !== 'held') continue
    if (captureUnanswered(await holdSteps(env, target, hold.id, 'capture'))) return true
  }
  return false
}

/**
 * Whether a run that only asked again for a charge with no answer leaves a card to charge: nothing
 * in the payment's row changed, so that run ends and the next one is queued at once. Not while a
 * charge still has no answer: that one keeps its own wait.
 */
async function nextCardDue(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  const now = await paymentOf(env, target)
  if (now?.state !== 'checked' || now.capturedMinor !== null) return false
  return !(await chargeUnanswered(env, target))
}

/**
 * The guests' own bill before the next card of a group payment is charged, in a run after the one
 * that checked it: the turn was given back in between (D221). Read only once every charge made so
 * far is answered: until then that charge alone is asked again, and no other card is charged.
 */
async function betweenCards(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  taken: WholeBillRoute & { readonly route: 'own' },
): Promise<'same' | 'changed' | 'unanswered'> {
  if (await chargeUnanswered(env, target)) return 'unanswered'
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) throw new PaymentStepRetry('the table has no POS any more')
  const now = wholeReadings(await readPos(pos, pos.table))
  // What follows is the provider: the POS's other tables go on.
  deps.posTurn?.release()
  const same = wholeBillNow(now, taken.bill, await ownLines(env, target)) === 'same'
  return same ? 'same' : 'changed'
}

/**
 * `isolated` or `entered` (or `checked` with nothing taken or tried): the last check on a reading
 * of the isolated bill and a fresh one of the real table (`payment.checked`), then, the check
 * passed, the money is taken at once (D202): the capture of the card, or of every guest's hold.
 * The close follows on the next step, never before the capture.
 */
const checkAndCapture: RouteStep = async (env, target, payment, deps) => {
  const taken = await wholeRouteOf(env, target, payment)
  if (taken.route === 'own' && !(await keepTurn(env, target, deps))) {
    return waitForTurn(env, target)
  }
  if (taken.route === 'left') {
    const left = await moveLeft(env, target, payment, deps)
    if ('step' in left) return left.step
  }
  const passed =
    taken.route === 'own'
      ? await wholeCheck(env, target, payment, deps)
      : await lastCheck(env, target, payment, deps)
  if (!passed) return 'next'
  // What follows is the provider: the POS's other tables go on.
  deps.posTurn?.release()
  // The table's turn lasts through the money, so that the close follows in it (D221).
  if (taken.route === 'own') await keepTurn(env, target, deps)
  const now = await paymentOf(env, target)
  if (now === null || now.state !== 'checked' || now.capturedMinor !== null) return 'next'
  return captureStep(env, target, now, deps)
}

/** A receipt number longer than Restro keeps is left out rather than cut. */
const keptReceipt = (receipt: string | null | undefined): string | null =>
  receipt !== null && receipt !== undefined && receipt.length <= 64 ? receipt : null

/**
 * A close the POS refused on the guests' own table, and whether the bill was closed by this payment
 * all the same: only the closed bill itself can say so, for a waiter may have closed it (D221).
 * Null where nothing shows it, for a bill that changed, and on a payment table.
 */
async function provenWhole(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  { route: taken }: WholeBillRoute,
  refusal: string | null,
): Promise<{ readonly receiptNumber: string | null } | null> {
  if (taken !== 'own' || refusal === WHOLE_BILL_CHANGED) return null
  return closeProofOf(env, target, payment, deps)
}

/**
 * A close was attempted (`payAndClose`). Once it was, nothing but its proof closes it: an unknown
 * is `unconfirmed` after D115's read-back window (a later landing is not ruled out, C52) unless a
 * closed bill proves it (`closeProofOf`). Under D202 the money was taken already, so the manager's
 * question is "Paid by card, not closed on the till", and nothing is refunded on its own.
 */
async function closeOutcome(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  close: StepCalls,
  taken: WholeBillRoute,
): Promise<StepDone> {
  if (close.outcome === 'done' || close.outcome === 'refused') {
    // The close's answer is recorded but its state is not (a run that died between them, or a
    // route that was refused): the answer is the outcome (#112, F4). `done`, or the POS's "already
    // done", is proof; any other refusal is unconfirmed for a manager. On the guests' own table
    // "already done" may be a waiter's close, so the closed bill itself is asked (D221).
    const read =
      close.outcome === 'refused'
        ? await provenWhole(env, target, payment, deps, taken, close.answer)
        : null
    const proof =
      close.outcome === 'done' ||
      read !== null ||
      (taken.route !== 'own' && close.answer === 'already_done')
    await route(env, target, {
      type: 'payment.closed',
      outcome: proof ? 'done' : 'refused',
      code: close.outcome === 'refused' ? close.answer : null,
      // A `done` close's answer is its receipt number, when the POS gave one (R8).
      receiptNumber: close.outcome === 'done' ? close.answer : keptReceipt(read?.receiptNumber),
      fiscalMemoryNumber: null,
      advanceMinor: proof ? await closedAdvanceOf(env, target, payment, deps) : null,
    })
    return 'next'
  }
  // Another run may still be inside the close, its answer on the way (one write's longest time),
  // and a close with no answer may land late, inside the read-back window (D115). Until both have
  // passed the till may still change, so a manager is not asked yet. Past them, the outcome is
  // unknown whatever the tables show now; a manager is asked after D115's read-back window (a
  // later landing is not ruled out, C52).
  const timings = deps.timings ?? SERVICE_TIMINGS
  const inFlight = BUDGET_WAIT_MS + timings.writeTimeoutMs + LEASE_MARGIN_MS
  // Looked at often only while a run may still be inside the call (F5); otherwise once more when
  // the window ends.
  if (close.outcome === 'attempting' && close.lastAgeMs < inFlight) {
    await queuePrepare(env, target, WAIT_SECONDS)
    return 'wait'
  }
  const proof = await closeProofOf(env, target, payment, deps)
  if (proof !== null) {
    const { receiptNumber } = proof
    await route(env, target, {
      type: 'payment.closed',
      outcome: 'done',
      code: null,
      receiptNumber: keptReceipt(receiptNumber),
      fiscalMemoryNumber: null,
      // The same closed bill shows the prepayment discount, where the payment took one (D181).
      advanceMinor: payment.advanceMinor === 0 ? null : proof.advanceMinor,
      step: { outcome: 'done', answer: null, idempotencyKey: closeRefOf(payment, taken) },
    })
    return 'next'
  }
  const window = Math.max(inFlight, timings.readBackWindowMs)
  if (close.lastAgeMs < window) {
    await queuePrepare(env, target, Math.max(1, Math.ceil((window - close.lastAgeMs) / 1000)))
    return 'wait'
  }
  await route(env, target, {
    type: 'payment.closed',
    outcome: 'unknown',
    code: null,
    receiptNumber: null,
    fiscalMemoryNumber: null,
  })
  return 'next'
}

/**
 * What the payment's card, or cards, still hold at the provider, read right before the money is
 * taken. Null where that could not be read for a bounded number of times; `gone` where one guest's
 * hold of a group payment is, which has its own way on (`share.hold_gone`).
 */
async function heldNow(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<number | null | 'gone'> {
  // The hold, read again right before the close: one cancelled or run out at the provider stops
  // the payment here, before a receipt is printed for a card that can't be charged.
  // A group payment's cards, each held one read (#543): their parts sum to what the share holds,
  // a card captured already (D202: a share covered again after one card was short) counted at
  // what it took.
  const shareHolds = payment.sharedMinor === null ? null : await holdsOf(env, target)
  const asked =
    shareHolds !== null || payment.providerPaymentRef === null
      ? null
      : await askAbout(env, target, payment, deps)
  const hold =
    asked?.kind === 'ask' && payment.providerPaymentRef !== null
      ? await asked.provider.readPayment(asked.accountRef, providerRef(payment.providerPaymentRef))
      : null
  // A read that says nothing is tried again, a bounded number of times; then the check goes on with
  // no hold, and fails. It never reads as a hold gone or one still there (D125, D127 3.10).
  let heldMinor: number | null = null
  if (shareHolds !== null) {
    const share = await heldOfShare(env, target, payment, shareHolds, deps)
    if (typeof share === 'object' && share !== null) {
      // One guest's hold is gone (D202, #1068): the others stay held, and that guest gets the card
      // form back (`share_short`). Where the payment can't wait so (a check run again from
      // `checked`), the hold counts as nothing and the check fails as before.
      const gone = await apply(env, target, {
        type: 'share.hold_gone',
        paymentId: target.paymentId,
        holdId: share.gone,
      })
      if (gone.details.changed === true) return 'gone'
      heldMinor = share.otherMinor
    } else {
      heldMinor = share
    }
  }
  if (shareHolds === null && hold?.complete === true) {
    heldMinor = hold.value.status === 'held' ? hold.value.heldMinor : 0
  }
  if (heldMinor === null) {
    const { details } = await route(env, target, { type: 'payment.hold_unread' })
    if (typeof details.tries !== 'number' || details.tries < HOLD_READ_TRIES) {
      throw new PaymentStepRetry('the hold could not be read')
    }
  }
  return heldMinor
}

/**
 * The last check of a whole bill on the guests' own table (D221): every open bill there, read in the
 * table's turn, and the hold. True when the payment is `checked` after it. A bill that changed, or
 * is gone, ends the payment with nothing charged, and the guests see the bill as it is.
 */
async function wholeCheck(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<boolean> {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) throw new PaymentStepRetry('the table has no POS any more')
  const heldMinor = await heldNow(env, target, payment, deps)
  if (heldMinor === 'gone') return false
  const checked = await route(env, target, {
    type: 'payment.checked',
    isolated: null,
    real: [],
    wholeBill: wholeReadings(await readPos(pos, pos.table)),
    partialCapture: providerOf(deps, payment.providerKind).capabilities.partialCapture,
    heldMinor,
  })
  return checked.state === 'checked'
}

/**
 * The last check on a reading of the isolated bill and a fresh one of the real table
 * (`payment.checked`, `payment.pay_first_checked`), every hold read again right before the money
 * is taken. True when the payment is `checked` after it.
 */
async function lastCheck(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<boolean> {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) throw new PaymentStepRetry('the payment table has no POS any more')
  const paymentTable = await paymentTableOf(env, target, payment)
  const onTable = await readPos(pos, paymentTable)
  const [first] = onTable.bills
  const isolated: IsolatedHandle | null =
    first === undefined ? null : { ref: first.ref, table: paymentTable }
  let bill: PosBill | null = null
  if (isolated !== null && onTable.bills.length === 1) {
    const answer = await bounded(pos.budget, pos.timings.readTimeoutMs, () =>
      pos.connector.readIsolated(pos.context, isolated),
    )
    if (answer.kind !== 'answered') throw new PaymentStepRetry('the bill was not read in time')
    const parsed = readingSchema(IsolatedBillSchema).safeParse(answer.value)
    if (!parsed.success) throw new PaymentStepRetry('the reading did not have the expected shape')
    if (!parsed.data.complete) throw new PaymentStepRetry('the bill reading was not complete')
    bill = parsed.data.value.bill
  }
  // Two bills on a payment table: someone else's too. The check sees every line and fails.
  const lines = bill !== null ? bill.lines : onTable.bills.flatMap((b) => b.lines)
  // The real table is read only when the isolated lines fall short of the amount: only then may a
  // line have been voided, which lowers the amount on a fresh read that shows it gone. A bill not
  // short that misses a line has another in its place, and fails the check without it. (Every
  // read counts towards the POS's calls per second.)
  const found = sumSignedMinor([payment.tipMinor, ...lines.map((line) => line.amountMinor)])
  const short = payment.amountMinor === null || found < payment.amountMinor
  // A pay-first sent order was never on the real table: only the payment table's bill is checked.
  const onBill = payment.kind === 'on_bill'
  // Every table the payment's lines came from (#542: a linked group's). One that can't be read (no
  // POS place on this connection any more) concludes nothing (rule 6): its lines are not voided,
  // the check waits, as it does for a payment table with no POS.
  const sources =
    onBill && isolated !== null && short ? await sourcesOf(env, target, payment, pos) : []
  if (sources.some((source) => source.pos === null)) {
    throw new PaymentStepRetry('a table the payment covers has no POS any more')
  }
  const real = await sourceLines(sources)
  const heldMinor = await heldNow(env, target, payment, deps)
  if (heldMinor === 'gone') return false
  const reading =
    isolated === null
      ? null
      : {
          bills: onTable.bills.length,
          totalMinor: bill?.totalMinor ?? sumSignedMinor(onTable.bills.map((b) => b.totalMinor)),
          paidMinor:
            bill?.paidMinor ?? onTable.bills.reduce((sum, b) => addMinor(sum, b.paidMinor), 0),
          lines: lines.map((line) => ({
            quantity: line.quantity,
            amountMinor: line.amountMinor,
          })),
        }
  // A pay-first check names each bill line's POS item, and the sent order's, to tell the sent order from
  // someone else's bill (kept in the backend, rule 3).
  const sentOrderItems =
    onBill || isolated === null
      ? null
      : ((await enterLinesOf(env, target, payment, pos))?.items ?? null)
  const { partialCapture } = providerOf(deps, payment.providerKind).capabilities
  const checked = onBill
    ? await route(env, target, {
        type: 'payment.checked',
        isolated: reading,
        real,
        partialCapture,
        heldMinor,
      })
    : await route(env, target, {
        type: 'payment.pay_first_checked',
        // Another bill than the one the entry opened is not the sent order: the check fails.
        bill:
          reading === null ||
          (first !== undefined && !(await enteredBill(env, target, payment, first.ref)))
            ? null
            : {
                ...reading,
                lines: lines.map((line) => ({
                  item: line.item?.pos ?? null,
                  quantity: line.quantity,
                  amountMinor: line.amountMinor,
                })),
              },
        items: sentOrderItems,
        partialCapture,
        heldMinor,
      })
  return checked.state === 'checked' && isolated !== null
}

/**
 * `checked` with the money taken (D202): the close (`payAndClose`) of the payment table's bill,
 * with the amount, the tip and the card payment type, then `payment.closed`. A bill the close can't
 * be sent to any more (gone from the payment table, or another beside it) is never guessed at: the
 * close is refused, and a manager is asked as for any close not proven.
 */
const closeStep: RouteStep = async (env, target, payment, deps) => {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) throw new PaymentStepRetry('the payment table has no POS any more')
  const paymentTable = await paymentTableOf(env, target, payment)
  const onTable = await readPos(pos, paymentTable)
  const [first] = onTable.bills
  if (first === undefined || onTable.bills.length > 1) {
    return closeNotSent(env, target, first === undefined ? 'bill_missing' : 'several_bills')
  }
  return sendClose(env, target, payment, deps, pos, {
    isolated: { ref: first.ref, table: paymentTable },
    billAsRead: null,
    taken: { route: 'none', bill: null },
  })
}

/** The close is never sent: the bill is not one this payment may close. What `code` says decides. */
async function closeNotSent(
  env: PaymentEnvironment,
  target: PaymentJob,
  code: string,
): Promise<StepDone> {
  await route(env, target, {
    type: 'payment.closed',
    outcome: 'refused',
    code,
    receiptNumber: null,
    fiscalMemoryNumber: null,
  })
  return 'next'
}

/**
 * The close of a whole bill on the guests' own table (D221), in the table's turn and on a fresh
 * reading, which the POS compares with the bill as it closes it. A bill that changed since the money
 * is not closed: the payment leaves it. One that is gone may have been paid to a waiter: a manager
 * is asked.
 */
async function closeWhole(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  taken: WholeBillRoute & { readonly route: 'own' },
): Promise<StepDone> {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) throw new PaymentStepRetry('the table has no POS any more')
  if (!(await keepTurn(env, target, deps))) return waitForTurn(env, target)
  const onTable = await readPos(pos, pos.table)
  const found = wholeBillNow(wholeReadings(onTable), taken.bill, await ownLines(env, target))
  if (found !== 'same') {
    return closeNotSent(env, target, found === 'gone' ? 'bill_missing' : WHOLE_BILL_CHANGED)
  }
  const bill = onTable.bills.find((candidate) => candidate.ref.pos === taken.bill)
  if (bill === undefined) return closeNotSent(env, target, 'bill_missing')
  return sendClose(env, target, payment, deps, pos, {
    isolated: { ref: bill.ref, table: pos.table },
    billAsRead: billAsReadOf(bill),
    taken,
  })
}

/**
 * The paid lines of a payment that left the guests' own table, on their way to a payment table
 * (D221): a table is claimed, then the lines are moved in the table's turn, once. `step` where that
 * waits. A move that stopped for good says why in `code`; null is the lines on the payment table.
 */
async function moveLeft(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<
  | { readonly step: StepDone }
  | { readonly pos: PaymentPos; readonly paymentTable: PosRef; readonly code: string | null }
> {
  const pos = await posOf(env, target, payment, deps)
  if (payment.paymentTableId === null) return { step: await claimTable(env, target, payment, pos) }
  if (pos === null) throw new PaymentStepRetry('the payment table has no POS any more')
  if (pos.paused) throw new PaymentStepRetry('the connection is paused')
  if (!(await keepTurn(env, target, deps))) return { step: await waitForTurn(env, target) }
  const paymentTable = await paymentTableOf(env, target, payment)
  const moved = await isolate(env, target, payment, pos, paymentTable)
  if (moved === 'later') {
    await queuePrepare(env, target, READ_BACK_SECONDS)
    return { step: 'wait' }
  }
  if (moved.outcome === 'moved') return { pos, paymentTable, code: null }
  // Somebody has the bill open at the till: it is asked again for as long as a queue lasts.
  if (moved.outcome === 'refused' && isBusy(moved) && timeLeft(env, payment)) {
    return { step: await waitForTurn(env, target) }
  }
  return { pos, paymentTable, code: moved.code ?? 'line_refused' }
}

/**
 * The bill changed between the money and the close, so the payment left the guests' own table
 * (D221): its paid lines go to a payment table as any payment's do, and are closed there alone, for
 * exactly what was taken. What changed stays with the guests. Nothing here charges, and a close is
 * sent only where the payment table holds just those lines.
 */
async function closeLeft(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  taken: WholeBillRoute & { readonly route: 'left' },
): Promise<StepDone> {
  const left = await moveLeft(env, target, payment, deps)
  if ('step' in left) return left.step
  const { pos, paymentTable, code } = left
  if (code !== null) return closeNotSent(env, target, code)
  const onTable = await readPos(pos, paymentTable)
  const [bill] = onTable.bills
  if (bill === undefined || onTable.bills.length > 1) {
    return closeNotSent(env, target, bill === undefined ? 'bill_missing' : 'several_bills')
  }
  const check = linesCheck({
    confirmed: await ownLines(env, target),
    isolated: {
      bills: 1,
      totalMinor: bill.totalMinor,
      paidMinor: bill.paidMinor,
      lines: bill.lines.map(({ quantity, amountMinor }) => ({ quantity, amountMinor })),
    },
    real: [],
    partialCapture: false,
  })
  if (!check.ok) return closeNotSent(env, target, 'amount_mismatch')
  return sendClose(env, target, payment, deps, pos, {
    isolated: { ref: bill.ref, table: paymentTable },
    billAsRead: null,
    taken,
  })
}

/** The cards of a group payment that its close is for: each was charged for this payment. */
const chargedCards = (holds: readonly HoldRow[]): HoldRow[] =>
  holds.filter((hold) => hold.state === 'captured' && !chargedAfterLetGo(hold))

/** Sends the close of one bill, read right before, and records its answer with its state. */
async function sendClose(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  pos: PaymentPos,
  {
    isolated,
    billAsRead,
    taken,
  }: {
    readonly isolated: IsolatedHandle
    /** The bill as it was read, on the guests' own table: the POS refuses one that changed (D221). */
    readonly billAsRead: BillAsRead | null
    readonly taken: WholeBillRoute
  },
): Promise<StepDone> {
  const now = await paymentOf(env, target)
  if (
    now === null ||
    now.state !== 'checked' ||
    now.amountMinor === null ||
    // The money is taken before the close (D202): one card's, or every hold of a group payment's.
    now.capturedMinor === null
  ) {
    return 'next'
  }
  const { amountMinor, tipMinor } = now
  // The guest's email goes into this one close, where the POS can issue an electronic receipt and
  // the receipt can reach the guest: the POS sends it itself, or it returns the file and Restro's
  // sender has it to send. Never past this function: held in memory, never logged (#186).
  const capabilities = pos.connector.capabilities
  // A group payment sends no emailed receipt (#543): the waiter brings the one paper receipt.
  const receiptEmail =
    now.sharedMinor === null &&
    now.receiptEmail !== null &&
    capabilities.electronicReceipt &&
    (!capabilities.electronicReceiptFile || (deps.receiptSender ?? null) !== null)
      ? now.receiptEmail
      : null
  const ref = closeRefOf(payment, taken)
  // One card payment per guest's card on the one close (#543, `closeWithSeveralPayments`): each its
  // part and its tip, named by the hold's id, so the till shows each guest's card on the one
  // receipt. Every card was captured before it (D202). On the guests' own table one card's payment
  // carries the close's reference too, where the POS keeps it: the closed bill then says whose
  // close it was, when its answer is lost (D221).
  const closePayments =
    now.sharedMinor === null
      ? taken.route === 'own' && capabilities.closeWithSeveralPayments
        ? [{ amountMinor, tipMinor, ref }]
        : null
      : chargedCards(await holdsOf(env, target)).map((row) => ({
          amountMinor: row.amountMinor,
          tipMinor: row.tipMinor,
          ref: row.id,
        }))
  const outcome = await writePos(
    env,
    target,
    pos,
    'payAndClose',
    ref,
    () =>
      pos.connector.payAndClose(pos.context, {
        isolated,
        amountMinor,
        tipMinor,
        // The card payment type: the connector picks its card type (no venue setting yet, #111).
        paymentType: null,
        // A party's prepayment taken off the bill as one discount (D181): the payment's own advance.
        ...(now.advanceMinor > 0 ? { advanceMinor: now.advanceMinor } : {}),
        ...(receiptEmail === null ? {} : { receiptEmail }),
        ...(closePayments === null ? {} : { payments: closePayments }),
        ...(billAsRead === null ? {} : { billAsRead }),
        ref,
      }),
    null,
    false,
    isolated.ref.pos,
  )
  // What follows is the database and the receipt's email: the POS's other tables go on.
  deps.posTurn?.release()
  if (outcome.kind === 'unknown') {
    // It may still land: the next runs wait out the read-back window above, then ask a manager.
    await queuePrepare(env, target, READ_BACK_SECONDS)
    return 'wait'
  }
  const answer = outcome.kind === 'refused' ? outcome.refusal.code : null
  // "Already done" is this payment's on a payment table, where nobody else closes a bill. On the
  // guests' own table a waiter may have closed it, so the closed bill itself is asked (D221).
  const read =
    outcome.kind === 'refused'
      ? await provenWhole(env, target, now, deps, taken, outcome.refusal.code)
      : null
  const proof =
    outcome.kind === 'done' || read !== null || (taken.route !== 'own' && answer === 'already_done')
  const receiptNumber = keptReceipt(
    outcome.kind === 'done' ? outcome.result.receiptNumber : read?.receiptNumber,
  )
  // The closed bill read back for the prepayment discount (D181), where the payment took one.
  const advanceMinor = proof ? await closedAdvanceOf(env, target, now, deps) : null
  try {
    // The close's answer and its state in one transaction, the receipt number with them (F4).
    await route(env, target, {
      type: 'payment.closed',
      outcome: proof ? 'done' : 'refused',
      code: answer,
      receiptNumber: proof ? receiptNumber : null,
      // The seam carries no fiscal memory number yet (#111 open question).
      fiscalMemoryNumber: null,
      advanceMinor,
      step: { outcome: outcome.kind, answer, idempotencyKey: ref },
    })
  } catch (error) {
    // The answer is kept whatever became of its state: the next run goes on from it, with the
    // receipt number as a `done` close's answer (R8).
    await recordStep(
      env,
      target,
      'payAndClose',
      ref,
    )(outcome.kind, outcome.kind === 'done' ? receiptNumber : answer)
    throw error
  }
  await env.onStep?.({ step: 'payAndClose', outcome: outcome.kind })
  if (receiptEmail !== null && outcome.kind === 'done') {
    await handOffReceipt(env, target, payment, receiptEmail, outcome.result, deps)
  }
  return 'next'
}

/**
 * What became of the guest's electronic receipt after a done close (#186), recorded as the
 * `receiptEmail` step (a code, never the address): the POS sent it (`pos_sent`), Restro sent the
 * POS's file unchanged (`file_sent`), or no receipt reached the guest (`not_issued`,
 * `send_failed`), and the capture then raises "Bring the receipt" (#200). The address and the file
 * live in this call only: nothing here stores or logs them, and a failure logs a code. Never
 * throws: the payment goes on whatever became of the receipt.
 */
async function handOffReceipt(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  email: string,
  result: PayAndCloseResult,
  deps: PaymentJobDeps,
): Promise<void> {
  const step = recordStep(env, target, 'receiptEmail', `${payment.id}-receipt`)
  try {
    if (result.electronicReceipt === 'sent') {
      await step('done', 'pos_sent')
    } else if (
      result.electronicReceipt === 'file' &&
      result.receiptFile !== undefined &&
      deps.receiptSender != null
    ) {
      const [venue] = await withTenant(env.pool, target.tenantId, (tx) =>
        tx.select({ name: venues.name }).from(venues).where(eq(venues.id, target.venueId)),
      )
      const sent = await sendReceipt(env, payment.id, deps, {
        to: email,
        venueName: venue?.name ?? '',
        file: result.receiptFile,
        idempotencyKey: `${payment.id}-receipt`,
      })
      if (sent) await step('done', 'file_sent')
      else await step('refused', 'send_failed')
    } else {
      await step('refused', 'not_issued')
    }
  } catch (error) {
    // A step that could not be recorded: the capture brings paper. The text of an error here can
    // not hold the address (the sender's never does); only its name and status are kept.
    env.log.warn(
      { paymentId: payment.id, error: error instanceof Error ? error.name : 'error' },
      'the receipt email step failed',
    )
  }
}

/** Sends the receipt, again after a busy service; false once it cannot go. Logs codes only. */
async function sendReceipt(
  env: PaymentEnvironment,
  paymentId: string,
  deps: PaymentJobDeps,
  message: Parameters<EmailSender['sendReceipt']>[0],
): Promise<boolean> {
  const sender = deps.receiptSender
  if (sender == null) return false
  const delays = deps.receiptRetryDelaysMs ?? RECEIPT_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await sender.sendReceipt(message)
      return true
    } catch (error) {
      const known = error instanceof EmailSendError ? error : null
      const wait = delays[attempt]
      if (known?.retryable === true && wait !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      env.log.warn(
        { paymentId, status: known?.status ?? null, retryable: known?.retryable ?? false },
        'the receipt email was not sent',
      )
      return false
    }
  }
}

/** A bill closed on the POS before its money was taken (D127's earlier order): it has to be. */
const closedBefore = (payment: Pick<PaymentRow, 'state'>) =>
  payment.state === 'closed' || payment.state === 'unconfirmed'

/**
 * After a refused capture: true where the provider refused Restro's access and not the card, and it is
 * now recorded that the payment is never to be charged, and why (`payment.stop_capture`, #1290). Core
 * refuses that record while an attempt may still have taken money. Never asked for a bill closed
 * already: its money has to be taken.
 */
async function stopAtRefusedAccess(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  refusal: string,
): Promise<boolean> {
  if (!isAccountRefusal(refusal) || closedBefore(payment)) return false
  return recordAccessRefused(env, target)
}

/** Records that the payment is never to be charged, for refused access; false where core refuses. */
async function recordAccessRefused(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  const stopped = await apply(env, target, {
    type: 'payment.stop_capture',
    paymentId: target.paymentId,
    reason: 'access_refused',
  })
  return stopped.code === null
}

/** One card's capture and release steps: a payment's own (`holdId` null), or a group's card's. */
function cardSteps(env: PaymentEnvironment, target: PaymentJob, holdId: string | null) {
  return {
    captures: () =>
      holdId === null ? captureSteps(env, target) : holdSteps(env, target, holdId, 'capture'),
    latestRelease: async () =>
      holdId === null
        ? await latestStep(env, target, 'release')
        : ((await holdSteps(env, target, holdId, 'release'))[0] ?? null),
    /** The next release's key, and what records its steps under it. */
    nextRelease: async () => {
      if (holdId === null) {
        const idempotencyKey = await providerKey(env, target, 'release')
        return { idempotencyKey, record: recordStep(env, target, 'release', idempotencyKey) }
      }
      const idempotencyKey = await holdKey(env, target, holdId, 'release')
      return {
        idempotencyKey,
        record: recordHoldStep(env, target, holdId, 'release', idempotencyKey),
      }
    },
  }
}

/**
 * The card itself was refused while an earlier capture has no answer and the hold still stands, so
 * that capture could still take the money. The hold is let go first (#1290): once the provider
 * confirms it, nothing can be taken any more and the refusal stands ('released'). The reading comes
 * back where it shows the money taken. Null: not confirmed, so it is to run again. A release refused
 * for the card's own reason is not sent again (#112, R3): the hold is read back by each run until it
 * is gone. One refused for Restro's access is (#1290), and so is either once a capture was refused
 * for access after it: the reason it was refused for may have passed with that. The caller has just
 * read the hold as still held, so the next release takes a new key (`not_landed`).
 */
async function letGoAfterRefusal(
  env: PaymentEnvironment,
  target: PaymentJob,
  asked: Pick<Extract<AccountToAsk, { kind: 'ask' }>, 'provider' | 'accountRef'>,
  paymentRef: ProviderRef,
  holdId: string | null,
): Promise<'released' | ProviderPayment | null> {
  const card = cardSteps(env, target, holdId)
  const last = await card.latestRelease()
  if (last?.outcome === 'refused' && last.answer !== 'not_landed') {
    const refusedForAccess =
      isAccountRefusal(last.answer) ||
      (await card.captures()).some((row) => row.seq > last.seq && isAccountRefusal(row.answer))
    if (!refusedForAccess) return null
    await (await card.nextRelease()).record('refused', 'not_landed')
  }
  const { idempotencyKey, record: step } = await card.nextRelease()
  await step('attempting')
  const outcome = await askRelease(env, target, asked, paymentRef, idempotencyKey)
  if (outcome.kind === 'done') {
    await step('done', null, callIdOf(outcome))
    return 'released'
  }
  const refusal = outcome.kind === 'refused' ? outcome.refusal : null
  if (refusal !== null) await step('refused', refusal.code, callIdOf(outcome))
  const reading = await asked.provider.readPayment(asked.accountRef, paymentRef)
  const answer = releaseAnswer(reading)
  // A refusal's id stands on its own row above: this one is Restro's reading of the hold.
  if (refusal === null || answer === 'landed') {
    await step('unknown', answer, refusal === null ? callIdOf(outcome) : null)
  }
  if (answer === 'landed') return 'released'
  if (reading.complete && reading.value.status === 'captured') return reading.value
  if (refusal !== null && isAccountRefusal(refusal.code)) {
    await tellAccessWait(env, target, 'release', holdId, refusal)
  }
  return null
}

/**
 * A read showed the hold gone: recorded once, so that core sees the capture answered (#1290). A
 * release refused before it is recorded as landed too, where the provider reads the payment as
 * released: the payment then ends for its own reason, not as one that ran out.
 */
async function recordGone(
  env: PaymentEnvironment,
  target: PaymentJob,
  /** Records the capture that was answered. */
  capture: (outcome: 'unknown', answer: 'gone') => Promise<unknown>,
  reading: Awaited<ReturnType<PaymentProvider['readPayment']>>,
  holdId: string | null,
): Promise<void> {
  const card = cardSteps(env, target, holdId)
  const known = (await card.captures()).some(
    (row) => row.outcome === 'unknown' && row.answer === 'gone',
  )
  if (!known) await capture('unknown', 'gone')
  const released = reading.complete && reading.value.status === 'released'
  if (released && (await card.latestRelease())?.outcome === 'refused') {
    await (await card.nextRelease()).record('unknown', 'landed')
  }
}

/** What `captureWaits` asks, bound to the job's payment. */
const waitKit = (env: PaymentEnvironment, target: PaymentJob): CaptureWaitKit => ({
  account: () => accountOf(env, target),
  accountGone: (payment) => accountGone(env, target, payment),
})

/** The provider took the money of a payment of one card: recorded, with its receipt still to bring. */
async function recordTaken(
  env: PaymentEnvironment,
  target: PaymentJob,
  capturedMinor: number | null,
): Promise<StepDone> {
  // No paper receipt is brought where the guest's electronic one went out (#186, #200).
  const electronicReceipt = (await latestStep(env, target, 'receiptEmail'))?.outcome === 'done'
  await route(env, target, {
    type: 'payment.captured',
    outcome: 'captured',
    capturedMinor,
    code: null,
    electronicReceipt,
  })
  return 'next'
}

/** The cards of the payment with a capture that got no answer (null: its one card). */
async function unansweredCards(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<(HoldRow | null)[]> {
  if (payment.sharedMinor === null) {
    return captureUnanswered(await captureSteps(env, target)) ? [null] : []
  }
  const cards: HoldRow[] = []
  for (const card of await holdsOf(env, target)) {
    if (card.state !== 'held') continue
    if (captureUnanswered(await holdSteps(env, target, card.id, 'capture'))) cards.push(card)
  }
  return cards
}

/**
 * A payment never to be charged from now on has a card whose earlier capture got no answer, and core
 * records nothing until it has one: it is answered here (#1290), one rule for a table's payment, a
 * group's card and a song. A read shows the money taken (the reading comes back, for the caller to
 * record), or the hold gone, or the hold still stands and is released, after which nothing can be
 * taken from it. Null otherwise, answered or not: core says which when the record is asked for again.
 * A release sent a moment ago is not sent again, however it ended: a guest's open phone runs this too.
 */
async function answerUnanswered(
  env: PaymentEnvironment,
  target: PaymentJob,
  asked: Pick<Extract<AccountToAsk, { kind: 'ask' }>, 'provider' | 'accountRef'>,
  paymentRef: ProviderRef,
  holdId: string | null,
): Promise<ProviderPayment | null> {
  const reading = await asked.provider.readPayment(asked.accountRef, paymentRef)
  if (!reading.complete) return null
  if (reading.value.status === 'captured') return reading.value
  if (reading.value.status === 'held') {
    const release = await cardSteps(env, target, holdId).latestRelease()
    if (release !== null && release.ageMs < CAPTURE_AGAIN_MS) return null
    const ended = await letGoAfterRefusal(env, target, asked, paymentRef, holdId)
    return ended === 'released' ? null : ended
  }
  if (captureAnswer(reading) === 'gone') {
    const capture =
      holdId === null
        ? recordStep(env, target, 'capture', await providerKey(env, target, 'capture'))
        : recordHoldStep(
            env,
            target,
            holdId,
            'capture',
            await holdKey(env, target, holdId, 'capture'),
          )
    await recordGone(env, target, capture, reading, holdId)
  }
  return null
}

/**
 * Why a payment is never charged while paying is stopped: the refused access, where that is the
 * latest answer to a capture of it, on any card. So its table is told why, also where the worker
 * went down before it recorded that refusal's own stop.
 */
async function reasonOfStop(env: PaymentEnvironment, target: PaymentJob) {
  const answered = (await captureSteps(env, target)).find(
    (row) => row.outcome === 'done' || row.outcome === 'refused',
  )
  const refused = answered?.outcome === 'refused' && isAccountRefusal(answered.answer)
  return refused ? 'access_refused' : 'paying_paused'
}

/**
 * A capture falls due while paying is stopped at the venue (D214 number 11): none is asked for.
 * - The bill is closed on the POS already, so the money is still to be taken: it waits. One whose
 *   earlier capture got no answer is read back meanwhile, since the money may be there already.
 * - Any other payment is recorded as never to be charged, and let go. While an earlier capture has
 *   no answer core refuses that record, so it is answered first (`answerUnanswered`). Until the
 *   provider answers, it is tried again.
 *
 * A group payment whose bill is closed waits card by card instead (`captureShare`).
 */
async function captureWhileStopped(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<StepDone> {
  const closed = closedBefore(payment)
  if (!closed) {
    const stopped = await apply(env, target, {
      type: 'payment.stop_capture',
      paymentId: target.paymentId,
      reason: await reasonOfStop(env, target),
    })
    if (stopped.code === null) return letGoStopped(env, target, payment, deps)
    if (stopped.code !== 'capture_unanswered') {
      throw new PaymentStepRetry(`payment.stop_capture was refused: ${stopped.code}`)
    }
  }
  for (const card of await unansweredCards(env, target, payment)) {
    const ref = card === null ? payment.providerPaymentRef : card.providerPaymentRef
    if (ref === null) continue
    const at = await holdAccount(env, target, payment, deps, card ?? undefined)
    const paymentRef = providerRef(ref)
    let read: ProviderPayment | null
    if (closed) {
      const reading = await at.provider.readPayment(at.accountRef, paymentRef)
      read = reading.complete ? reading.value : null
    } else {
      read = await answerUnanswered(env, target, at, paymentRef, card?.id ?? null)
    }
    if (read?.status !== 'captured') continue
    if (card === null) return recordTaken(env, target, read.capturedMinor)
    await route(env, target, {
      type: 'share.hold_captured',
      holdId: card.id,
      outcome: 'captured',
      capturedMinor: read.capturedMinor,
      code: null,
    })
    return 'next'
  }
  if (closed) {
    await tellAccessWait(env, target, 'capture', null, null)
    return 'wait'
  }
  const again = await apply(env, target, {
    type: 'payment.stop_capture',
    paymentId: target.paymentId,
    reason: await reasonOfStop(env, target),
  })
  if (again.code === null) return letGoStopped(env, target, payment, deps)
  throw new PaymentStepRetry('a capture has no answer while paying is stopped')
}

/**
 * `checked` (D202: after the last check, before the close), or, for a bill closed under D127's
 * earlier order, `closed` or `unconfirmed` with "Receipt printed": capture the amount with the
 * payment's key. An unknown capture is read back from the provider: captured is done; still held,
 * it runs again with a new key (`providerKey`, after `not_landed`); a read that tells nothing, again
 * with the same key; gone, the capture failed. A capture refused before the close stops the
 * payment with nothing charged and no receipt (`payment.captured`). Where the provider refused
 * Restro's access and not the card, it is recorded first that the payment is never to be charged
 * (`stopAtRefusedAccess`), so no later run captures it once access is back.
 * Refused after an attempt that may have taken the money (`captureUnanswered`), it is read back
 * first: captured is done; a read that tells nothing records nothing in core, and it runs again.
 * Gone, that is recorded and the refusal stands (`recordGone`). Still held, the earlier attempt could
 * land late: refused for Restro's access it runs again, refused for the card itself the hold is let
 * go before the refusal stands (`letGoAfterRefusal`), with the bill closed already too. A capture that
 * waits like this is sent once a minute at most (`capturedLately`), and Restro's team is told once
 * where it waits for access (`tellAccessWait`). With the bill closed at an account Restro was removed
 * from, the refusal stands as it is: nothing can be taken or let go there.
 * A payment that is never to be charged is let go instead (`letGoStopped`), and so is one whose
 * capture falls due while paying is stopped. With the bill closed already its money has to be taken:
 * it waits (`captureWhileStopped`). At an account Restro was removed from it does not: the provider
 * refuses, and the owners are alerted.
 */
const captureStep: RouteStep = async (env, target, payment, deps) => {
  if (payment.sharedMinor !== null) return captureShare(env, target, payment, deps)
  if (payment.providerPaymentRef === null || payment.amountMinor === null) {
    throw new PaymentStepRetry('the payment has no hold to capture')
  }
  if (await captureWaits(waitKit(env, target), payment)) {
    return captureWhileStopped(env, target, payment, deps)
  }
  const at = await holdAccount(env, target, payment, deps)
  const { provider, accountRef } = at
  const paymentRef = providerRef(payment.providerPaymentRef)
  if (
    capturedLately(await captureSteps(env, target), await latestStep(env, target, 'release')) &&
    !(await captureIsStopped(env, target))
  ) {
    throw new PaymentStepRetry('a refused capture is not asked again yet')
  }
  const idempotencyKey = await providerKey(env, target, 'capture')
  const step = recordStep(env, target, 'capture', idempotencyKey)
  const attempt = await step('attempting')
  if (attempt === 'stopped') return letGoStopped(env, target, payment, deps)
  if (attempt === 'paying_stopped') return captureWhileStopped(env, target, payment, deps)
  let outcome: Awaited<ReturnType<PaymentProvider['capture']>>
  try {
    outcome = await provider.capture({
      accountRef,
      paymentRef,
      amountMinor: payment.amountMinor,
      idempotencyKey,
    })
  } catch (error) {
    env.log.warn({ paymentId: payment.id, err: error }, 'the capture threw')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  const taken = (capturedMinor: number | null) => recordTaken(env, target, capturedMinor)
  if (outcome.kind === 'done') {
    await step('done', null, callIdOf(outcome))
    return taken(outcome.result.capturedMinor)
  }
  if (outcome.kind === 'refused' && outcome.refusal.code !== 'already_captured') {
    env.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused a capture',
    )
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    if (captureUnanswered(await captureSteps(env, target))) {
      const reading = await provider.readPayment(accountRef, paymentRef)
      if (reading.complete && reading.value.status === 'captured') {
        return taken(reading.value.capturedMinor)
      }
      const answer = captureAnswer(reading)
      const access = isAccountRefusal(outcome.refusal.code)
      // Asked again with this key, a provider that keeps its answers would refuse it for ever: a
      // hold that still stands is asked for under a new one (`providerKey`).
      const stands =
        answer !== 'unknown' &&
        closedBefore(payment) &&
        (answer === 'gone' || (access && (await accountGone(env, target, payment))))
      if (!stands) {
        if (answer === 'not_landed') await step('unknown', answer)
        if (answer === 'unknown' || (answer !== 'gone' && access)) {
          if (access) await tellAccessWait(env, target, 'capture', null, outcome.refusal)
          throw new PaymentStepRetry('a capture was refused and an earlier one may have landed')
        }
        if (answer === 'gone') await recordGone(env, target, step, reading, null)
        else {
          const ended = await letGoAfterRefusal(env, target, at, paymentRef, null)
          if (ended === null) {
            throw new PaymentStepRetry('a hold with an unanswered capture was not let go')
          }
          if (ended !== 'released') return taken(ended.capturedMinor)
        }
      }
    }
    if (await stopAtRefusedAccess(env, target, payment, outcome.refusal.code)) {
      return letGoStopped(env, target, payment, deps)
    }
    await route(env, target, {
      type: 'payment.captured',
      outcome: 'refused',
      capturedMinor: null,
      code: outcome.refusal.code,
    })
    return 'next'
  }
  // Unknown, or captured already: read back. Still held is tried again with a new key.
  const reading = await provider.readPayment(accountRef, paymentRef)
  const answer = captureAnswer(reading)
  await step(
    outcome.kind === 'refused' ? 'refused' : 'unknown',
    outcome.kind === 'refused' ? outcome.refusal.code : answer,
    callIdOf(outcome),
  )
  if (reading.complete && reading.value.status === 'captured') {
    return taken(reading.value.capturedMinor)
  }
  // The hold is gone (it ran out, or the provider dropped it): no capture can land any more, with
  // this key or a new one. Tried again, a server error kept under the key would be answered
  // forever; the capture failed, and the owners are told, with the code a provider's refusal of
  // that capture gives: `hold_expired` once its capture deadline passed, `not_held` otherwise.
  if (answer === 'gone' && reading.complete) {
    if (!closedBefore(payment)) await recordGone(env, target, step, reading, null)
    await route(env, target, {
      type: 'payment.captured',
      outcome: 'refused',
      capturedMinor: null,
      code: ranOut(reading.value, env.now()) ? 'hold_expired' : 'not_held',
    })
    return 'next'
  }
  throw new PaymentStepRetry('the capture has an unknown outcome')
}

/**
 * `closed` with the money taken before the close (D202): the payment is done, `captured`, with the
 * receipt to bring unless the guest's electronic receipt went out (#186, #200). No provider call.
 */
const finishStep: RouteStep = async (env, target, payment, deps) => {
  // A group payment reads as paid only once no guest's card is held for nothing: a hold let go
  // before the cover is released first (core's `payment.captured` waits for it too).
  if (payment.sharedMinor !== null && (await releaseLetGo(env, target, payment, deps))) {
    throw new PaymentStepRetry('a hold let go is to be released before the share is paid')
  }
  const electronicReceipt = (await latestStep(env, target, 'receiptEmail'))?.outcome === 'done'
  await route(env, target, {
    type: 'payment.captured',
    outcome: 'captured',
    capturedMinor: payment.capturedMinor,
    code: null,
    electronicReceipt,
  })
  return 'next'
}

/**
 * `isolated` after a failed check, or `unconfirmed` with "No receipt": under the real table's
 * turn, put the lines back (`undoIsolate`), then `payment.undone`: returned; or stranded where the
 * POS would not, or where nothing shows them back (`undone`); or, after "No receipt", not back
 * where they are not proven on the real table.
 */
const undoStep: RouteStep = async (env, target, payment, deps) => {
  if (payment.sharedMinor !== null && payment.state === 'isolated') {
    // A failed check after some cards were captured (D202, #1068): each captured card is
    // refunded whole first (the payment's reason becomes `share_refunded`).
    if (payment.reason === 'check_failed') {
      const ended = await apply(env, target, {
        type: 'share.end_before_close',
        paymentId: target.paymentId,
      })
      if (ended.details.changed === true) return 'next'
    }
    // The lines go back only once every captured card's refund was sent, or failed on its last
    // try (Tonight lists that one for a manager).
    if (!(await shareRefundsSent(env, target))) {
      await queuePrepare(env, target, REFUND_WAIT_SECONDS)
      return 'wait'
    }
  }
  const { route: taken } = await wholeRouteOf(env, target, payment)
  if (taken !== 'none' && (await stillOnOwnTable(env, target, payment))) {
    // Nothing moved: the lines never left the guests' own table (D221), even where a payment table
    // was claimed for them (#1510). None is moved any more: `payment.step` refuses it once undone.
    await route(env, target, { type: 'payment.undone', outcome: 'returned' })
    return 'next'
  }
  const pos = await posOf(env, target, payment, deps)
  if (pos === null) {
    await route(env, target, { type: 'payment.undone', outcome: 'stranded' })
    return 'next'
  }
  if (pos.paused) throw new PaymentStepRetry('the connection is paused')
  const paymentTable = await paymentTableOf(env, target, payment)
  const sources = await sourcesOf(env, target, payment, pos)
  if (acrossTables(payment, sources)) {
    // One payment over several tables (#542): each line back to its own table, under its turn.
    const outcome = await undoAcross(env, target, payment, pos, sources, paymentTable)
    if (outcome === 'busy') {
      await queuePrepare(env, target, WAIT_SECONDS)
      return 'wait'
    }
    if (outcome === 'later') {
      await queuePrepare(env, target, READ_BACK_SECONDS)
      return 'wait'
    }
    await route(env, target, { type: 'payment.undone', outcome })
    return 'next'
  }
  const fence = await takeTurn(env, target)
  if (fence === null) {
    await queuePrepare(env, target, WAIT_SECONDS)
    return 'wait'
  }
  try {
    const outcome = await undo(env, target, payment, pos, paymentTable)
    if (outcome === 'later') {
      await queuePrepare(env, target, READ_BACK_SECONDS)
      return 'wait'
    }
    await route(env, target, { type: 'payment.undone', outcome })
    return 'next'
  } finally {
    await route(env, target, { type: 'payment.turn', release: fence })
  }
}

async function undo(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  paymentTable: PosRef,
): Promise<'returned' | 'stranded' | 'not_back' | 'later'> {
  const onTable = await readPos(pos, paymentTable)
  const earlier = await callsOf(env, target, 'undoIsolate')
  const own = await ownLines(env, target)
  // Only the payment's own bill goes back; a waiter's bill on the payment table stays there.
  const mine = billsToMoveBack(onTable, own, await splitAtTheMove(env, target))
  // Two bills that may each be the payment's: which one it moved can't be told. Staff move it.
  if (mine === null) return 'stranded'
  // A move back whose outcome is unknown may land late: inside the read-back window it is read
  // back, never sent again (D127 3.4, design §5.3).
  const mayBeThere = onTable.bills.some((bill) => ownBill(bill, own))
  if (mayBeThere && earlier !== null && mayStillLand(earlier, pos.timings)) return 'later'
  // After "No receipt" a close was attempted, and it may land after the read-back window (C52):
  // the lines are back only when a fresh read shows every line read on the payment table before a
  // move back, this run's and those an earlier run recorded, on the real table by its POS
  // reference (#153). An empty payment table with nothing recorded, an earlier move back whose
  // lines were not recorded, or a bill closed under the move, is no proof (D127 3.10): a manager
  // is asked again.
  const proving = payment.reason === 'no_receipt'
  const recorded = proving ? await recordedLines(env, target) : []
  if (recorded === null) return 'not_back'
  const moved = [...recorded, ...linesOf({ ...onTable, bills: mine })]
  if (proving && moved.length === 0) return 'not_back'
  const done: PaymentStepLines[number][] = []
  for (const [index, bill] of mine.entries()) {
    const ref = `${payment.id}-undo${index === 0 ? '' : `-${index}`}`
    const isolated: IsolatedHandle = { ref: bill.ref, table: paymentTable }
    const lines = PaymentStepLinesSchema.safeParse(linesOf({ ...onTable, bills: [bill] }))
    const outcome = await writePos(
      env,
      target,
      pos,
      'undoIsolate',
      ref,
      () => pos.connector.undoIsolate(pos.context, { isolated, table: pos.table, ref }),
      lines.success ? lines.data : null,
      true,
      bill.ref.pos,
    )
    if (outcome.kind === 'refused') {
      if (outcome.refusal.code === 'bill_closed') {
        // The payment's own bill closed is no proof (#155, finding 5).
        if (proving) return 'not_back'
        // Nor is it one for any other cancel (#1429): `undone` looks for its lines.
        continue
      }
      // A waiter holding the bill, or the POS busy, passes: tried again for the read-back window
      // from the first move back, then the lines are stranded for staff.
      const passing = outcome.refusal.code === 'bill_locked' || outcome.refusal.code === 'busy'
      const since = earlier?.firstAgeMs ?? 0
      return passing && since < pos.timings.readBackWindowMs ? 'later' : 'stranded'
    }
    if (outcome.kind === 'unknown') {
      const back = await readPos(pos, paymentTable)
      if (back.bills.some((b) => b.ref.pos === bill.ref.pos)) return 'later'
    }
    if (outcome.kind === 'done') done.push(...(lines.data ?? []))
  }
  if (!proving) return undone(env, target, [{ tableId: payment.tableId, pos }], own, done)
  return (await backOnTable(pos, moved)) ? 'returned' : 'not_back'
}

/**
 * How a cancel other than "No receipt" ends (#1429). Both answers let the payment's lines go, except
 * that `stranded` keeps those of a payment that ends `not_charged` (#1290); only `stranded` tells
 * staff. So `returned` is said only when every item of the payment is back (#1442): a line whose move
 * back the POS answered `done` in this run (`done`: no further read), or one a fresh read shows on
 * the guests' tables, a line recorded before any other move back or an item that was not there to
 * move. An empty payment table, somebody else's bill on it or a bill closed under the move shows
 * nothing: the items may stand on a third table. The guests' tables are read once, and only when
 * something is missing.
 */
async function undone(
  env: PaymentEnvironment,
  target: PaymentJob,
  sources: readonly PaymentSource[],
  own: readonly OwnLine[],
  done: readonly PaymentStepLines[number][],
): Promise<'returned' | 'stranded'> {
  const recorded = await recordedLines(env, target)
  if (recorded === null) return 'stranded'
  // By reference: a move back tried twice recorded its lines twice, and what it moved in the end
  // counts.
  const taken = new Map([...recorded, ...done].map((line) => [line.pos, line]))
  const moved = new Set(done.map((line) => line.pos))
  const toSee = recorded.filter((line) => !moved.has(line.pos))
  let missing = notAmong(own, taken, () => false)
  if (missing.length > 0) {
    const split = await splitAtTheMove(env, target)
    // Lines the POS gave new references at the move are told by quantity and amount: those it
    // split, or, where it split none, all of them if none kept its own.
    if (split !== null) missing = notAmong(own, taken, split)
    else if (!own.some((line) => line.pos !== null && taken.has(line.pos)))
      missing = notAmong(own, taken, () => true)
    // What is left of a split line on the guests' table keeps the reference that was picked.
    if (split !== null && missing.some(split)) return 'stranded'
  }
  for (const line of missing) {
    if (line.pos === null) return 'stranded'
    toSee.push({ pos: line.pos, quantity: line.quantity, amountMinor: line.amountMinor })
  }
  if (toSee.length === 0) return done.length > 0 ? 'returned' : 'stranded'
  return (await backOnTables(sources, toSee)) ? 'returned' : 'stranded'
}

/**
 * The payment's own lines that are not among the lines moved back: each by its POS reference, with
 * at least its quantity (a discount given meanwhile changes its amount, never where it stands).
 * A line `bySize` says yes to, whose reference is not there, may be another moved line of its
 * quantity and amount, one each. The known limit: a waiter's line of the same quantity and amount on
 * the payment's own bill is then taken for it, also where the payment's only item left the bill and
 * the POS had changed no reference.
 */
function notAmong(
  own: readonly OwnLine[],
  taken: ReadonlyMap<string, PaymentStepLines[number]>,
  bySize: (line: OwnLine) => boolean,
): OwnLine[] {
  const refs = new Set(own.map((line) => line.pos))
  const others = [...taken.values()].filter((line) => !refs.has(line.pos))
  return own.filter((line) => {
    const same = line.pos === null ? undefined : taken.get(line.pos)
    if (same !== undefined) return !atLeast(quantityKey(same.quantity), quantityKey(line.quantity))
    const at = bySize(line)
      ? others.findIndex(
          (other) =>
            quantityKey(other.quantity) === quantityKey(line.quantity) &&
            other.amountMinor === line.amountMinor,
        )
      : -1
    if (at >= 0) others.splice(at, 1)
    return at < 0
  })
}

/**
 * On a move's `attempting` row: it took part of a line, so the POS split it, and the reference that
 * was picked may name what was left on the guests' table (#1442). The positions of those lines among
 * the payment's own follow it (`part_of_line_1_3`); with none, it means every line.
 */
const PART_OF_LINE = 'part_of_line'

/** The longest code a step's answer may be (core's `payment.step`). */
const CODE_MAX = 64

/** What a move's `attempting` row says of the lines it takes only part of; null when none. */
export function partOfLines(positions: readonly number[]): string | null {
  if (positions.length === 0) return null
  const each = [PART_OF_LINE, ...positions].join('_')
  return each.length <= CODE_MAX ? each : PART_OF_LINE
}

/** Which of the payment's lines its moves onto the payment table took part of; null when none. */
async function splitAtTheMove(
  env: PaymentEnvironment,
  target: PaymentJob,
): Promise<((line: OwnLine) => boolean) | null> {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ answer: paymentSteps.answer })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, 'isolateLines'),
          eq(paymentSteps.outcome, 'attempting'),
          isNotNull(paymentSteps.answer),
        ),
      ),
  )
  const notes = rows.flatMap(({ answer }) => (answer?.startsWith(PART_OF_LINE) ? [answer] : []))
  if (notes.length === 0) return null
  if (notes.includes(PART_OF_LINE)) return () => true
  const positions = new Set(
    notes.flatMap((note) =>
      note
        .slice(PART_OF_LINE.length + 1)
        .split('_')
        .map(Number),
    ),
  )
  return (line) => positions.has(line.position)
}

/**
 * The undo of a payment over several tables (#542, D127): each line on the payment's bill goes
 * back to the table it came from, by its POS reference, one move per table under that table's
 * turn; a line of none of them (a ref the POS changed, a line added there) goes back with the
 * payment's own table's, or the first table's where its own has none. As `undo` otherwise: read
 * back while a move may still land, stranded for staff where the bill can't be told, a move is
 * refused or nothing shows the lines back (`undone`; a table moved in an earlier run is read again),
 * and after "No receipt" proven back on the tables from a fresh read.
 */
async function undoAcross(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  sources: readonly PaymentSource[],
  paymentTable: PosRef,
): Promise<'returned' | 'stranded' | 'not_back' | 'later' | 'busy'> {
  const onTable = await readPos(pos, paymentTable)
  const earlier = await callsOf(env, target, 'undoIsolate')
  const own = await ownLines(env, target)
  const mine = billsToMoveBack(onTable, own, await splitAtTheMove(env, target))
  if (mine === null) return 'stranded'
  const mayBeThere = onTable.bills.some((bill) => ownBill(bill, own))
  if (mayBeThere && earlier !== null && mayStillLand(earlier, pos.timings)) return 'later'
  const proving = payment.reason === 'no_receipt'
  const recorded = proving ? await recordedLines(env, target) : []
  if (recorded === null) return 'not_back'
  const moved = [...recorded, ...linesOf({ ...onTable, bills: mine })]
  if (proving && moved.length === 0) return 'not_back'
  const rest = sources.find((source) => source.tableId === payment.tableId) ?? sources[0]
  const done: PaymentStepLines[number][] = []
  for (const [billIndex, bill] of mine.entries()) {
    const isolated: IsolatedHandle = { ref: bill.ref, table: paymentTable }
    // Each source table its own lines by ref; the table that takes the rest goes last, with no
    // lines named, so whatever is left on the bill goes back with it.
    const named = new Set(
      sources.flatMap((source) =>
        source === rest
          ? []
          : own.filter((line) => line.tableId === source.tableId).map((line) => line.pos),
      ),
    )
    const order = [
      ...sources.filter((source) => source !== rest),
      ...(rest === undefined ? [] : [rest]),
    ]
    for (const source of order) {
      const lines =
        source === rest
          ? bill.lines.filter((line) => !named.has(line.ref.pos))
          : bill.lines.filter((line) =>
              own.some((o) => o.tableId === source.tableId && o.pos === line.ref.pos),
            )
      if (lines.length === 0) continue
      if (source.pos === null) return 'stranded'
      const at = source.pos
      const index = sources.indexOf(source) + 1
      const ref = `${payment.id}-undo-${index}${billIndex === 0 ? '' : `-${billIndex}`}`
      const fence = await takeTurn(env, target, source.tableId)
      if (fence === null) return 'busy'
      try {
        const recordedHere = PaymentStepLinesSchema.safeParse(
          linesOf({ ...onTable, bills: [{ ...bill, lines }] }),
        )
        const outcome = await writePos(
          env,
          target,
          at,
          'undoIsolate',
          ref,
          () =>
            at.connector.undoIsolate(at.context, {
              isolated,
              table: at.table,
              ...(source === rest ? {} : { lines: lines.map((line) => line.ref) }),
              ref,
            }),
          recordedHere.success ? recordedHere.data : null,
          true,
          bill.ref.pos,
        )
        if (outcome.kind === 'refused') {
          if (outcome.refusal.code === 'bill_closed') {
            if (proving) return 'not_back'
            continue
          }
          const passing = outcome.refusal.code === 'bill_locked' || outcome.refusal.code === 'busy'
          const since = earlier?.firstAgeMs ?? 0
          return passing && since < pos.timings.readBackWindowMs ? 'later' : 'stranded'
        }
        if (outcome.kind === 'unknown') {
          const back = await readPos(pos, paymentTable)
          const still = back.bills.find((b) => b.ref.pos === bill.ref.pos)
          if (still?.lines.some((line) => lines.some((l) => l.ref.pos === line.ref.pos))) {
            return 'later'
          }
        }
        if (outcome.kind === 'done')
          done.push(...linesOf({ ...onTable, bills: [{ ...bill, lines }] }))
      } finally {
        await route(env, target, { type: 'payment.turn', release: fence, tableId: source.tableId })
      }
    }
  }
  if (!proving) return undone(env, target, sources, own, done)
  return (await backOnTables(sources, moved)) ? 'returned' : 'not_back'
}

/** The payment's own lines, as `ownBill` compares them. */
async function ownLines(env: PaymentEnvironment, target: PaymentJob) {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({
        position: paymentLines.position,
        pos: paymentLines.posLineRef,
        quantity: paymentLines.quantity,
        amountMinor: paymentLines.posAmountMinor,
        tableId: paymentLines.tableId,
      })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, target.paymentId))
      .orderBy(paymentLines.position),
  )
  return rows
}

/**
 * True when a bill on the payment table may be the payment's own: a line with one of its POS
 * refs, or with one of its quantities and amounts, or no line at all. Whether a line keeps its ref
 * across tables is not stated by the POS's docs, so a bill that may be its own is taken as its own
 * (fail safe: a manager is asked again).
 */
function ownBill(
  bill: TableBills['bills'][number],
  own: readonly {
    readonly pos: string | null
    readonly quantity: string
    readonly amountMinor: number
  }[],
): boolean {
  if (bill.lines.length === 0 || own.length === 0) return true
  return bill.lines.some((line) =>
    own.some(
      (mine) =>
        mine.pos === line.ref.pos ||
        (quantityKey(mine.quantity) === quantityKey(line.quantity) &&
          mine.amountMinor === line.amountMinor),
    ),
  )
}

/**
 * True when each line of a bill, and at least one, is one of the payment's own lines. The rest of a
 * line `split` at the move may keep the reference that was picked, so a split line's reference
 * counts only with its quantity.
 */
function wholeOwnBill(
  bill: TableBills['bills'][number],
  own: readonly OwnLine[],
  split: ((line: OwnLine) => boolean) | null = null,
): boolean {
  const left = [...own]
  for (const line of bill.lines) {
    const mine = left.findIndex((candidate) => {
      const sameQuantity = quantityKey(candidate.quantity) === quantityKey(line.quantity)
      return (
        (candidate.pos === line.ref.pos && (sameQuantity || split?.(candidate) !== true)) ||
        (sameQuantity && candidate.amountMinor === line.amountMinor)
      )
    })
    if (mine < 0) return false
    left.splice(mine, 1)
  }
  return bill.lines.length > 0
}

/**
 * The bills on the payment table a move back takes (#1452): one that carries the POS reference of a
 * line the payment moved whole, or one whose every line is the payment's (the POS may give a moved
 * line a new reference). One line of the same quantity and amount proves nothing, nor does the
 * reference of a line `split` at the move: its rest may keep it. Of several, the one that
 * holds the payment's lines and nothing else and carries such a reference; null where that names
 * no single bill. The known limit: a waiter's bill whose every line is like the
 * payment's can't be told from it.
 */
function billsToMoveBack(
  table: TableBills,
  own: readonly OwnLine[],
  split: ((line: OwnLine) => boolean) | null,
): TableBills['bills'] | null {
  const carries = (bill: TableBills['bills'][number]) =>
    bill.lines.some((line) => own.some((o) => o.pos === line.ref.pos && split?.(o) !== true))
  const whole = (bill: TableBills['bills'][number]) => wholeOwnBill(bill, own, split)
  const mine = table.bills.filter((bill) => carries(bill) || whole(bill))
  if (mine.length <= 1) return mine
  const alone = mine.filter(whole)
  const [one] = alone
  if (one === undefined || alone.length > 1) return null
  return carries(one) ? alone : null
}

/**
 * The lines earlier runs read on the payment table before a move back (`undoIsolate`'s
 * `attempting` rows), or null when one of those moves has none recorded (or none that parse):
 * what it took is unknown, so nothing proves it back.
 */
async function recordedLines(
  env: PaymentEnvironment,
  target: PaymentJob,
): Promise<PaymentStepLines | null> {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ lines: paymentSteps.lines })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, 'undoIsolate'),
          eq(paymentSteps.outcome, 'attempting'),
        ),
      )
      .orderBy(paymentSteps.seq),
  )
  const lines: PaymentStepLines[number][] = []
  for (const row of rows) {
    const parsed = PaymentStepLinesSchema.safeParse(row.lines)
    if (!parsed.success) return null
    lines.push(...parsed.data)
  }
  return lines
}

/**
 * True when a fresh read of the real table shows every line moved back by its POS reference,
 * with at least the quantity and the amount moved (#153). Never by item, quantity or amount alone:
 * a waiter's identical sent order, or the rest of a line split for the payment, would read as back.
 */
async function backOnTable(pos: PaymentPos, moved: PaymentStepLines): Promise<boolean> {
  return backOnTables([{ tableId: '', pos }], moved)
}

/** As much or more, by sign: a discount line's amount (or a negative count) only as negative. */
const atLeast = (have: bigint, moved: bigint) => (moved < 0n ? have <= moved : have >= moved)

/** `backOnTable` over the tables a payment's lines came from (#542): each line on one of them. */
async function backOnTables(
  sources: readonly PaymentSource[],
  moved: PaymentStepLines,
): Promise<boolean> {
  if (moved.length === 0) return false
  if (sources.some((source) => source.pos === null)) return false
  const real = new Map((await sourceLines(sources)).map((line) => [line.pos, line]))
  return moved.every((line) => {
    const found = real.get(line.pos)
    if (found === undefined) return false
    return (
      atLeast(BigInt(found.amountMinor), BigInt(line.amountMinor)) &&
      atLeast(quantityKey(found.quantity), quantityKey(line.quantity))
    )
  })
}

/**
 * A payment that is over (not unconfirmed) and still owns its payment table: free it once a read
 * shows the table empty. Not empty (stranded lines, say): it waits for staff, and the next
 * payment's queue step frees it once it reads empty. One that ended with its lines not back is
 * asked about them first (#1290). What is left may be the payment's own bill, emptied by the move
 * back: Restro opened it, so Restro clears it (`closeOwnBill`, #1465).
 */
const freeStep: RouteStep = async (env, target, payment, deps) => {
  const pos = await posOf(env, target, payment, deps)
  if (pos === null || pos.paused) return 'wait'
  const paymentTable = await paymentTableOf(env, target, payment)
  const awaited = awaitsLines(payment)
  const there = awaited
    ? await lookForLines(env, target, payment, pos, paymentTable, true)
    : await readPos(pos, paymentTable)
  if (there === null) throw new PaymentStepRetry('the payment table was not read')
  if (there.bills.length > 0) return closeOwnBill(env, target, pos, paymentTable, there, deps)
  await route(env, target, { type: 'payment.table_freed' })
  // Lines still away are looked for minutes later (the recovery), never again at once.
  return awaited ? 'wait' : 'next'
}

/**
 * The payment table's bill after a payment was undone (#1465, D221): emptied by the move back, and in
 * some POS systems still open, where it would keep the table from the next payment. Closed only where
 * every one of these is so, and otherwise left alone, as before:
 * - the payment is over, uncharged, with its items back;
 * - the bill is the only one there, has no line, and is the bill this payment moved its own lines
 *   back from (its reference, on the move's `attempting` row): a waiter's bill is never touched;
 * - a complete reading of the guests' tables, made now, shows every line moved back.
 *
 * The next run reads the payment table again and frees it, or tries again; after `EMPTIED_BILL_TRIES`
 * tries, or where the POS has no such close, staff are asked once (`payment.bill_left`). A busy POS's
 * answer is no try (`NO_TRY_ANSWERS`): it is asked again after the same pause as after a refusal. A
 * POS that says it closes an emptied bill itself is given the read-back window first.
 *
 * The payment holds its payment table all the while, so no other payment can use it.
 */
async function closeOwnBill(
  env: PaymentEnvironment,
  target: PaymentJob,
  pos: PaymentPos,
  paymentTable: PosRef,
  there: TableBills,
  deps: PaymentJobDeps,
): Promise<StepDone> {
  // Read again: the look for its lines may just have found them back.
  const payment = await paymentOf(env, target)
  if (payment === null || !isFinalPaymentState(payment.state)) return 'wait'
  if (paymentStanding(payment) !== 'returned') return 'wait'
  const [bill, another] = there.bills
  if (bill === undefined || another !== undefined || bill.lines.length > 0) return 'wait'
  if (!(await movedBackFrom(env, target, bill.ref.pos))) return 'wait'
  const moved = await recordedLines(env, target)
  if (moved === null) return 'wait'
  // A line moved in two tries is looked for as the last try left it.
  const latest = [...new Map(moved.map((line) => [line.pos, line])).values()]
  if (!(await backOnTables(await sourcesOf(env, target, payment, pos), latest))) return 'wait'

  const closes = emptiedBillCloses(pos.connector.capabilities)
  if (closes === 'itself') {
    const move = await callsOf(env, target, 'undoIsolate')
    const window = pos.timings.readBackWindowMs
    if (move !== null && move.lastAgeMs < window) {
      await queuePrepare(env, target, Math.max(1, Math.ceil((window - move.lastAgeMs) / 1000)))
      return 'wait'
    }
  }
  const calls = await closeCalls(env, target)
  if (
    closes !== 'by_call' ||
    calls.tries >= EMPTIED_BILL_TRIES ||
    calls.busy >= EMPTIED_BILL_BUSY
  ) {
    if (deps.billIdKey === null || deps.billIdKey === undefined) return 'wait'
    await route(env, target, {
      type: 'payment.bill_left',
      billId: billIdOf(deps.billIdKey, target.tenantId, bill.ref.pos),
    })
    return 'wait'
  }
  const ref = `${payment.id}-close-empty-${calls.made + 1}`
  const close = pos.connector.closeEmptyBill
  if (close === undefined) return 'wait'
  const outcome = await writePos(
    env,
    target,
    pos,
    CLOSE_PAYMENT_BILL_STEP,
    ref,
    () => close.call(pos.connector, pos.context, { bill: bill.ref, table: paymentTable, ref }),
    null,
    true,
    bill.ref.pos,
  )
  // The answer decides nothing: the next run reads the payment table.
  await queuePrepare(env, target, outcome.kind === 'done' ? WAIT_SECONDS : READ_BACK_SECONDS)
  return 'wait'
}

/** True when the payment moved its own lines back from this very bill: Restro opened it. */
async function movedBackFrom(env: PaymentEnvironment, target: PaymentJob, bill: string) {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, 'undoIsolate'),
          eq(paymentSteps.outcome, 'attempting'),
          eq(paymentSteps.answer, bill),
        ),
      )
      .limit(1),
  )
  return rows.length > 0
}

/** How often the POS was asked to close the payment table's emptied bill, how many were tries, and how often it was busy. */
async function closeCalls(
  env: PaymentEnvironment,
  target: PaymentJob,
): Promise<{ readonly made: number; readonly tries: number; readonly busy: number }> {
  const rows = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ outcome: paymentSteps.outcome, answer: paymentSteps.answer })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, target.paymentId),
          eq(paymentSteps.step, CLOSE_PAYMENT_BILL_STEP),
        ),
      ),
  )
  const made = rows.filter((row) => row.outcome === 'attempting').length
  const answers = rows.filter((row) => row.outcome !== 'attempting').map((row) => row.answer ?? '')
  const none = answers.filter((answer) => NO_TRY_ANSWERS.includes(answer)).length
  const busy = answers.filter((answer) => answer === BUSY_ANSWER).length
  return { made, tries: made - none, busy }
}

/**
 * Has the guests' tables read soon after a payment ends (#1465): a bill it emptied is then cleared,
 * and the visit ended, without waiting for the next minute's reading. A table read moments ago is read
 * once its gap is over. Only a hint: where it is lost, the minute's reading does the same.
 */
async function readTablesSoon(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  // Without the key no reading job runs.
  if (deps.billIdKey === null || deps.billIdKey === undefined) return
  try {
    const rows = await withTenant(env.pool, target.tenantId, (tx) =>
      tx
        .selectDistinct({ tableId: paymentLines.tableId, readAt: billReadings.readAt })
        .from(paymentLines)
        .leftJoin(
          billReadings,
          and(
            eq(billReadings.venueId, paymentLines.venueId),
            eq(billReadings.tableId, paymentLines.tableId),
          ),
        )
        .where(eq(paymentLines.paymentId, payment.id)),
    )
    for (const { tableId, readAt } of rows) {
      const since = readAt === null ? TABLE_READ_MIN_GAP_MS : env.now().getTime() - readAt.getTime()
      const wait = Math.min(TABLE_READ_MIN_GAP_MS, Math.max(0, TABLE_READ_MIN_GAP_MS - since))
      const job = prepareJob(JOB_NAMES.tableRead, {
        tenantId: target.tenantId,
        venueId: target.venueId,
        tableId,
      })
      await env.queue.send(JOB_NAMES.tableRead, job.data, {
        singletonKey: job.singletonKey,
        startAfter: Math.ceil(wait / 1000) + 1,
      })
    }
  } catch (error) {
    env.log.warn({ paymentId: payment.id, err: error }, 'a table read could not be queued')
  }
}

/** True for a payment that ended not charged, its lines not proven back: they stay locked (#1290). */
const awaitsLines = (payment: Pick<StoredPayment, 'state' | 'linesBackAt'>) =>
  payment.state === 'not_charged' && payment.linesBackAt === null

/**
 * The same payment after another one's queue step freed its payment table: its lines are looked for
 * while the guests still sit there, on the payment table they were left on and on their own tables.
 */
const lookBackStep: RouteStep = async (env, target, payment, deps) => {
  const leftOn = await linesLeftOn(env, target)
  const [sitting] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ endedAt: sittings.endedAt })
      .from(sittings)
      .where(eq(sittings.id, payment.sittingId)),
  )
  if (leftOn === null || sitting?.endedAt !== null) return 'wait'
  const pos = await posOf(env, target, payment, deps)
  if (pos === null || pos.paused) return 'wait'
  const found = await placeOf(env, target, leftOn)
  const paymentTable =
    found === null || found.integration.id !== pos.integrationId
      ? null
      : posRef(found.place.placeId)
  await lookForLines(env, target, payment, pos, paymentTable, false)
  return 'wait'
}

/** The payment table the payment's lines were kept from (`linesLeft`), or null where none were. */
async function linesLeftOn(env: PaymentEnvironment, target: PaymentJob): Promise<string | null> {
  const [left] = await withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select({ tableId: paymentSteps.answer })
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, target.paymentId), eq(paymentSteps.step, 'linesLeft')))
      .limit(1),
  )
  return left?.tableId ?? null
}

/** `readPos`, or null where the reading concluded nothing. */
async function readOrNull(pos: PaymentPos, table: PosRef): Promise<TableBills | null> {
  try {
    return await readPos(pos, table)
  } catch (error) {
    if (error instanceof PaymentStepRetry) return null
    throw error
  }
}

/**
 * Reads the payment table, then every table the payment's lines came from, and sends what was read
 * to `payment.lines_back`, which decides (#1290). The payment table comes first: a line moved
 * between the two readings is then seen on both or on the guests' table, never on neither. A
 * table that was not read in full makes the whole reading incomplete. Answers what the payment
 * table held, or null where it was not read.
 */
async function lookForLines(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  paymentTable: PosRef | null,
  /** The payment still owns the table: what it left there is kept, once. */
  owned: boolean,
): Promise<TableBills | null> {
  const there = paymentTable === null ? null : await readOrNull(pos, paymentTable)
  if (there !== null && owned) await keepLinesLeft(env, target, payment, pos, there)
  const onGuestTables: PaymentStepLines[number][] = []
  let complete = there !== null
  if (complete) {
    for (const source of await sourcesOf(env, target, payment, pos)) {
      const bills = source.pos === null ? null : await readOrNull(source.pos, source.pos.table)
      if (bills === null) {
        complete = false
        break
      }
      onGuestTables.push(...linesOf(bills))
    }
  }
  // Refused where a card was charged: its lines stay locked, and nothing else is held up.
  await apply(env, target, {
    type: 'payment.lines_back',
    paymentId: payment.id,
    complete,
    onPaymentTable: there === null ? [] : linesOf(there),
    onGuestTables,
  })
  return there
}

/**
 * Keeps what the payment left on its payment table, as the POS has it there (`linesLeft`): the only
 * references that can prove those lines back. Only once, and only where the reading shows the
 * payment's own bill with every one of its lines, or where that bill is gone and a move back
 * recorded every one of them (`movedLines`); else nothing is kept, and the lines stay locked.
 */
async function keepLinesLeft(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  there: TableBills,
): Promise<void> {
  if ((await linesLeftOn(env, target)) !== null) return
  let lines: PaymentStepLines | null
  if (payment.kind === 'pay_first') {
    const bills = await sentOrderLeft(env, target, payment, pos, there)
    lines = bills === null ? null : linesOf({ ...there, bills })
  } else {
    const own = await ownLines(env, target)
    const bills = billsLeft(there, own)
    lines =
      bills === null ? await movedLines(env, target, there, own) : linesOf({ ...there, bills })
  }
  if (lines === null) return
  await apply(env, target, {
    type: 'payment.step',
    paymentId: payment.id,
    step: 'linesLeft',
    outcome: 'done',
    answer: null,
    idempotencyKey: `${payment.id}:linesLeft`,
    lines,
  })
}

/**
 * The payment's lines as they were read before a move back, for a bill that has left the payment
 * table since (#1429). Null while a bill there may be the payment's own, and where the recorded lines
 * are not the whole payment: a part of it seen back must never free the rest.
 */
async function movedLines(
  env: PaymentEnvironment,
  target: PaymentJob,
  there: TableBills,
  own: Awaited<ReturnType<typeof ownLines>>,
): Promise<PaymentStepLines | null> {
  if (there.bills.some((bill) => ownBill(bill, own))) return null
  const recorded = await recordedLines(env, target)
  if (recorded === null) return null
  // A move tried again recorded its lines again.
  const lines = [...new Map(recorded.map((line) => [line.pos, line])).values()]
  return isWhole(lines, own) ? lines : null
}

/**
 * The bills on the payment table that are the payment's own, or null where they are not all of it.
 * Compared by quantity and amount alone, line for line: the POS may give a moved line a new
 * reference. A bill with any other line on it is not the payment's own.
 */
function billsLeft(there: TableBills, own: readonly LineSize[]): TableBills['bills'] | null {
  const bills = there.bills.filter((bill) => bill.lines.length > 0 && allAmong(bill.lines, own))
  // Every line of the payment is there, and there is no second bill that could be its own.
  return isWhole(
    bills.flatMap((bill) => bill.lines),
    own,
  )
    ? bills
    : null
}

/** What a line is compared by where its POS reference may have changed. */
interface LineSize {
  readonly quantity: string
  readonly amountMinor: number
}

/** True when each line is, by quantity and amount, a line of its own among `own`. */
function allAmong(lines: readonly LineSize[], own: readonly LineSize[]): boolean {
  const rest = [...own]
  return lines.every((line) => {
    const at = rest.findIndex(
      (mine) =>
        quantityKey(mine.quantity) === quantityKey(line.quantity) &&
        mine.amountMinor === line.amountMinor,
    )
    if (at >= 0) rest.splice(at, 1)
    return at >= 0
  })
}

/** True when the lines are the payment's, every one of them and no other. */
const isWhole = (lines: readonly LineSize[], own: readonly LineSize[]): boolean =>
  own.length > 0 && lines.length === own.length && allAmong(lines, own)

/** `billsLeft` for an order paid first: the one bill its entry opened, with the whole sent order. */
async function sentOrderLeft(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  pos: PaymentPos,
  there: TableBills,
): Promise<TableBills['bills'] | null> {
  const entered = await enterLinesOf(env, target, payment, pos)
  const sentOrder = entered === null ? null : await sentOrderOf(env, target, entered.items)
  if (sentOrder === null) return null
  const bills: TableBills['bills'][number][] = []
  for (const bill of there.bills) {
    const matched = matchSentOrder(
      sentOrder,
      bill.lines.map((line) => ({
        item: line.item?.pos ?? null,
        quantity: line.quantity,
        amountMinor: line.amountMinor,
      })),
    )
    const whole =
      matched !== null &&
      matched.length === sentOrder.length &&
      matched.every(
        (line) =>
          quantityKey(line.quantity) === quantityKey(sentOrder[line.index]?.quantity ?? '0'),
      )
    if (whole && (await enteredBill(env, target, payment, bill.ref))) bills.push(bill)
  }
  return bills.length === 1 ? bills : null
}

// ---------------------------------------------------------------------------------------------
// A group payment (#543; D160 §3): each guest's card is a hold of its own (`payment_holds`), one
// provider payment each, carrying the hold's id. Every provider call is a `payment.step` with the
// hold's id, and its idempotency key is the hold's (`${holdId}:hold`, `:capture`, `:release`), so
// a retry after an unknown outcome makes the provider do it once, and a lost answer is read back
// by the hold's id (`findByPaymentId` with the hold, D125 3.9). Each hold is captured on its own
// after the last check (D202), then the close is the route's, once, with one card payment per card.

type HoldRow = typeof paymentHolds.$inferSelect

/** The holds of the group payment, oldest first. */
async function holdsOf(env: PaymentEnvironment, target: PaymentJob): Promise<HoldRow[]> {
  return withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select()
      .from(paymentHolds)
      .where(eq(paymentHolds.paymentId, target.paymentId))
      .orderBy(asc(paymentHolds.createdAt), asc(paymentHolds.id)),
  )
}

/** True for a hold in a final state. */
const isFinalHold = (state: string) =>
  (PAYMENT_HOLD_FINAL_STATES as readonly string[]).includes(state)

/** Records one provider step of a hold (D127 3.9), as `recordStep` does a payment's. */
function recordHoldStep(
  env: PaymentEnvironment,
  target: PaymentJob,
  holdId: string,
  step: 'createHold' | 'findByPaymentId' | 'release' | 'capture',
  idempotencyKey: string,
  /** The account the hold is asked at, recorded with its `attempting` row only (D213). */
  providerAccountRef: string | null = null,
) {
  return async (
    outcome: 'attempting' | 'done' | 'refused' | 'unknown',
    answer: string | null = null,
    /** The provider's own id of the call, where it answered it (`callIdOf`, #1290). */
    requestId: string | null = null,
  ): Promise<StepRecorded | 'not_requested'> => {
    const recorded = await apply(env, target, {
      type: 'payment.step',
      paymentId: target.paymentId,
      holdId,
      step,
      outcome,
      answer,
      idempotencyKey,
      lines: null,
      providerAccountRef: outcome === 'attempting' ? providerAccountRef : null,
      requestId: outcome === 'attempting' ? null : requestId,
    })
    // A hold let go before its call: the call is never made (core's `payment.step`).
    if (recorded.code === 'hold_not_requested') return 'not_requested'
    const refusedCapture = captureRefused(recorded.code)
    if (refusedCapture !== null) return refusedCapture
    if (recorded.code !== null) throw new PaymentStepRetry(`the ${step} step was not recorded`)
    await env.onStep?.({ step, outcome })
    return 'recorded'
  }
}

/** The hold's provider steps of one kind, latest first. */
async function holdSteps(
  env: PaymentEnvironment,
  target: PaymentJob,
  holdId: string,
  step: 'createHold' | 'findByPaymentId' | 'release' | 'capture',
): Promise<StepRow[]> {
  return withTenant(env.pool, target.tenantId, (tx) =>
    tx
      .select(STEP_ROW)
      .from(paymentSteps)
      .where(and(eq(paymentSteps.holdId, holdId), eq(paymentSteps.step, step)))
      .orderBy(desc(paymentSteps.seq)),
  )
}

/**
 * A hold's capture or release key (`providerKey`'s rule, per hold): a new one after a read showed
 * an earlier call left the hold as it was (`not_landed`), and for a capture also after a refusal,
 * since the provider answers a key it refused with the same refusal (D127 3.14).
 */
async function holdKey(
  env: PaymentEnvironment,
  target: PaymentJob,
  holdId: string,
  step: 'capture' | 'release',
): Promise<string> {
  const steps = await holdSteps(env, target, holdId, step)
  const missed = steps.filter(
    (row) => row.answer === 'not_landed' || (step === 'capture' && row.outcome === 'refused'),
  ).length
  const base = `${holdId}:${step}`
  return missed === 0 ? base : `${base}:${missed + 1}`
}

/**
 * The account a new hold of the group payment is asked at, or null where the venue has none. Every
 * card of one payment stands at one account, its first hold's (D213): once the venue uses another,
 * no more holds are asked for (`usable` false).
 */
async function shareAccountOf(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
): Promise<{ readonly accountRef: string; readonly usable: boolean } | null> {
  const account = await accountOf(env, target)
  if (account === null || account.accountRef === null) return null
  const usable =
    account.providerKind === payment.providerKind &&
    account.state === 'connected' &&
    account.payingPausedAt === null &&
    (payment.providerAccountRef === null || payment.providerAccountRef === account.accountRef)
  return { accountRef: account.accountRef, usable }
}

/** Settles a hold `released` with a reason (`share.hold_settle`). */
function settleHold(
  env: PaymentEnvironment,
  target: PaymentJob,
  hold: HoldRow,
  reason: string,
  /** The provider's refusal to make it, kept in the Log. */
  code: string | null = null,
) {
  return apply(env, target, {
    type: 'share.hold_settle',
    paymentId: target.paymentId,
    holdId: hold.id,
    reason,
    ...(code === null ? {} : { code }),
  })
}

/**
 * A `requested` hold: asks the provider for it once (`createHold`, D127 3.15), then
 * `share.hold_created`. An earlier call with no state is let go (`share.hold_unknown`), before
 * anything else is looked at: the release finds what it made by the hold's id. Only a hold no call
 * touched is settled at once where the account can't take it.
 */
async function createShareHold(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  hold: HoldRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const [earlier] = await holdSteps(env, target, hold.id, 'createHold')
  if (earlier !== undefined) {
    if (earlier.outcome === 'refused') {
      await settleHold(env, target, hold, holdRefusalReason(earlier.answer), earlier.answer)
      return
    }
    await apply(env, target, {
      type: 'share.hold_unknown',
      paymentId: target.paymentId,
      holdId: hold.id,
    })
    return
  }
  // The payment is read again: another guest's hold may have settled which account it stands at.
  const account = await shareAccountOf(env, target, (await paymentOf(env, target)) ?? payment)
  // Nor is a card asked for once the payment is never to be charged (#1290).
  if (account === null || !account.usable || (await captureIsStopped(env, target))) {
    await settleHold(env, target, hold, account === null ? 'paying_not_offered' : 'paying_paused')
    return
  }
  const provider = providerFor(env, target, deps, payment.providerKind)
  const idempotencyKey = `${hold.id}:hold`
  const step = recordHoldStep(
    env,
    target,
    hold.id,
    'createHold',
    idempotencyKey,
    account.accountRef,
  )
  if ((await step('attempting')) === 'not_requested') return
  let outcome: Awaited<ReturnType<PaymentProvider['createHold']>>
  try {
    outcome = await provider.createHold({
      paymentId: PaymentIdSchema.parse(payment.id),
      holdId: PaymentHoldIdSchema.parse(hold.id),
      accountRef: providerRef(account.accountRef),
      amountMinor: hold.amountMinor,
      currency: currencyOf(payment),
      idempotencyKey,
      description: await descriptionOf(env, target, payment),
    })
  } catch (error) {
    env.log.warn({ paymentId: payment.id, holdId: hold.id, err: error }, 'a hold was not made')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'unknown') {
    await step('unknown', outcome.reason === 'threw' ? 'threw' : 'unknown', callIdOf(outcome))
    await apply(env, target, {
      type: 'share.hold_unknown',
      paymentId: target.paymentId,
      holdId: hold.id,
    })
    return
  }
  if (outcome.kind === 'refused') {
    env.log.warn(
      { paymentId: payment.id, holdId: hold.id, ...refusalFields(outcome.refusal) },
      'the provider refused to make a hold',
    )
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    const code = outcome.refusal.code
    await settleHold(env, target, hold, holdRefusalReason(code), code)
    return
  }
  await step('done', null, callIdOf(outcome))
  await apply(env, target, {
    type: 'share.hold_created',
    paymentId: target.paymentId,
    holdId: hold.id,
    providerPaymentRef: outcome.result.paymentRef.provider,
    formValues: { ...outcome.result.form },
  })
}

/**
 * A hold to let go: releases its provider payment (found by the hold's id where its reference was
 * never recorded), then `share.hold_settle`. As `cancel`: only the provider's own `released` ends it,
 * a release refused of a standing hold is read back and never sent again, one refused while the
 * card form was open (#1215) or for Restro's access (#1290) is asked again under a new key, and one
 * whose answer was lost is read back before it is sent again (D125 3.9). A hold that any of these
 * reads shows captured was charged all the same: that is recorded, and core gives it back in full
 * (`share.hold_captured`, #1290).
 */
async function releaseShareHold(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  hold: HoldRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const reason = hold.reason ?? payment.reason ?? 'cancelled'
  const touched = (await holdSteps(env, target, hold.id, 'createHold')).length > 0
  if (!touched && hold.providerPaymentRef === null) {
    await settleHold(env, target, hold, reason)
    return
  }
  const asked = await askAbout(env, target, payment, deps, hold)
  if (asked.kind !== 'ask')
    throw new PaymentStepRetry("the venue's account is gone while a hold may stand")
  const { provider, accountRef } = asked
  // As `cancel`: "no such payment" ends the hold only from the account it was asked at, and never
  // after a capture that got no answer (D213).
  const notFoundEnds = async () =>
    asked.notFoundIsProof && !captureUnanswered(await holdSteps(env, target, hold.id, 'capture'))
  const charged = (capturedMinor: number, ref: string) =>
    route(env, target, {
      type: 'share.hold_captured',
      holdId: hold.id,
      outcome: 'captured',
      capturedMinor,
      code: null,
      providerPaymentRef: ref,
    })
  let paymentRef = hold.providerPaymentRef
  if (paymentRef === null) {
    const find = recordHoldStep(env, target, hold.id, 'findByPaymentId', `${hold.id}:find`)
    await find('attempting')
    const found = await provider.findByPaymentId(
      accountRef,
      PaymentIdSchema.parse(payment.id),
      PaymentHoldIdSchema.parse(hold.id),
    )
    if (!found.complete) {
      await find('unknown', 'incomplete', callIdOf(found))
      throw new PaymentStepRetry('the provider could not say whether a hold was made')
    }
    await find('done', found.value === null ? 'none' : 'found', callIdOf(found))
    if (found.value === null && !(await notFoundEnds())) {
      throw new PaymentStepRetry('the hold was not found, which does not prove there is none')
    }
    if (found.value === null || found.value.status === 'released') {
      await settleHold(env, target, hold, reason)
      return
    }
    paymentRef = found.value.ref.provider
    if (found.value.status === 'captured') {
      await charged(found.value.capturedMinor, paymentRef)
      return
    }
  }
  const [lastRelease] = await holdSteps(env, target, hold.id, 'release')
  if (lastRelease?.outcome === 'refused' && lastRelease.answer !== 'not_found') {
    const read = await provider.readPayment(accountRef, providerRef(paymentRef))
    if (!read.complete) {
      if (isAccountRefusal(lastRelease.answer)) {
        await tellAccessWait(env, target, 'release', hold.id, null)
      }
      throw new PaymentStepRetry('the refused hold could not be read back')
    }
    if (read.value.status === 'released') {
      await settleHold(env, target, hold, reason)
      return
    }
    if (read.value.status === 'captured') {
      await charged(read.value.capturedMinor, paymentRef)
      return
    }
    // Still held, for the hold's own reason: nothing Restro may do; read back until the provider
    // drops it.
    if (!asksReleaseAgain(lastRelease.answer, read.value)) return
    if (lastRelease.answer !== 'not_landed') {
      const refusedKey = await holdKey(env, target, hold.id, 'release')
      await recordHoldStep(env, target, hold.id, 'release', refusedKey)('refused', 'not_landed')
    }
  }
  const idempotencyKey = await holdKey(env, target, hold.id, 'release')
  const step = recordHoldStep(env, target, hold.id, 'release', idempotencyKey)
  await step('attempting')
  let outcome: Awaited<ReturnType<PaymentProvider['release']>>
  try {
    outcome = await provider.release({
      accountRef,
      paymentRef: providerRef(paymentRef),
      idempotencyKey,
    })
  } catch (error) {
    env.log.warn({ paymentId: payment.id, holdId: hold.id, err: error }, 'a hold was not released')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'unknown') {
    const read = await provider.readPayment(accountRef, providerRef(paymentRef))
    const answer = releaseAnswer(read)
    await step('unknown', answer, callIdOf(outcome))
    if (answer === 'landed') {
      await settleHold(env, target, hold, reason)
      return
    }
    if (read.complete && read.value.status === 'captured') {
      await charged(read.value.capturedMinor, paymentRef)
      return
    }
    throw new PaymentStepRetry("a hold's release has an unknown outcome")
  }
  if (outcome.kind === 'refused') {
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    const read =
      outcome.refusal.code === 'not_found'
        ? null
        : await provider.readPayment(accountRef, providerRef(paymentRef))
    if (read === null && !(await notFoundEnds())) {
      throw new PaymentStepRetry('the hold was not found, which does not prove there is none')
    }
    if (read === null || (read.complete && read.value.status === 'released')) {
      await settleHold(env, target, hold, reason)
      return
    }
    if (read.complete && read.value.status === 'captured') {
      await charged(read.value.capturedMinor, paymentRef)
      return
    }
    // The form is open with nothing held: the next run asks again under a new key (#1215).
    if (read.complete && formOpen(read.value)) await step('refused', 'not_landed')
    env.log.error(
      { paymentId: payment.id, holdId: hold.id, ...refusalFields(outcome.refusal) },
      'the provider refused to release a hold Restro let go',
    )
    if (isAccountRefusal(outcome.refusal.code)) {
      await tellAccessWait(env, target, 'release', hold.id, outcome.refusal)
    }
    return
  }
  await step('done', null, callIdOf(outcome))
  await settleHold(env, target, hold, reason)
}

/**
 * `step` for each of the share's cards in turn. One whose step is to be tried again keeps none of the
 * others waiting (#1290): they go on, and the retry it asked for follows.
 */
async function eachHold(
  holds: readonly HoldRow[],
  step: (hold: HoldRow) => Promise<unknown>,
): Promise<{ readonly retry: PaymentStepRetry | null }> {
  let retry: PaymentStepRetry | null = null
  for (const hold of holds) {
    try {
      await step(hold)
    } catch (error) {
      if (!(error instanceof PaymentStepRetry)) throw error
      retry ??= error
    }
  }
  return { retry }
}

/** The provider's reading of a hold at the card form, recorded (`share.hold_check`). */
async function checkShareHold(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  hold: HoldRow,
  deps: PaymentJobDeps,
) {
  if (hold.providerPaymentRef === null) return null
  const asked = await askAbout(env, target, payment, deps, hold)
  if (asked.kind !== 'ask') return null
  const reading = await asked.provider.readPayment(
    asked.accountRef,
    providerRef(hold.providerPaymentRef),
  )
  if (!reading.complete) throw new PaymentStepRetry("a hold's payment could not be read")
  const read = reading.value
  return apply(env, target, {
    type: 'share.hold_check',
    paymentId: target.paymentId,
    holdId: hold.id,
    reading: {
      ref: read.ref.provider,
      status: read.status,
      needsGuestAction: read.needsGuestAction,
      currency: read.currency,
      amountMinor: read.amountMinor,
      heldMinor: read.heldMinor,
      captureBefore: read.captureBefore,
      threeDs: read.threeDs,
      authorisationCode: read.authorisationCode,
    },
  })
}

/**
 * Queues the share's next check at its nearest deadline: the end of gathering, or a guest's
 * confirm deadline at the card form.
 */
async function queueShareDeadline(env: PaymentEnvironment, target: PaymentJob): Promise<void> {
  const payment = await paymentOf(env, target)
  if (payment === null || (payment.state !== 'awaiting_guest' && !shareShort(payment))) return
  const holds = await holdsOf(env, target)
  const times = [
    payment.gatheringEndsAt?.getTime() ?? null,
    ...holds
      .filter((hold) => hold.state === 'awaiting_guest')
      .map((hold) => hold.confirmBy?.getTime() ?? null),
  ].filter((time): time is number => time !== null)
  if (times.length === 0) return
  await queueDeadlineCheck(env, target, Math.min(...times) - env.now().getTime())
}

/** One pass over a gathering share's cards: each asked for, let go or at the card form. */
async function gatherHolds(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const asked = await eachHold(await holdsOf(env, target), async (hold) => {
    if (hold.state === 'requested') await createShareHold(env, target, payment, hold, deps)
    else if (hold.state === 'releasing') await releaseShareHold(env, target, payment, hold, deps)
  })
  const read = await eachHold(await holdsOf(env, target), async (hold) => {
    if (hold.state === 'awaiting_guest') await checkShareHold(env, target, payment, hold, deps)
  })
  await queueShareDeadline(env, target)
  const retry = asked.retry ?? read.retry
  if (retry !== null) throw retry
}

/**
 * `awaiting_guest` of a group payment, its holds gathering: past the 10 minutes, everything is
 * let go (`share.expire`); a shared line voided or changed in a reading ends it too
 * (`share.bill_check`). Otherwise each hold asked for is made at the provider, each hold let go
 * is released, and each at the card form is read.
 */
async function gather(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  if (payment.gatheringEndsAt !== null && env.now() >= payment.gatheringEndsAt) {
    // The database's clock decides; a worker clock a little ahead gathers on.
    const ended = await apply(env, target, { type: 'share.expire', paymentId: target.paymentId })
    if (ended.state !== 'awaiting_guest') return
  }
  const billCheck = await apply(env, target, {
    type: 'share.bill_check',
    paymentId: target.paymentId,
  })
  if (billCheck.state !== 'awaiting_guest') return
  await gatherHolds(env, target, payment, deps)
}

/**
 * A group payment whose lines moved, short of one guest's card (D202, #1068: `share_short`): past
 * its 10 minutes, every captured card is refunded and the lines go back (`share.expire`). Otherwise
 * each part asked for again is made at the provider, each hold let go is released, and each at the
 * card form is read; covered again, the route goes on from the last check. The share's lines are
 * on the payment table, so no reading of the real table is compared (`share.bill_check`): the last
 * check reads the bill again. One that left the guests' own table moves there meanwhile (D221); a
 * move that cannot be made yet never holds the cards up, and is tried again with them.
 */
async function gatherShort(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  if (payment.gatheringEndsAt !== null && env.now() >= payment.gatheringEndsAt) {
    // The database's clock decides; a worker clock a little ahead gathers on.
    await apply(env, target, { type: 'share.expire', paymentId: target.paymentId })
    const after = await paymentOf(env, target)
    if (after === null || !shareShort(after)) return
  }
  const { route: taken } = await wholeRouteOf(env, target, payment)
  if (taken === 'left' && payment.state === 'isolated') {
    try {
      await moveLeft(env, target, payment, deps)
    } catch (error) {
      if (!(error instanceof PaymentStepRetry)) throw error
      await queuePrepare(env, target, WAIT_SECONDS)
    }
    await releaseTurn(env, target, deps)
  }
  await gatherHolds(env, target, payment, deps)
}

/**
 * A group payment's lines go back only once every captured card's whole refund has ended (D202,
 * #1068: `share_ended` rows, the refund job's): sent, or failed on its last try. True where no card
 * was captured.
 */
async function shareRefundsSent(env: PaymentEnvironment, target: PaymentJob): Promise<boolean> {
  return withTenant(env.pool, target.tenantId, async (tx) => {
    const cards = await tx
      .select({
        id: paymentHolds.id,
        state: paymentHolds.state,
        capturedMinor: paymentHolds.capturedMinor,
        refundedMinor: paymentHolds.refundedMinor,
      })
      .from(paymentHolds)
      .where(eq(paymentHolds.paymentId, target.paymentId))
    const tries = await tx
      .select({
        holdId: paymentRefunds.holdId,
        ...refundResultColumns,
      })
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.paymentId, target.paymentId),
          eq(paymentRefunds.origin, 'share_ended'),
        ),
      )
    return shareRefundsEnded(cards, tries)
  })
}

/** How soon a group payment waiting for its cards' refunds looks again (the refund job's tick). */
const REFUND_WAIT_SECONDS = 15

/**
 * A covered share's holds that were let go before the cover (a guest's withdrawal, a confirm
 * deadline passed in the run that covered it): released at the provider whatever the route does
 * next, since no close ever names them. (No hold is still asked for or at the card form once the
 * share is covered: the limits keep the claimed parts within the shared amount.) True while a hold
 * is left neither held nor final.
 */
async function releaseLetGo(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<boolean> {
  let left = false
  for (const hold of await holdsOf(env, target)) {
    if (hold.state !== 'releasing') continue
    try {
      await releaseShareHold(env, target, payment, hold, deps)
    } catch (error) {
      if (!(error instanceof PaymentStepRetry)) throw error
      env.log.warn({ paymentId: payment.id, holdId: hold.id }, error.message)
    }
  }
  for (const hold of await holdsOf(env, target)) {
    if (!isFinalHold(hold.state) && hold.state !== 'held') left = true
  }
  return left
}

/**
 * `cancelling` of a group payment: every hold not final is released (or settled where it never
 * reached the provider); the last one settles the payment `released` (`share.hold_settle`). A
 * share with no hold left to let go settles through `payment.settle`.
 */
async function cancelShare(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<void> {
  const { retry } = await eachHold(await holdsOf(env, target), async (hold) => {
    if (!isFinalHold(hold.state)) await releaseShareHold(env, target, payment, hold, deps)
  })
  if (retry !== null) throw retry
  const after = await paymentOf(env, target)
  if (after?.state === 'cancelling') {
    await apply(env, target, {
      type: 'payment.settle',
      paymentId: target.paymentId,
      from: 'cancelling',
      reason: 'cancelled',
    })
  }
}

/**
 * What the share's cards hold now, read right before the money is taken (the last check): each
 * held hold's part of what it holds, never more than its amount, so one hold can't stand in for
 * another short, and each captured card what it took (D202). Null when a hold can't be read (as the
 * single payment's read). A hold the provider shows gone names itself (`gone`), with what the
 * other cards hold. A hold it shows captured was charged late: that is recorded, and it counts as any
 * captured card does (#1290). A charge above the card's part, which core refuses each time, counts
 * for nothing: the check fails, the lines go back and the other cards are let go. That is recorded, and
 * Restro's team is told where it lasts (`tellChargeRefused`).
 */
async function heldOfShare(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  holds: readonly HoldRow[],
  deps: PaymentJobDeps,
): Promise<number | null | { readonly gone: string; readonly otherMinor: number }> {
  let sum = 0
  let gone: string | null = null
  for (const hold of holds) {
    if (hold.state === 'captured') {
      if (chargedAfterLetGo(hold)) continue
      sum = addMinor(sum, Math.min(hold.capturedMinor ?? 0, hold.amountMinor))
      continue
    }
    if (hold.state !== 'held') continue
    if (hold.providerPaymentRef === null) return 0
    const asked = await askAbout(env, target, payment, deps, hold)
    if (asked.kind !== 'ask') return null
    const read = await asked.provider.readPayment(
      asked.accountRef,
      providerRef(hold.providerPaymentRef),
    )
    if (!read.complete) return null
    if (isOver(read.value)) {
      gone ??= hold.id
      continue
    }
    if (read.value.status === 'captured') {
      const { code } = await apply(env, target, {
        type: 'share.hold_captured',
        paymentId: target.paymentId,
        holdId: hold.id,
        outcome: 'captured',
        capturedMinor: read.value.capturedMinor,
        code: null,
      })
      if (code === 'payment_mismatch') {
        await tellChargeRefused(env, target, hold.id)
        continue
      }
      if (code !== null) throw new PaymentStepRetry(`share.hold_captured was refused: ${code}`)
      sum = addMinor(sum, Math.min(read.value.capturedMinor, hold.amountMinor))
      continue
    }
    const held = read.value.status === 'held' ? Math.min(read.value.heldMinor, hold.amountMinor) : 0
    sum = addMinor(sum, held)
  }
  return gone === null ? sum : { gone, otherMinor: sum }
}

/**
 * A group payment's captures: each held hold is captured on its own, for its amount, with its own
 * key. A refused capture is tried again with a new key, up to `SHARE_CAPTURE_TRIES`. An unknown
 * capture is read back from the provider, as the single one is, and so is a refused one where an
 * earlier attempt may have taken the money (`captureUnanswered`): while no read can tell, that hold
 * stays `held` and is tried again, past `SHARE_CAPTURE_TRIES` too, and the other holds go on.
 * No hold is refused for good (after its tries, or gone at the provider) while another one's capture
 * may have landed and no read can tell: it stays `held` and is tried again too. A read that says the
 * other was captured records that first, so its money is given back if the share ends short (#1290).
 * Nor while this one's own earlier attempt has no answer and its hold still stands: that attempt
 * could land late, once its guest was asked for another card, or the bill closed without the money.
 * The hold is let go at the provider first (`letGoAfterRefusal`), and while that is not confirmed it
 * is tried again. A capture that waits like this, or for access, is sent once a minute at most
 * (`capturedLately`), and Restro's team is told once where it waits for access (`tellAccessWait`).
 * A refusal of Restro's access is not the card's: before the close it is not counted as a try, no new
 * card is asked for, and the whole payment is stopped (`stopAtRefusedAccess`) once no card's capture
 * is unanswered. Until then it is tried again. A hold a read shows gone is answered, nothing was
 * taken from it, and that is recorded (`unknown`, `gone`) so that core can see it. No card is given
 * up, for that or after its tries, while the latest answer to any card's capture is such a refusal
 * (core's `access_refused`): the payment is stopped, or tried again.
 * - `checked` (D202, #1068: after the last check, before the close): a capture refused for good
 *   lets that hold go, the captured cards stay captured, and the payment waits `share_short` for
 *   that guest's new card: no other hold is captured meanwhile. Every card taken, the close follows.
 * - `closed` (or "Receipt printed") under D127's order (in flight when D202 shipped): refused for
 *   good, the hold is `capture_failed` and the owners are alerted with its amount (D127 3.14). While
 *   paying is stopped at a card's account, that card waits (`captureWaits`), unless Restro was removed
 *   from it; an earlier capture of it with no answer is read back meanwhile. The other cards go on,
 *   and one of them that is to be tried again still is.
 *
 * With the bill open, paying stopped at the account of a card still to be captured lets the whole
 * payment go instead (`captureWhileStopped`).
 * Once the payment is never to be charged, no further card is: the attempt of each is refused in
 * core, and the payment is let go (`letGoStopped`).
 * `unansweredOnly`: the guests' own bill is to be read again before a card not yet tried is charged
 * (`betweenCards`), so only the charges with no answer are asked again.
 */
async function captureShare(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  only: { readonly unansweredOnly: boolean } = { unansweredOnly: false },
): Promise<StepDone> {
  const captured = (
    hold: HoldRow,
    outcome: 'captured' | 'refused',
    minor: number | null,
    code: string | null,
  ) =>
    route(env, target, {
      type: 'share.hold_captured',
      holdId: hold.id,
      outcome,
      capturedMinor: minor,
      code,
    })
  // The holds recorded captured while another was given up: the loop's own rows still say `held`.
  const taken = new Set<string>()
  // Reads back every other held hold whose capture may have landed: false while one can't be read.
  // The holds are read afresh: this run may have ended some since the loop read them.
  const othersRead = async (hold: HoldRow) => {
    let read = true
    for (const other of await holdsOf(env, target)) {
      if (other.id === hold.id || other.state !== 'held' || other.providerPaymentRef === null)
        continue
      if (!captureUnanswered(await holdSteps(env, target, other.id, 'capture'))) continue
      const at = await holdAccount(env, target, payment, deps, other)
      const reading = await at.provider.readPayment(
        at.accountRef,
        providerRef(other.providerPaymentRef),
      )
      if (reading.complete && reading.value.status === 'captured') {
        await captured(other, 'captured', reading.value.capturedMinor, null)
        taken.add(other.id)
      } else if (captureAnswer(reading) === 'unknown') {
        read = false
      }
    }
    return read
  }
  // Refused for good: 'next' where the payment now waits for that guest's new card (D202). Meanwhile
  // no hold is read as captured, so while another one can't be read this one is tried again. Core
  // gives no card up while the provider refuses Restro's access (#1290): the payment is stopped
  // instead, or tried again where another card's capture has no answer yet. A hold that still stands
  // with a capture unanswered is let go first (`standing`, #1290). Null: to the next card.
  const refusedForGood = async (
    hold: HoldRow,
    code: string | null,
    standing: (Parameters<typeof letGoAfterRefusal>[2] & { paymentRef: ProviderRef }) | null = null,
  ): Promise<StepDone | null> => {
    if (!(await othersRead(hold))) {
      again = true
      return null
    }
    if (standing !== null) {
      const ended = await letGoAfterRefusal(env, target, standing, standing.paymentRef, hold.id)
      if (ended === null) again = true
      else if (ended !== 'released') await captured(hold, 'captured', ended.capturedMinor, null)
      if (ended !== 'released') return null
    }
    const given = await apply(env, target, {
      type: 'share.hold_captured',
      paymentId: target.paymentId,
      holdId: hold.id,
      outcome: 'refused',
      capturedMinor: null,
      code,
    })
    if (given.code === 'access_refused') {
      if (await recordAccessRefused(env, target)) return letGoStopped(env, target, payment, deps)
      again = true
      return null
    }
    if (given.code !== null) {
      throw new PaymentStepRetry(`share.hold_captured was refused: ${given.code}`)
    }
    return given.details.reason === SHARE_SHORT ? 'next' : null
  }
  // A hold let go before the cover is released first: the share never reads as done while a
  // guest's card is still held for nothing (core's `finishCaptures` waits for it too).
  let again = await releaseLetGo(env, target, payment, deps)
  let waits = false
  // The bill is closed and paying is stopped: the card waits, unless a read shows its money taken.
  const waitClosed = async (hold: HoldRow) => {
    if (
      hold.providerPaymentRef !== null &&
      captureUnanswered(await holdSteps(env, target, hold.id, 'capture'))
    ) {
      const { provider, accountRef } = await holdAccount(env, target, payment, deps, hold)
      const reading = await provider.readPayment(accountRef, providerRef(hold.providerPaymentRef))
      if (reading.complete && reading.value.status === 'captured') {
        await captured(hold, 'captured', reading.value.capturedMinor, null)
        return
      }
    }
    await tellAccessWait(env, target, 'capture', hold.id, null)
    waits = true
  }
  const cards = await holdsOf(env, target)
  // Every card was charged before this step (#1290): nothing is left to capture, and core ends it.
  const paid = cards.find((hold) => hold.state === 'captured' && !chargedAfterLetGo(hold))
  if (paid !== undefined && !cards.some((hold) => hold.state === 'held')) {
    await captured(paid, 'captured', paid.capturedMinor, null)
  }
  for (const hold of cards) {
    if (hold.state !== 'held' || taken.has(hold.id)) continue
    if (only.unansweredOnly && !captureUnanswered(await holdSteps(env, target, hold.id, 'capture')))
      continue
    if (hold.providerPaymentRef === null)
      throw new PaymentStepRetry('a held hold has no provider payment')
    const kept = hold.providerAccountRef ?? payment.providerAccountRef
    const at = { providerKind: payment.providerKind, providerAccountRef: kept }
    if (await captureWaits(waitKit(env, target), at)) {
      if (!closedBefore(payment)) return captureWhileStopped(env, target, payment, deps)
      await waitClosed(hold)
      continue
    }
    // Let go at the provider by a run that ended before core knew: nothing is left to capture.
    const [release] = await holdSteps(env, target, hold.id, 'release')
    if (release?.outcome === 'done' || release?.answer === 'landed') {
      const refusal = (await holdSteps(env, target, hold.id, 'capture')).find(
        (row) => row.outcome === 'refused',
      )
      const over = await refusedForGood(hold, refusal?.answer ?? null)
      if (over !== null) return over
      continue
    }
    if (
      capturedLately(await holdSteps(env, target, hold.id, 'capture'), release ?? null) &&
      !(await captureIsStopped(env, target))
    ) {
      again = true
      continue
    }
    const { provider, accountRef } = await holdAccount(env, target, payment, deps, hold)
    const paymentRef = providerRef(hold.providerPaymentRef)
    const idempotencyKey = await holdKey(env, target, hold.id, 'capture')
    const step = recordHoldStep(env, target, hold.id, 'capture', idempotencyKey)
    const attempt = await step('attempting')
    if (attempt === 'stopped') return letGoStopped(env, target, payment, deps)
    if (attempt === 'paying_stopped') {
      if (!closedBefore(payment)) return captureWhileStopped(env, target, payment, deps)
      await waitClosed(hold)
      continue
    }
    let outcome: Awaited<ReturnType<PaymentProvider['capture']>>
    try {
      outcome = await provider.capture({
        accountRef,
        paymentRef,
        amountMinor: hold.amountMinor,
        idempotencyKey,
      })
    } catch (error) {
      env.log.warn({ paymentId: payment.id, holdId: hold.id, err: error }, 'a capture threw')
      outcome = { kind: 'unknown', reason: 'threw' }
    }
    if (outcome.kind === 'done') {
      await step('done', null, callIdOf(outcome))
      await captured(hold, 'captured', outcome.result.capturedMinor, null)
      continue
    }
    if (outcome.kind === 'refused' && outcome.refusal.code !== 'already_captured') {
      env.log.warn(
        { paymentId: payment.id, holdId: hold.id, ...refusalFields(outcome.refusal) },
        'the provider refused a hold’s capture',
      )
      await step('refused', outcome.refusal.code, callIdOf(outcome))
      const steps = await holdSteps(env, target, hold.id, 'capture')
      const access = isAccountRefusal(outcome.refusal.code)
      let gone = false
      let standing = false
      if (captureUnanswered(steps)) {
        const reading = await provider.readPayment(accountRef, paymentRef)
        if (reading.complete && reading.value.status === 'captured') {
          await captured(hold, 'captured', reading.value.capturedMinor, null)
          continue
        }
        const answer = captureAnswer(reading)
        if (answer === 'unknown') {
          if (access) await tellAccessWait(env, target, 'capture', hold.id, outcome.refusal)
          again = true
          continue
        }
        gone = answer === 'gone'
        if (gone && !closedBefore(payment)) await recordGone(env, target, step, reading, hold.id)
        standing = !gone
        // The bill closed already, as for one card: a card still held waits for access too, unless
        // Restro was removed from its account, where nothing can be taken or let go any more.
        if (standing && access && closedBefore(payment)) {
          standing = !(await accountGone(env, target, at))
          if (standing) {
            await tellAccessWait(env, target, 'capture', hold.id, outcome.refusal)
            again = true
            continue
          }
        }
      }
      const ofTheCard = (code: string | null) => closedBefore(payment) || !isAccountRefusal(code)
      if (!ofTheCard(outcome.refusal.code)) {
        const settled = await othersRead(hold)
        if (settled && (await stopAtRefusedAccess(env, target, payment, outcome.refusal.code))) {
          return letGoStopped(env, target, payment, deps)
        }
        await tellAccessWait(env, target, 'capture', hold.id, outcome.refusal)
        again = true
        continue
      }
      const refusals = steps.filter(
        (row) => row.outcome === 'refused' && (gone || ofTheCard(row.answer)),
      ).length
      if (refusals >= SHARE_CAPTURE_TRIES) {
        const letGo = standing ? { provider, accountRef, paymentRef } : null
        const over = await refusedForGood(hold, outcome.refusal.code, letGo)
        if (over !== null) return over
      } else {
        again = true
      }
      continue
    }
    const reading = await provider.readPayment(accountRef, paymentRef)
    const answer = captureAnswer(reading)
    await step(
      outcome.kind === 'refused' ? 'refused' : 'unknown',
      outcome.kind === 'refused' ? outcome.refusal.code : answer,
      callIdOf(outcome),
    )
    if (reading.complete && reading.value.status === 'captured') {
      await captured(hold, 'captured', reading.value.capturedMinor, null)
      continue
    }
    if (answer === 'gone' && reading.complete) {
      const code = ranOut(reading.value, env.now()) ? 'hold_expired' : 'not_held'
      // "Captured already" of a hold that is gone: core has to see that nothing was taken.
      if (outcome.kind === 'refused' && !closedBefore(payment)) await step('unknown', 'gone')
      const over = await refusedForGood(hold, code)
      if (over !== null) return over
      continue
    }
    again = true
  }
  // Before the wait: a card that waits never hides another one's retry.
  if (again) throw new PaymentStepRetry("a hold's capture is to be tried again")
  if (waits) return 'wait'
  return 'next'
}

/**
 * The check job for a group payment: while gathering, past its end, everything is let go; each
 * hold at the card form is read. While the covered share waits for a payment table, a hold gone at
 * the provider lets the share go (`share.hold_gone`). One card that can't be read keeps none of the
 * others waiting (#1290): the retry it asks for follows them.
 */
async function checkShare(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
): Promise<PaymentRunOutcome> {
  let retry: PaymentStepRetry | null = null
  // Gathering, or short of one guest's card after its lines moved (D202, #1068).
  if (payment.state === 'awaiting_guest' || shareShort(payment)) {
    if (payment.gatheringEndsAt !== null && env.now() >= payment.gatheringEndsAt) {
      await apply(env, target, { type: 'share.expire', paymentId: target.paymentId })
    } else {
      const checked = await eachHold(await holdsOf(env, target), async (hold) => {
        if (hold.state === 'awaiting_guest') await checkShareHold(env, target, payment, hold, deps)
      })
      retry = checked.retry
    }
  } else if (
    (payment.state === 'held' || payment.state === 'queued') &&
    payment.paymentTableId === null
  ) {
    let letGo = false
    const checked = await eachHold(await holdsOf(env, target), async (hold) => {
      if (letGo || hold.state !== 'held' || hold.providerPaymentRef === null) return
      const asked = await askAbout(env, target, payment, deps, hold)
      if (asked.kind !== 'ask') return
      const read = await asked.provider.readPayment(
        asked.accountRef,
        providerRef(hold.providerPaymentRef),
      )
      if (!read.complete) throw new PaymentStepRetry("a hold's payment could not be read")
      if (isOver(read.value)) {
        await apply(env, target, {
          type: 'share.hold_gone',
          paymentId: target.paymentId,
          holdId: hold.id,
        })
        letGo = true
      }
    })
    // Let go, the share waits for no card's reading.
    retry = letGo ? null : checked.retry
  }
  const after = await paymentOf(env, target)
  if (after === null) return { kind: 'missing' }
  // Held (covered), let go, or holds to make or release: the prepare step takes it on.
  await queuePrepare(env, target)
  if (after.state === 'awaiting_guest' || shareShort(after)) await queueShareDeadline(env, target)
  if (retry !== null) throw retry
  return { kind: 'at', state: after.state }
}

/** A step of the old shape (price, hold, cancel), run as a route step. */
const stepOf =
  (
    step: (
      env: PaymentEnvironment,
      target: PaymentJob,
      payment: PaymentRow,
      deps: PaymentJobDeps,
    ) => Promise<void>,
  ): RouteStep =>
  async (...args) => {
    await step(...args)
    return 'next'
  }

/** Where a payment stands, as the route reads it. */
type RouteState = Pick<StoredPayment, 'state' | 'reason' | 'paymentTableId' | 'kind'> & {
  /** Set on a group payment (#543); the recovery's rows leave it out (their steps are the same). */
  readonly sharedMinor?: number | null
  /**
   * What was taken: set from the capture on (D202, before the close). Left out, a `closed` payment
   * reads as one closed before its capture.
   */
  readonly capturedMinor?: number | null
  /** It ended not charged with its lines not proven back, and they are still looked for (#1290). */
  readonly linesAwaited?: boolean
}

/** True when the worker has a step to take for the payment (the recovery's question, #112). */
export function hasNextStep(payment: RouteState): boolean {
  return routeStep(payment) !== null
}

/** The step a payment takes next, or null where it waits for the guest, staff or nothing. */
function routeStep(payment: RouteState): RouteStep | null {
  const { state, reason } = payment
  // A prepayment never takes the bill's route: its own is `./prepayments.ts` (#582); nor does a
  // song request's hold, whose route is `./song-holds.ts` (#523).
  if (payment.kind === 'prepayment' || payment.kind === 'song_request') return null
  if (state === 'requested') return stepOf(price)
  if (state === 'priced') return stepOf(hold)
  const shared = payment.sharedMinor !== undefined && payment.sharedMinor !== null
  // A group payment gathers its holds while `awaiting_guest`, and lets each go on its own (#543).
  if (state === 'awaiting_guest' && shared) return stepOf(gather)
  if (state === 'cancelling') return stepOf(shared ? cancelShare : cancel)
  if ((state === 'held' || state === 'queued') && payment.paymentTableId === null) {
    return queueStep
  }
  if (state === 'queued') return payment.kind === 'pay_first' ? enterStep : isolateStep
  // A group payment short of one guest's card after its lines moved (D202, #1068).
  if (shared && reason === SHARE_SHORT && (state === 'isolated' || state === 'checked')) {
    return stepOf(gatherShort)
  }
  // A failed check, or a capture refused before the close (D202): the lines go back.
  if (state === 'isolated' && UNDONE_REASONS.includes(reason ?? '')) return undoStep
  // D202: the last check, the capture, then the close.
  if (state === 'isolated' || state === 'entered') return checkAndCapture
  if (state === 'checked') return settleStep
  const taken = payment.capturedMinor !== undefined && payment.capturedMinor !== null
  // The close proven after the money was taken; or, under D127's earlier order, a bill closed
  // before its capture (a payment in flight at the change), captured now.
  if (state === 'closed') return taken ? finishStep : captureStep
  if (state === 'unconfirmed' && reason === 'receipt_printed' && !taken) return captureStep
  // A pay-first sent order has no lines to put back: "No receipt" cancels it (`cancelling`).
  if (state === 'unconfirmed' && reason === 'no_receipt' && payment.kind === 'on_bill') {
    return undoStep
  }
  if (givesPaymentTableBack(payment) && payment.paymentTableId !== null) {
    return freeStep
  }
  if (state === 'not_charged' && payment.linesAwaited === true) return lookBackStep
  return null
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * A payment that was held and whose hold no longer stands. Asked only of one that was held (the
 * capture, the last check, a hold that waits). Never of a release: a declined card reads `failed`
 * too, and its form still takes another (#1215).
 */
function isOver(
  payment: ProviderPayment,
): payment is ProviderPayment & { readonly status: 'released' | 'failed' } {
  return payment.status === 'released' || payment.status === 'failed'
}

/**
 * A released hold whose capture deadline has passed by the worker's clock: the provider dropped it
 * as it ran out. The provider's read names no reason, so a clock a little off only picks
 * `not_held` for `hold_expired` near the deadline; the payment ends `capture_failed` either way.
 */
function ranOut(payment: ProviderPayment, now: Date): boolean {
  return (
    payment.status === 'released' &&
    payment.captureBefore !== null &&
    now.getTime() >= Date.parse(payment.captureBefore)
  )
}

/** The provider shows the hold gone: `payment.expired` (it changes nothing where it may not). */
async function expire(env: PaymentEnvironment, target: PaymentJob, status: 'released' | 'failed') {
  const expired = await apply(env, target, {
    type: 'payment.expired',
    paymentId: target.paymentId,
    status,
  })
  if (expired.code !== null) {
    env.log.warn({ paymentId: target.paymentId, code: expired.code }, 'an expiry was refused')
  }
  return expired
}

/** Queues the check of `target` in `afterMs`, under the deadline's own key. */
async function queueDeadlineCheck(env: PaymentEnvironment, target: PaymentJob, afterMs: number) {
  const job = prepareJob(JOB_NAMES.paymentCheck, target)
  await env.queue.send(JOB_NAMES.paymentCheck, job.data, {
    singletonKey: `${job.singletonKey}:deadline`,
    // In the payment's own group: a deadline never runs beside another check of the payment.
    ...(job.group === undefined ? {} : { group: job.group }),
    startAfter: Math.max(1, Math.ceil(afterMs / 1000)),
  })
}

/** Queues the payment's next prepare step, at once or after `afterSeconds`. */
export async function queuePrepare(env: PaymentEnvironment, target: PaymentJob, afterSeconds = 0) {
  const job = prepareJob(JOB_NAMES.paymentPrepare, target)
  await env.queue.send(JOB_NAMES.paymentPrepare, job.data, {
    singletonKey: job.singletonKey,
    ...(job.group === undefined ? {} : { group: job.group }),
    ...(afterSeconds > 0 ? { startAfter: afterSeconds } : {}),
  })
}

/**
 * Moves a payment on as far as it goes without the guest: price, hold, or cancel. Throws
 * `PaymentStepRetry` when a step concluded nothing.
 */
export async function preparePayment(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
): Promise<PaymentRunOutcome> {
  const stored = await storedPayment(env, target)
  // A booking's prepayment has no table and no POS step: its own route (#582).
  if (stored?.kind === 'prepayment') return preparePrepayment(prepaymentKit(env, target, deps))
  // One guest's song-request hold, likewise (#523): held at the ask, taken on the play-mark.
  if (stored?.kind === 'song_request') return prepareSongHold(songHoldKit(env, target, deps))
  const held: TableTurn = { fence: null }
  const run = { ...deps, tableTurn: held }
  try {
    return await runSteps(env, target, stored, run)
  } finally {
    // The turn is given back however the run ended; one that can't be runs out.
    await releaseTurn(env, target, run).catch((error: unknown) => {
      env.log.warn({ paymentId: target.paymentId, err: error }, "a table's turn was not given back")
    })
  }
}

/** The steps of one run, until the payment waits, is over, or the run's time is up. */
async function runSteps(
  env: PaymentEnvironment,
  target: PaymentJob,
  stored: StoredPayment | null,
  deps: PaymentJobDeps,
): Promise<PaymentRunOutcome> {
  let last: string | null = null
  let ended = false
  const started = env.now().getTime()
  // A covered share's holds let go before the cover are released whatever step comes next (#543).
  const first = stored === null ? null : tablePaymentOf(stored)
  if (
    first !== null &&
    first.sharedMinor !== null &&
    first.state !== 'awaiting_guest' &&
    first.state !== 'cancelling' &&
    first.state !== 'requested' &&
    !(await accountGone(env, target, first))
  ) {
    await releaseUntilGone(env, target, first, deps)
  }
  for (let steps = 0; steps < PREPARE_STEPS; steps += 1) {
    // Past the run's deadline: the next run goes on from here.
    if (env.now().getTime() - started >= PAYMENT_RUN_MS) {
      await queuePrepare(env, target)
      break
    }
    const payment = await paymentOf(env, target)
    if (payment === null) return { kind: 'missing' }
    // A step that left the payment where it was is done for this run.
    // The capture before the close leaves the state as it was and sets what was taken (D202); so
    // does leaving the guests' own table, which starts a wait for a payment table (D221).
    const where = `${payment.state}:${payment.reason}:${payment.paymentTableId}:${payment.capturedMinor}:${payment.queueEndsAt?.getTime()}`
    if (where === last) return { kind: 'at', state: payment.state }
    // Ended in this run.
    if (last !== null && isFinalPaymentState(payment.state) && !ended) {
      await readTablesSoon(env, target, payment, deps)
    }
    ended = isFinalPaymentState(payment.state)
    last = where
    // Before any step: nothing can be asked at an account Restro was removed from (D213).
    if (await endAtRemovedAccount(env, target, payment)) continue
    // Nor is anything checked, gathered or captured for a payment never to be charged (#1290).
    if (
      STOPPABLE_STATES.includes(payment.state) &&
      (await captureIsStopped(env, target)) &&
      (await endStopped(env, target, payment, deps))
    ) {
      continue
    }
    const step = routeStep({ ...payment, linesAwaited: awaitsLines(payment) })
    if (step === null) return { kind: 'at', state: payment.state }
    const posTurn = new PosTurn(deps.budgets ?? SHARED_BUDGETS)
    let done: StepDone
    try {
      done = await step(env, target, payment, { ...deps, posTurn })
    } finally {
      posTurn.release()
    }
    if (done === 'wait') {
      // Where the step left it (a held payment that waits is queued now).
      const after = await paymentOf(env, target)
      return after === null ? { kind: 'missing' } : { kind: 'at', state: after.state }
    }
  }
  const payment = await paymentOf(env, target)
  return payment === null ? { kind: 'missing' } : { kind: 'at', state: payment.state }
}

/** A prepayment and a song's hold have no table: the bill's route refuses them (#661, #1233). */
export function stuckCommand(kind: string): string {
  if (kind === 'prepayment') return 'prepayment.stuck'
  return kind === 'song_request' ? 'songs.hold_stuck' : 'payment.stuck'
}

/**
 * Reads the provider's payment while the guest is at the card form and records it
 * (`payment.check`); queues the cancel when a deadline passed, or the next check at the deadline.
 *
 * A check that leaves the payment at a card form that is over asks the payment's stuck command, of any
 * kind, whether Restro's team is to be told (#1294): a card may be held, and no other step would say
 * so. Either the check failed (Restro lost the provider's account, say), or the provider answered and
 * Restro refused to record it. The check ends as it did either way.
 */
export async function checkPayment(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
): Promise<PaymentRunOutcome> {
  const stored = await storedPayment(env, target)
  let outcome: PaymentRunOutcome
  try {
    outcome = await checkStored(env, target, deps, stored)
  } catch (error) {
    if (stored?.state === 'awaiting_guest') await tellOfUnreadForm(env, target, stored)
    throw error
  }
  if (stored !== null && outcome.kind === 'at' && outcome.state === 'awaiting_guest') {
    await tellOfUnreadForm(env, target, stored)
  }
  return outcome
}

/**
 * Asks only past the form's end: a guest still at the form is no question, and the command locks.
 * Never throws: the check's own end is the one its job must have.
 */
async function tellOfUnreadForm(
  env: PaymentEnvironment,
  target: PaymentJob,
  { kind, sessionEndsAt }: Pick<StoredPayment, 'kind' | 'sessionEndsAt'>,
): Promise<void> {
  if (sessionEndsAt === null || env.now() < sessionEndsAt) return
  try {
    await apply(env, target, {
      type: stuckCommand(kind),
      paymentId: target.paymentId,
      unreadForm: true,
    })
  } catch (error) {
    env.log.warn(
      { paymentId: target.paymentId, error: error instanceof Error ? error.name : 'error' },
      'an unread card form could not be judged',
    )
  }
}

/** One check of the payment as it was read, by its kind. */
async function checkStored(
  env: PaymentEnvironment,
  target: PaymentJob,
  deps: PaymentJobDeps,
  stored: StoredPayment | null,
): Promise<PaymentRunOutcome> {
  // A booking's prepayment: its own check (#582).
  if (stored?.kind === 'prepayment') return checkPrepayment(prepaymentKit(env, target, deps))
  // A song request's hold: its own check (#523), which also reads a standing hold back before the
  // provider's authorisation deadline.
  if (stored?.kind === 'song_request') return checkSongHold(songHoldKit(env, target, deps))
  const payment = stored === null ? null : tablePaymentOf(stored)
  if (payment === null) return { kind: 'missing' }
  if (await endAtRemovedAccount(env, target, payment)) {
    // The prepare step takes what is left: the lines back, or the payment table freed.
    await queuePrepare(env, target)
    const after = await paymentOf(env, target)
    return after === null ? { kind: 'missing' } : { kind: 'at', state: after.state }
  }
  if (payment.state === 'cancelling') {
    await queuePrepare(env, target)
    return { kind: 'at', state: payment.state }
  }
  if (payment.sharedMinor !== null) return checkShare(env, target, payment, deps)
  // A held payment waiting for a table or a manager's answer: its hold may run out (#112, R4). One
  // whose money was taken before the close holds nothing that runs out (D202).
  const waiting =
    (payment.state === 'held' || payment.state === 'queued') && payment.paymentTableId === null
  const asking =
    payment.state === 'unconfirmed' &&
    payment.capturedMinor === null &&
    (PAYMENT_UNCONFIRMED_REASONS as readonly (string | null)[]).includes(payment.reason)
  if ((waiting || asking) && payment.providerPaymentRef !== null) {
    return expiryCheck(env, target, payment, deps, payment.providerPaymentRef)
  }
  if (payment.state !== 'awaiting_guest' || payment.providerPaymentRef === null) {
    return { kind: 'at', state: payment.state }
  }
  const { provider, accountRef } = await holdAccount(env, target, payment, deps)
  const reading = await provider.readPayment(accountRef, providerRef(payment.providerPaymentRef))
  if (!reading.complete) throw new PaymentStepRetry("the provider's payment could not be read")
  const read = reading.value
  const checked = await apply(env, target, {
    type: 'payment.check',
    paymentId: target.paymentId,
    reading: {
      ref: read.ref.provider,
      status: read.status,
      needsGuestAction: read.needsGuestAction,
      currency: read.currency,
      amountMinor: read.amountMinor,
      heldMinor: read.heldMinor,
      captureBefore: read.captureBefore,
      threeDs: read.threeDs,
      authorisationCode: read.authorisationCode,
    },
  })
  if (checked.state === 'cancelling' || checked.state === 'held') {
    // Held: the route takes it on from here (#111).
    await queuePrepare(env, target)
    return { kind: 'at', state: checked.state }
  }
  if (checked.state === 'awaiting_guest') {
    // Never to be charged (#1290): its card form is ended now, not at its deadline.
    if (await captureIsStopped(env, target)) await queuePrepare(env, target)
    // Nor at a price that is no longer the item's (D222, #1479): the guest is asked first.
    else if (await endedAtNewPrice(env, target, payment)) {
      await queuePrepare(env, target)
      return { kind: 'at', state: 'cancelling' }
    }
    const now = await paymentOf(env, target)
    const deadline = now?.confirmBy ?? now?.sessionEndsAt ?? null
    if (deadline !== null) {
      await queueDeadlineCheck(env, target, deadline.getTime() - env.now().getTime())
    }
  }
  return { kind: 'at', state: checked.state ?? payment.state }
}

/**
 * Reads a waiting payment's hold back from the provider: gone (it ran out, or the provider dropped
 * it) settles the payment `released`, reason `expired`, and its open questions close; the prepare
 * step then frees its payment table. Still held changes nothing.
 */
async function expiryCheck(
  env: PaymentEnvironment,
  target: PaymentJob,
  payment: PaymentRow,
  deps: PaymentJobDeps,
  paymentRef: string,
): Promise<PaymentRunOutcome> {
  const { provider, accountRef } = await holdAccount(env, target, payment, deps)
  const read = await provider.readPayment(accountRef, providerRef(paymentRef))
  if (!read.complete) throw new PaymentStepRetry("the provider's payment could not be read")
  if (!isOver(read.value)) return { kind: 'at', state: payment.state }
  const expired = await expire(env, target, read.value.status)
  if (expired.details.changed === true) await queuePrepare(env, target)
  const after = await paymentOf(env, target)
  return after === null ? { kind: 'missing' } : { kind: 'at', state: after.state }
}

/** The queue settings the two payment steps share. */
const paymentStepQueue = {
  // A step that concluded nothing is tried again soon; the phone's poll queues it too.
  retryLimit: 5,
  retryDelay: 2,
  retryBackoff: true,
  expireInSeconds: 60,
  retentionSeconds: 60 * 60,
  deleteAfterSeconds: 24 * 60 * 60,
}

export const paymentPrepareQueue = defineQueue({
  name: JOB_NAMES.paymentPrepare,
  options: {
    // Never `stately`: its stale list of running keys held a payment's next step up to two
    // minutes (#286). The recovery tick queues a payment again, so the queue may be created again.
    policy: 'short',
    previousPolicy: 'stately',
    // Never failed (and run again beside itself) while a run is still going.
    queue: { ...paymentStepQueue, expireInSeconds: PAYMENT_PREPARE_EXPIRE_SECONDS },
    work: {
      pollingIntervalSeconds: 1,
      // A retry and a later step wake no one, and a guest waits at their phone.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      localConcurrency: ROUTE_RUNS_AT_ONCE,
      groupConcurrency: 1,
    },
  },
})

export const paymentCheckQueue = defineQueue({
  name: JOB_NAMES.paymentCheck,
  options: {
    policy: 'short',
    previousPolicy: 'stately',
    queue: paymentStepQueue,
    work: {
      pollingIntervalSeconds: 1,
      // A retry and the deadline check wake no one, and a guest's money is held.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      localConcurrency: ROUTE_RUNS_AT_ONCE,
      groupConcurrency: 1,
    },
  },
})

/** The payment jobs: prepare and check, each one run at a time per payment. */
export function createPaymentJobs(deps: PaymentJobDeps): JobDefinition[] {
  const run =
    (name: string, step: typeof preparePayment) =>
    async (jobs: Job<PaymentJob>[], context: WorkerContext) => {
      for (const job of jobs) {
        const parsed = PaymentJobSchema.safeParse(job.data)
        if (!parsed.success) throw new Error(`the ${name} job has an invalid payload`)
        const outcome = await step(
          {
            pool: context.pool,
            log: context.log,
            now: context.now,
            queue: context.queue,
            jobId: `${name}-${job.id}`,
          },
          parsed.data,
          deps,
        )
        context.log.debug({ paymentId: parsed.data.paymentId, outcome }, name)
      }
    }
  const prepare = defineJob<PaymentJob>({
    ...paymentPrepareQueue,
    handler: run(JOB_NAMES.paymentPrepare, preparePayment),
  })
  const check = defineJob<PaymentJob>({
    ...paymentCheckQueue,
    handler: run(JOB_NAMES.paymentCheck, checkPayment),
  })
  return [prepare, check] as JobDefinition[]
}
