import { describe, expect, it } from 'vitest'

import type { ServiceCapabilities } from '../capabilities'
import type { ServiceConnector, ServiceContext } from '../connector'
import { samePosRef } from '../pos-ref'
import type { BillAsRead } from '../schemas'
import {
  changedBillCheck,
  changedBillUndeclaredCheck,
  closeBillWithLinesCheck,
  closeChecksNotRun,
  closeEmptyBillAgainCheck,
  closeEmptyBillCheck,
  closeEmptyBillClosedRefCheck,
  closeEmptyBillNoAnswerCheck,
  closeEmptyBillNoReceiptCheck,
  closeEmptyBillUnknownCheck,
  closeEmptyBillWrongTableCheck,
  emptiedBillCheck,
  ownTableCloseCheck,
  showsReceipts,
} from './checks-close'
import { capabilitiesCheck, kitContext } from './checks-read'
import type { WriteHarness } from './harness'
import { serviceConnectorSuite } from './suite'
import { TOY_CAPABILITIES, type ToyPos, toyConnector, toyHarness, withDeadline } from './toy-pos'

// The kit's checks of a bill closed on the guests' own table (D221, #1465): each declared value of
// both facts on a connector that is right, and connectors wrong on purpose, one per check.

const CLOSES_ITSELF: ServiceCapabilities = { ...TOY_CAPABILITIES, emptiedBillClosesItself: true }
const APP_CLOSES: ServiceCapabilities = { ...TOY_CAPABILITIES, closeEmptyBill: true }
/** With payments and closed bills read back, so that "no receipt" can be seen. */
const SHOWS_RECEIPTS: ServiceCapabilities = {
  ...APP_CLOSES,
  closeWithPaymentType: true,
  readClosedBills: true,
  receiptNumberOnClose: true,
}
const REFUSES_CHANGED: ServiceCapabilities = {
  ...TOY_CAPABILITIES,
  closeWithPaymentType: true,
  recordTipOnClose: true,
  closeRefusesChangedBill: true,
}

const withCapabilities = (name: string, capabilities: ServiceCapabilities) =>
  serviceConnectorSuite(toyHarness((pos) => toyConnector(pos, capabilities), name))

withCapabilities('toy whose emptied bill closes by itself', CLOSES_ITSELF)
withCapabilities('toy whose emptied bill an outside app closes', APP_CLOSES)
withCapabilities('toy that refuses to close a changed bill', REFUSES_CHANGED)
withCapabilities('toy that does both, on a payment table', {
  ...TOY_CAPABILITIES,
  severalBillsPerTable: false,
  moveLinesToTable: true,
  closeEmptyBill: true,
  closeWithPaymentType: true,
  closeRefusesChangedBill: true,
})
withCapabilities('toy whose closed empty bill can be read back with its receipt', SHOWS_RECEIPTS)

/** A toy harness whose connector is changed on purpose. */
function wrong(
  capabilities: ServiceCapabilities,
  change: (connector: ServiceConnector, pos: ToyPos) => Partial<ServiceConnector>,
): WriteHarness {
  return toyHarness((pos) => {
    const connector = toyConnector(pos, capabilities)
    return { ...connector, ...change(connector, pos) }
  })
}

const bill = (pos: ToyPos, ref: string) => pos.bills.find((b) => b.id === ref)
const DONE = { kind: 'done', result: {} } as const
const refused = (code: 'already_done' | 'bill_closed' | 'bill_changed' | 'bill_not_empty') =>
  ({ kind: 'refused', refusal: { code, scope: 'bill', line: null, detail: null } }) as const

describe('the kit catches a connector that closes bills wrongly', () => {
  it('closeEmptyBill offered but not declared, or declared but not offered', async () => {
    const offered = wrong(TOY_CAPABILITIES, () => ({ closeEmptyBill: async () => DONE }))
    expect((await capabilitiesCheck(offered)).join()).toContain('offered but not declared')
    const missing = wrong(TOY_CAPABILITIES, () => ({ capabilities: APP_CLOSES }))
    expect((await capabilitiesCheck(missing)).join()).toContain('does not offer it')
    expect(await closeEmptyBillCheck(missing)).not.toEqual([])
  })

  it('both answers declared for what happens to an emptied bill', async () => {
    const both = wrong(APP_CLOSES, () => ({
      capabilities: { ...APP_CLOSES, emptiedBillClosesItself: true },
    }))
    expect((await capabilitiesCheck(both)).join()).toContain('both declared')
  })

  it('an emptied bill that does not do what is declared', async () => {
    const stays = wrong(TOY_CAPABILITIES, () => ({ capabilities: CLOSES_ITSELF }))
    expect((await emptiedBillCheck(stays)).join()).toContain('still open')
    const goes = wrong(CLOSES_ITSELF, () => ({ capabilities: APP_CLOSES }))
    expect((await emptiedBillCheck(goes)).join()).toContain('closed by itself')
  })

  it('a bill with lines closed as if it were empty', async () => {
    const harness = wrong(APP_CLOSES, (_connector, pos) => ({
      async closeEmptyBill(_ctx, request) {
        return pos.call('bills.closeEmpty', true, () => {
          const found = bill(pos, request.bill.pos)
          if (found !== undefined) found.closed = true
          return DONE
        })
      },
    }))
    expect((await closeBillWithLinesCheck(harness)).join()).toContain('not bill_not_empty')
  })

  it('an empty bill judged by its total, so a line at 0.00 is lost', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        return pos.call('bills.closeEmpty', true, () => {
          const found = bill(pos, request.bill.pos)
          const total = found?.lines.reduce((sum, line) => sum + line.amountMinor, 0) ?? 0
          if (total !== 0) return connector.closeEmptyBill?.(ctx, request) ?? DONE
          if (found !== undefined) found.closed = true
          return DONE
        })
      },
    }))
    const problems = (await closeBillWithLinesCheck(harness)).join()
    expect(problems).toContain('an emptied bill with a new line at 0.00')
    expect(problems).not.toContain('a bill with a line')
  })

  it('an empty bill closed without looking at its table', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      closeEmptyBill: async (ctx, request) =>
        (await connector.closeEmptyBill?.(ctx, {
          ...request,
          table: { ...request.table, pos: bill(pos, request.bill.pos)?.table ?? '' },
        })) ?? DONE,
    }))
    expect((await closeEmptyBillWrongTableCheck(harness)).join()).toContain('not bill_changed')
  })

  it('a bill already closed that is refused', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      closeEmptyBill: async (ctx, request) =>
        bill(pos, request.bill.pos)?.closed
          ? refused('bill_closed')
          : ((await connector.closeEmptyBill?.(ctx, request)) ?? DONE),
    }))
    expect((await closeEmptyBillAgainCheck(harness)).join()).toContain('not done')
  })

  it('a close with no answer reported as refused', async () => {
    const harness = wrong(APP_CLOSES, (connector) => ({
      async closeEmptyBill(ctx, request) {
        const outcome = (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        return outcome.kind === 'unknown' ? refused('bill_closed') : outcome
      },
    }))
    expect((await closeEmptyBillNoAnswerCheck(harness)).join()).toContain('refused bill_closed')
  })

  it('a changed bill closed, or noticed only when its total changed', async () => {
    const deaf = wrong(REFUSES_CHANGED, (connector) => ({
      payAndClose(ctx, { billAsRead: _ignored, ...request }) {
        return connector.payAndClose(ctx, request)
      },
    }))
    const problems = (await changedBillCheck(deaf)).join()
    expect(problems).toContain('free_line: the changed bill came back done')
    expect(problems).toContain('swapped_line: the changed bill came back done')
  })

  it('a changed bill noticed only by a reading before the close', async () => {
    const harness = wrong(REFUSES_CHANGED, (connector) => ({
      async payAndClose(ctx, { billAsRead, ...request }) {
        const now = await connector.readIsolated(ctx, request.isolated)
        const lines = now.complete ? (now.value.bill?.lines ?? []) : []
        const same = lines.every((line, at) => {
          const read = billAsRead?.lines[at]
          return read !== undefined && samePosRef(read.ref, line.ref)
        })
        return same ? connector.payAndClose(ctx, request) : refused('already_done')
      },
    }))
    expect((await changedBillCheck(harness)).join()).toContain('came back done')
  })

  it('a refused close that leaves its tip on the bill', async () => {
    const harness = wrong(REFUSES_CHANGED, (connector, pos) => ({
      async payAndClose(ctx, request) {
        const outcome = await connector.payAndClose(ctx, request)
        const found = bill(pos, request.isolated.ref.pos)
        if (outcome.kind === 'refused' && request.tipMinor > 0 && found !== undefined) {
          pos.addLine(found, 'art#1', '1', 'restro')
        }
        return outcome
      },
    }))
    expect((await changedBillCheck(harness)).join()).toContain('with a tip')
  })

  it('the bill as read taken without a word where nothing compares it', async () => {
    const harness = wrong(TOY_CAPABILITIES, (connector) => ({
      payAndClose(ctx, { billAsRead: _ignored, ...request }) {
        return connector.payAndClose(ctx, request)
      },
    }))
    expect((await changedBillUndeclaredCheck(harness)).join()).toContain('not not_supported')
  })

  it("a connector that closes only a payment's own bill", async () => {
    const harness = wrong(TOY_CAPABILITIES, (connector, pos) => ({
      payAndClose: async (ctx, request) =>
        bill(pos, request.isolated.ref.pos)?.from === null
          ? refused('already_done')
          : connector.payAndClose(ctx, request),
    }))
    expect((await ownTableCloseCheck(harness)).join()).toContain("the guests' own bill came back")
  })

  it('a harness that cannot change a bill or stall one write, where the facts are declared', async () => {
    const { changeBillBeforeWrite: _change, ...waiter } = wrong(REFUSES_CHANGED, () => ({})).waiter
    expect(await changedBillCheck({ ...wrong(REFUSES_CHANGED, () => ({})), waiter })).not.toEqual(
      [],
    )
    const closes = wrong(APP_CLOSES, () => ({}))
    expect(await closeBillWithLinesCheck({ ...closes, waiter })).not.toEqual([])
    const { stallNextWrite: _stall, ...faults } = closes.faults
    expect(await closeEmptyBillNoAnswerCheck({ ...closes, faults })).not.toEqual([])
  })
})

/** Every check of a bill closed on the guests' own table that these facts register, as one text. */
async function closeProblems(harness: WriteHarness): Promise<string> {
  const caps = harness.connector.capabilities
  const checks = [
    capabilitiesCheck,
    ownTableCloseCheck,
    emptiedBillCheck,
    caps.closeRefusesChangedBill ? changedBillCheck : changedBillUndeclaredCheck,
    ...(caps.closeEmptyBill
      ? [
          closeEmptyBillCheck,
          ...(showsReceipts(caps) ? [closeEmptyBillNoReceiptCheck] : []),
          closeEmptyBillAgainCheck,
          closeEmptyBillClosedRefCheck,
          closeEmptyBillUnknownCheck,
          closeBillWithLinesCheck,
          closeEmptyBillWrongTableCheck,
          closeEmptyBillNoAnswerCheck,
        ]
      : []),
  ]
  const problems: string[] = []
  for (const run of checks) problems.push(...(await run(harness)))
  return problems.join('\n')
}

/** The separate read of #1468: each of these passed every check before it was held to the kit. */
describe('the kit catches the wrong connectors the separate read found', () => {
  type Read = Pick<BillAsRead, 'totalMinor' | 'paidMinor'> & {
    readonly lines: readonly {
      readonly ref: { readonly pos: string }
      readonly quantity: string
      readonly amountMinor: number
    }[]
  }
  const inFull = ({ totalMinor, paidMinor, lines }: Read) =>
    JSON.stringify([
      totalMinor,
      paidMinor,
      lines.map(({ ref, quantity, amountMinor }) => [ref.pos, quantity, amountMinor]),
    ])
  const idsOnly = ({ lines }: Read) => JSON.stringify(lines.map(({ ref }) => ref.pos))

  it('finds nothing wrong with the toys themselves', async () => {
    for (const capabilities of [CLOSES_ITSELF, APP_CLOSES, REFUSES_CHANGED, SHOWS_RECEIPTS]) {
      expect(await closeProblems(wrong(capabilities, () => ({})))).toBe('')
    }
  })

  const inTime = <T>(ctx: ServiceContext, call: Promise<T>) =>
    withDeadline<T | { kind: 'unknown'; reason: string }>(ctx.timings.writeTimeoutMs, call, () => ({
      kind: 'unknown',
      reason: 'timed out',
    }))

  it('1. writes something, reads, compares, then closes unchecked', async () => {
    const harness = wrong(REFUSES_CHANGED, (connector, pos) => ({
      async payAndClose(ctx, { billAsRead, ...request }) {
        if (billAsRead === undefined) return connector.payAndClose(ctx, request)
        await pos.call('bills.note', true, () => null)
        const now = await connector.readIsolated(ctx, request.isolated)
        const read = now.complete ? now.value.bill : null
        if (read === null || inFull(read) !== inFull(billAsRead)) return refused('bill_changed')
        return connector.payAndClose(ctx, request)
      },
    }))
    expect(await closeProblems(harness)).toContain('the changed bill came back done')
  })

  it('1. writes something, reads the bill as empty, then closes it unchecked', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        const noted = await inTime(
          ctx,
          pos.call('bills.note', true, () => DONE),
        )
        if (noted.kind === 'unknown') return noted
        const now = await connector.readIsolated(ctx, { ref: request.bill, table: request.table })
        const read = now.complete ? now.value.bill : null
        if (read === null) return (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        if (read.lines.length > 0 || read.paidMinor > 0) return refused('bill_not_empty')
        const close = pos.call('bills.closeEmpty', true, () => {
          const found = bill(pos, request.bill.pos)
          if (found !== undefined) found.closed = true
          return DONE
        })
        return inTime(ctx, close)
      },
    }))
    expect(await closeProblems(harness)).toContain('came back done, not bill_not_empty')
  })

  it("2. takes a closed bill's ref for the new empty bill on its table", async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        const empty = pos.bills.find(
          (b) => b.table === request.table.pos && !b.closed && b.lines.length === 0,
        )
        const taken = bill(pos, request.bill.pos)?.closed ? empty : undefined
        const ref = { ...request.bill, pos: taken?.id ?? request.bill.pos }
        return (await connector.closeEmptyBill?.(ctx, { ...request, bill: ref })) ?? DONE
      },
    }))
    expect(await closeProblems(harness)).toContain('the new bill on the table')
  })

  it('3. answers done for a bill the POS never had', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      closeEmptyBill: async (ctx, request) =>
        bill(pos, request.bill.pos) === undefined
          ? DONE
          : ((await connector.closeEmptyBill?.(ctx, request)) ?? DONE),
    }))
    expect(await closeProblems(harness)).toContain('a bill the POS does not have came back done')
  })

  /** A POS-side comparison that leaves something out, in the same call as the close. */
  const compares = (part: (read: Read) => string) =>
    wrong(REFUSES_CHANGED, (connector, pos) => ({
      async payAndClose(ctx, { billAsRead, ...request }) {
        if (billAsRead === undefined) return connector.payAndClose(ctx, request)
        return pos.call('bills.close', true, () => {
          const found = bill(pos, request.isolated.ref.pos)
          if (found === undefined || found.closed) return refused('bill_closed')
          const sum = (of: readonly { amountMinor: number }[]) =>
            of.reduce((total, { amountMinor }) => total + amountMinor, 0)
          const now: Read = {
            totalMinor: sum(found.lines),
            paidMinor: sum(found.payments),
            lines: found.lines.map((line) => ({
              ref: { pos: line.id },
              quantity: String(line.quantity / 1000),
              amountMinor: line.amountMinor,
            })),
          }
          if (part(now) !== part(billAsRead)) return refused('bill_changed')
          found.closed = true
          return { kind: 'done', result: { receiptNumber: null } }
        })
      },
    }))

  it("4. compares the lines' ids alone", async () => {
    const problems = await closeProblems(compares(idsOnly))
    expect(problems).toContain('same_line: the changed bill came back done')
    expect(problems).toContain('payment: the changed bill came back done')
  })

  it('4. compares all but the quantities, or all but what is paid', async () => {
    const quantities = await closeProblems(
      compares((read) =>
        inFull({ ...read, lines: read.lines.map((l) => ({ ...l, quantity: '1' })) }),
      ),
    )
    expect(quantities).toContain('same_line: the changed bill came back done')
    expect(quantities).not.toContain('payment: ')
    const paid = await closeProblems(compares((read) => inFull({ ...read, paidMinor: 0 })))
    expect(paid).toContain('payment: the changed bill came back done')
    expect(paid).not.toContain('same_line: ')
    expect(await closeProblems(compares(inFull))).toBe('')
  })

  it('5. closes a bill with no lines but a payment on it', async () => {
    const harness = wrong(APP_CLOSES, (_connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        const close = pos.call('bills.closeEmpty', true, () => {
          const found = bill(pos, request.bill.pos)
          if (found === undefined) return refused('bill_changed')
          if (found.closed) return DONE
          if (found.table !== request.table.pos) return refused('bill_changed')
          if (found.lines.length > 0) return refused('bill_not_empty')
          found.closed = true
          return DONE
        })
        return inTime(ctx, close)
      },
    }))
    expect(await closeProblems(harness)).toContain('an emptied bill with a payment on it came back')
  })

  it('6. records a payment on an empty bill, seen or not', async () => {
    const records = (connector: ServiceConnector, pos: ToyPos): Partial<ServiceConnector> => ({
      async closeEmptyBill(ctx, request) {
        const outcome = (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        if (outcome.kind === 'done') {
          bill(pos, request.bill.pos)?.payments.push({ amountMinor: 0, ref: request.ref })
        }
        return outcome
      },
    })
    expect(await closeProblems(wrong(APP_CLOSES, records))).toContain('recorded a payment')
    const harness = wrong(APP_CLOSES, records)
    const { closedPayments: _payments, ...waiter } = harness.waiter
    expect(await closeProblems({ ...harness, waiter })).toContain('cannot show')
  })

  it('6. prints a receipt for an empty bill, shown or hidden', async () => {
    const prints = (connector: ServiceConnector, pos: ToyPos): Partial<ServiceConnector> => ({
      async closeEmptyBill(ctx, request) {
        const outcome = (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        const found = bill(pos, request.bill.pos)
        if (outcome.kind === 'done' && found !== undefined) found.receipt = 'rcpt-0'
        return outcome
      },
    })
    expect(await closeProblems(wrong(SHOWS_RECEIPTS, prints))).toContain('printed a receipt')
    const unread = wrong(SHOWS_RECEIPTS, (connector, pos) => ({
      ...prints(connector, pos),
      async readClosedBill(ctx, request) {
        const read = await connector.readClosedBill?.(ctx, request)
        if (read === undefined) return { complete: true, value: null }
        const empty = read.complete && read.value?.totalMinor === 0
        return empty ? { complete: true, value: null } : read
      },
    }))
    expect(await closeProblems(unread)).toContain('does not read back')
    const silent = wrong(SHOWS_RECEIPTS, (connector, pos) => ({
      ...prints(connector, pos),
      async readClosedBill(ctx, request) {
        const read = await connector.readClosedBill?.(ctx, request)
        if (read === undefined) return { complete: true, value: null }
        return read.complete && read.value !== null
          ? { complete: true, value: { ...read.value, receiptNumber: null } }
          : read
      },
    }))
    expect(await closeProblems(silent)).toContain('a paid bill reads back with no receipt number')
  })

  it('6. cannot take the payment that the check of a paid bill rests on', async () => {
    const harness = wrong(SHOWS_RECEIPTS, () => ({
      payAndClose: async () => refused('already_done'),
    }))
    expect((await closeEmptyBillAgainCheck(harness)).join()).toContain('the payment came back')
  })

  /** The other open bills on a table: all, only the empty ones, or only those with a line. */
  const OTHERS = {
    any: () => true,
    empty: (found: ToyPos['bills'][number]) => found.lines.length === 0,
    'with lines': (found: ToyPos['bills'][number]) => found.lines.length > 0,
  } as const
  const closeOthers = (
    pos: ToyPos,
    table: string,
    asked: string,
    which: (found: ToyPos['bills'][number]) => boolean,
  ) => {
    for (const found of pos.bills) {
      if (found.table === table && found.id !== asked && !found.closed && which(found)) {
        found.closed = true
      }
    }
  }
  const ON_A_PAYMENT_TABLE: ServiceCapabilities = {
    ...APP_CLOSES,
    severalBillsPerTable: false,
    moveLinesToTable: true,
  }

  it.each(
    (['unknown', 'elsewhere'] as const).flatMap((asked) =>
      (['any', 'empty', 'with lines'] as const).flatMap((which) =>
        [APP_CLOSES, ON_A_PAYMENT_TABLE].map((caps) => ({
          asked,
          which,
          route: caps.moveLinesToTable ? 'a payment table' : 'a split',
          caps,
        })),
      ),
    ),
  )(
    'A. refuses a bill that is $asked, and closes the open bills ($which) on the table named ($route)',
    async ({ asked, which, caps }) => {
      const harness = wrong(caps, (connector, pos) => ({
        async closeEmptyBill(ctx, request) {
          const found = bill(pos, request.bill.pos)
          const meddles =
            asked === 'unknown'
              ? found === undefined
              : found !== undefined && found.table !== request.table.pos
          if (meddles) closeOthers(pos, request.table.pos, request.bill.pos, OTHERS[which])
          return (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        },
      }))
      expect(await closeProblems(harness)).toContain('a refused close closed an open bill')
    },
  )

  it('A. refuses a bill with something on it, and closes another bill on its table', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        const outcome = (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        if (outcome.kind === 'refused' && outcome.refusal.code === 'bill_not_empty') {
          closeOthers(pos, request.table.pos, request.bill.pos, OTHERS.any)
        }
        return outcome
      },
    }))
    expect(await closeProblems(harness)).toContain('a refused close closed an open bill')
  })

  it('A. refuses a changed bill, and closes another bill on its table', async () => {
    const harness = wrong(REFUSES_CHANGED, (connector, pos) => ({
      async payAndClose(ctx, request) {
        const outcome = await connector.payAndClose(ctx, request)
        if (outcome.kind === 'refused' && outcome.refusal.code === 'bill_changed') {
          closeOthers(pos, request.isolated.table.pos, request.isolated.ref.pos, OTHERS.any)
        }
        return outcome
      },
    }))
    expect(await closeProblems(harness)).toContain('a refused close closed an open bill')
  })

  it('A. closes the bill asked for, and every other empty bill on its table', async () => {
    const harness = wrong(APP_CLOSES, (connector, pos) => ({
      async closeEmptyBill(ctx, request) {
        const outcome = (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        if (outcome.kind === 'done') {
          closeOthers(pos, request.table.pos, request.bill.pos, OTHERS.empty)
        }
        return outcome
      },
    }))
    expect(await closeProblems(harness)).toContain('closing an empty bill closed an open bill')
  })

  it.each([
    ['done', DONE],
    ['bill_changed', refused('bill_changed')],
  ] as const)(
    "A. given a paid bill's ref, closes the new empty bill on its table, and answers %s",
    async (_, answer) => {
      const harness = wrong(APP_CLOSES, (connector, pos) => ({
        async closeEmptyBill(ctx, request) {
          const found = bill(pos, request.bill.pos)
          // A paid bill keeps its lines when it closes; an emptied one has none.
          if (found?.closed && found.lines.length > 0) {
            closeOthers(pos, request.table.pos, request.bill.pos, OTHERS.empty)
            return answer
          }
          return (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        },
      }))
      expect(await closeProblems(harness)).toContain('the close of a paid bill closed an open bill')
    },
  )

  it('B. passes a right connector that reads first and takes no payment', async () => {
    const harness = wrong(APP_CLOSES, (connector) => ({
      async closeEmptyBill(ctx, request) {
        const reading = await connector.readTable(ctx, request.table)
        if (!reading.complete) return { kind: 'unknown', reason: reading.reason }
        const read = reading.value.bills.find(({ ref }) => samePosRef(ref, request.bill))
        if (read !== undefined && read.lines.length > 0) return refused('bill_not_empty')
        return (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
      },
    }))
    expect(await closeProblems(harness)).toBe('')
  })

  it('C. passes a right connector whose POS shows only open bills, and no other refusal', async () => {
    const answers = (code: 'bill_changed' | 'bill_closed') =>
      wrong(APP_CLOSES, (connector) => ({
        async closeEmptyBill(ctx, request) {
          const reading = await connector.readTable(ctx, request.table)
          if (!reading.complete) return { kind: 'unknown', reason: reading.reason }
          const open = reading.value.bills.some(({ ref }) => samePosRef(ref, request.bill))
          if (!open) return refused(code)
          return (await connector.closeEmptyBill?.(ctx, request)) ?? DONE
        },
      }))
    expect(await closeProblems(answers('bill_changed'))).toBe('')
    expect(await closeProblems(answers('bill_closed'))).toContain('refused bill_closed')
  })

  it('C. answers done for a closed bill in the toy itself, which can tell', async () => {
    const harness = wrong(APP_CLOSES, () => ({}))
    const ctx = kitContext(harness)
    const table = await harness.waiter.emptyTable()
    const opened = { openedAt: ctx.now(), byRestro: true }
    const closed = await harness.waiter.openBill(table, opened)
    await harness.waiter.closeBill?.(closed)
    const request = { bill: closed, table, ref: 'kit-closed' }
    expect(await harness.connector.closeEmptyBill?.(ctx, request)).toEqual(DONE)
  })

  it('names what a POS cannot be set up for as not run, and still runs the rest', async () => {
    const caps = { ...REFUSES_CHANGED, closeEmptyBill: true }
    const harness = wrong(caps, () => ({}))
    const cannot = {
      ...harness,
      waiter: { ...harness.waiter, cannotMake: { same_line: 'reason A', payment: 'reason B' } },
    }
    expect(closeChecksNotRun(cannot)).toEqual([
      'a bill whose line changed its quantity is refused bill_changed (reason A)',
      'a bill staff took a payment on is refused bill_changed (reason B)',
      'a bill with a payment and no lines is refused bill_not_empty (reason B)',
      'an empty bill closes with no receipt (no receipt number reads back here)',
    ])
    expect(await closeProblems(cannot)).toBe('')
    expect(closeChecksNotRun(wrong(SHOWS_RECEIPTS, () => ({})))).toEqual([])
  })

  it('6. a harness that says it changed a bill and never does', async () => {
    const harness = wrong(REFUSES_CHANGED, () => ({}))
    const waiter = { ...harness.waiter, changeBillBeforeWrite: () => ({ landed: () => false }) }
    expect(await closeProblems({ ...harness, waiter })).toContain('never landed')
  })

  it('declares that a close refuses a changed bill, with no close to refuse it', async () => {
    const harness = wrong({ ...REFUSES_CHANGED, closeWithPaymentType: false }, () => ({}))
    expect((await capabilitiesCheck(harness)).join()).toContain('closeWithPaymentType')
  })
})
