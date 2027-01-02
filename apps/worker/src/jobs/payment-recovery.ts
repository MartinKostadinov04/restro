// The payment recovery (#112; D127 §The route, 3.9, 3.15; design §5, §6).
//
//   payment-recovery-tick  every minute, and once when the worker starts: two passes a minute,
//                          30 s apart, over every organisation's open payments
//
// Each payment goes on from its last recorded step, so a worker that died at any step leaves
// nothing behind: the prepare step reads what was recorded and acts from there (a hold asked for
// once, a close never sent twice, an unknown write read back). A pass:
// - queues `payment-prepare` for a payment the worker has a step for and nobody touched for a
//   minute (a crashed run, a lost job), and tells Restro's team once when one stays in any state a
//   run can be left in for 10 minutes after its last change, however often a step ran meanwhile
//   (not one that waits for a table). One recorded as never to be charged is prepared too, a song
//   not played yet included: that job lets it go (#1290);
// - queues `payment-check` for a payment at the card form nobody looked at for a minute (the check
//   itself tells Restro's team when the form is over and no reading was recorded, #1294), and
//   for a hold past its capture deadline while it waits for a table or a manager's answer (it settles
//   `released`, reason `expired`, when the provider shows the hold gone); never for a payment
//   whose money was taken before its close (D202): it holds nothing that runs out;
// - reads the payment table of a final payment whose lines are still on it 5 minutes later, not at
//   once (#166), so a table that stays busy spends the POS's call budget only every 5 minutes;
// - reads a cancelled payment whose release the provider refused back every 10 minutes: a table
//   payment's standing hold is never released again, unless what was refused was Restro's access
//   (#1290); a cancel refused while the card form was open is asked again in that run (#1215). One
//   whose hold the last check could not read is read back as often (RR-18);
// - names a payment table held by a payment that no longer owns it (it has no deadline): logged
//   for Restro's team, never freed by guess;
// - probes a paused payment provider when its breaker says one is due (./payment-breaker.ts);
// - looks once a day at a connected account no payment reached (#1290, `../payments/access-watch.ts`);
// - takes a booking's prepayment on (#582, `./prepayments.ts`): it has no table, so none of the
//   table's rules above is its; a held one is prepared once its booking is answered (the answer's
//   own step was lost) or an earlier one of it was charged after all (#1290), and checked at its
//   hold's deadline. Restro's team is told once
//   (`prepayment.stuck`, #661) when one stays `cancelling` 10 minutes after its last change, or
//   stays held 10 minutes after its capture fell due (it was to be taken, or its deadline passed),
//   the table payment's bound. Within 48 hours of that deadline, with its request
//   still unanswered, it gets its warning (#583, `prepayment.warn`): once per hold, the command
//   finds a warning already raised and writes nothing. A captured one whose receipt still has
//   neither a number nor a to-do `PREPAYMENT_RECEIPT_REACH_MS` after the capture (#585) is
//   prepared again: that run issues it, or hands it to the till (`not_reached`).
// - takes one guest's song-request hold on (#523, `./song-holds.ts`): it has no table either,
//   so none of the table's rules is its. A held one is prepared (`songStepDue`: the command's own
//   step was lost) once its request is settled, its guest took their ask back or asked again over it
//   (#1233), or the money of its play-mark may be taken (`SONG_TAKE_AFTER_MS`, #1241), and **read
//   back before the provider's authorisation deadline** (`songReconcileDue`), which is the one
//   deadline no tap of the DJ's can wait for. Restro's team is told once each (`songs.hold_stuck`)
//   when one that is to be let go still is not 10 minutes later (#1233), and when one whose money
//   is due still is not taken 10 minutes after the worker could first ask for it (#1261); that is
//   the prepayment's bound, and either goes on being tried.
// Each organisation is read in phases (#1050, `RECOVERY_PHASES`: table payments, prepayments, song
// payments, orphan tables, probes, warnings), each in its own `try`: a phase that fails is logged at
// error level and counted in the pass's `failed`, and the other phases and organisations run all the
// same (#166), so one failing read never silences another phase's stuck alarm. A phase whose own
// read fails has no rows to call stuck: after `RECOVERY_FAILURES_TO_ALERT` failed passes in a row
// Restro's team is told (`payment_recovery_failing`, one open per organisation and phase), and the
// alert closes by itself on the phase's first good pass.
// The queues hold one waiting job per payment, so a payment already queued is not queued twice.
// One worker runs for the pilot: "a close is sent once" holds within one process (the close's
// `attempting` row is checked inside the instance's turn), so a second worker is not started
// beside it.

import {
  accessRemovedAt,
  JOB_NAMES,
  prepareJob,
  providerRef,
  readAccountChecks,
} from '@restro/core'
import {
  applyService,
  CAPTURE_STOPPED_STEP,
  givesPaymentTableBack,
  isFinalPaymentState,
  LATE_ANSWER_KIND,
  PAYMENT_RECOVERY_FAILING_KIND,
  PAYMENT_STUCK_MS,
  PAYMENT_UNCONFIRMED_REASONS,
  PREPAYMENT_RECEIPT_REACH_MS,
  PREPAYMENT_WARN_BEFORE_MS,
  RECEIPT_EMAIL_KEPT_MS,
  RECOVERY_PHASES,
  REFUND_LINE_STEP,
  REFUND_NOT_LISTED_STEP,
  type RecoveryPhase,
  SONG_RECONCILE_BEFORE_MS,
  SONG_TAKE_AFTER_MS,
} from '@restro/core/service'
import {
  alerts,
  authOrganization,
  type DbPool,
  locks,
  paymentAccounts,
  payments,
  TABLE_PAYMENT_KINDS,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, eq, inArray, isNotNull, isNull, like, or, sql } from 'drizzle-orm'

import { describeError, type SafeError } from '../errors'
import type { Logger } from '../logger'
import { SHARED_ACCESS_PROOFS } from '../payments/access-proof'
import { watchAccounts } from '../payments/access-watch'
import { SHARED_PAYMENT_BREAKERS } from './payment-breaker'
import {
  hasNextStep,
  type PaymentJobDeps,
  RELEASE_READ_BACK_SECONDS,
  stuckCommand,
} from './payments'
import { defineJob, type JobDefinition, type JobQueue } from './types'

export { RELEASE_READ_BACK_SECONDS }

/** A payment nobody touched for this long is taken on again. */
export const PAYMENT_STALE_MS = 60_000
/**
 * How long a final payment's table is left before its payment table is read again (#166): each
 * read spends the POS's call budget, and nothing about the lines is urgent.
 */
export const FINAL_TABLE_READ_SECONDS = 5 * 60
/** The gap between the two passes of one tick. */
export const RECOVERY_EVERY_MS = 30_000

/** What one pass reads of a payment. */
export interface RecoveryRow {
  /** `on_bill` or `pay_first` (#113): a queued pay-first payment is entered, not moved. */
  readonly kind: string
  readonly state: string
  readonly reason: string | null
  readonly paymentTableId: string | null
  /** Since its last change or its last recorded step, a refund's call aside. */
  readonly idleMs: number
  /** Since its last change. */
  readonly changedMs: number
  /** Its hold's capture deadline has passed. */
  readonly captureDue: boolean
  /**
   * What was taken, from the capture on (D202: before the close). Left out, nothing was taken. An
   * unconfirmed close whose money was taken holds nothing that runs out: no deadline applies.
   */
  readonly capturedMinor?: number | null
  /**
   * Its latest release was refused (not `not_found`): it is read back. A table payment's hold that
   * stood when it was refused is never released again; a card form still open then is (#1215), one
   * whose release was refused for Restro's access is (#1290), and so is a prepayment's hold that
   * still stands (#582).
   */
  readonly releaseRefused: boolean
  /**
   * Its lines were left on a payment table it no longer owns, and the guests are still there: they
   * are looked for again (#1290). Left out, they are not.
   */
  readonly linesAwaited?: boolean
  /**
   * A group payment, one card per guest (#543): a refused release of one of its cards raises no
   * alert of its own, as a whole-bill payment's does (`payment.release_refused`).
   */
  readonly shared?: boolean
  /** The last check could not read its hold: released only once a read shows it (`cancel`). */
  readonly holdUnread: boolean
  /**
   * A prepayment's booking was answered, cancelled or taken out of the book (#582): its held
   * prepayment has a step to take. Left out for a table's payment.
   */
  readonly prepaymentAnswered?: boolean
  /**
   * The provider said that an earlier prepayment of the booking was charged after it had ended
   * (#1290): this one may have to be let go, which the prepare job reads. Left out for a table's
   * payment.
   */
  readonly chargedBefore?: boolean
  /**
   * A held prepayment's capture is overdue by this much (#661): since it was to be taken (its `due`
   * Log entry) or since its hold's deadline, whichever came first; null where neither came yet.
   * For a song request's held hold: the time since it was to be let go (#1233) or since the worker
   * could first ask for its money (#1261), or null where it is to wait. Left out for a table's
   * payment.
   */
  readonly overdueMs?: number | null
  /**
   * A song request's hold has a step to take (#523): the guest took their ask back or asked again
   * over it (#1233), or the request is settled one way or another — a play-mark whose money may be
   * taken by now included. Left out for every other kind.
   */
  readonly songStepDue?: boolean
  /**
   * A song request's standing hold is near the provider's own authorisation deadline (#523,
   * `SONG_RECONCILE_BEFORE_MS`): it is read back before it runs out, so a hold the provider has
   * dropped is never left in Restro's record as money still frozen.
   */
  readonly songReconcileDue?: boolean
  /**
   * Restro will never charge this song request's hold (#1290): it is let go, whether or not its song
   * was played. Left out for every other kind, which the pass takes on in every such state.
   */
  readonly captureStopped?: boolean
  /**
   * The venue removed Restro from the account this payment was asked at (D213): it ends by what
   * Restro knows, whatever it is waiting for. Left out where it was not.
   */
  readonly accountRemoved?: boolean
}

/**
 * What a pass does about one guest's song-request hold (#523). Pure. It has no table, so none
 * of the table's rules is its. One that is to be let go and still is not after the table payment's
 * bound is reported, as a booking's prepayment is (#1233), and so is one whose money is due and is
 * not taken (#1261); one that waits for the DJ never is.
 */
function songHoldActions(row: RecoveryRow): readonly RecoveryAction[] {
  const stale = row.idleMs >= PAYMENT_STALE_MS
  const stopped = row.captureStopped === true
  if (row.state === 'awaiting_guest') return stale ? ['check'] : []
  if (row.state === 'cancelling') {
    const stuck: readonly RecoveryAction[] = row.changedMs >= PAYMENT_STUCK_MS ? ['stuck'] : []
    if (row.releaseRefused || row.holdUnread) return ['read_back_later', ...stuck]
    return stale ? ['prepare', ...stuck] : stuck
  }
  if (row.state === 'held') {
    const stuck: readonly RecoveryAction[] =
      row.overdueMs != null && row.overdueMs >= PAYMENT_STUCK_MS ? ['stuck'] : []
    // The provider's deadline first: it is the one thing no tap of anyone's can wait for.
    if (row.songReconcileDue === true) return ['check', ...stuck]
    return (row.songStepDue === true || stopped) && stale ? ['prepare', ...stuck] : stuck
  }
  return row.state === 'priced' && stale ? ['prepare'] : []
}

/** What a pass does about a payment. */
export type RecoveryAction = 'prepare' | 'read_back_later' | 'free_later' | 'check' | 'stuck'

/** What a pass does about a booking's prepayment (#582). Pure. */
function prepaymentActions(row: RecoveryRow): readonly RecoveryAction[] {
  const stale = row.idleMs >= PAYMENT_STALE_MS
  const answered = row.prepaymentAnswered === true || row.chargedBefore === true
  // The check also ends the card form where an earlier prepayment was charged (`prepayment.check`).
  if (row.state === 'awaiting_guest') return stale ? ['check'] : []
  if (row.state === 'cancelling') {
    // A cancel whose hold is still not let go, the table payment's bound after its last change.
    const stuck: readonly RecoveryAction[] = row.changedMs >= PAYMENT_STUCK_MS ? ['stuck'] : []
    if (row.releaseRefused || row.holdUnread) return ['read_back_later', ...stuck]
    return stale ? ['prepare', ...stuck] : stuck
  }
  if (row.state === 'held') {
    // A capture overdue by the same bound: it was to be taken, or its hold's deadline passed.
    const stuck: readonly RecoveryAction[] =
      row.overdueMs != null && row.overdueMs >= PAYMENT_STUCK_MS ? ['stuck'] : []
    if (row.captureDue) return ['check', ...stuck]
    return answered && stale ? ['prepare', ...stuck] : stuck
  }
  return row.state === 'priced' && stale ? ['prepare'] : []
}

/** What a pass does about one payment (pure: the clock tests drive it). */
export function recoveryActions(row: RecoveryRow): readonly RecoveryAction[] {
  const actions = actionsByKind(row)
  // Nothing more comes from an account Restro was removed from, so a payment there waits for no
  // guest, DJ, table or deadline: the prepare job ends it (`payment.account_gone` and its like).
  const ends =
    row.accountRemoved === true &&
    !isFinalPaymentState(row.state) &&
    (row.capturedMinor ?? null) === null &&
    row.idleMs >= PAYMENT_STALE_MS
  if (!ends || actions.includes('prepare') || actions.includes('check')) return actions
  return ['prepare', ...actions.filter((action) => action === 'stuck')]
}

function actionsByKind(row: RecoveryRow): readonly RecoveryAction[] {
  if (row.kind === 'prepayment') return prepaymentActions(row)
  if (row.kind === 'song_request') return songHoldActions(row)
  if (row.state === 'awaiting_guest') return row.idleMs >= PAYMENT_STALE_MS ? ['check'] : []
  // A whole-bill payment's refused release told the owners and the team at once; a group payment's
  // told nobody, so the team hears of it past the bound, as of any other that is stuck (#1215).
  if (row.state === 'cancelling' && row.releaseRefused && row.shared !== true) {
    return ['read_back_later']
  }
  if (row.state === 'cancelling' && (row.releaseRefused || row.holdUnread)) {
    return row.changedMs >= PAYMENT_STUCK_MS ? ['read_back_later', 'stuck'] : ['read_back_later']
  }
  const waiting = (row.state === 'held' || row.state === 'queued') && row.paymentTableId === null
  const asking =
    row.state === 'unconfirmed' &&
    (PAYMENT_UNCONFIRMED_REASONS as readonly (string | null)[]).includes(row.reason)
  // Asked "Paid by card, not closed on the till" (D202): the money is taken, no hold is left to run
  // out, and it waits on the end-of-night list for a manager's answer or refund.
  const taken = row.capturedMinor !== undefined && row.capturedMinor !== null
  if (asking) return row.captureDue && !taken ? ['check'] : []
  if (waiting && row.captureDue) return ['check']
  if (!hasNextStep(row)) return []
  // Every state a run can be left in; a payment waiting for a table has nothing wrong with it. The
  // bound counts from the payment's last change, never from its last step: a payment asked for again
  // and again is never idle, and is stuck all the same (#1290).
  const stuck: readonly RecoveryAction[] =
    !waiting && !isFinalPaymentState(row.state) && row.changedMs >= PAYMENT_STUCK_MS
      ? ['stuck']
      : []
  if (row.idleMs < PAYMENT_STALE_MS) return stuck
  // A final payment whose lines are still on its payment table, or not proven back since (#1290):
  // the tables are read again minutes later, not on every pass (#166).
  if (givesPaymentTableBack(row) && (row.paymentTableId !== null || row.linesAwaited === true)) {
    return ['free_later']
  }
  return ['prepare', ...stuck]
}

/** What a pass needs. */
export interface RecoveryEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  readonly queue: JobQueue
}

/** What a pass did. */
export interface RecoverySummary {
  readonly prepared: number
  readonly checked: number
  readonly stuck: number
  readonly orphanTables: number
  readonly probed: number
  /** Holds whose 48-hour warning this pass raised (#583). */
  readonly warned: number
  /** Quiet accounts the slow watch read (#1290). */
  readonly watched: number
  /**
   * The phases that failed this pass, one per organisation and phase (#1050): a run that fails for
   * one organisation shows it in its own numbers, not only in a log line.
   */
  readonly failed: number
}

/**
 * How many failed passes in a row of one organisation's phase raise its alert (#1050). The
 * recovery passes every `RECOVERY_EVERY_MS` (30 s), so about 90 seconds: one passing blip tells
 * nobody, and a failure that stays is told within two minutes.
 */
export const RECOVERY_FAILURES_TO_ALERT = 3

/**
 * What the recovery remembers of its failures between passes (#1050). It lives in the worker's
 * memory only, so a restart forgets it: the failures in a row count again from zero (a failure
 * that stays is told 90 seconds later than it would have been), and the alerts still open are read
 * again from the database on an organisation's first pass, so one is still closed by the next
 * good pass and never raised twice.
 */
export interface RecoveryFailures {
  /** Failed passes in a row, by `tenantId:phase`; a good pass deletes its key. */
  readonly streaks: Map<string, number>
  /** Each organisation's phases whose alert is open; absent until read once from the database. */
  readonly alerted: Map<string, Set<RecoveryPhase>>
}

/** An empty memory, as a worker starts with. */
export function newRecoveryFailures(): RecoveryFailures {
  return { streaks: new Map(), alerted: new Map() }
}

/**
 * What a failure says about itself without its message, which Postgres can fill with a value: the
 * types and SQLSTATE codes down its cause chain (Drizzle wraps the Postgres error).
 */
interface FailureKind {
  readonly types: string[]
  readonly codes: string[]
}

/** The {@link FailureKind} of a thrown value. */
function failureKind(error: unknown): FailureKind {
  const types: string[] = []
  const codes: string[] = []
  for (let link: SafeError | undefined = describeError(error); link; link = link.cause) {
    types.push(link.type)
    if (link.code !== undefined) codes.push(link.code)
  }
  return { types, codes }
}

const ms = (value: string | null) => Number(value ?? 0)

/** The counts one pass adds to as it goes; a phase that fails half-way keeps what it did. */
interface Tally {
  prepared: number
  checked: number
  stuck: number
  orphanTables: number
  probed: number
  warned: number
  watched: number
}

/** What every phase of one organisation's pass is given. */
interface PhaseInput {
  readonly env: RecoveryEnvironment
  readonly deps: PaymentJobDeps
  readonly tenantId: string
  readonly tally: Tally
}

/** The payments a pass reads, by the rule each phase owns: not settled, unconfirmed, or on a table. */
const stillOpen = () =>
  or(
    isNull(payments.settledAt),
    eq(payments.state, 'unconfirmed'),
    isNotNull(payments.paymentTableId),
  )

/**
 * A payment that ended not charged, whose payment table another payment has freed since, with its
 * lines not proven back (#1290). They are looked for while the guests sit there, where what was
 * left is known, and never once a card was charged: those lines stay locked.
 */
const linesAwaited = () => sql<boolean>`(${payments.state} = 'not_charged'
  and ${payments.linesBackAt} is null and ${payments.paymentTableId} is null
  and ${payments.capturedMinor} is null
  and exists (select 1 from restro.payment_steps s
    where s.payment_id = restro.payments.id and s.step = 'linesLeft')
  and exists (select 1 from restro.sittings t
    where t.id = restro.payments.sitting_id and t.ended_at is null)
  and not exists (select 1 from restro.payment_holds h
    where h.payment_id = restro.payments.id and h.state = 'captured'))`

/**
 * What every payment phase reads of a payment, whatever its kind.
 *
 * **The outer payment is written out in full, schema and table** (`restro.payments.id`) inside
 * every sub-select over another table. Each select reads one table, so drizzle renders
 * `payments.id` as a bare "id" and `payments.venueId` as a bare "venue_id" - and a bare name inside
 * a sub-select is resolved against the sub-select's own tables first. `log_entries` carries its own
 * `venue_id`, so a bare one there compared the entry's venue with itself (always true: #1050), and
 * once a joined table carried `id` too Postgres called it ambiguous (42702) and the pass failed
 * (#1030). Qualified, each one means the payment's own column.
 */
const paymentFields = () => ({
  id: payments.id,
  venueId: payments.venueId,
  kind: payments.kind,
  state: payments.state,
  reason: payments.reason,
  paymentTableId: payments.paymentTableId,
  idleMs: sql<string>`(extract(epoch from now() - greatest(${payments.updatedAt},
  (select max(s.at) from restro.payment_steps s where s.payment_id = restro.payments.id
    and s.step not in (${REFUND_LINE_STEP}, ${REFUND_NOT_LISTED_STEP}))))
  * 1000)::text`,
  changedMs: sql<string>`(extract(epoch from now() - ${payments.updatedAt}) * 1000)::text`,
  captureDue: sql<boolean>`coalesce(${payments.captureBefore} <= now(), false)`,
  capturedMinor: payments.capturedMinor,
  providerKind: payments.providerKind,
  providerAccountRef: payments.providerAccountRef,
  // The venue's account now, with the ones it used before (D213).
  venueAccount: sql<VenueAccount | null>`(select jsonb_build_object('providerKind',
    a.provider_kind, 'accountRef', a.account_ref, 'checks', a.checks)
  from restro.payment_accounts a where a.venue_id = restro.payments.venue_id)`,
  shared: sql<boolean>`${payments.sharedMinor} is not null`,
  // The guest's email, kept past any payment's time (#186): erased below.
  emailKept: sql<boolean>`(${payments.receiptEmail} is not null
    and ${payments.createdAt} < now() - make_interval(secs => ${RECEIPT_EMAIL_KEPT_MS / 1000}))`,
  releaseRefused: sql<boolean>`coalesce((select s.outcome = 'refused'
    and s.answer is distinct from 'not_found'
  from restro.payment_steps s
  where s.payment_id = restro.payments.id and s.step = 'release'
  order by s.seq desc limit 1), false)`,
  holdUnread: sql<boolean>`${payments.state} = 'cancelling' and exists (select 1
  from restro.log_entries l
  where l.venue_id = restro.payments.venue_id and l.payment_id = restro.payments.id
    and l.kind = 'payment.hold_unread')`,
  linesAwaited: linesAwaited(),
})

/** The venue's payment account as its row stands, read beside a payment. */
type VenueAccount = NonNullable<Parameters<typeof accessRemovedAt>[0]>

/** One payment as a payment phase read it. */
interface PaymentRead {
  readonly id: string
  readonly venueId: string
  readonly kind: string
  readonly state: string
  readonly reason: string | null
  readonly paymentTableId: string | null
  readonly idleMs: string
  readonly changedMs: string
  readonly captureDue: boolean | null
  readonly capturedMinor: number | null
  readonly providerKind: string
  readonly providerAccountRef: string | null
  readonly venueAccount: VenueAccount | null
  readonly emailKept: boolean | null
  readonly releaseRefused: boolean | null
  readonly shared: boolean | null
  readonly holdUnread: boolean | null
  readonly linesAwaited: boolean | null
  readonly prepaymentAnswered?: boolean | null
  readonly chargedBefore?: boolean | null
  readonly overdueMs?: string | null
  readonly songStepDue?: boolean | null
  readonly songReconcileDue?: boolean | null
  readonly captureStopped?: boolean | null
}

/** The worker's own provenance for a write about one payment. */
const workerContext = (tenantId: string, venueId: string, jobId: string) =>
  ({ tenantId, venueId, origin: 'worker', actor: { kind: 'system' }, jobId }) as const

/** What a pass does about one payment it read. A payment that fails is logged and skipped. */
async function recoverOne(input: PhaseInput, row: PaymentRead): Promise<void> {
  const { env, tenantId, tally } = input
  const target = { tenantId, venueId: row.venueId, paymentId: row.id } as const
  const context = workerContext(tenantId, row.venueId, `payment-recovery-${row.id}`)
  try {
    if (row.emailKept === true) {
      // Its own try: an erase that fails must never block this payment's recovery.
      try {
        await applyService(
          env.pool,
          { type: 'payment.erase_receipt_email', paymentId: row.id },
          context,
        )
      } catch (error) {
        env.log.warn(
          { paymentId: row.id, error: error instanceof Error ? error.name : 'error' },
          'the guest’s receipt email could not be erased',
        )
      }
    }
    const actions = recoveryActions({
      kind: row.kind,
      state: row.state,
      reason: row.reason,
      paymentTableId: row.paymentTableId,
      idleMs: ms(row.idleMs),
      changedMs: ms(row.changedMs),
      captureDue: row.captureDue === true,
      capturedMinor: row.capturedMinor,
      releaseRefused: row.releaseRefused === true,
      shared: row.shared === true,
      holdUnread: row.holdUnread === true,
      linesAwaited: row.linesAwaited === true,
      prepaymentAnswered: row.prepaymentAnswered === true,
      chargedBefore: row.chargedBefore === true,
      overdueMs: row.overdueMs == null ? null : ms(row.overdueMs),
      songStepDue: row.songStepDue === true,
      songReconcileDue: row.songReconcileDue === true,
      captureStopped: row.captureStopped === true,
      accountRemoved:
        row.providerAccountRef !== null &&
        accessRemovedAt(row.venueAccount, {
          providerKind: row.providerKind,
          accountRef: row.providerAccountRef,
        }),
    })
    for (const action of actions) {
      if (action === 'check') {
        await send(env, JOB_NAMES.paymentCheck, target, 0)
        tally.checked += 1
      } else if (action === 'stuck') {
        const { result } = await applyService(
          env.pool,
          { type: stuckCommand(row.kind), paymentId: row.id },
          context,
        )
        if (result.status === 'accepted' && result.details.changed === true) tally.stuck += 1
      } else {
        const queued = await send(
          env,
          JOB_NAMES.paymentPrepare,
          target,
          action === 'read_back_later'
            ? RELEASE_READ_BACK_SECONDS
            : action === 'free_later'
              ? FINAL_TABLE_READ_SECONDS
              : 0,
        )
        // A payment already queued answers no job id: nothing new was queued.
        if (queued) tally.prepared += 1
      }
    }
  } catch (error) {
    env.log.warn({ paymentId: row.id, err: error }, 'a payment could not be recovered')
  }
}

/** `table_payments`: the payments on a table's bill, on-bill and pay-first, and their stuck alarm. */
async function recoverTablePayments(input: PhaseInput): Promise<void> {
  const rows = await withTenant(input.env.pool, input.tenantId, (tx) =>
    tx
      .select(paymentFields())
      .from(payments)
      .where(and(inArray(payments.kind, [...TABLE_PAYMENT_KINDS]), or(stillOpen(), linesAwaited())))
      .orderBy(payments.id),
  )
  for (const row of rows) await recoverOne(input, row)
}

/** `prepayments`: a booking's prepayments and their stuck alarm (#582, #661), then their receipts. */
async function recoverPrepayments(input: PhaseInput): Promise<void> {
  const { env, tenantId, tally } = input
  const rows = await withTenant(env.pool, tenantId, (tx) =>
    tx
      .select({
        ...paymentFields(),
        // A prepayment whose booking has its answer (#582): no longer waiting for the club.
        prepaymentAnswered: sql<boolean>`exists (select 1
        from restro.reservations r
        where r.id = restro.payments.reservation_id
          and (r.status <> 'requested' or r.deleted_at is not null))`,
        chargedBefore: sql<boolean>`exists (select 1
        from restro.log_entries l
        where l.venue_id = restro.payments.venue_id
          and l.reservation_id = restro.payments.reservation_id
          and l.payment_id <> restro.payments.id
          and l.kind = ${LATE_ANSWER_KIND} and l.to_state = 'charged')`,
        // A held prepayment's capture overdue since it fell due (#661): its `due` entry or its
        // hold's deadline, whichever came first (`least` skips a null).
        overdueMs: sql<string | null>`case when ${payments.state} = 'held' then (extract(epoch
          from now() - least(
            (select min(l.at) from restro.log_entries l
              where l.venue_id = restro.payments.venue_id and l.payment_id = restro.payments.id
                and l.kind = 'reservation.prepayment' and l.to_state = 'due'),
            ${payments.captureBefore})) * 1000)::text end`,
      })
      .from(payments)
      .where(and(eq(payments.kind, 'prepayment'), stillOpen()))
      .orderBy(payments.id),
  )
  for (const row of rows) await recoverOne(input, row)

  // The prepayments' receipts nothing took on (#585): captured, no number, no to-do, past the
  // limit. A settled payment is not in the read above, so they are found here.
  const receipts = await withTenant(env.pool, tenantId, (tx) =>
    tx
      .select({ id: payments.id, venueId: payments.venueId })
      .from(payments)
      .where(
        and(
          eq(payments.kind, 'prepayment'),
          eq(payments.state, 'captured'),
          isNull(payments.receiptNumber),
          isNull(payments.receiptToBringAt),
          sql`${payments.settledAt} < now() - make_interval(secs => ${PREPAYMENT_RECEIPT_REACH_MS / 1000})`,
        ),
      )
      .orderBy(payments.id),
  )
  for (const row of receipts) {
    const target = { tenantId, venueId: row.venueId, paymentId: row.id } as const
    try {
      if (await send(env, JOB_NAMES.paymentPrepare, target, 0)) tally.prepared += 1
    } catch (error) {
      env.log.warn({ paymentId: row.id, err: error }, 'a prepayment receipt could not be queued')
    }
  }
}

/** `song_payments`: one guest's song-request hold (#523), and its stuck alarm (#1233). */
async function recoverSongPayments(input: PhaseInput): Promise<void> {
  const rows = await withTenant(input.env.pool, input.tenantId, (tx) =>
    tx
      .select({
        ...paymentFields(),
        // A song request's hold with a step to take (#523): its guest took their `song_supports`
        // row back, or that row names a newer payment and nothing names this one (#1233), or the
        // request is settled - a play-mark whose money may be taken by now included (#1241).
        // `songPaymentStep` decides again under the locks; this only says "look at it". Both
        // `song_requests` and `song_supports` carry `id` (`sb_`, #1028), so the payment's own
        // columns are written out in full (see `paymentFields`).
        songStepDue: sql<boolean>`exists (select 1
        from restro.song_requests r
        left join restro.song_supports s
          on s.song_request_id = r.id and s.payment_id = restro.payments.id
        where r.id = restro.payments.song_request_id
          and (s.payment_id is null or s.withdrawn_at is not null
            or (r.status = 'played'
              and r.marked_at <= now() - make_interval(secs => ${SONG_TAKE_AFTER_MS / 1000}))
            or r.status not in ('waiting', 'with_dj', 'played')))`,
        // The same hold within `SONG_RECONCILE_BEFORE_MS` of the provider's own authorisation
        // deadline: read back before it runs out (#523).
        songReconcileDue: sql<boolean>`${payments.captureBefore} is not null
        and ${payments.captureBefore} - make_interval(secs => ${SONG_RECONCILE_BEFORE_MS / 1000}) <= now()`,
        // Never to be charged (#1290): `payment.stop_capture`, or paying stopped at the venue.
        captureStopped: sql<boolean>`exists (select 1 from restro.payment_steps s
        where s.payment_id = restro.payments.id and s.step = ${CAPTURE_STOPPED_STEP})`,
        // How long ago this hold was to be let go (#1233): its guest took this very payment's ask
        // back (the Log has it whatever their row names by now), or the request ended without being
        // played. Or how long ago its money could first be asked for (#1261): the request was marked
        // played `SONG_TAKE_AFTER_MS` before, and the guest's row still names this payment. Never
        // earlier than the payment's own last change; null where none of them happened.
        // `songs.hold_stuck` judges it again under the locks. The Log is read by the request, which
        // has an index and a night's few entries.
        overdueMs: sql<string | null>`case when ${payments.state} = 'held' then (select
            (extract(epoch from now() - greatest(${payments.updatedAt}, due.at)) * 1000)::text
          from (select least(
            (select max(l.at) from restro.log_entries l
              where l.song_request_id = restro.payments.song_request_id
                and l.venue_id = restro.payments.venue_id and l.payment_id = restro.payments.id
                and l.kind = 'song_request.status' and l.reason = 'guest_withdrew'),
            (select r.settled_at from restro.song_requests r
              where r.id = restro.payments.song_request_id and r.status <> 'played'),
            (select r.marked_at + make_interval(secs => ${SONG_TAKE_AFTER_MS / 1000})
              from restro.song_requests r
              join restro.song_supports s
                on s.song_request_id = r.id and s.payment_id = restro.payments.id
              where r.id = restro.payments.song_request_id and r.status = 'played'
                and s.withdrawn_at is null and s.amount_minor > 0)) as at) due
          where due.at is not null) end`,
      })
      .from(payments)
      .where(and(eq(payments.kind, 'song_request'), stillOpen()))
      .orderBy(payments.id),
  )
  for (const row of rows) await recoverOne(input, row)
}

/**
 * `orphan_tables`: a payment table's lease has no deadline, so one held by a payment that no longer
 * owns it is found through its holder and that payment's state, and reported.
 */
async function findOrphanTables(input: PhaseInput): Promise<void> {
  const { env, tenantId, tally } = input
  const orphans = await withTenant(env.pool, tenantId, (tx) =>
    tx
      .select({ key: locks.key, holder: locks.holder, owns: payments.paymentTableId })
      .from(locks)
      .leftJoin(payments, eq(payments.id, locks.holder))
      .where(and(eq(locks.scope, 'payment_table'), like(locks.holder, 'py\\_%'))),
  )
  for (const lease of orphans) {
    if (lease.owns === lease.key) continue
    tally.orphanTables += 1
    env.log.error(
      { paymentTableId: lease.key, paymentId: lease.holder },
      'a payment table is held by a payment that does not own it',
    )
  }
}

/** The most quiet accounts one pass looks at: a first look at many venues is spread over passes. */
const WATCHED_A_PASS = 5

/** `probes`: the paused payment providers' probes, and the slow watch over quiet accounts. */
async function probeProviders(input: PhaseInput): Promise<void> {
  const { env, deps, tenantId, tally } = input
  const accounts = await withTenant(env.pool, tenantId, (tx) =>
    tx
      .select({
        venueId: paymentAccounts.venueId,
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        checks: paymentAccounts.checks,
      })
      .from(paymentAccounts)
      .where(
        and(
          isNotNull(paymentAccounts.accountRef),
          or(isNotNull(paymentAccounts.payingPausedAt), isNotNull(paymentAccounts.breaker)),
        ),
      ),
  )
  for (const account of accounts) {
    const provider = deps.providers.get(account.providerKind)
    if (provider === undefined || account.accountRef === null) continue
    try {
      const breakers = deps.breakers ?? SHARED_PAYMENT_BREAKERS
      const ref = { tenantId, venueId: account.venueId }
      const { platformRef } = readAccountChecks(account.checks)
      const accountRef = providerRef(account.accountRef)
      if (await breakers.probeIfDue(env, ref, provider, accountRef, platformRef)) tally.probed += 1
    } catch (error) {
      env.log.warn({ venueId: account.venueId, err: error }, 'the paying probe failed')
    }
  }
  const watch = {
    providers: deps.providers,
    breakers: deps.breakers ?? SHARED_PAYMENT_BREAKERS,
    proofs: deps.accessProofs ?? SHARED_ACCESS_PROOFS,
  }
  tally.watched += await watchAccounts(env, watch, tenantId, WATCHED_A_PASS - tally.watched)
}

/**
 * `warnings`: a held prepayment within 48 hours of its own deadline, its request unanswered and no
 * warning raised yet (#583). `prepayment.warn` decides again under its locks, and writes nothing
 * where a warning was raised already.
 */
async function warnPrepayments(input: PhaseInput): Promise<void> {
  const { env, tenantId, tally } = input
  const rows = await withTenant(env.pool, tenantId, (tx) =>
    tx
      .select({
        id: payments.id,
        venueId: payments.venueId,
        warnDue: sql<boolean>`${payments.captureBefore} > now()
        and ${payments.captureBefore} - make_interval(secs => ${PREPAYMENT_WARN_BEFORE_MS / 1000}) <= now()
        and exists (select 1 from restro.reservations r
          where r.id = restro.payments.reservation_id and r.status = 'requested'
            and r.deleted_at is null)
        and not exists (select 1 from restro.log_entries l
          where l.venue_id = restro.payments.venue_id and l.payment_id = restro.payments.id
            and l.kind = 'reservation.prepayment' and l.to_state = 'warned')`,
      })
      .from(payments)
      .where(
        and(
          eq(payments.kind, 'prepayment'),
          eq(payments.state, 'held'),
          isNotNull(payments.captureBefore),
        ),
      )
      .orderBy(payments.id),
  )
  for (const row of rows) {
    if (row.warnDue !== true) continue
    // Its own try: one warning that fails never stops the next.
    try {
      const { result } = await applyService(
        env.pool,
        { type: 'prepayment.warn', paymentId: row.id },
        workerContext(tenantId, row.venueId, `payment-recovery-${row.id}`),
      )
      if (result.status === 'accepted' && result.details.changed === true) tally.warned += 1
    } catch (error) {
      env.log.warn(
        { paymentId: row.id, error: error instanceof Error ? error.name : 'error' },
        'a prepayment’s 48-hour warning could not be raised',
      )
    }
  }
}

/** Each phase's work, in the order a pass runs them (`RECOVERY_PHASES`). */
const PHASES: Readonly<Record<RecoveryPhase, (input: PhaseInput) => Promise<void>>> = {
  table_payments: recoverTablePayments,
  prepayments: recoverPrepayments,
  song_payments: recoverSongPayments,
  orphan_tables: findOrphanTables,
  probes: probeProviders,
  warnings: warnPrepayments,
}

/** An error's class name and a code as the alert's command accepts them; anything else is left out. */
const ALERT_TYPE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const ALERT_CODE = /^[A-Za-z0-9_]{1,40}$/

/**
 * One pass over every organisation's open payments (#112), in phases (#1050). Each phase of each
 * organisation has its own `try`: a phase that fails is logged at error level, counted in the
 * summary's `failed`, and leaves the organisation's other phases and the organisations after it to
 * run (#166) - so a failure in one phase never silences another phase's stuck alarm. A payment that
 * fails inside a phase is logged and skipped.
 *
 * `failures` is the worker's memory between passes: the job keeps one for its life. Left out, the
 * pass starts with an empty one.
 */
export async function recoverPayments(
  env: RecoveryEnvironment,
  deps: PaymentJobDeps,
  failures: RecoveryFailures = newRecoveryFailures(),
): Promise<RecoverySummary> {
  const organisations = await withSystem(env.pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const tally: Tally = {
    prepared: 0,
    checked: 0,
    stuck: 0,
    orphanTables: 0,
    probed: 0,
    warned: 0,
    watched: 0,
  }
  let failed = 0
  for (const { id: tenantId } of organisations) {
    const outcomes = new Map<RecoveryPhase, FailureKind | null>()
    for (const phase of RECOVERY_PHASES) {
      try {
        await PHASES[phase]({ env, deps, tenantId, tally })
        outcomes.set(phase, null)
      } catch (error) {
        // Only the organisation's id, the phase and the failure's types and SQLSTATE codes are
        // logged: no message, no row (D189 point 8).
        const failure = failureKind(error)
        failed += 1
        outcomes.set(phase, failure)
        env.log.error(
          { tenantId, phase, failure },
          'a phase of the payment recovery of an organisation failed',
        )
      }
    }
    // Each call in it has its own try; this one only makes sure nothing escapes to the next
    // organisation's pass.
    try {
      await settleAlerts(env, failures, tenantId, outcomes)
    } catch (error) {
      env.log.error(
        { tenantId, failure: failureKind(error) },
        'the payment recovery’s alert of an organisation could not be settled',
      )
    }
  }
  return { ...tally, failed }
}

/**
 * Raises the alert of a phase that failed `RECOVERY_FAILURES_TO_ALERT` passes in a row, and closes
 * the open one of a phase that passed (#1050). Every database call here has its own `try` and logs
 * at error level: an alert that cannot be raised or read never stops the pass for the organisations
 * after this one.
 */
async function settleAlerts(
  env: RecoveryEnvironment,
  failures: RecoveryFailures,
  tenantId: string,
  outcomes: ReadonlyMap<RecoveryPhase, FailureKind | null>,
): Promise<void> {
  for (const [phase, failure] of outcomes) {
    const key = `${tenantId}:${phase}`
    if (failure === null) failures.streaks.delete(key)
    else failures.streaks.set(key, (failures.streaks.get(key) ?? 0) + 1)
  }
  const due = (alerted: ReadonlySet<RecoveryPhase> | undefined) => {
    const raise: RecoveryPhase[] = []
    const close: RecoveryPhase[] = []
    for (const [phase, failure] of outcomes) {
      if (failure === null) {
        // Unknown until read: a worker that restarted may have left one open.
        if (alerted === undefined || alerted.has(phase)) close.push(phase)
      } else if (
        (failures.streaks.get(`${tenantId}:${phase}`) ?? 0) >= RECOVERY_FAILURES_TO_ALERT &&
        alerted?.has(phase) !== true
      ) {
        raise.push(phase)
      }
    }
    return { raise, close }
  }
  if (Object.values(due(failures.alerted.get(tenantId))).every((list) => list.length === 0)) return

  // The venue the alert's row sits on (the organisation's first live one), and, once, the phases
  // whose alert is open.
  let read: { venueId: string | undefined; open: string[] | null }
  try {
    const known = failures.alerted.has(tenantId)
    read = await withTenant(env.pool, tenantId, async (tx) => {
      const [venue] = await tx
        .select({ id: venues.id })
        .from(venues)
        .where(isNull(venues.archivedAt))
        .orderBy(venues.id)
        .limit(1)
      const open = known
        ? null
        : await tx
            .select({ phase: sql<string>`${alerts.details} ->> 'phase'` })
            .from(alerts)
            .where(and(eq(alerts.kind, PAYMENT_RECOVERY_FAILING_KIND), isNull(alerts.doneAt)))
      return { venueId: venue?.id, open: open?.map((row) => row.phase) ?? null }
    })
  } catch (error) {
    env.log.error(
      { tenantId, failure: failureKind(error) },
      'the payment recovery’s alert of an organisation could not be read',
    )
    return
  }
  if (read.open !== null) {
    const open = read.open.filter((phase): phase is RecoveryPhase =>
      (RECOVERY_PHASES as readonly string[]).includes(phase),
    )
    failures.alerted.set(tenantId, new Set(open))
  }
  const alerted = failures.alerted.get(tenantId) ?? new Set<RecoveryPhase>()
  const { raise, close } = due(alerted)
  if (raise.length === 0 && close.length === 0) return
  const venueId = read.venueId
  if (venueId === undefined) {
    // No live venue to hold the row: the error-level line above is all there is.
    env.log.error({ tenantId }, 'the payment recovery’s alert has no venue to sit on')
    return
  }
  const context = workerContext(tenantId, venueId, `payment-recovery-${tenantId}`)
  for (const phase of raise) {
    const failure = outcomes.get(phase) ?? { types: [], codes: [] }
    try {
      const { result } = await applyService(
        env.pool,
        {
          type: 'payment_recovery.failing',
          phase,
          types: failure.types.filter((type) => ALERT_TYPE.test(type)).slice(0, 6),
          codes: failure.codes.filter((code) => ALERT_CODE.test(code)).slice(0, 6),
        },
        context,
      )
      if (result.status === 'accepted') alerted.add(phase)
      else env.log.error({ tenantId, phase, code: result.code }, 'the recovery alert was refused')
    } catch (error) {
      env.log.error(
        { tenantId, phase, failure: failureKind(error) },
        'the payment recovery’s alert could not be raised',
      )
    }
  }
  for (const phase of close) {
    try {
      const { result } = await applyService(
        env.pool,
        { type: 'payment_recovery.recovered', phase },
        context,
      )
      if (result.status === 'accepted') alerted.delete(phase)
      else env.log.error({ tenantId, phase, code: result.code }, 'the recovery alert was refused')
    } catch (error) {
      env.log.error(
        { tenantId, phase, failure: failureKind(error) },
        'the payment recovery’s alert could not be closed',
      )
    }
  }
}

async function send(
  env: RecoveryEnvironment,
  name: typeof JOB_NAMES.paymentPrepare | typeof JOB_NAMES.paymentCheck,
  target: { readonly tenantId: string; readonly venueId: string; readonly paymentId: string },
  afterSeconds: number,
): Promise<boolean> {
  const job = prepareJob(name, target)
  const id = await env.queue.send(name, job.data, {
    singletonKey: job.singletonKey,
    ...(job.group === undefined ? {} : { group: job.group }),
    ...(afterSeconds > 0 ? { startAfter: afterSeconds } : {}),
  })
  return id !== null
}

const sleepFor = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })

/** `payment-recovery-tick`: two passes a minute. */
export function createPaymentRecoveryJob(deps: PaymentJobDeps): JobDefinition {
  // The failures in a row and the open alerts, for the worker's life (#1050): see RecoveryFailures.
  const failures = newRecoveryFailures()
  return defineJob({
    name: JOB_NAMES.paymentRecoveryTick,
    schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 0,
        expireInSeconds: 120,
        retentionSeconds: 10 * 60,
        deleteAfterSeconds: 60 * 60,
      },
    },
    async handler(jobs, context) {
      const signal = jobs[0]?.signal
      const env = { pool: context.pool, log: context.log, now: context.now, queue: context.queue }
      const first = await recoverPayments(env, deps, failures)
      context.log.debug({ ...first }, JOB_NAMES.paymentRecoveryTick)
      await sleepFor(RECOVERY_EVERY_MS, signal)
      if (signal?.aborted === true) return
      const second = await recoverPayments(env, deps, failures)
      context.log.debug({ ...second }, JOB_NAMES.paymentRecoveryTick)
    },
  })
}
