// The same call refused three times running at one account while Restro's key and the account both
// answer (#1290, D214): nothing is paused, and Restro's team hears of the call once.
//
// - Counted per account and call, in this worker's memory: a worker started again counts from
//   nothing, so its alert comes at most two refusals later. A good answer to the same call starts
//   its count again; a proof that found something wrong with the key or the account, or a pause for
//   it standing, starts all of them again, since those refusals are explained. A fault of the key
//   does so for every venue it pauses.
// - The alert is raised only after a proof found everything good (`AccessProofs`), and closed, with
//   no message, by the next good answer to that call at the venue's present account. One a worker
//   before this one raised is known by asking the database once per account, at the first good
//   answer.
// - What concerns one account is done one after another, in the order the calls were heard, so an
//   alert never opens behind the good answer that would have closed it.

import type { ProviderCall } from '@restro/core'
import { PAYMENT_CALL_REFUSED_KIND } from '@restro/core/service'
import { alerts, type DbPool, withTenant } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'

import type { PayingRef } from '../jobs/payment-breaker'

/** How many refusals running make the alert. */
export const REFUSALS_TO_TELL = 3

export interface CallRefusal {
  readonly call: string
  readonly code: string | null
  readonly requestId: string | null
}

interface AccountCalls {
  readonly refused: Map<string, CallRefusal & { readonly count: number }>
  /** The calls whose alert may be open; null until the database was asked. */
  open: Set<string> | null
  /** What is being done about this account, one thing after another. */
  work: Promise<void>
}

export class RefusedCalls {
  readonly #accounts = new Map<string, AccountCalls>()

  /** Counts one answer; true when it is the refusal that makes `REFUSALS_TO_TELL` running. */
  heard(key: string, call: ProviderCall): boolean {
    const { refused } = this.#of(key)
    if (call.outcome === 'good') {
      refused.delete(call.call)
      return false
    }
    const count = (refused.get(call.call)?.count ?? 0) + 1
    refused.set(call.call, { call: call.call, code: call.code, requestId: call.requestId, count })
    return count === REFUSALS_TO_TELL
  }

  /** Every count of the account starts again. */
  forget(key: string): void {
    this.#accounts.get(key)?.refused.clear()
  }

  /** Raises the alert of each call refused often enough, as the counts stand when its turn comes. */
  tell(key: string, raise: (refusal: CallRefusal) => Promise<void>): Promise<void> {
    const account = this.#of(key)
    return this.#inTurn(account, async () => {
      for (const { count, ...refusal } of [...account.refused.values()]) {
        if (count < REFUSALS_TO_TELL) continue
        account.open?.add(refusal.call)
        await raise(refusal)
      }
    })
  }

  /** Closes the call's alert, where one may be open. `close` says whether it did. */
  close(
    key: string,
    call: string,
    openCalls: () => Promise<readonly string[]>,
    close: () => Promise<boolean>,
  ): Promise<void> {
    const account = this.#of(key)
    return this.#inTurn(account, async () => {
      account.open ??= new Set(await openCalls())
      if (!account.open.has(call)) return
      if (await close()) account.open.delete(call)
    })
  }

  /** Waits for what is being done now (for tests). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#accounts.values()].map(({ work }) => work))
  }

  #of(key: string): AccountCalls {
    const known = this.#accounts.get(key)
    if (known !== undefined) return known
    const account: AccountCalls = { refused: new Map(), open: null, work: Promise.resolve() }
    this.#accounts.set(key, account)
    return account
  }

  /** The caller sees a failure; the account's next piece of work goes on without it. */
  #inTurn(account: AccountCalls, work: () => Promise<void>): Promise<void> {
    const run = account.work.then(work)
    account.work = run.catch(() => undefined)
    return run
  }
}

/** The calls the venue has an open alert for. */
export async function openRefusedCalls(pool: DbPool, ref: PayingRef): Promise<readonly string[]> {
  const rows = await withTenant(pool, ref.tenantId, (tx) =>
    tx
      .select({ call: sql<string | null>`${alerts.details} ->> 'call'` })
      .from(alerts)
      .where(
        and(
          eq(alerts.kind, PAYMENT_CALL_REFUSED_KIND),
          eq(alerts.subjectId, ref.venueId),
          isNull(alerts.doneAt),
        ),
      ),
  )
  return rows.flatMap(({ call }) => (call === null ? [] : [call]))
}
