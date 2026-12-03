// One Log row per sent order, and one per payment (S15, #491): a phone's order writes a line for
// each step ("Waiting", "Sending", "Added"), a payment one for each state of the money (asked,
// started, authorised, charged, the table freed), and a person reading the Log at 03:00 wants each
// once, with where it stands now. The newest line of a sent order or a payment stands for it,
// where that line is; its older steps fold under it and open on a tap. Only the lines loaded are
// folded: "Show earlier" reads more.
import type { LogLineView } from '@/server/tonight/night-view'

/** The kinds that are steps of one sent order. */
const ORDER_STEP_KINDS: ReadonlySet<LogLineView['kind']> = new Set([
  'sent_order.state',
  'sent_order.landed_late',
])

/**
 * What a line is a step of: its sent order or its payment, as one key; null for a line that stands
 * alone. A payment's other lines (an answer, a refund, a dispute) are events of their own.
 */
export function stepOf(line: LogLineView): string | null {
  if (ORDER_STEP_KINDS.has(line.kind)) return line.sentOrderId
  if (line.kind === 'payment.state') return line.paymentId
  return null
}

/** One row of the Log: a line, and the older steps of the same sent order or payment (newest first). */
export interface LogItem {
  readonly line: LogLineView
  readonly steps: readonly LogLineView[]
}

/** The Log's lines (newest first) as rows: each sent order's or payment's steps under its newest line. */
export function foldOrderSteps(lines: readonly LogLineView[]): LogItem[] {
  const items: { line: LogLineView; steps: LogLineView[] }[] = []
  const byThing = new Map<string, { line: LogLineView; steps: LogLineView[] }>()
  for (const line of lines) {
    const thing = stepOf(line)
    const head = thing === null ? undefined : byThing.get(thing)
    if (head !== undefined) {
      head.steps.push(line)
      continue
    }
    const item = { line, steps: [] }
    items.push(item)
    if (thing !== null) byThing.set(thing, item)
  }
  return items
}
