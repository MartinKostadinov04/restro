// What a manager reads of the money of one payment that a stop ended (#1523): the count beside the
// stop in the Log, the list "Not known if charged", and the line on the table on Tonight.
import {
  type EndedCount,
  type PaymentLookKind,
  readLog,
  readNightPayments,
  readTonight,
  type ServiceContext,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

export interface MoneyToldDeps {
  /** Read at each call: the suites open their pool and make their venue before their tests. */
  readonly pool: () => DbPool
  readonly query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>
  readonly venue: () => { readonly tenantId: string; readonly venueId: string }
  readonly manager: () => ServiceContext['actor']
}

export interface MoneyTold {
  /** What the stop's entry counts: the payment in one part. */
  readonly counted: EndedCount | null
  /** True where the payment is in the list of those not known if charged. */
  readonly listedUnknown: boolean
  /** Set where the same list has it as not charged, its table still marked: what the mark says. */
  readonly listedLocked?: PaymentLookKind | undefined
  /** What the tables say has to be looked at. */
  readonly looks: readonly PaymentLookKind[]
}

/** One payment that the last stop ended, in each part of the count. */
export const ONE_NOT_CHARGED: EndedCount = { total: 1, notCharged: 1, unknown: 0, charged: 0 }
export const ONE_UNKNOWN: EndedCount = { total: 1, notCharged: 0, unknown: 1, charged: 0 }
export const ONE_CHARGED: EndedCount = { total: 1, notCharged: 0, unknown: 0, charged: 1 }

export function moneyTold(deps: MoneyToldDeps) {
  return async (paymentId: string): Promise<MoneyTold> => {
    const input = { ...deps.venue(), actor: deps.manager() }
    const [cause] = await deps.query(
      `select cause_seq::int as seq from restro.log_entries
        where payment_id = $1 and kind = 'payment.state' and cause_seq is not null
        order by seq desc limit 1`,
      [paymentId],
    )
    const seq = cause?.seq
    if (typeof seq !== 'number') throw new Error(`nothing stopped ${paymentId}`)
    const log = await readLog(deps.pool(), { ...input, reach: seq })
    const night = await readNightPayments(deps.pool(), input)
    const tonight = await readTonight(deps.pool(), input)
    if (!log.ok || !night.ok || !tonight.ok) throw new Error('a manager could not read the night')
    const listed = night.payments.unknown.find((row) => row.paymentId === paymentId)
    return {
      counted: log.page.rows.find((row) => row.seq === seq)?.stop?.ended ?? null,
      listedUnknown: listed !== undefined && listed.locked === undefined,
      listedLocked: listed?.locked,
      looks: tonight.tonight.tables.flatMap((table) =>
        (table.paymentLooks ?? []).map((one) => one.look),
      ),
    }
  }
}
