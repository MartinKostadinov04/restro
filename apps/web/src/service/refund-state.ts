// How one refund stands, in the words of the screen (#222, 148, #1290; D213, D214): one ladder for
// the night's payments, the payment's sheet and the night's CSV, so none says more than another.
import type { RefundRecordView } from '@/server/tonight/payment-view'
import type { WhoView } from '@/server/tonight/who'

type Say = (key: string, values?: Record<string, string | number>) => string

/** What the words need of a refund. */
export interface RefundStateRow extends RefundRecordView {
  readonly failed: boolean
  /** The provider has the refund and hasn't made it yet (#1398). */
  readonly held?: boolean
  readonly sending?: boolean
  readonly waitsForAccess?: boolean
  readonly noReceipt?: boolean
  /** A song payment's refund: it has no storno to wait for (#869). */
  readonly song?: unknown
  readonly storno: { readonly by: WhoView; readonly time: string } | null
  readonly seen?: { readonly by: WhoView; readonly time: string } | null
}

export interface RefundStateWords {
  readonly say: Say
  readonly who: (by: WhoView) => string
  readonly provider: string
  /** The refund's amount, as the screen writes money. */
  readonly amt: string
  /** The sheet and the CSV: "not known if refunded" in place of the whole sentence. */
  readonly short?: boolean
  /** The CSV names who made the storno, and when, in columns of its own. */
  readonly stornoInColumns?: boolean
}

/** What is asked or recorded about its storno; '' where none is owed. */
function stornoText(refund: RefundStateRow, words: RefundStateWords): string {
  const { say, who } = words
  if (refund.storno !== null) {
    return words.stornoInColumns === true
      ? say('st_ok')
      : say('py_storno', { who: who(refund.storno.by), time: refund.storno.time })
  }
  // A song payment's refund has no storno to wait for (#869), nor one of a card whose money no
  // receipt covers (D202, #1068, #1290): nothing is said.
  if (refund.song != null || refund.noReceipt === true) return ''
  if (refund.receiptUnknown !== true) return say('nt_fix_storno')
  return refund.noReceiptSaid == null
    ? say('nt_fix_storno_if')
    : say('nr_said', { who: who(refund.noReceiptSaid.by), time: refund.noReceiptSaid.time })
}

/**
 * True where the money went back: made by the provider, or recorded so by a person. What the sheet's
 * "Refunded" counts: a refund on its way, held or failed isn't in it.
 */
export function refundIsMade(refund: RefundStateRow): boolean {
  if (refund.failed || refund.unknown === true) return false
  return refund.answer?.value === 'refunded' || (refund.held !== true && refund.sending !== true)
}

/** How a refund stands. Never "failed" or "being sent" while nobody knows (#1290). */
export function refundStateText(refund: RefundStateRow, words: RefundStateWords): string {
  const { say, who, provider, amt } = words
  const answer = refund.answer ?? null
  const recorded = answer === null ? null : { who: who(answer.by), time: answer.time }
  if (refund.failed) {
    const failed =
      answer?.value === 'not_refunded' && recorded !== null
        ? say('ru_said_no', recorded)
        : say('py_refund_failed', { provider })
    // A failed refund a manager saw says so, and who (#234), as "Storno done" does.
    return refund.seen == null
      ? failed
      : `${failed} · ${say('lg_pay_refund_seen')} · ${who(refund.seen.by)}, ${refund.seen.time}`
  }
  if (refund.unknown === true) {
    return words.short === true ? say('ru_short') : say('ru_t', { amt, provider })
  }
  if (answer?.value === 'refunded' && recorded !== null) {
    const storno = stornoText(refund, words)
    const said = say('ru_said_yes', { amt, ...recorded })
    return storno === '' ? said : `${said} · ${storno}`
  }
  // No storno is named while the provider holds it: one is asked for when the money goes back (#1398).
  if (refund.held === true) return say('py_refund_held', { provider })
  if (refund.waitsForAccess === true) return say('py_refund_waiting', { provider })
  if (refund.sending === true) return say('py_refund_sending')
  return stornoText(refund, words)
}
