// The checks for closing a bill on the guests' own table (D221, #1465): a whole bill paid there, a
// bill that changed since it was read, and an emptied bill closed without a payment. As in
// `checks-write.ts`, each sets the POS up through the waiter driver, runs one write and returns the
// problems it found. What a connector declares, it is held to. A harness that cannot feed a check of
// something declared is itself a problem here; what a POS's front end cannot do, or its connector
// does not read back, is named by `closeChecksNotRun`, which the suite lists as not run. Nothing is
// left out without a word. What no harness is asked to set up is listed at `BillChange`.

import { addMinor, ratioOfMinor, subtractMinor } from '../../../money'
import type { ServiceCapabilities } from '../capabilities'
import type { ServiceConnector } from '../connector'
import { type PosRef, samePosRef } from '../pos-ref'
import {
  billAsReadOf,
  EmptyResultSchema,
  type IsolatedHandle,
  type PayAndCloseRequest,
  PayAndCloseResultSchema,
  type PosBill,
  type TableBills,
  writeOutcomeSchema,
} from '../schemas'
import { describe, findBill, HOUR, outcomeProblems, readComplete } from './check-helpers'
import { type Check, kitContext, timed } from './checks-read'
import { isolationRoute, KIT_TIP_MINOR } from './checks-write'
import { type BillChange, KIT_MARGIN_MS, KIT_TIMINGS, type WriteHarness } from './harness'

const CloseOutcomeSchema = writeOutcomeSchema(PayAndCloseResultSchema)
const CloseEmptyOutcomeSchema = writeOutcomeSchema(EmptyResultSchema)

const BILL_CHANGES = [
  'free_line',
  'swapped_line',
  'same_line',
  'payment',
] as const satisfies readonly BillChange[]

/** Why this POS's front end cannot make a change, or null when it can. */
const cannotMake = (harness: WriteHarness, kind: BillChange): string | null =>
  kind === 'same_line' || kind === 'payment' ? (harness.waiter.cannotMake?.[kind] ?? null) : null

/** Whether a receipt on a closed bill would show: only then does its absence say anything. */
export const showsReceipts = (caps: ServiceCapabilities) =>
  caps.closeWithPaymentType && caps.readClosedBills && caps.receiptNumberOnClose

/**
 * The checks of what is declared that cannot run on this POS, each named with its reason. The suite
 * registers them as todos, so the test report shows them; the connector's own package tests them.
 */
export function closeChecksNotRun(harness: WriteHarness): string[] {
  const caps = harness.connector.capabilities
  const names: string[] = []
  const sameLine = cannotMake(harness, 'same_line')
  const payment = cannotMake(harness, 'payment')
  if (caps.closeRefusesChangedBill && sameLine !== null) {
    names.push(`a bill whose line changed its quantity is refused bill_changed (${sameLine})`)
  }
  if (caps.closeRefusesChangedBill && payment !== null) {
    names.push(`a bill staff took a payment on is refused bill_changed (${payment})`)
  }
  if (caps.closeEmptyBill && payment !== null) {
    names.push(`a bill with a payment and no lines is refused bill_not_empty (${payment})`)
  }
  if (caps.closeEmptyBill && !showsReceipts(caps)) {
    names.push('an empty bill closes with no receipt (no receipt number reads back here)')
  }
  return names
}

/** More writes than any close takes. */
const MOST_WRITES = 10

/**
 * Runs a close once for each write it makes, with staff's change landing just before that write,
 * and once more where the change comes too late. A change landing only before the first write would
 * be used up by any earlier one, and an unchecked last write would pass.
 */
async function beforeEachWrite(
  run: (nth: number) => Promise<{ readonly landed: boolean; readonly problems: string[] }>,
): Promise<string[]> {
  for (let nth = 1; nth <= MOST_WRITES; nth += 1) {
    const { landed, problems } = await run(nth)
    if (problems.length > 0) return problems.map((p) => `${p} (staff before write ${nth})`)
    if (!landed) return nth === 1 ? ["the harness never landed staff's change"] : []
  }
  return [`a close made more than ${MOST_WRITES} writes`]
}

/** The guests' own bill on their own table, as `payAndClose` names it. */
const ownBill = (table: PosRef, bill: PosBill): IsolatedHandle => ({ ref: bill.ref, table })

interface WholeBill {
  readonly table: PosRef
  readonly bill: PosBill
}

/** A bill of one line on a guests' own table, as the connector reads it. */
async function wholeBillSetUp(harness: WriteHarness): Promise<WholeBill | string> {
  await harness.pos.reset()
  return openWholeBill(harness, await harness.waiter.emptyTable())
}

async function openWholeBill(harness: WriteHarness, table: PosRef): Promise<WholeBill | string> {
  const now = kitContext(harness).now().getTime()
  const ref = await harness.waiter.openBill(table, {
    openedAt: new Date(now - HOUR),
    byRestro: true,
  })
  const before = await readComplete(harness, table)
  if (typeof before === 'string') return before
  const bill = findBill(before, ref)
  if (bill === undefined) return 'the opened bill does not read on its table'
  return { table, bill }
}

/** A close of the whole bill with one card payment, with the tip and the advance named. */
function wholeBillClose(
  table: PosRef,
  bill: PosBill,
  ref: string,
  extra: { readonly tipMinor?: number; readonly advanceMinor?: number } = {},
): PayAndCloseRequest {
  const { tipMinor = 0, advanceMinor } = extra
  const due = subtractMinor(subtractMinor(bill.totalMinor, bill.paidMinor), advanceMinor ?? 0)
  return {
    isolated: ownBill(table, bill),
    amountMinor: addMinor(due, tipMinor),
    tipMinor,
    ...(advanceMinor === undefined ? {} : { advanceMinor }),
    paymentType: null,
    ref,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * A whole bill is paid and closed on the guests' own table (D221 §1): the handle names their own
 * bill there, nothing is isolated first, and it reads, closes and refuses a second close as a
 * payment table's bill does. A POS that takes no payment from Restro may refuse it `not_supported`.
 */
export const ownTableCloseCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  const setUp = await wholeBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill } = setUp
  const read = await connector.readIsolated(ctx, ownBill(table, bill))
  if (!read.complete || read.value.bill === null || !same(read.value.bill.lines, bill.lines)) {
    return ["the guests' own bill does not read back by its handle"]
  }
  const close = wholeBillClose(table, bill, 'kit-own-close')
  const first = await connector.payAndClose(ctx, close)
  const problems = outcomeProblems(CloseOutcomeSchema, 'the close outcome', first)
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  if (
    first.kind === 'refused' &&
    first.refusal.code === 'not_supported' &&
    !connector.capabilities.closeWithPaymentType
  ) {
    if (!same(findBill(after, bill.ref), bill)) problems.push('a refused close changed the bill')
    return problems
  }
  if (first.kind !== 'done') {
    return [...problems, `closing the guests' own bill came back ${describe(first)}`]
  }
  if (findBill(after, bill.ref) !== undefined) problems.push('the paid bill is still on the table')
  const second = await connector.payAndClose(ctx, { ...close, ref: 'kit-own-close-2' })
  if (second.kind !== 'refused') {
    problems.push(`a second close came back ${describe(second)}, not refused`)
  }
  return problems
}

/** Undeclared: a close that carries the bill as it was read is refused before any write. */
export const changedBillUndeclaredCheck: Check<WriteHarness> = async (harness) => {
  const setUp = await wholeBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill } = setUp
  const callsBefore = harness.pos.calls().length
  const outcome = await harness.connector.payAndClose(kitContext(harness), {
    ...wholeBillClose(table, bill, 'kit-as-read'),
    billAsRead: billAsReadOf(bill),
  })
  const problems = outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome)
  if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
    problems.push(
      `closeRefusesChangedBill is not declared, but a close with the bill as read came back ${describe(outcome)}, not not_supported`,
    )
  }
  const wrote = harness.pos
    .calls()
    .slice(callsBefore)
    .filter((call) => call.write)
  return [...problems, ...wrote.map((call) => `a refused close wrote to the POS: ${call.name}`)]
}

/**
 * Declared: a bill that is as it was read closes; one that staff changed just before any of the
 * close's writes reached the POS is refused `bill_changed`, still open, with nothing closed or
 * recorded on it. None of the changes moves the bill's total, so comparing totals is not enough
 * (`BillChange`). The bill read again then closes: the refusal left nothing behind.
 */
export const changedBillCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const ctx = kitContext(harness)
  const change = harness.waiter.changeBillBeforeWrite
  if (change === undefined) {
    return ['closeRefusesChangedBill is declared, but the harness cannot change a bill']
  }
  const extras: { readonly tipMinor?: number; readonly advance?: true }[] = [
    {},
    ...(caps.recordTipOnClose ? [{ tipMinor: KIT_TIP_MINOR }] : []),
    ...(caps.advanceDiscountOnClose ? [{ advance: true as const }] : []),
  ]
  const closeAsRead = (
    table: PosRef,
    bill: PosBill,
    ref: string,
    { tipMinor, advance }: (typeof extras)[number],
  ) => {
    const due = subtractMinor(bill.totalMinor, bill.paidMinor)
    return connector.payAndClose(ctx, {
      ...wholeBillClose(table, bill, ref, {
        ...(tipMinor === undefined ? {} : { tipMinor }),
        ...(advance ? { advanceMinor: ratioOfMinor(due, 1, 2) } : {}),
      }),
      billAsRead: billAsReadOf(bill),
    })
  }

  const problems: string[] = []
  for (const kind of BILL_CHANGES) {
    if (cannotMake(harness, kind) !== null) continue
    for (const extra of extras) {
      const what = `${kind}${extra.tipMinor === undefined ? '' : ' with a tip'}${extra.advance ? ' with an advance' : ''}`
      const found = await beforeEachWrite(async (nth) => {
        const setUp = await wholeBillSetUp(harness)
        if (typeof setUp === 'string') return { landed: false, problems: [setUp] }
        const { table, bill } = setUp
        await openNeighbour(harness, table)
        const moved = await watchBills(harness, [table])
        if (typeof moved === 'string') return { landed: false, problems: [moved] }
        const armed = change.call(harness.waiter, bill.ref, kind, nth)
        const outcome = await closeAsRead(table, bill, 'kit-changed', extra)
        const landed = armed.landed()
        const wrong = outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome)
        if (!landed) {
          if (outcome.kind !== 'done') {
            wrong.push(`a bill that did not change came back ${describe(outcome)}, not closed`)
          }
          return { landed, problems: wrong }
        }
        if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_changed') {
          wrong.push(`the changed bill came back ${describe(outcome)}, not bill_changed`)
        } else if (outcome.refusal.scope !== 'bill') {
          wrong.push(`a changed bill was scoped to the ${outcome.refusal.scope}`)
        }
        wrong.push(...(await moved(bill.ref)))
        const after = await readComplete(harness, table)
        if (typeof after === 'string') return { landed, problems: [...wrong, after] }
        const now = findBill(after, bill.ref)
        if (now === undefined) {
          return { landed, problems: [...wrong, 'the changed bill is no longer open on the table'] }
        }
        wrong.push(...onlyTheChange(kind, bill, now))
        const again = await closeAsRead(table, now, 'kit-changed-again', extra)
        if (again.kind !== 'done') {
          wrong.push(`the bill read again came back ${describe(again)}, not closed`)
        }
        return { landed, problems: wrong }
      })
      problems.push(...found.map((problem) => `${what}: ${problem}`))
    }
  }
  return problems
}

/** After a refused close the bill holds the waiter's change and nothing of the close. */
function onlyTheChange(kind: BillChange, before: PosBill, now: PosBill): string[] {
  const problems: string[] = []
  const known = new Set(before.lines.map((line) => line.ref.pos))
  const added = now.lines.filter((line) => !known.has(line.ref.pos)).length
  const kept = now.lines.length - added
  const wantedNew = kind === 'free_line' || kind === 'swapped_line' ? 1 : 0
  const wantedKept = kind === 'swapped_line' ? before.lines.length - 1 : before.lines.length
  if (added !== wantedNew || kept !== wantedKept) {
    problems.push(
      `the bill holds ${kept} of its lines and ${added} new ones, not ${wantedKept} and ${wantedNew}`,
    )
  }
  const [first, was] = [now.lines[0], before.lines[0]]
  if (kind === 'same_line' && first?.quantity === was?.quantity) {
    problems.push("the harness did not change the line's quantity")
  }
  if (now.totalMinor !== before.totalMinor) {
    problems.push(`the bill's total went from ${before.totalMinor} to ${now.totalMinor}`)
  }
  if (kind === 'payment') {
    if (now.paidMinor <= before.paidMinor) problems.push("staff's payment does not read back")
  } else if (now.paidMinor !== before.paidMinor) {
    problems.push('a refused close recorded a payment')
  }
  return problems
}

/**
 * Reads every open bill on these tables, and later what a refused close did to them. A refusal
 * closes nothing and changes nothing, on the bill asked for and on every other: another bill there
 * is another party's. `except` is a bill the check itself lets staff change, or the one bill a
 * close that is not refused was for; `what` names that close in the problems.
 */
async function watchBills(
  harness: WriteHarness,
  tables: readonly PosRef[],
  what = 'a refused close',
): Promise<((except?: PosRef) => Promise<string[]>) | string> {
  const before: TableBills[] = []
  for (const table of tables) {
    const reading = await readComplete(harness, table)
    if (typeof reading === 'string') return reading
    before.push(reading)
  }
  return async (except) => {
    const problems: string[] = []
    for (const was of before) {
      const now = await readComplete(harness, was.table)
      if (typeof now === 'string') {
        problems.push(now)
        continue
      }
      for (const open of was.bills) {
        if (except !== undefined && samePosRef(open.ref, except)) continue
        const still = findBill(now, open.ref)
        if (still === undefined) problems.push(`${what} closed an open bill`)
        else if (!same(still, open)) problems.push(`${what} changed an open bill`)
      }
      if (now.bills.some(({ ref }) => findBill(was, ref) === undefined)) {
        problems.push(`${what} opened a bill`)
      }
    }
    return problems
  }
}

/** Another party's bill on the same table, where the POS can hold two. */
async function openNeighbour(harness: WriteHarness, table: PosRef): Promise<void> {
  if (!harness.connector.capabilities.severalBillsPerTable) return
  const openedAt = new Date(kitContext(harness).now().getTime() - HOUR)
  await harness.waiter.openBill(table, { openedAt, byRestro: false })
}

/**
 * Another party's bill on the same table with nothing left on it, as a payment leaves it. It has to
 * read open and empty before the check asks for anything, or watching it would show nothing.
 */
async function openEmptyNeighbour(harness: WriteHarness, table: PosRef): Promise<string | null> {
  const opened = await openWholeBill(harness, table)
  if (typeof opened === 'string') return opened
  const emptied = await emptyOut(harness, opened, 'kit-empty-out-neighbour')
  if (typeof emptied === 'string') return emptied
  const left = findBill(emptied.after, opened.bill.ref)
  return left !== undefined && left.lines.length === 0
    ? null
    : 'the emptied neighbour bill does not read open and empty'
}

interface EmptiedBill {
  readonly table: PosRef
  /** The bill as it read before its lines were taken off. */
  readonly bill: PosBill
  /** Where its lines went. */
  readonly isolated: IsolatedHandle
  readonly after: TableBills
}

/** A bill whose every line a payment took off it, by the route the POS declares. */
async function emptiedBillSetUp(harness: WriteHarness): Promise<EmptiedBill | string> {
  const setUp = await wholeBillSetUp(harness)
  return typeof setUp === 'string' ? setUp : emptyOut(harness, setUp)
}

async function emptyOut(
  harness: WriteHarness,
  { table, bill }: WholeBill,
  ref = 'kit-empty-out',
): Promise<EmptiedBill | string> {
  const route = isolationRoute(harness.connector.capabilities)
  const isolated = await harness.connector.isolateLines(kitContext(harness), {
    table,
    picks: bill.lines.map((line) => ({ bill: bill.ref, line: line.ref, quantity: line.quantity })),
    paymentTable: route === 'payment_table' ? await harness.waiter.paymentTable() : null,
    ref,
  })
  if (isolated.kind !== 'done') return `emptying the bill came back ${describe(isolated)}`
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return after
  return { table, bill, isolated: isolated.result.isolated, after }
}

/**
 * What the POS does with a bill whose last line is taken off, held to what is declared (D221 §2):
 * it closes by itself, or an outside app can close it and until then it reads open with no lines.
 * Neither declared claims nothing.
 */
export const emptiedBillCheck: Check<WriteHarness> = async (harness) => {
  const caps = harness.connector.capabilities
  if (!caps.emptiedBillClosesItself && !caps.closeEmptyBill) return []
  if (isolationRoute(caps) === 'none') {
    return ['an emptied bill is declared for a POS that can take no line off a bill']
  }
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const left = findBill(setUp.after, setUp.bill.ref)
  if (caps.emptiedBillClosesItself) {
    return left === undefined
      ? []
      : ['emptiedBillClosesItself is declared, but the emptied bill is still open']
  }
  if (left === undefined) {
    return ['closeEmptyBill is declared, but the emptied bill closed by itself']
  }
  return left.lines.length === 0
    ? []
    : [`the emptied bill still holds ${left.lines.length} line(s)`]
}

const NOT_OFFERED = 'closeEmptyBill is declared, but the connector does not offer it'

type CloseEmptyOutcome = Awaited<ReturnType<NonNullable<ServiceConnector['closeEmptyBill']>>>

const isBillChanged = (outcome: CloseEmptyOutcome) =>
  outcome.kind === 'refused' &&
  outcome.refusal.code === 'bill_changed' &&
  outcome.refusal.scope === 'bill'

/**
 * The two answers our contract allows for a bill already closed: `done`, or, from a connector that
 * cannot tell it from a bill the POS never had, the refusal of such a bill.
 */
const answersClosedBill = (outcome: CloseEmptyOutcome) =>
  outcome.kind === 'done' || isBillChanged(outcome)

/**
 * An empty bill closes, with no payment, and nothing on the bill its lines went to moves. Nor does
 * another party's empty bill on the same table, where the POS can hold two: only the bill asked for
 * closes.
 */
export const closeEmptyBillCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill, isolated } = setUp
  if (connector.capabilities.severalBillsPerTable) {
    const wrong = await openEmptyNeighbour(harness, table)
    if (wrong !== null) return [wrong]
  }
  const others = await watchBills(harness, [table], 'closing an empty bill')
  if (typeof others === 'string') return [others]
  const taken = await connector.readIsolated(ctx, isolated)
  const outcome = await connector.closeEmptyBill(ctx, {
    bill: bill.ref,
    table,
    ref: 'kit-close-empty',
  })
  const problems = outcomeProblems(CloseEmptyOutcomeSchema, 'the close outcome', outcome)
  if (outcome.kind !== 'done') {
    return [...problems, `closing an empty bill came back ${describe(outcome)}`]
  }
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  if (findBill(after, bill.ref) !== undefined) problems.push('the closed bill still reads as open')
  problems.push(...(await others(bill.ref)))
  if (!same(await connector.readIsolated(ctx, isolated), taken)) {
    problems.push('closing the empty bill changed the bill its lines went to')
  }
  const closedPayments = harness.waiter.closedPayments
  if (closedPayments === undefined) {
    return [
      ...problems,
      "closeEmptyBill is declared, but the harness cannot show a closed bill's payments",
    ]
  }
  const payments = await closedPayments.call(harness.waiter, bill.ref)
  if (payments === null) problems.push('the harness shows no closed bill where the bill closed')
  else if (payments.length > 0) problems.push('closing an empty bill recorded a payment')
  return problems
}

/**
 * No receipt for an empty bill, where a closed bill reads back with its receipt number. A paid bill
 * is read first: only where that one shows a receipt does an empty bill without one say anything.
 */
export const closeEmptyBillNoReceiptCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  if (connector.readClosedBill === undefined) {
    return ['readClosedBills is declared, but readClosedBill is missing']
  }
  const paid = await wholeBillSetUp(harness)
  if (typeof paid === 'string') return [paid]
  const payment = await connector.payAndClose(ctx, wholeBillClose(paid.table, paid.bill, 'kit-pay'))
  if (payment.kind !== 'done') return [`the payment came back ${describe(payment)}`]
  const receipt = await connector.readClosedBill(ctx, ownBill(paid.table, paid.bill))
  if (!receipt.complete || receipt.value === null) return ['a paid bill does not read back']
  if (receipt.value.receiptNumber === null) {
    return [
      'a paid bill reads back with no receipt number, though receiptNumberOnClose is declared',
    ]
  }
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill } = setUp
  const outcome = await connector.closeEmptyBill(ctx, {
    bill: bill.ref,
    table,
    ref: 'kit-close-empty',
  })
  if (outcome.kind !== 'done') return [`closing an empty bill came back ${describe(outcome)}`]
  const closed = await connector.readClosedBill(ctx, ownBill(table, bill))
  if (!closed.complete || closed.value === null) return ['the closed empty bill does not read back']
  return closed.value.receiptNumber === null ? [] : ['closing an empty bill printed a receipt']
}

/**
 * A bill already closed is `done`, or refused as one that is not there (`answersClosedBill`): under
 * the same reference, under another, and once it was paid, by Restro or, where Restro takes no
 * payment, by staff. The first close is `done` and nothing else. The paid bill is asked for after
 * the table has a new empty bill: its ref never closes that one, guests may be sitting at it.
 */
export const closeEmptyBillAgainCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const request = { bill: setUp.bill.ref, table: setUp.table, ref: 'kit-close-empty' }
  const problems: string[] = []
  for (const [what, ref] of [
    ['the first close', 'kit-close-empty'],
    ['a second close with the same reference', 'kit-close-empty'],
    ['a close of a closed bill with another reference', 'kit-close-empty-2'],
  ] as const) {
    const outcome = await connector.closeEmptyBill(ctx, { ...request, ref })
    problems.push(...outcomeProblems(CloseEmptyOutcomeSchema, what, outcome))
    if (outcome.kind !== 'done' && (what === 'the first close' || !isBillChanged(outcome))) {
      problems.push(`${what} came back ${describe(outcome)}, not done`)
    }
  }
  const paid = await wholeBillSetUp(harness)
  if (typeof paid === 'string') return [...problems, paid]
  if (connector.capabilities.closeWithPaymentType) {
    const close = wholeBillClose(paid.table, paid.bill, 'kit-pay')
    const payment = await connector.payAndClose(ctx, close)
    if (payment.kind !== 'done') {
      return [...problems, `the payment came back ${describe(payment)}, so no paid bill was closed`]
    }
  } else {
    // Restro takes no payment here: staff take it, before Restro asks.
    if (harness.waiter.closeBill === undefined) {
      return [
        ...problems,
        'closeEmptyBill is declared, but the harness cannot pay and close a bill',
      ]
    }
    await harness.waiter.closeBill(paid.bill.ref)
  }
  const wrong = await openEmptyNeighbour(harness, paid.table)
  if (wrong !== null) return [...problems, wrong]
  const others = await watchBills(harness, [paid.table], 'the close of a paid bill')
  if (typeof others === 'string') return [...problems, others]
  const outcome = await connector.closeEmptyBill(ctx, {
    bill: paid.bill.ref,
    table: paid.table,
    ref: 'kit-close-paid',
  })
  if (!answersClosedBill(outcome)) {
    problems.push(`a bill already paid and closed came back ${describe(outcome)}, not done`)
  }
  problems.push(...(await others()))
  return problems
}

/**
 * The ref of a closed bill means that bill and no other: a new empty bill on the same table stays
 * open and as it was. Guests may be sitting at it.
 */
export const closeEmptyBillClosedRefCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const old = await emptiedBillSetUp(harness)
  if (typeof old === 'string') return [old]
  const { table } = old
  const request = { bill: old.bill.ref, table, ref: 'kit-close-old' }
  const first = await connector.closeEmptyBill(ctx, request)
  if (first.kind !== 'done') return [`closing an empty bill came back ${describe(first)}`]
  const opened = await openWholeBill(harness, table)
  if (typeof opened === 'string') return [opened]
  const next = await emptyOut(harness, opened)
  if (typeof next === 'string') return [next]
  const problems: string[] = []
  for (const ref of ['kit-close-old', 'kit-close-old-2']) {
    const outcome = await connector.closeEmptyBill(ctx, { ...request, ref })
    if (!answersClosedBill(outcome)) {
      problems.push(`a bill already closed came back ${describe(outcome)}, not done`)
    }
  }
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  const untouched = next.after.bills.every((open) => same(findBill(after, open.ref), open))
  if (!untouched) {
    problems.push("a closed bill's ref closed or changed the new bill on the table")
  }
  return problems
}

/**
 * A bill the POS does not have is refused `bill_changed`, never `done`, and nothing moves: not on
 * the table named either. It is asked on a table with an empty open bill, then where the lines of
 * that bill went, so an open bill with lines is there too.
 */
export const closeEmptyBillUnknownCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  // A ref of this POS's own shape that names nothing: a bill opened, then the POS set back. It is
  // opened after everything the check opens again below, because a POS set back may give its next
  // bills the same ids.
  await harness.pos.reset()
  const first = await openWholeBill(harness, await harness.waiter.emptyTable())
  if (typeof first === 'string') return [first]
  const taken = await emptyOut(harness, first)
  if (typeof taken === 'string') return [taken]
  const gone = await openWholeBill(harness, await harness.waiter.emptyTable())
  if (typeof gone === 'string') return [gone]
  await harness.pos.reset()
  const emptied = await openWholeBill(harness, gone.table)
  if (typeof emptied === 'string') return [emptied]
  const left = await emptyOut(harness, emptied)
  if (typeof left === 'string') return [left]
  const paying = left.isolated.table
  const tables = samePosRef(paying, gone.table) ? [paying] : [gone.table, paying]
  const moved = await watchBills(harness, tables)
  if (typeof moved === 'string') return [moved]
  const digest = await harness.pos.digest?.()

  const problems: string[] = []
  for (const table of tables) {
    const reading = await readComplete(harness, table)
    if (typeof reading === 'string') return [...problems, reading]
    if (findBill(reading, gone.bill.ref) !== undefined) {
      return ['the harness gave a new bill the id of the one that is gone']
    }
    const outcome = await connector.closeEmptyBill(kitContext(harness), {
      bill: gone.bill.ref,
      table,
      ref: 'kit-close-unknown',
    })
    problems.push(...outcomeProblems(CloseEmptyOutcomeSchema, 'the close outcome', outcome))
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_changed') {
      problems.push(`a bill the POS does not have came back ${describe(outcome)}, not bill_changed`)
    } else if (outcome.refusal.scope !== 'bill') {
      problems.push(`a bill the POS does not have was scoped to the ${outcome.refusal.scope}`)
    }
  }
  problems.push(...(await moved()))
  if ((await harness.pos.digest?.()) !== digest) {
    problems.push('closing a bill the POS does not have changed the POS')
  }
  return problems
}

/**
 * A bill with anything on it is refused `bill_not_empty` and left as it was: one with an ordinary
 * line, and an emptied one onto which staff put a line at 0.00, or took a payment, just before any
 * of the close's writes reached the POS.
 */
export const closeBillWithLinesCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  const closeEmptyBill = connector.closeEmptyBill
  if (closeEmptyBill === undefined) return [NOT_OFFERED]
  const change = harness.waiter.changeBillBeforeWrite
  if (change === undefined) {
    return ['closeEmptyBill is declared, but the harness cannot change a bill']
  }
  const closeEmpty = (bill: PosRef, table: PosRef) =>
    closeEmptyBill.call(connector, ctx, { bill, table, ref: 'kit-close-lines' })
  const notEmpty = async (
    what: string,
    table: PosRef,
    bill: PosRef,
    outcome: Awaited<ReturnType<typeof closeEmpty>>,
    wanted: (now: PosBill) => boolean,
  ) => {
    const found = outcomeProblems(CloseEmptyOutcomeSchema, what, outcome)
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_not_empty') {
      found.push(`${what} came back ${describe(outcome)}, not bill_not_empty`)
    }
    const after = await readComplete(harness, table)
    if (typeof after === 'string') return [...found, after]
    const now = findBill(after, bill)
    if (now === undefined) found.push(`${what} is no longer open on the table`)
    else if (!wanted(now)) found.push(`${what} was changed by a refused close`)
    return found
  }

  const full = await wholeBillSetUp(harness)
  if (typeof full === 'string') return [full]
  await openNeighbour(harness, full.table)
  const moved = await watchBills(harness, [full.table])
  if (typeof moved === 'string') return [moved]
  const refusal = await closeEmpty(full.bill.ref, full.table)
  const problems = await notEmpty('a bill with a line', full.table, full.bill.ref, refusal, (now) =>
    same(now, full.bill),
  )
  problems.push(...(await moved(full.bill.ref)))

  const late: { kind: BillChange; what: string; wanted: (now: PosBill) => boolean }[] = [
    {
      kind: 'free_line',
      what: 'an emptied bill with a new line at 0.00',
      wanted: (now) => now.lines.length === 1 && now.totalMinor === 0 && now.paidMinor === 0,
    },
    {
      kind: 'payment',
      what: 'an emptied bill with a payment on it',
      wanted: (now) => now.lines.length === 0 && now.paidMinor > 0,
    },
  ]
  for (const { kind, what, wanted } of late) {
    if (cannotMake(harness, kind) !== null) continue
    problems.push(
      ...(await beforeEachWrite(async (nth) => {
        const emptied = await emptiedBillSetUp(harness)
        if (typeof emptied === 'string') return { landed: false, problems: [emptied] }
        const { table, bill, isolated } = emptied
        await openNeighbour(harness, table)
        const paying = isolated.table
        const tables = samePosRef(paying, table) ? [table] : [table, paying]
        const others = await watchBills(harness, tables)
        if (typeof others === 'string') return { landed: false, problems: [others] }
        const armed = change.call(harness.waiter, bill.ref, kind, nth)
        const outcome = await closeEmpty(bill.ref, table)
        if (armed.landed()) {
          const found = await notEmpty(what, table, bill.ref, outcome, wanted)
          return { landed: true, problems: [...found, ...(await others(bill.ref))] }
        }
        return {
          landed: false,
          problems:
            outcome.kind === 'done'
              ? []
              : [`closing an empty bill came back ${describe(outcome)}, not done`],
        }
      })),
    )
  }
  return problems
}

/**
 * A bill that is not on the table named is refused `bill_changed`, and every open bill stays as it
 * was, on its own table and on the one named. The table named holds a bill with a line, then the
 * lines a payment took, then an empty bill. For that last one the bill asked for has a line itself,
 * so `bill_not_empty` is as true an answer.
 */
export const closeEmptyBillWrongTableCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill, isolated } = setUp
  const full = await openWholeBill(harness, await harness.waiter.emptyTable())
  if (typeof full === 'string') return [full]
  if (samePosRef(full.table, table)) return ['the harness calls a table with an open bill empty']
  const paying = samePosRef(isolated.table, table) ? [] : [isolated.table]
  const moved = await watchBills(harness, [table, full.table, ...paying])
  if (typeof moved === 'string') return [moved]

  const problems: string[] = []
  for (const [asked, named] of [
    [bill, full.table],
    ...paying.map((payment) => [bill, payment] as const),
    [full.bill, table],
  ] as const) {
    const outcome = await connector.closeEmptyBill(kitContext(harness), {
      bill: asked.ref,
      table: named,
      ref: 'kit-close-elsewhere',
    })
    problems.push(...outcomeProblems(CloseEmptyOutcomeSchema, 'the close outcome', outcome))
    const hasLine = asked === full.bill
    const right =
      isBillChanged(outcome) ||
      (hasLine && outcome.kind === 'refused' && outcome.refusal.code === 'bill_not_empty')
    if (!right) {
      problems.push(
        `closing a bill on the wrong table came back ${describe(outcome)}, not bill_changed`,
      )
    }
  }
  return [...problems, ...(await moved())]
}

/**
 * The close lands and its answer never comes: `unknown` within the write timeout, never `refused`
 * (D115). A reading then tells the truth, and closing again is answered as any closed bill is.
 */
export const closeEmptyBillNoAnswerCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  if (harness.faults.stallNextWrite === undefined) {
    return ['closeEmptyBill is declared, but the harness cannot stall one write']
  }
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const request = { bill: setUp.bill.ref, table: setUp.table, ref: 'kit-close-hangs' }
  const callsBefore = harness.pos.calls().length
  harness.faults.stallNextWrite()
  const { value, ms } = await timed(async () => connector.closeEmptyBill?.(ctx, request))
  const problems = outcomeProblems(CloseEmptyOutcomeSchema, 'the close outcome', value)
  if (value?.kind !== 'unknown') {
    problems.push(`a close with no answer came back ${value ? describe(value) : 'empty'}`)
  }
  if (ms > KIT_TIMINGS.writeTimeoutMs + KIT_MARGIN_MS) {
    problems.push(`a close with no answer took ${Math.round(ms)} ms: it ignores the write timeout`)
  }
  const writes = harness.pos
    .calls()
    .slice(callsBefore)
    .filter((call) => call.write)
  if (writes.length !== 1)
    problems.push(`a close with no answer was written ${writes.length} times`)
  const after = await readComplete(harness, setUp.table)
  if (typeof after === 'string') return [...problems, after]
  if (findBill(after, setUp.bill.ref) !== undefined) {
    problems.push('the close landed, but the table still reads the bill as open')
  }
  const again = await connector.closeEmptyBill(ctx, request)
  if (!answersClosedBill(again))
    problems.push(`closing again came back ${describe(again)}, not done`)
  return problems
}
