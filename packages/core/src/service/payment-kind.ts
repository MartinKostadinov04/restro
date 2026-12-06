// The three shapes a payment row has (#582, #523; D136 12.1, D163). A table's payment (`on_bill`,
// `pay_first`) pays a table's bill: it has its table and its sitting, and nothing else. A
// prepayment pays a reservation from the booking page: it has its reservation. One guest's ask for it too
// of a song request has its request. Neither of the last two has a table, a sitting or a POS step.
// The database holds all three ways (`payments_table_or_reservation`), and every reader goes
// through these guards rather than through a null: a reader of tables asks `tablePaymentOf` (null
// for a prepayment and for a song's payment, which it then leaves out on purpose), a reader of
// reservations asks `prepaymentOf`, a reader of song requests asks `songPaymentOf`.

import { payments, TABLE_PAYMENT_KINDS } from '@restro/db'
import { inArray } from 'drizzle-orm'

type Row = typeof payments.$inferSelect

/** A kind of payment that pays a table's bill. */
export type TablePaymentKind = (typeof TABLE_PAYMENT_KINDS)[number]

/** The fields that tell the two shapes apart. */
type Shape = Pick<Row, 'kind' | 'tableId' | 'sittingId'>

/** A table's payment: its table and sitting are set. */
export type TablePayment<T extends Shape = Row> = T & {
  readonly kind: TablePaymentKind
  readonly tableId: string
  readonly sittingId: string
}

/** A reservation's prepayment: its reservation is set, and it has no table or sitting. */
export type Prepayment<T extends Shape & Pick<Row, 'reservationId'> = Row> = T & {
  readonly kind: 'prepayment'
  readonly tableId: null
  readonly sittingId: null
  readonly reservationId: string
}

/**
 * One guest's ask for it too on a song request (#521, #523; D163): its request is set, and it has no
 * table, no sitting and no reservation. Like a prepayment it never enters the bill's route.
 */
export type SongPayment<T extends Shape & Pick<Row, 'songRequestId'> = Row> = T & {
  readonly kind: 'song_request'
  readonly tableId: null
  readonly sittingId: null
  readonly songRequestId: string
}

/** True for a reservation's prepayment. */
export function isPrepayment(row: Pick<Row, 'kind'>): boolean {
  return row.kind === 'prepayment'
}

/** True for one guest's ask for it too on a song request (#523). */
export function isSongPayment(row: Pick<Row, 'kind'>): boolean {
  return row.kind === 'song_request'
}

/**
 * The row as a song request's payment, or null for any other kind (#523). The database holds the
 * shape both ways (`payments_table_or_reservation`), so a row of this kind without its request, or
 * with a table, cannot be stored and meeting one throws.
 */
export function songPaymentOf<T extends Shape & Pick<Row, 'songRequestId'>>(
  row: T,
): SongPayment<T> | null {
  if (row.kind !== 'song_request') return null
  if (row.songRequestId === null || row.tableId !== null || row.sittingId !== null) {
    throw new Error('a song payment without its request, or with a table')
  }
  return row as SongPayment<T>
}

/**
 * The row as a table's payment, or null for a prepayment or a song request's payment. A table's
 * kind without its table or sitting cannot be stored (the check), so meeting one throws rather than
 * being read as either.
 */
export function tablePaymentOf<T extends Shape>(row: T): TablePayment<T> | null {
  if (row.kind === 'prepayment' || row.kind === 'song_request') return null
  if (!(TABLE_PAYMENT_KINDS as readonly string[]).includes(row.kind)) {
    throw new Error(`a payment of an unknown kind: ${row.kind}`)
  }
  if (row.tableId === null || row.sittingId === null) {
    throw new Error('a table payment without its table or sitting')
  }
  return row as TablePayment<T>
}

/**
 * The row as a table's payment, for a reader that only ever meets one: a row it found through its
 * table, its sitting or its payment table. Throws for a prepayment, which such a reader cannot meet.
 */
export function tablePaymentOnly<T extends Shape>(row: T): TablePayment<T> {
  const table = tablePaymentOf(row)
  if (table === null) throw new Error('a payment with no table where only a table payment can be')
  return table
}

/** The row as a reservation's prepayment, or null for a table's payment. */
export function prepaymentOf<T extends Shape & Pick<Row, 'reservationId'>>(
  row: T,
): Prepayment<T> | null {
  if (row.kind !== 'prepayment') return null
  if (row.reservationId === null || row.tableId !== null || row.sittingId !== null) {
    throw new Error('a prepayment without its reservation, or with a table')
  }
  return row as Prepayment<T>
}

/** The `where` that keeps a query to table payments (it leaves prepayments out on purpose). */
export const isTablePaymentKind = () => inArray(payments.kind, [...TABLE_PAYMENT_KINDS])

/**
 * A row a query found through its table (`where table_id in …`, a join on its table or sitting),
 * with its table as set: such a query never meets a prepayment, which has none. Throws for a row
 * without one.
 */
export function foundByTable<T extends { readonly tableId: string | null }>(
  row: T,
): T & { readonly tableId: string } {
  if (row.tableId === null) throw new Error('a payment found through its table has none')
  return row as T & { readonly tableId: string }
}

/** A row a query found through its sitting, with its sitting as set (as `foundByTable`). */
export function foundBySitting<T extends { readonly sittingId: string | null }>(
  row: T,
): T & { readonly sittingId: string } {
  if (row.sittingId === null) throw new Error('a payment found through its sitting has none')
  return row as T & { readonly sittingId: string }
}
