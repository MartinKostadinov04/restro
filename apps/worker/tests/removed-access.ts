// A venue that removes Restro at the payment provider and connects again (D213, #1290), for the
// tests of what is left open at the account it used before.
import { randomUUID } from 'node:crypto'

import { providerRef } from '@restro/core'
import { applyService } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import type { SimPayEngine } from '@restro/sim-pay'

import { roleRowsBy } from './database'

/** Card payments allowed and both ticks done: the account takes payments. */
const TAKES_PAYMENTS = JSON.stringify({
  cardPayments: true,
  ticks: {
    cardTypeInTill: { at: '2026-10-27T00:00:00Z', by: 'system' },
    receiptEmailsOff: { at: '2026-10-27T00:00:00Z', by: 'system' },
  },
})

export interface RemovedAccessDeps {
  /** Read at each call: the suites open their pool before their tests. */
  readonly pool: () => DbPool
  readonly query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>
  readonly engine: SimPayEngine
  readonly providerKind: string
  /** Read at each call: the suites make their venue before their tests. */
  readonly venue: () => { readonly tenantId: string; readonly venueId: string }
}

export function removedAccess(deps: RemovedAccessDeps) {
  const { query, engine } = deps
  const asWorker = (command: Parameters<typeof applyService>[1]) =>
    applyService(deps.pool(), command, {
      ...deps.venue(),
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `account-${randomUUID()}`,
    })

  /** The provider's signed notice that the venue removed Restro, handled. */
  async function noticeOfRemoval(accountRef: string): Promise<void> {
    const { result } = await asWorker({ type: 'payment_account.lost', accountRef })
    if (result.status !== 'accepted') throw new Error(`the removal was ${result.status}`)
  }

  return {
    asWorker,
    noticeOfRemoval,
    /** The provider lets Restro in no more, and its notice of that was handled. */
    async remove(accountRef: string): Promise<void> {
      engine.revokeAccess(providerRef(accountRef))
      await noticeOfRemoval(accountRef)
    },
    /** An owner connects the venue again, which makes a new account: its reference. */
    async reconnect(): Promise<string> {
      const { tenantId, venueId } = deps.venue()
      const ownerId = `reconnect-owner-${randomUUID()}`
      await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        ownerId,
        'Owner',
        `${ownerId}@example.test`,
      ])
      await query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${ownerId}`, tenantId, ownerId, 'member'],
      )
      await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
      const { result } = await applyService(
        deps.pool(),
        { type: 'payment_account.connect', providerKind: deps.providerKind },
        {
          tenantId,
          venueId,
          origin: 'staff',
          actor: { kind: 'user', userId: ownerId, sessionId: `sess-${ownerId}` },
          jobId: `req-${randomUUID()}`,
          signedInAt: new Date(),
        },
      )
      if (result.status !== 'accepted') {
        throw new Error(`the venue could not connect again: ${JSON.stringify(result)}`)
      }
      const next = engine.addAccount()
      engine.finishConnecting(next)
      await asWorker({
        type: 'payment_account.started',
        accountRef: next.provider,
        guestHost: null,
      })
      await query(
        `update restro.payment_accounts
            set state = 'connected', connected_at = now(), checks = checks || $2::jsonb
          where venue_id = $1`,
        [venueId, TAKES_PAYMENTS],
      )
      return next.provider
    },
  }
}
