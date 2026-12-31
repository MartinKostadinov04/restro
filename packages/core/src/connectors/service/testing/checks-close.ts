// The checks for closing a bill on the guests' own table (D221, #1465): a whole bill paid there, a
// bill that changed since it was read, and an emptied bill closed without a payment. As in
// `checks-write.ts`, each sets the POS up through the waiter driver, runs one write and returns the
// problems it found. What a connector declares, it is held to; a harness that cannot feed a check
// of something declared is itself a problem here, never a check left out.

import { addMinor, ratioOfMinor, subtractMinor } from '../../../money'
import type { ServiceConnector } from '../connector'
import { type PosRef, samePosRef } from '../pos-ref'
import {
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

const BILL_CHANGES = ['free_line', 'swapped_line'] as const satisfies readonly BillChange[]

/** The guests' own bill on their own table, as `payAndClose` names it. */
const ownBill = (table: PosRef, bill: PosBill): IsolatedHandle => ({ ref: bill.ref, table })

/** A bill of one line on a guests' own table, as the connector reads it. */
async function wholeBillSetUp(
  harness: WriteHarness,
): Promise<{ readonly table: PosRef; readonly bill: PosBill } | string> {
  await harness.pos.reset()
  const table = await harness.waiter.emptyTable()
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

const asRead = (bill: PosBill) => ({
  totalMinor: bill.totalMinor,
  paidMinor: bill.paidMinor,
  lines: bill.lines.map(({ ref, quantity, amountMinor }) => ({ ref, quantity, amountMinor })),
})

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
    billAsRead: asRead(bill),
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
 * Declared: a bill that is as it was read closes; one that changed just before the close reached
 * the POS is refused `bill_changed`, still open, with nothing closed or recorded on it. The two
 * changes the kit makes leave the bill's total alone, so comparing totals is not enough. The bill
 * read again then closes: the refusal left nothing behind.
 */
export const changedBillCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const caps = connector.capabilities
  const ctx = kitContext(harness)
  const change = harness.waiter.changeBillBeforeNextWrite
  if (change === undefined) {
    return ['closeRefusesChangedBill is declared, but the harness cannot change a bill']
  }
  const problems: string[] = []

  const unchanged = await wholeBillSetUp(harness)
  if (typeof unchanged === 'string') return [unchanged]
  const plain = await connector.payAndClose(ctx, {
    ...wholeBillClose(unchanged.table, unchanged.bill, 'kit-unchanged'),
    billAsRead: asRead(unchanged.bill),
  })
  problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close outcome', plain))
  if (plain.kind !== 'done') {
    problems.push(`a bill that did not change came back ${describe(plain)}, not closed`)
  }

  const extras: { readonly tipMinor?: number; readonly advance?: true }[] = [
    {},
    ...(caps.recordTipOnClose ? [{ tipMinor: KIT_TIP_MINOR }] : []),
    ...(caps.advanceDiscountOnClose ? [{ advance: true as const }] : []),
  ]
  for (const kind of BILL_CHANGES) {
    for (const { tipMinor, advance } of extras) {
      const what = `${kind}${tipMinor === undefined ? '' : ' with a tip'}${advance ? ' with an advance' : ''}`
      const setUp = await wholeBillSetUp(harness)
      if (typeof setUp === 'string') return [...problems, setUp]
      const { table, bill } = setUp
      const extra = {
        ...(tipMinor === undefined ? {} : { tipMinor }),
        ...(advance ? { advanceMinor: ratioOfMinor(bill.totalMinor, 1, 2) } : {}),
      }
      change.call(harness.waiter, bill.ref, kind)
      const outcome = await connector.payAndClose(ctx, {
        ...wholeBillClose(table, bill, 'kit-changed', extra),
        billAsRead: asRead(bill),
      })
      problems.push(...outcomeProblems(CloseOutcomeSchema, 'the close outcome', outcome))
      if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_changed') {
        problems.push(`${what}: the changed bill came back ${describe(outcome)}, not bill_changed`)
      } else if (outcome.refusal.scope !== 'bill') {
        problems.push(`${what}: a changed bill was scoped to the ${outcome.refusal.scope}`)
      }
      const after = await readComplete(harness, table)
      if (typeof after === 'string') return [...problems, after]
      const now = findBill(after, bill.ref)
      if (now === undefined) {
        problems.push(`${what}: the changed bill is no longer open on the table`)
        continue
      }
      problems.push(...onlyTheChange(kind, bill, now).map((problem) => `${what}: ${problem}`))
      const again = await connector.payAndClose(ctx, {
        ...wholeBillClose(table, now, 'kit-changed-again', extra),
        billAsRead: asRead(now),
      })
      if (again.kind !== 'done') {
        problems.push(`${what}: the bill read again came back ${describe(again)}, not closed`)
      }
    }
  }
  return problems
}

/** After a refused close the bill holds the waiter's change and nothing of the close. */
function onlyTheChange(kind: BillChange, before: PosBill, now: PosBill): string[] {
  const problems: string[] = []
  const known = new Set(before.lines.map((line) => line.ref.pos))
  const added = now.lines.filter((line) => !known.has(line.ref.pos))
  const kept = now.lines.length - added.length
  const wanted = kind === 'free_line' ? before.lines.length : before.lines.length - 1
  if (added.length !== 1 || kept !== wanted) {
    problems.push(
      `the bill holds ${kept} of its lines and ${added.length} new ones, not ${wanted} and 1`,
    )
  }
  if (now.totalMinor !== before.totalMinor) {
    problems.push(`the bill's total went from ${before.totalMinor} to ${now.totalMinor}`)
  }
  if (now.paidMinor !== before.paidMinor) problems.push('a refused close recorded a payment')
  return problems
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
  const route = isolationRoute(harness.connector.capabilities)
  const setUp = await wholeBillSetUp(harness)
  if (typeof setUp === 'string') return setUp
  const { table, bill } = setUp
  const isolated = await harness.connector.isolateLines(kitContext(harness), {
    table,
    picks: bill.lines.map((line) => ({ bill: bill.ref, line: line.ref, quantity: line.quantity })),
    paymentTable: route === 'payment_table' ? await harness.waiter.paymentTable() : null,
    ref: 'kit-empty-out',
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

/** An empty bill closes, with no payment and no receipt, and nothing else on the POS moves. */
export const closeEmptyBillCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill, isolated } = setUp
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
  if (!same(await connector.readIsolated(ctx, isolated), taken)) {
    problems.push('closing the empty bill changed the bill its lines went to')
  }
  const payments = await harness.waiter.closedPayments?.(bill.ref)
  if (payments !== undefined && payments !== null && payments.length > 0) {
    problems.push('closing an empty bill recorded a payment')
  }
  const closed = await connector.readClosedBill?.(ctx, { ref: bill.ref, table })
  if (closed?.complete && closed.value !== null && closed.value.receiptNumber !== null) {
    problems.push('closing an empty bill printed a receipt')
  }
  return problems
}

/** A bill already closed is done: under the same reference, under another, and once it was paid. */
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
    if (outcome.kind !== 'done') problems.push(`${what} came back ${describe(outcome)}, not done`)
  }
  const paid = await wholeBillSetUp(harness)
  if (typeof paid === 'string') return [...problems, paid]
  const payment = await connector.payAndClose(ctx, wholeBillClose(paid.table, paid.bill, 'kit-pay'))
  if (payment.kind === 'done') {
    const outcome = await connector.closeEmptyBill(ctx, {
      bill: paid.bill.ref,
      table: paid.table,
      ref: 'kit-close-paid',
    })
    if (outcome.kind !== 'done') {
      problems.push(`a bill already paid and closed came back ${describe(outcome)}, not done`)
    }
  }
  return problems
}

/**
 * A bill that has lines is refused `bill_not_empty` and left as it was: one with an ordinary line,
 * and an emptied one onto which staff put a line at 0.00 just before the close reached the POS.
 */
export const closeBillWithLinesCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  const ctx = kitContext(harness)
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const change = harness.waiter.changeBillBeforeNextWrite
  if (change === undefined) {
    return ['closeEmptyBill is declared, but the harness cannot change a bill']
  }
  const problems: string[] = []
  const refusedOpen = async (
    what: string,
    table: PosRef,
    bill: PosRef,
    wanted: (now: PosBill) => boolean,
  ) => {
    const outcome = await connector.closeEmptyBill?.(ctx, { bill, table, ref: 'kit-close-lines' })
    if (outcome === undefined) return
    problems.push(...outcomeProblems(CloseEmptyOutcomeSchema, what, outcome))
    if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_not_empty') {
      problems.push(`${what} came back ${describe(outcome)}, not bill_not_empty`)
    }
    const after = await readComplete(harness, table)
    if (typeof after === 'string') {
      problems.push(after)
      return
    }
    const now = findBill(after, bill)
    if (now === undefined) problems.push(`${what} is no longer open on the table`)
    else if (!wanted(now)) problems.push(`${what} was changed by a refused close`)
  }

  const full = await wholeBillSetUp(harness)
  if (typeof full === 'string') return [full]
  await refusedOpen('a bill with a line', full.table, full.bill.ref, (now) => same(now, full.bill))

  const emptied = await emptiedBillSetUp(harness)
  if (typeof emptied === 'string') return [...problems, emptied]
  change.call(harness.waiter, emptied.bill.ref, 'free_line')
  await refusedOpen(
    'an emptied bill with a new line at 0.00',
    emptied.table,
    emptied.bill.ref,
    (now) => now.lines.length === 1 && now.totalMinor === 0,
  )
  return problems
}

/** A bill that is not on the table named is refused `bill_changed` and stays open where it is. */
export const closeEmptyBillWrongTableCheck: Check<WriteHarness> = async (harness) => {
  const connector: ServiceConnector = harness.connector
  if (connector.closeEmptyBill === undefined) return [NOT_OFFERED]
  const setUp = await emptiedBillSetUp(harness)
  if (typeof setUp === 'string') return [setUp]
  const { table, bill, isolated } = setUp
  const other = samePosRef(isolated.table, table)
    ? await harness.waiter.emptyTable()
    : isolated.table
  if (samePosRef(other, table)) return ['the harness calls a table with an open bill empty']
  const outcome = await connector.closeEmptyBill(kitContext(harness), {
    bill: bill.ref,
    table: other,
    ref: 'kit-close-elsewhere',
  })
  const problems = outcomeProblems(CloseEmptyOutcomeSchema, 'the close outcome', outcome)
  if (outcome.kind !== 'refused' || outcome.refusal.code !== 'bill_changed') {
    problems.push(
      `closing a bill on the wrong table came back ${describe(outcome)}, not bill_changed`,
    )
  }
  const after = await readComplete(harness, table)
  if (typeof after === 'string') return [...problems, after]
  if (findBill(after, bill.ref) === undefined) {
    problems.push('the bill closed although the table named was another')
  }
  return problems
}

/**
 * The close lands and its answer never comes: `unknown` within the write timeout, never `refused`
 * (D115). A reading then tells the truth, and closing again is `done`.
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
  if (again.kind !== 'done') problems.push(`closing again came back ${describe(again)}, not done`)
  return problems
}
