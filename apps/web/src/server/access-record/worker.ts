// The worker's side of the buttons the web app hands over (a table's code, a PIN, a Telegram link,
// the payment account). The worker is another process, and there the person is checked: it looks
// for their sign-in and then runs one command, whose own check is the answer. The record does the
// same two things here, on the real service engine, and says yes after them: nothing is opened,
// sent or connected. Read from `apps/worker/src/reveal.ts`, `alerts/telegram-link-api.ts` and
// `payments/connection-api.ts`, which have their own tests: a changed command there is changed here.
import { randomUUID } from 'node:crypto'

import { applyService, type ServiceActor } from '@restro/core/service'
import { authSession, withSystem } from '@restro/db'
import { and, eq, gt } from 'drizzle-orm'

import { getPool } from '../db'
import { refusingFetch } from '../security/attack-session'

interface Handed {
  readonly tenantId: string
  readonly venueId: string
  readonly actor: ServiceActor
  readonly signedInAt?: string
  readonly action?: string
  readonly tableIds?: readonly string[]
  readonly staffMemberIds?: readonly string[]
}

/** The command whose check decides, for each address of the worker. */
function commandOf(path: string, asked: Handed): unknown {
  if (path.endsWith('/internal/reveal')) {
    return asked.tableIds !== undefined
      ? { type: 'table_code.reveal', tableIds: asked.tableIds }
      : { type: 'pin.reveal', staffMemberIds: asked.staffMemberIds }
  }
  if (path.endsWith('/internal/telegram')) return { type: 'settings.alerts_set', changes: {} }
  if (path.endsWith('/internal/payments/connection')) {
    return asked.action === 'start'
      ? { type: 'payment_account.connect', providerKind: 'sim-pay' }
      : { type: 'payment_account.return' }
  }
  return null
}

async function signedIn(actor: ServiceActor): Promise<boolean> {
  if (actor.kind !== 'user') return true
  const rows = await withSystem(getPool(), (tx) =>
    tx
      .select({ id: authSession.id })
      .from(authSession)
      .where(
        and(
          eq(authSession.id, actor.sessionId),
          eq(authSession.userId, actor.userId),
          gt(authSession.expiresAt, new Date()),
        ),
      ),
  )
  return rows.length > 0
}

/** `fetch` for the record: the worker's check for its three addresses, a 500 for anything else. */
export const recordFetch: typeof fetch = async (input, init) => {
  const path = String(input)
  if (!path.includes('/internal/')) return refusingFetch(input)
  const asked = JSON.parse(String(init?.body)) as Handed
  const command = commandOf(path, asked)
  if (command === null) return refusingFetch(input)
  const refused = (code: string) => Response.json({ status: 'refused', code }, { status: 403 })
  if (!(await signedIn(asked.actor))) return refused('session_unknown')
  const { result } = await applyService(getPool(), command, {
    tenantId: asked.tenantId,
    venueId: asked.venueId,
    origin: 'staff',
    actor: asked.actor,
    jobId: `access-record-${randomUUID()}`,
    ...(asked.signedInAt === undefined ? {} : { signedInAt: new Date(asked.signedInAt) }),
  })
  if (result.status === 'refused') return refused(result.code)
  const ids = asked.tableIds ?? asked.staffMemberIds ?? []
  return Response.json({
    status: 'accepted',
    url: 'http://localhost/handed-over',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    codes: Object.fromEntries(ids.map((id) => [id, '1234'])),
  })
}
