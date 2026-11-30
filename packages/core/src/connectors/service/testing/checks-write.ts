// The write checks (#51 design §5, "Adding lines", "Timeouts", "The payment route"; D115,
// D124 §2 and §3). Each sets the POS up through the waiter driver, runs one write and returns
// the problems it found. "Adds to the oldest bill" is conditional on the declared capabilities:
// the expected answer is what `chooseTargetBill` says for that declaration.

import { addMinor, ratioOfMinor, subtractMinor } from '../../../money'
import type { ServiceCapabilities } from '../capabilities'
import type { ServiceConnector } from '../connector'
import { closeProof } from '../landed'
import { type PosRef, posRef, samePosRef } from '../pos-ref'
import {
  type AddLinesRequest,
  AddLinesResultSchema,
  type BillLine,
  type ClosePayment,
  EmptyResultSchema,
  IsolatedBillSchema,
  type IsolatedHandle,
  type IsolateLinesRequest,
  IsolateLinesResultSchema,
  PayAndCloseResultSchema,
  type PosBill,
  readingSchema,
  type TableBills,
  type WriteOutcome,
  writeOutcomeSchema,
} from '../schemas'
import { chooseTargetBill, type TargetBill } from '../target-bill'
import { type Check, kitContext, timed } from './checks-read'
import { KIT_MARGIN_MS, KIT_TIMINGS, type WriteHarness } from './harness'

const AddOutcomeSchema = writeOutcomeSchema(AddLinesResultSchema)
const IsolateOutcomeSchema = writeOutcomeSchema(IsolateLinesResultSchema)
const CloseOutcomeSchema = writeOutcomeSchema(PayAndCloseResultSchema)
const UndoOutcomeSchema = writeOutcomeSchema(EmptyResultSchema)
const IsolatedReadingSchema = readingSchema(IsolatedBillSchema)

const HOUR = 3_600_000

/** The kit's service day: it started two hours before the harness's now. */
function serviceDayStart(harness: WriteHarness): Date {
  return new Date(kitContext(harness).now().getTime() - 2 * HOUR)
}

async function addRequest(
  harness: WriteHarness,
  table: PosRef,
  excludeBills: readonly PosRef[] = [],
): Promise<AddLinesRequest> {
  return {
    table,
    lines: [{ item: await harness.waiter.sellableItem(), quantity: '2', options: [], note: null }],
    ref: `kit-${Math.random().toString(36).slice(2, 10)}`,
    serviceDayStartsAt: serviceDayStart(harness).toISOString(),
    excludeBills: [...excludeBills],
  }
}

async function readComplete(harness: WriteHarness, table: PosRef): Promise<TableBills | string> {
  const reading = await harness.connector.readTable(kitContext(harness), table)
  return reading.complete ? reading.value : `the table read incomplete: ${reading.reason}`
}

function outcomeProblems(
  schema: { safeParse(v: unknown): { success: boolean; error?: unknown } },
  label: string,
  outcome: unknown,
): string[] {
  const parsed = schema.safeParse(outcome)
  return parsed.success ? [] : [`${label} does not match its schema: ${String(parsed.error)}`]
}

/**
 * Sets a table up, places one sent order, and compares what happened with the platform's rule for the
 * declared capabilities: joined the right POS bill, opened one, or refused `needs_first_item`.
 */
async function targetCheck(
  harness: WriteHarness,
  setUp: (table: PosRef) => Promise<{ readonly exclude?: readonly PosRef[] }>,
): Promise<string[]> {
  await harness.pos.reset()
  const table = await harness.waiter.emptyTable()
  const { exclude = [] } = await setUp(table)
  const before = await readComplete(harness, table)
  if (typeof before === 'string') return [before]
  const expected: TargetBill = chooseTargetBill({
    bills: before.bills,
    capabilities: harness.connector.capabilities,
    serviceDayStartsAt: serviceDayStart(harness),
    excludeBills: exclude,
  })
  const request = await addRequest(harness, table, exclude)
  const outcome = await harness.connector.addLines(kitContext(harness), request)
  const problems = outcomeProblems(AddOutcomeSchema, 'the add outcome', outcome)
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  const lineCount = (bills: TableBills, ref: PosRef) =>
    bills.bills.find((bill) => bill.ref.pos === ref.pos)?.lines.length ?? 0

  if (expected.kind === 'refuse') {
    if (outcome.kind !== 'refused' || outcome.refusal.code !== expected.code) {
      problems.push(`expected a refusal ${expected.code}, got ${describe(outcome)}`)
    }
    if (JSON.stringify(after) !== JSON.stringify(before))
      problems.push('a refused add changed the table')
    return problems
  }
  if (outcome.kind !== 'done')
    return [...problems, `expected the sent order added, got ${describe(outcome)}`]
  if (expected.kind === 'join') {
    if (outcome.result.opened)
      problems.push('the sent order opened a new POS bill instead of joining one')
    if (outcome.result.bill !== null && outcome.result.bill.pos !== expected.bill.pos) {
      problems.push(`the sent order joined ${outcome.result.bill.pos}, not ${expected.bill.pos}`)
    }
    if (
      lineCount(after, expected.bill) !==
      lineCount(before, expected.bill) + request.lines.length
    ) {
      problems.push(`the sent order's lines are not on ${expected.bill.pos}`)
    }
    for (const bill of before.bills) {
      if (bill.ref.pos !== expected.bill.pos && lineCount(after, bill.ref) !== bill.lines.length) {
        problems.push(`the sent order touched ${bill.ref.pos} as well`)
      }
    }
  } else {
    if (!outcome.result.opened) problems.push('the sent order did not say it opened a POS bill')
    if (after.bills.length !== before.bills.length + 1) problems.push('no new POS bill appeared')
    for (const bill of before.bills) {
      if (lineCount(after, bill.ref) !== bill.lines.length) {
        problems.push(`opening a bill also touched ${bill.ref.pos}`)
      }
    }
  }
  return problems
}

function describe(outcome: WriteOutcome<unknown>): string {
  return outcome.kind === 'refused' ? `refused ${outcome.refusal.code}` : outcome.kind
}

/** An empty table: open a POS bill where "first items open a bill", else `needs_first_item`. */
export const emptyTableCheck: Check<WriteHarness> = (harness) =>
  targetCheck(harness, async () => ({}))

/** Two POS bills of tonight opened by Restro: the sent order joins the oldest (D115). */
export const oldestBillCheck: Check<WriteHarness> = (harness) =>
  targetCheck(harness, async (table) => {
    const now = kitContext(harness).now().getTime()
    await harness.waiter.openBill(table, { openedAt: new Date(now - HOUR), byRestro: true })
    if (harness.connector.capabilities.severalBillsPerTable) {
      await harness.waiter.openBill(table, { openedAt: new Date(now - HOUR / 2), byRestro: true })
    }
    return {}
  })

/** A staff-opened bill only: joined where "add to a staff-opened bill", else never (D124 §3). */
export const staffBillCheck: Check<WriteHarness> = (harness) =>
  targetCheck(harness, async (table) => {
    const now = kitContext(harness).now().getTime()
    await harness.waiter.openBill(table, { openedAt: new Date(now - HOUR), byRestro: false })
    return {}
  })

/** A POS bill from before the service day is never joined (D124 §2), where opening times are read. */
export const yesterdaysBillCheck: Check<WriteHarness> = async (harness) => {
  if (!harness.connector.capabilities.billOpeningTime) return []
  return targetCheck(harness, async (table) => {
    const now = kitContext(harness).now().getTime()
    await harness.waiter.openBill(table, { openedAt: new Date(now - 20 * HOUR), byRestro: true })
    return {}
  })
}

/** A POS bill under payment is never joined by a send (verification fix 7+8). */
export const excludedBillCheck: Check<WriteHarness> = (harness) =>
  targetCheck(harness, async (table) => {
    const now = kitContext(harness).now().getTime()
    const first = await harness.waiter.openBill(table, {
      openedAt: new Date(now - HOUR),
      byRestro: true,
    })
    return { exclude: [first] }
  })

/** The chosen POS bill closes just before the write: a definite "no" about that bill. */
export const closedBillCheck: Check<WriteHarness> = async (harness) => {
  const closeBefore = harness.waiter.closeBillBeforeNextWrite
  if (closeBefore === undefined) return []
  await harness.pos.reset()
  const table = await harness.waiter.emptyTable()
  const now = kitContext(harness).now().getTime()
  const bill = await harness.waiter.openBill(table, {
    openedAt: new Date(now - HOUR),
    byRestro: true,
  })
  closeBefore.call(harness.waiter, bill)
  const outcome = await harness.connector.addLines(
    kitContext(harness),
    await addRequest(harness, table),
  )
  const problems = outcomeProblems(AddOutcomeSchema, 'the add outcome', outcome)
  if (outcome.kind !== 'refused')
    return [...problems, `a sent order onto a closed bill came back ${outcome.kind}`]
  if (!['bill_closed', 'bill_locked'].includes(outcome.refusal.code)) {
    problems.push(`a closed bill was refused as ${outcome.refusal.code}`)
  }
  if (outcome.refusal.scope !== 'bill')
    problems.push(`a closed bill was scoped to the ${outcome.refusal.scope}`)
  return problems
}

/**
 * Writes hang while reads answer: the sent order reaches the POS, answers `unknown` within the write
 * timeout, never `refused`, and is written exactly once, also through the read-back window after
 * it answered (D115: read back, never sent twice).
 */
export const writeTimeoutCheck: Check<WriteHarness> = async (harness) => {
  await harness.pos.reset()
  const table = await harness.waiter.emptyTable()
  const now = kitContext(harness).now().getTime()
  await harness.waiter.openBill(table, { openedAt: new Date(now - HOUR), byRestro: true })
  const request = await addRequest(harness, table)
  const callsBefore = harness.pos.calls().length
  harness.faults.stallWrites()
  const { value, ms } = await timed(() => harness.connector.addLines(kitContext(harness), request))
  const problems = outcomeProblems(AddOutcomeSchema, 'the add outcome', value)
  if (value.kind !== 'unknown')
    problems.push(`a stalled sent order answered ${describe(value)}, not unknown`)
  if (ms > KIT_TIMINGS.writeTimeoutMs + KIT_MARGIN_MS) {
    problems.push(`a stalled sent order took ${Math.round(ms)} ms: it ignores the write timeout`)
  }
  await new Promise((resolve) => setTimeout(resolve, KIT_TIMINGS.readBackWindowMs))
  const writes = harness.pos
    .calls()
    .slice(callsBefore)
    .filter((call) => call.write)
  if (writes.length === 0) {
    problems.push('the stalled sent order never reached the POS: no write was attempted')
  } else if (writes.length > 1) {
    problems.push(
      `a stalled sent order was written ${writes.length} times: ${writes.map((w) => w.name).join(', ')}`,
    )
  }
  return problems
}

/**
 * How the declared capabilities isolate a guest's lines (D122 §8, fix 7+8): split them off onto
 * a second bill of the same table, move them to a payment table at a one-bill POS, or not at all.
 */
export type IsolationRoute = 'split' | 'payment_table' | 'none'

export function isolationRoute(capabilities: ServiceCapabilities): IsolationRoute {
  if (capabilities.severalBillsPerTable) return 'split'
  if (capabilities.moveLinesToTable) return 'payment_table'
  return 'none'
}

const total = (bills: TableBills | null) =>
  bills === null ? 0 : bills.bills.reduce((sum, bill) => sum + bill.totalMinor, 0)
const lineKey = (line: BillLine) => `${line.item?.pos ?? '-'}|${line.quantity}|${line.amountMinor}`
const keys = (lines: readonly BillLine[]) => lines.map(lineKey).sort()
const findBill = (bills: TableBills, ref: PosRef): PosBill | undefined =>
  bills.bills.find((bill) => samePosRef(bill.ref, ref))

interface PaymentSetUp {
  readonly table: PosRef
  readonly before: TableBills
  readonly bill: PosBill
  readonly line: BillLine
}

/** The payment route set up: a bill with one line, then Restro's sent order of two of one item. */
async function paymentSetUp(harness: WriteHarness): Promise<PaymentSetUp | string> {
  await harness.pos.reset()
  const ctx = kitContext(harness)
  const table = await harness.waiter.emptyTable()
  const now = ctx.now().getTime()
  await harness.waiter.openBill(table, { openedAt: new Date(now - HOUR), byRestro: true })
  const request = await addRequest(harness, table)
  const add = await harness.connector.addLines(ctx, request)
  if (add.kind !== 'done')
    return `setting up the payment route: the sent order came back ${describe(add)}`
  const before = await readComplete(harness, table)
  if (typeof before === 'string') return before
  const item = request.lines[0]?.item
  for (const bill of before.bills) {
    const line = bill.lines.find(
      (l) =>
        l.item !== null && item !== undefined && samePosRef(l.item, item) && l.quantity === '2',
    )
    if (line !== undefined) return { table, before, bill, line }
  }
  return "setting up the payment route: the sent order's line is not on the table"
}

/** Reads the real table, and the payment table where the route moves lines there. */
async function readRoute(
  harness: WriteHarness,
  table: PosRef,
  paymentTable: PosRef | null,
): Promise<{ readonly real: TableBills; readonly payment: TableBills | null } | string> {
  const real = await readComplete(harness, table)
  if (typeof real === 'string') return real
  if (paymentTable === null) return { real, payment: null }
  const payment = await readComplete(harness, paymentTable)
  if (typeof payment === 'string') return payment
  return { real, payment }
}

/**
 * The payment route (part 2, conformance-tested now), by the declared capabilities:
 *   - isolating moves exactly the pick: the table's total is unchanged, the original bill lost
 *     exactly the picked part and the isolated bill holds exactly it (a move, never a copy);
 *   - a split-off bill that reads on the real table is under payment, so no send joins it;
 *   - part of a line's quantity is isolated only where declared, else refused `not_supported`;
 *   - undo restores the real table's total; a close succeeds once and a second is refused;
 *   - where the POS can isolate neither way, isolating is refused `not_supported`.
 */
export const paymentRouteCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const ctx = kitContext(harness)
  const setUp = await paymentSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, before, bill, line } = setUp
  const route = isolationRoute(caps)
  const paymentTable = route === 'payment_table' ? await harness.waiter.paymentTable() : null
  if (route === 'payment_table' && paymentTable === null) {
    return ['moveLinesToTable is declared, but the harness gives no payment table']
  }
  const part = caps.movePartOfLineQuantity
  const isolateRequest: IsolateLinesRequest = {
    table,
    picks: [{ bill: bill.ref, line: line.ref, quantity: part ? '1' : line.quantity }],
    paymentTable,
    ref: 'kit-isolate',
  }
  const problems: string[] = []

  const refusedAsUnsupported = async (request: IsolateLinesRequest, why: string) => {
    const outcome = await connector.isolateLines(ctx, request)
    problems.push(...outcomeProblems(IsolateOutcomeSchema, 'the isolate outcome', outcome))
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
      problems.push(`${why}, but isolating came back ${describe(outcome)}, not not_supported`)
    }
    const after = await readRoute(harness, table, paymentTable)
    if (typeof after === 'string') problems.push(after)
    else if (JSON.stringify(after.real) !== JSON.stringify(before)) {
      problems.push(`${why}, but isolating changed the table`)
    }
  }
  if (route === 'none') {
    await refusedAsUnsupported(
      isolateRequest,
      'neither severalBillsPerTable nor moveLinesToTable is declared',
    )
    return problems
  }
  if (!part) {
    await refusedAsUnsupported(
      { ...isolateRequest, picks: [{ bill: bill.ref, line: line.ref, quantity: '1' }] },
      'movePartOfLineQuantity is not declared',
    )
  }

  const isolated = await connector.isolateLines(ctx, isolateRequest)
  problems.push(...outcomeProblems(IsolateOutcomeSchema, 'the isolate outcome', isolated))
  if (isolated.kind !== 'done') return [...problems, `isolating came back ${describe(isolated)}`]
  const handle: IsolatedHandle = isolated.result.isolated
  const handleTable = route === 'split' ? table : paymentTable
  if (handleTable !== null && !samePosRef(handle.table, handleTable)) {
    problems.push(`the isolated bill is on ${handle.table.pos}, not ${handleTable.pos}`)
  }

  const back = await connector.readIsolated(ctx, handle)
  problems.push(...outcomeProblems(IsolatedReadingSchema, 'the isolated reading', back))
  if (!back.complete || back.value.bill === null) {
    return [...problems, 'the isolated bill did not read back']
  }
  const isolatedLines = back.value.bill.lines
  const isolatedAmount = isolatedLines.reduce((sum, l) => sum + l.amountMinor, 0)
  const item = line.item?.pos ?? '-'
  const picked = part ? `${item}|1|${isolatedAmount}` : lineKey(line)
  if (JSON.stringify(keys(isolatedLines)) !== JSON.stringify([picked])) {
    problems.push(
      `the isolated bill holds ${keys(isolatedLines).join(', ')}, not exactly the pick ${picked}`,
    )
  }

  const moved = await readRoute(harness, table, paymentTable)
  if (typeof moved === 'string') return [...problems, moved]
  const movedTotal = total(moved.real) + total(moved.payment)
  if (movedTotal !== total(before)) {
    problems.push(
      `isolating changed the total from ${total(before)} to ${movedTotal}: the lines were copied, not moved`,
    )
  }
  const remainder = part ? [`${item}|1|${line.amountMinor - isolatedAmount}`] : []
  const wanted = [...bill.lines.filter((l) => l !== line).map(lineKey), ...remainder].sort()
  const original = findBill(moved.real, bill.ref)
  const left = original === undefined ? [] : keys(original.lines)
  if (JSON.stringify(left) !== JSON.stringify(wanted)) {
    problems.push(
      `after isolating, the original bill holds ${left.join(', ') || 'nothing'}, not ${wanted.join(', ') || 'nothing'}`,
    )
  }
  const onTable = findBill(moved.real, handle.ref)
  if (onTable !== undefined && !onTable.paymentInFlight) {
    problems.push('the isolated bill reads on the real table without paymentInFlight')
  }

  const undo = await connector.undoIsolate(ctx, { isolated: handle, table, ref: 'kit-undo' })
  problems.push(...outcomeProblems(UndoOutcomeSchema, 'the undo outcome', undo))
  if (undo.kind !== 'done') return [...problems, `undoing came back ${describe(undo)}`]
  const restored = await readRoute(harness, table, paymentTable)
  if (typeof restored === 'string') return [...problems, restored]
  if (total(restored.real) !== total(before)) {
    problems.push(`undo left the table at ${total(restored.real)}, not ${total(before)}`)
  }
  if (total(restored.payment) !== 0) problems.push('undo left lines on the payment table')

  const again = await connector.isolateLines(ctx, { ...isolateRequest, ref: 'kit-isolate-2' })
  if (again.kind !== 'done') return [...problems, `isolating again came back ${describe(again)}`]
  const close = {
    isolated: again.result.isolated,
    amountMinor: isolatedAmount,
    tipMinor: 0,
    paymentType: null,
    ref: 'kit-close',
  }
  const first = await connector.payAndClose(ctx, close)
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close outcome', first))
  if (first.kind !== 'done') return [...problems, `the close came back ${describe(first)}`]
  if (!caps.receiptNumberOnClose && first.result.receiptNumber !== null) {
    problems.push('the close gives a receipt number, but receiptNumberOnClose is not declared')
  }
  const second = await connector.payAndClose(ctx, { ...close, ref: 'kit-close-2' })
  if (second.kind !== 'refused')
    problems.push(`a second close came back ${describe(second)}, not refused`)
  return problems
}

/**
 * One payment over several tables of a linked group (D160 §2, #542), where the POS moves lines to a
 * payment table: each table's picks are isolated on their own, the later ones `into` the bill the
 * first made, and an undo puts each line back on its own table. The kit takes two lines of one
 * table, as two isolates, since the POS does not tell the tables a move comes from apart:
 *   - the second isolate joins the first one's bill: one bill on the payment table, holding both;
 *   - an undo that names one line moves exactly it back, and the bill keeps the other;
 *   - the undo of the rest empties the payment table and restores the real table's total.
 */
export const groupIsolateCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  const setUp = await paymentSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, before, bill, line } = setUp
  const other = bill.lines.find((l) => !samePosRef(l.ref, line.ref))
  if (other === undefined) return ['setting up the group payment: the bill has one line']
  const paymentTable = await harness.waiter.paymentTable()
  if (paymentTable === null) {
    return ['moveLinesToTable is declared, but the harness gives no payment table']
  }
  const problems: string[] = []
  const first = await connector.isolateLines(ctx, {
    table,
    picks: [{ bill: bill.ref, line: line.ref, quantity: line.quantity }],
    paymentTable,
    ref: 'kit-group-1',
  })
  problems.push(...outcomeProblems(IsolateOutcomeSchema, 'the first isolate outcome', first))
  if (first.kind !== 'done') return [...problems, `isolating came back ${describe(first)}`]
  const handle = first.result.isolated
  const second = await connector.isolateLines(ctx, {
    table,
    picks: [{ bill: bill.ref, line: other.ref, quantity: other.quantity }],
    paymentTable,
    into: handle,
    ref: 'kit-group-2',
  })
  problems.push(...outcomeProblems(IsolateOutcomeSchema, 'the joining isolate outcome', second))
  if (second.kind !== 'done') {
    return [...problems, `isolating into the bill came back ${describe(second)}`]
  }
  if (!samePosRef(second.result.isolated.ref, handle.ref)) {
    problems.push(
      `the joining isolate made bill ${second.result.isolated.ref.pos}, not ${handle.ref.pos}`,
    )
  }
  const joined = await readComplete(harness, paymentTable)
  if (typeof joined === 'string') return [...problems, joined]
  const held = findBill(joined, handle.ref)
  if (joined.bills.length !== 1 || held === undefined) {
    problems.push(`the payment table holds ${joined.bills.length} bills, not the one joined`)
  } else if (JSON.stringify(keys(held.lines)) !== JSON.stringify(keys([line, other]))) {
    problems.push(`the joined bill holds ${keys(held.lines).join(', ')}, not both picks`)
  }

  const one = await connector.undoIsolate(ctx, {
    isolated: handle,
    table,
    lines: [line.ref],
    ref: 'kit-group-undo-1',
  })
  problems.push(...outcomeProblems(UndoOutcomeSchema, 'the undo of one line', one))
  if (one.kind !== 'done') return [...problems, `undoing one line came back ${describe(one)}`]
  const half = await readComplete(harness, paymentTable)
  if (typeof half === 'string') return [...problems, half]
  const left = findBill(half, handle.ref)
  if (left === undefined || JSON.stringify(keys(left.lines)) !== JSON.stringify(keys([other]))) {
    problems.push('an undo naming one line did not move exactly that line back')
  }
  const rest = await connector.undoIsolate(ctx, {
    isolated: handle,
    table,
    ref: 'kit-group-undo-2',
  })
  if (rest.kind !== 'done') return [...problems, `undoing the rest came back ${describe(rest)}`]
  const restored = await readRoute(harness, table, paymentTable)
  if (typeof restored === 'string') return [...problems, restored]
  if (total(restored.real) !== total(before)) {
    problems.push(`the undo left the table at ${total(restored.real)}, not ${total(before)}`)
  }
  if (total(restored.payment) !== 0) problems.push('the undo left lines on the payment table')
  return problems
}

/** The tip the kit gives: odd on purpose, so a tip read as a fraction or rounded shows. */
export const KIT_TIP_MINOR = 137

/** What `lines` holds beyond `base`, line by line (item, quantity, amount). */
function extraLines(lines: readonly BillLine[], base: readonly BillLine[]): BillLine[] {
  const left = base.map(lineKey)
  return lines.filter((line) => {
    const at = left.indexOf(lineKey(line))
    if (at === -1) return true
    left.splice(at, 1)
    return false
  })
}

/**
 * A tip on close (D127, design §10), on a bill isolated as the payment route does it:
 *   - where `recordTipOnClose` is declared, the close is done, and the closed bill (as the waiter
 *     sees it) holds the isolated lines plus at most one tip line of exactly the tip, with a total
 *     of lines plus tip; nothing of the tip lands on the real table;
 *   - undeclared, a tip above 0 is refused `not_supported` and nothing reaches the POS.
 */
export const tipOnCloseCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const setUp = await tipSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const callsBefore = harness.pos.calls().length
  const outcome = await connector.payAndClose(kitContext(harness), tipClose(setUp, 'kit-close-tip'))
  const problems = outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome)

  if (!connector.capabilities.recordTipOnClose) {
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
      problems.push(
        `recordTipOnClose is not declared, but a close with a tip came back ${describe(outcome)}, not not_supported`,
      )
    }
    const wrote = harness.pos
      .calls()
      .slice(callsBefore)
      .filter((call) => call.write)
    for (const call of wrote) problems.push(`a refused tip still wrote to the POS: ${call.name}`)
    return problems
  }

  if (outcome.kind !== 'done') {
    return [...problems, `the close with a tip came back ${describe(outcome)}`]
  }
  return [...problems, ...(await closedWithTipProblems(harness, setUp))]
}

/**
 * A booking's prepayment taken off the bill on close (D181, #682), on a bill isolated as the
 * payment route does it:
 *   - `advanceDiscountOnClose` is declared only with `readClosedBills`: the last check reads the
 *     closed bill back to confirm the discount;
 *   - where it is declared, a close carrying an advance is done, the closed bill (as the waiter
 *     sees it) holds the isolated lines plus one discount line of exactly minus the advance, its
 *     total the lines less the advance, and the connector's own read of the closed bill reports
 *     exactly that advance;
 *   - undeclared, an advance above 0 is refused `not_supported` and nothing reaches the POS.
 */
export const advanceOnCloseCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  if (caps.advanceDiscountOnClose && !caps.readClosedBills) {
    return ['advanceDiscountOnClose is declared without readClosedBills']
  }
  const setUp = await tipSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  // An advance below the lines: half of them, rounded down, at least 1.
  const advanceMinor = Math.max(1, Math.floor(setUp.linesMinor / 2))
  const callsBefore = harness.pos.calls().length
  const outcome = await connector.payAndClose(kitContext(harness), {
    isolated: setUp.handle,
    amountMinor:
      setUp.linesMinor > advanceMinor ? subtractMinor(setUp.linesMinor, advanceMinor) : 0,
    tipMinor: 0,
    advanceMinor,
    paymentType: null,
    ref: 'kit-close-advance',
  })
  const problems = outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome)

  if (!caps.advanceDiscountOnClose) {
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
      problems.push(
        `advanceDiscountOnClose is not declared, but a close with an advance came back ${describe(outcome)}, not not_supported`,
      )
    }
    const wrote = harness.pos
      .calls()
      .slice(callsBefore)
      .filter((call) => call.write)
    for (const call of wrote)
      problems.push(`a refused advance still wrote to the POS: ${call.name}`)
    return problems
  }

  if (outcome.kind !== 'done') {
    return [...problems, `the close with an advance came back ${describe(outcome)}`]
  }
  const closedBill = harness.waiter.closedBill
  if (closedBill === undefined) {
    return [
      ...problems,
      'advanceDiscountOnClose is declared, but the harness cannot show a closed bill',
    ]
  }
  const closed = await closedBill.call(harness.waiter, setUp.handle.ref)
  if (closed === null) return [...problems, 'the bill with the advance did not close']
  const wanted = subtractMinor(setUp.linesMinor, advanceMinor)
  if (closed.totalMinor !== wanted) {
    problems.push(
      `the closed bill's total is ${closed.totalMinor}, not its lines less the advance (${wanted})`,
    )
  }
  const extra = extraLines(closed.lines, setUp.isolatedLines)
  if (extra.length !== 1 || extra[0]?.amountMinor !== -advanceMinor) {
    const landed = extra.length === 0 ? 'nothing' : extra.map(lineKey).join(', ')
    problems.push(`the advance landed as ${landed}, not one line of -${advanceMinor}`)
  }
  if (connector.readClosedBill === undefined) {
    return [...problems, 'advanceDiscountOnClose is declared, but readClosedBill is missing']
  }
  const read = await connector.readClosedBill(kitContext(harness), setUp.handle)
  if (!read.complete || read.value === null) {
    return [...problems, 'the closed bill with the advance did not read back']
  }
  if (read.value.advanceMinor !== advanceMinor) {
    problems.push(
      `the closed bill reads back an advance of ${String(read.value.advanceMinor)}, not ${advanceMinor}`,
    )
  }
  return problems
}

/** The guest's address the kit gives: a made-up one on a reserved test domain. */
export const KIT_RECEIPT_EMAIL = 'kit-guest@example.test'

/**
 * An electronic receipt on close (D127, #186), on a bill isolated as the payment route does it:
 *   - `electronicReceiptFile` is declared only with `electronicReceipt`;
 *   - a close without an email gives no file and no receipt outcome, whatever is declared;
 *   - where `electronicReceipt` is declared, a close with an email is done and says what became of
 *     the receipt: `sent` (the POS sends it) or `file` (with the POS's file, only where
 *     `electronicReceiptFile` is declared), or `not_issued`, never a claim of `sent` that is not so;
 *   - undeclared, a close with an email is refused `not_supported` and nothing reaches the POS
 *     (checked only where the POS can close at all: else the refusal could be for another reason).
 */
export const electronicReceiptCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const problems: string[] = []
  if (caps.electronicReceiptFile && !caps.electronicReceipt) {
    problems.push('electronicReceiptFile is declared without electronicReceipt')
  }
  const canClose = caps.closeWithPaymentType && isolationRoute(caps) !== 'none'
  if (!canClose && !caps.electronicReceipt) return problems
  if (!canClose) {
    return [
      ...problems,
      'electronicReceipt is declared, but the POS cannot isolate a bill and close it',
    ]
  }

  // A close without an email: the paper close, whatever is declared.
  const paper = await tipSetUp(harness)
  if (typeof paper === 'string') return [...problems, paper]
  const plain = await connector.payAndClose(kitContext(harness), {
    isolated: paper.handle,
    amountMinor: paper.linesMinor,
    tipMinor: 0,
    paymentType: null,
    ref: 'kit-close-paper',
  })
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close without an email', plain))
  if (plain.kind === 'done') {
    if (plain.result.receiptFile !== undefined || plain.result.electronicReceipt !== undefined) {
      problems.push('a close without an email gave an electronic receipt or a receipt file')
    }
  } else {
    problems.push(`the close without an email came back ${describe(plain)}`)
  }

  const setUp = await tipSetUp(harness)
  if (typeof setUp === 'string') return [...problems, setUp]
  const callsBefore = harness.pos.calls().length
  const outcome = await connector.payAndClose(kitContext(harness), {
    isolated: setUp.handle,
    amountMinor: setUp.linesMinor,
    tipMinor: 0,
    paymentType: null,
    receiptEmail: KIT_RECEIPT_EMAIL,
    ref: 'kit-close-receipt',
  })
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome))

  if (!caps.electronicReceipt) {
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
      problems.push(
        `electronicReceipt is not declared, but a close with an email came back ${describe(outcome)}, not not_supported`,
      )
    }
    const wrote = harness.pos
      .calls()
      .slice(callsBefore)
      .filter((call) => call.write)
    for (const call of wrote) problems.push(`a refused email still wrote to the POS: ${call.name}`)
    return problems
  }

  if (outcome.kind !== 'done') {
    return [...problems, `the close with an email came back ${describe(outcome)}`]
  }
  const { electronicReceipt, receiptFile } = outcome.result
  if (electronicReceipt === undefined) {
    problems.push('the close was given an email but did not say whether the receipt was issued')
  } else if (electronicReceipt === 'file' && !caps.electronicReceiptFile) {
    problems.push('the close gives a receipt file, but electronicReceiptFile is not declared')
  } else if (electronicReceipt === 'sent' && caps.electronicReceiptFile) {
    problems.push(
      "the close says 'sent', but electronicReceiptFile is declared: the file comes back",
    )
  }
  if (caps.electronicReceiptFile && electronicReceipt === 'file' && receiptFile === undefined) {
    problems.push("the close says 'file' but gave no receipt file")
  }
  return problems
}

/**
 * A retried close with a tip (D115, D127), where `recordTipOnClose` is declared: the close's
 * first write lands and its answer never comes, so the close is unknown; the same close sent
 * again (the platform's next step) is done, or answers that the bill is already closed. Either
 * way the bill closes once, with one tip line: a retry that posts the tip again, or reads its own
 * tip as a wrong amount, fails.
 */
export const tipRetryCheck: Check<WriteHarness> = async (harness) => {
  const stallNextWrite = harness.faults.stallNextWrite
  if (!harness.connector.capabilities.recordTipOnClose || stallNextWrite === undefined) return []
  const setUp = await tipSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const ctx = kitContext(harness)
  const request = tipClose(setUp, 'kit-close-tip-retry')
  stallNextWrite.call(harness.faults)
  const first = await harness.connector.payAndClose(ctx, request)
  const problems = outcomeProblems(CloseOutcomeSchema, 'the first close outcome', first)
  if (first.kind !== 'unknown') {
    problems.push(`a close whose write hung came back ${describe(first)}, not unknown`)
  }
  const retry = await harness.connector.payAndClose(ctx, request)
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the retried close outcome', retry))
  const settled =
    retry.kind === 'done' ||
    (retry.kind === 'refused' &&
      (retry.refusal.code === 'already_done' || retry.refusal.code === 'bill_closed'))
  if (!settled) {
    return [...problems, `the retried close with a tip came back ${describe(retry)}, not done`]
  }
  return [...problems, ...(await closedWithTipProblems(harness, setUp))]
}

/**
 * Three card payments sharing `linesMinor`: a third each, the last the rest, so they add up to the
 * close exactly (rule 8). Where `tipped`, two carry a tip (1.00 and 0.37), inside their amount.
 */
function kitPayments(linesMinor: number, tipped: boolean): ClosePayment[] {
  const third = ratioOfMinor(linesMinor, 1, 3)
  const payment = (shareMinor: number, tip: number, ref: string): ClosePayment => {
    const tipMinor = tipped ? tip : 0
    return { amountMinor: addMinor(shareMinor, tipMinor), tipMinor, ref }
  }
  return [
    payment(third, 100, 'kit-pay-1'),
    payment(third, 37, 'kit-pay-2'),
    payment(subtractMinor(linesMinor, addMinor(third, third)), 0, 'kit-pay-3'),
  ]
}

/** A close request carrying `payments`, its amount and tip their sums. */
function severalPaymentsClose(
  handle: IsolatedHandle,
  payments: readonly ClosePayment[],
  ref: string,
) {
  return {
    isolated: handle,
    amountMinor: payments.reduce((sum, p) => addMinor(sum, p.amountMinor), 0),
    tipMinor: payments.reduce((sum, p) => addMinor(sum, p.tipMinor), 0),
    paymentType: null,
    payments: [...payments],
    ref,
  }
}

/** Amounts as sorted text, to compare two lists of payments or lines. */
const amountsOf = (items: readonly { readonly amountMinor: number }[]) =>
  items
    .map((item) => item.amountMinor)
    .sort((a, b) => a - b)
    .join(', ')

/**
 * One bill closed with several card payments (D160 §3, #541), on a bill isolated as the payment
 * route does it:
 *   - undeclared, a close with two payments is refused `not_supported` and nothing reaches the
 *     POS;
 *   - declared, the POS can isolate a bill and close it with a payment type;
 *   - three payments that don't add up to the bill are refused, and the POS is as it was: the bill
 *     still open with its lines, no payment taken, nothing printed (all or nothing);
 *   - three that do close it once, with the tip where `recordTipOnClose` is declared; the till's
 *     receipt lists the three payments, each with its reference; where `readClosedBills` is
 *     declared, the closed bill reads back every reference and `closeProof` recognises the close
 *     by any one of them; a second close is refused.
 */
export const severalPaymentsCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const ctx = kitContext(harness)
  const route = isolationRoute(caps)
  if (caps.closeWithSeveralPayments && (route === 'none' || !caps.closeWithPaymentType)) {
    return ['closeWithSeveralPayments is declared, but the POS cannot isolate a bill and close it']
  }
  const setUp = await tipSetUp(harness)
  if (typeof setUp === 'string') return [setUp]

  if (!caps.closeWithSeveralPayments) {
    const shared = Math.max(setUp.linesMinor, 2)
    const half = ratioOfMinor(shared, 1, 2)
    const payments: ClosePayment[] = [
      { amountMinor: half, tipMinor: 0, ref: 'kit-pay-1' },
      { amountMinor: subtractMinor(shared, half), tipMinor: 0, ref: 'kit-pay-2' },
    ]
    const callsBefore = harness.pos.calls().length
    const outcome = await connector.payAndClose(
      ctx,
      severalPaymentsClose(setUp.handle, payments, 'kit-close-several'),
    )
    const problems = outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome)
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'not_supported') {
      problems.push(
        `closeWithSeveralPayments is not declared, but a close with two payments came back ${describe(outcome)}, not not_supported`,
      )
    }
    const wrote = harness.pos
      .calls()
      .slice(callsBefore)
      .filter((call) => call.write)
    for (const call of wrote) {
      problems.push(`a refused close with two payments still wrote to the POS: ${call.name}`)
    }
    return problems
  }

  const closedPayments = harness.waiter.closedPayments
  if (closedPayments === undefined) {
    return [
      "closeWithSeveralPayments is declared, but the harness cannot show a receipt's payments",
    ]
  }
  if (setUp.linesMinor < 3) {
    return [`the isolated bill holds ${setUp.linesMinor}, too little for three payments`]
  }
  const problems: string[] = []
  const tipped = caps.recordTipOnClose
  const payments = kitPayments(setUp.linesMinor, tipped)

  // All or nothing: three payments one cent over the bill are refused, and nothing changes.
  const over = payments.map((p, index) =>
    index === 0 ? { ...p, amountMinor: addMinor(p.amountMinor, 1) } : p,
  )
  const digestBefore = await harness.pos.digest?.()
  const refused = await connector.payAndClose(
    ctx,
    severalPaymentsClose(setUp.handle, over, 'kit-close-several-over'),
  )
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the refused close outcome', refused))
  if (refused.kind !== 'refused') {
    problems.push(
      `three payments one cent over the bill came back ${describe(refused)}, not refused`,
    )
  }
  const digestAfter = await harness.pos.digest?.()
  if (digestBefore !== digestAfter) {
    problems.push('a refused close with three payments changed the POS: all or nothing')
  }
  if ((await closedPayments.call(harness.waiter, setUp.handle.ref)) !== null) {
    problems.push('a refused close with three payments closed the bill')
  }
  const still = await connector.readIsolated(ctx, setUp.handle)
  if (!still.complete || still.value.bill === null) {
    problems.push('after a refused close the isolated bill no longer reads open')
  } else if (amountsOf(still.value.bill.lines) !== amountsOf(setUp.isolatedLines)) {
    problems.push('a refused close with three payments changed the isolated bill')
  }

  const close = severalPaymentsClose(setUp.handle, payments, 'kit-close-several')
  const outcome = await connector.payAndClose(ctx, close)
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome))
  if (outcome.kind !== 'done') {
    return [...problems, `the close with three payments came back ${describe(outcome)}`]
  }
  if (tipped) problems.push(...(await closedWithTipProblems(harness, setUp)))

  const receipt = await closedPayments.call(harness.waiter, setUp.handle.ref)
  if (receipt === null) return [...problems, 'the bill with three payments did not close']
  if (amountsOf(receipt) !== amountsOf(payments)) {
    problems.push(
      `the receipt lists payments of ${amountsOf(receipt)}, not the three of ${amountsOf(payments)}`,
    )
  }
  const listed = receipt.map((p) => p.ref ?? '-').sort()
  if (
    listed.join(', ') !==
    payments
      .map((p) => p.ref)
      .sort()
      .join(', ')
  ) {
    problems.push(`the receipt's payments carry ${listed.join(', ')}, not Restro's references`)
  }

  if (caps.readClosedBills && connector.readClosedBill !== undefined) {
    const read = await connector.readClosedBill(ctx, setUp.handle)
    if (!read.complete || read.value === null) {
      problems.push('the bill closed with three payments does not read back as closed')
    } else {
      const refs = read.value.paymentRefs ?? []
      for (const { ref } of payments) {
        if (!refs.includes(ref)) problems.push(`the closed bill does not read back ${ref}`)
        const proof = closeProof(read.value, {
          refs: new Set([ref]),
          amountMinor: close.amountMinor,
        })
        if (proof === null) problems.push(`the closed bill is not proof of the close by ${ref}`)
      }
    }
  }

  const second = await connector.payAndClose(ctx, { ...close, ref: 'kit-close-several-2' })
  if (second.kind !== 'refused') {
    problems.push(`a second close with three payments came back ${describe(second)}, not refused`)
  }
  return problems
}

interface TipSetUp {
  readonly table: PosRef
  readonly before: TableBills
  readonly handle: IsolatedHandle
  readonly isolatedLines: readonly BillLine[]
  readonly linesMinor: number
}

/** A bill isolated as the payment route does it, ready to close with the kit's tip. */
async function tipSetUp(harness: WriteHarness): Promise<TipSetUp | string> {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const ctx = kitContext(harness)
  const setUp = await paymentSetUp(harness)
  if (typeof setUp === 'string') return setUp
  const { table, before, bill, line } = setUp
  const route = isolationRoute(caps)
  if (caps.recordTipOnClose && (route === 'none' || !caps.closeWithPaymentType)) {
    return 'recordTipOnClose is declared, but the POS cannot isolate a bill and close it'
  }
  let handle: IsolatedHandle = { ref: posRef('kit-no-such-bill'), table }
  let isolatedLines: readonly BillLine[] = []
  if (route !== 'none') {
    const paymentTable = route === 'payment_table' ? await harness.waiter.paymentTable() : null
    const isolated = await connector.isolateLines(ctx, {
      table,
      picks: [{ bill: bill.ref, line: line.ref, quantity: line.quantity }],
      paymentTable,
      ref: 'kit-isolate-tip',
    })
    if (isolated.kind !== 'done') return `isolating came back ${describe(isolated)}`
    handle = isolated.result.isolated
    const back = await connector.readIsolated(ctx, handle)
    if (!back.complete || back.value.bill === null) return 'the isolated bill did not read back'
    isolatedLines = back.value.bill.lines
  }
  const linesMinor = isolatedLines.reduce((sum, l) => addMinor(sum, l.amountMinor), 0)
  return { table, before, handle, isolatedLines, linesMinor }
}

function tipClose(setUp: TipSetUp, ref: string) {
  return {
    isolated: setUp.handle,
    amountMinor: addMinor(setUp.linesMinor, KIT_TIP_MINOR),
    tipMinor: KIT_TIP_MINOR,
    paymentType: null,
    ref,
  }
}

/**
 * The closed bill, as the waiter sees it: the isolated lines plus at most one tip line of exactly
 * the tip, with a total of lines plus tip; nothing of the tip lands on the real table.
 */
async function closedWithTipProblems(harness: WriteHarness, setUp: TipSetUp): Promise<string[]> {
  const { table, before, handle, isolatedLines, linesMinor } = setUp
  const closedBill = harness.waiter.closedBill
  if (closedBill === undefined) {
    return ['recordTipOnClose is declared, but the harness cannot show a closed bill']
  }
  const closed = await closedBill.call(harness.waiter, handle.ref)
  if (closed === null) return ['the bill with the tip did not close']
  const problems: string[] = []
  const wanted = addMinor(linesMinor, KIT_TIP_MINOR)
  if (closed.totalMinor !== wanted) {
    problems.push(
      `the closed bill's total is ${closed.totalMinor}, not its lines plus the tip (${wanted})`,
    )
  }
  const missing = extraLines(isolatedLines, closed.lines)
  if (missing.length > 0) problems.push(`the closed bill lost ${missing.map(lineKey).join(', ')}`)
  const extra = extraLines(closed.lines, isolatedLines)
  if (extra.length > 1) {
    problems.push(`the tip landed as ${extra.length} lines: ${extra.map(lineKey).join(', ')}`)
  } else if (extra[0] !== undefined && extra[0].amountMinor !== KIT_TIP_MINOR) {
    problems.push(`the tip line is ${extra[0].amountMinor}, not the tip ${KIT_TIP_MINOR}`)
  }
  const real = await readComplete(harness, table)
  if (typeof real === 'string') return [...problems, real]
  const left = subtractMinor(total(before), linesMinor)
  if (total(real) !== left) {
    problems.push(`after the close the real table is at ${total(real)}, not ${left}`)
  }
  return problems
}

/**
 * Pay-first (D127, #113), where `firstItemsOpenBill` is declared: a sent order on an empty payment
 * table (an empty table where the POS has none) opens a bill, names it, and a reading of the
 * table then finds that bill holding the sent order.
 */
export const newBillReferenceCheck: Check<WriteHarness> = async (harness) => {
  if (!harness.connector.capabilities.firstItemsOpenBill) return []
  await harness.pos.reset()
  const table = (await harness.waiter.paymentTable()) ?? (await harness.waiter.emptyTable())
  const before = await readComplete(harness, table)
  if (typeof before === 'string') return [before]
  if (before.bills.length > 0) return [`the empty table ${table.pos} already has a POS bill`]
  const request = await addRequest(harness, table)
  const outcome = await harness.connector.addLines(kitContext(harness), request)
  const problems = outcomeProblems(AddOutcomeSchema, 'the add outcome', outcome)
  if (outcome.kind !== 'done') return [...problems, `the sent order came back ${describe(outcome)}`]
  if (!outcome.result.opened) problems.push('the sent order did not say it opened a POS bill')
  const ref = outcome.result.bill
  if (ref === null) return [...problems, 'the sent order opened a POS bill but did not name it']
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  const found = findBill(after, ref)
  if (found === undefined) {
    problems.push(`a reading of the table does not find ${ref.pos}, the bill the sent order named`)
  } else if (found.lines.length !== request.lines.length) {
    problems.push(
      `${ref.pos} holds ${found.lines.length} lines, not the sent order's ${request.lines.length}`,
    )
  }
  return problems
}

/** The read steps write nothing: the table, the floor and an isolated bill. */
export const writesAreDeclaredCheck: Check<WriteHarness> = async (harness) => {
  // The calls themselves are POS-specific; the guard on the write module (guard.ts) is what
  // pins them to D110. Here the kit only checks that a read step wrote nothing on the way.
  const ctx = kitContext(harness)
  const route = isolationRoute(harness.connector.capabilities)
  const setUp = await paymentSetUp(harness)
  let table = await harness.waiter.emptyTable()
  let handle: IsolatedHandle = { ref: posRef('kit-no-such-bill'), table }
  if (typeof setUp !== 'string' && route !== 'none') {
    table = setUp.table
    const isolated = await harness.connector.isolateLines(ctx, {
      table,
      picks: [{ bill: setUp.bill.ref, line: setUp.line.ref, quantity: setUp.line.quantity }],
      paymentTable: route === 'payment_table' ? await harness.waiter.paymentTable() : null,
      ref: 'kit-isolate-read',
    })
    if (isolated.kind === 'done') handle = isolated.result.isolated
  }
  const callsBefore = harness.pos.calls().length
  await harness.connector.readTable(ctx, table)
  await harness.connector.readFloor(ctx)
  await harness.connector.readIsolated(ctx, handle)
  const wrote = harness.pos
    .calls()
    .slice(callsBefore)
    .filter((call) => call.write)
  return wrote.map((call) => `a read step wrote to the POS: ${call.name}`)
}
