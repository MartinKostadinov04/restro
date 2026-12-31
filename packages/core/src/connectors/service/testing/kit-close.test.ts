import { describe, expect, it } from 'vitest'

import type { ServiceCapabilities } from '../capabilities'
import type { ServiceConnector } from '../connector'
import { samePosRef } from '../pos-ref'
import {
  changedBillCheck,
  changedBillUndeclaredCheck,
  closeBillWithLinesCheck,
  closeEmptyBillAgainCheck,
  closeEmptyBillCheck,
  closeEmptyBillNoAnswerCheck,
  closeEmptyBillWrongTableCheck,
  emptiedBillCheck,
  ownTableCloseCheck,
} from './checks-close'
import { capabilitiesCheck } from './checks-read'
import type { WriteHarness } from './harness'
import { serviceConnectorSuite } from './suite'
import { TOY_CAPABILITIES, type ToyPos, toyConnector, toyHarness } from './toy-pos'

// The kit's checks of a bill closed on the guests' own table (D221, #1465): each declared value of
// both facts on a connector that is right, and connectors wrong on purpose, one per check.

const CLOSES_ITSELF: ServiceCapabilities = { ...TOY_CAPABILITIES, emptiedBillClosesItself: true }
const APP_CLOSES: ServiceCapabilities = { ...TOY_CAPABILITIES, closeEmptyBill: true }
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
  closeRefusesChangedBill: true,
})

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
const refused = (code: 'already_done' | 'bill_closed') =>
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
    const { changeBillBeforeNextWrite: _change, ...waiter } = wrong(
      REFUSES_CHANGED,
      () => ({}),
    ).waiter
    expect(await changedBillCheck({ ...wrong(REFUSES_CHANGED, () => ({})), waiter })).not.toEqual(
      [],
    )
    const closes = wrong(APP_CLOSES, () => ({}))
    expect(await closeBillWithLinesCheck({ ...closes, waiter })).not.toEqual([])
    const { stallNextWrite: _stall, ...faults } = closes.faults
    expect(await closeEmptyBillNoAnswerCheck({ ...closes, faults })).not.toEqual([])
  })
})
