// The one fixed order every service write locks its rows in (design §2.3, D117), so two writers
// can never deadlock: the sitting first, then the table's order, then sent orders, then the lease
// rows, then everything else. Inside one kind, rows are locked in the order of their keys. A
// transaction that asks for a row out of this order is a programming error and throws before the
// database is asked, so a wrong order is found by the first test that runs it, not by a deadlock
// on a busy night.
//
// The ledger sees a table's row only where it is locked after a lease: a payment table's lease comes
// before its row (RR-62). A claim's write of `payment_table_id` takes the row through the foreign
// key, after the lease, so an unmark takes the lease first too (`markPaymentTable`), and they queue
// at the lease. Opening a table, and marking one, hold the row before the sittings, by hand: they
// never take a lease, so they do not claim it here.
//
// Pure: no I/O. `rows.ts` asks the ledger before every `FOR UPDATE` / `FOR SHARE`.

/**
 * The kinds of row, in locking order. The venue row comes before all of them (`lockLiveVenue`,
 * taken by the engine at the start of every command); a command that needs every venue of the
 * organisation locks them in id order, its own in its place among them, and only then the
 * organisation's own row.
 */
export const LOCK_RANKS = [
  // The organisation's row in `tenants` (D212): whoever may end an owner takes it, so two of them
  // queue and the second one counts the owners the first one left (`owners.ts`). After the venues
  // and before the staff rows; `lockOrganizationRow` takes it.
  'organization',
  'sitting',
  'table_order',
  'sent_order',
  'lease',
  // A payment table's row, after its lease (RR-O13); `markPaymentTable`'s unmark claims it.
  'table',
  'bill_reading',
  'waiter_call',
  'pause',
  'alert',
  'staff',
  // A payment (#108's `payment.observe` locks it alone; the paying route places its own locks).
  'payment',
  // Reservations (#323), at the very end on purpose: seating a party opens the table, so a
  // handler locks the sitting and its order first and the reservation after it (tickets #329 and
  // #332 need exactly that order). A handler that would need the other way around — a reservation
  // held before a sitting — is a stop-and-ask, not a reordering of this list.
  //
  // A reservation ranks before the night's record: a command is given a line's id and must read
  // that line to learn which night it belongs to, so the line is locked first and its night's
  // record after it. The night's own commands (closing it, the sweep) therefore lock the night's
  // reservations first and the record after them, in this same order.
  'reservation',
  'reservation_night',
  'guest',
  // Song requests (#521), after everything else and after `payment` on purpose: the money ranks
  // before the row it is for, exactly as a prepayment's does, so the worker's capture and release
  // lock the payment first and the request after it (`lockPrepayment` is the same shape). The DJ's
  // play-mark enters by the request's id and hands each payment to the worker instead of calling
  // the provider itself.
  //
  // The night's record ranks **before** the requests on it, the opposite way around from
  // reservations, and that is deliberate: every song command refills the awaiting-play set before
  // it returns (`fillAwaitingSet`), which needs the night's counter and the requests it promotes
  // together, so the night has to be the outer lock. It makes the night's row the one mutex of the
  // feature: two song writes of one night never run at once. A command given only a request's id
  // reads it unlocked first to learn its night (`nightOfRequest`), which is safe because a request
  // never moves night.
  'song_night',
  'song_request',
] as const

/** One kind of row. */
export type LockRank = (typeof LOCK_RANKS)[number]

/** A row asked for out of the fixed order. */
export class LockOrderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LockOrderError'
  }
}

/** The rows one transaction holds, and the check that the next one keeps the order. */
export class LockLedger {
  #rank = -1
  #lastKey: string | null = null
  readonly #held = new Set<string>()

  /** True when this transaction already holds the row. */
  holds(rank: LockRank, key: string): boolean {
    return this.#held.has(`${rank}:${key}`)
  }

  /**
   * Records that the transaction is about to lock these rows of one kind, and throws
   * `LockOrderError` when that breaks the order. Rows already held are skipped; the rest must come
   * after everything held so far. Returns the keys still to lock, sorted.
   */
  claim(rank: LockRank, keys: readonly string[]): string[] {
    const index = LOCK_RANKS.indexOf(rank)
    const fresh = [...new Set(keys)].filter((key) => !this.holds(rank, key)).sort(compareKeys)
    if (fresh.length === 0) return []
    if (index < this.#rank) {
      throw new LockOrderError(
        `a ${rank} row is locked after a ${LOCK_RANKS[this.#rank]} row; the order is ${LOCK_RANKS.join(' → ')}`,
      )
    }
    const first = fresh[0] as string
    if (index === this.#rank && this.#lastKey !== null && compareKeys(first, this.#lastKey) < 0) {
      throw new LockOrderError(
        `${rank} rows are locked out of key order (${first} after ${this.#lastKey}); lock them in one call`,
      )
    }
    for (const key of fresh) this.#held.add(`${rank}:${key}`)
    this.#rank = index
    this.#lastKey = fresh[fresh.length - 1] as string
    return fresh
  }
}

/** Keys compare by code unit, like Postgres's `C` collation: never by a language's rules. */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
