// One Log row per sent order (S15): its newest step stands for it, the older ones fold under it.
import { describe, expect, it } from 'vitest'

import type { LogLineView } from '@/server/tonight/night-view'

import { foldOrderSteps } from './log-groups'

const line = (seq: number, kind: LogLineView['kind'], sentOrderId: string | null) =>
  ({ seq, kind, sentOrderId }) as LogLineView

describe('folding a sent order’s steps', () => {
  it('keeps one row per sent order at its newest step, the older steps under it', () => {
    const rows = foldOrderSteps([
      line(9, 'sent_order.state', 'so_a'),
      line(8, 'pause.started', null),
      line(7, 'sent_order.state', 'so_a'),
      line(6, 'sent_order.state', 'so_b'),
      line(5, 'sent_order.state', 'so_a'),
    ])
    expect(rows.map((row) => [row.line.seq, row.steps.map((step) => step.seq)])).toEqual([
      [9, [7, 5]],
      [8, []],
      [6, []],
    ])
  })

  it('leaves every other line as it is, even one that names a sent order', () => {
    const rows = foldOrderSteps([
      line(3, 'alert.raised', 'so_a'),
      line(2, 'sent_order.landed_late', 'so_a'),
      line(1, 'sent_order.state', 'so_a'),
    ])
    expect(rows.map((row) => [row.line.seq, row.steps.map((step) => step.seq)])).toEqual([
      [3, []],
      [2, [1]],
    ])
  })
})

describe('folding a payment’s steps (#491)', () => {
  const pay = (seq: number, kind: LogLineView['kind'], paymentId: string | null) =>
    ({ seq, kind, paymentId, sentOrderId: null }) as LogLineView
  const shape = (rows: ReturnType<typeof foldOrderSteps>) =>
    rows.map((row) => [row.line.seq, row.steps.map((step) => step.seq)])

  it('keeps one row per payment at its newest step, the older steps under it', () => {
    const rows = foldOrderSteps([
      pay(7, 'payment.state', 'py_a'),
      pay(6, 'payment.state', 'py_a'),
      pay(5, 'pause.started', null),
      pay(4, 'payment.state', 'py_b'),
      pay(3, 'payment.state', 'py_a'),
      pay(2, 'payment.state', 'py_a'),
      pay(1, 'payment.state', 'py_a'),
    ])
    expect(shape(rows)).toEqual([
      [7, [6, 3, 2, 1]],
      [5, []],
      [4, []],
    ])
  })

  it('leaves a payment’s answer and refund lines as rows of their own', () => {
    const rows = foldOrderSteps([
      pay(4, 'payment.answered', 'py_a'),
      pay(3, 'payment.refund_seen', 'py_a'),
      pay(2, 'payment.state', 'py_a'),
      pay(1, 'payment.state', 'py_a'),
    ])
    expect(shape(rows)).toEqual([
      [4, []],
      [3, []],
      [2, [1]],
    ])
  })

  it('does not fold payment lines that name no payment', () => {
    expect(
      foldOrderSteps([pay(2, 'payment.state', null), pay(1, 'payment.state', null)]),
    ).toHaveLength(2)
  })
})
