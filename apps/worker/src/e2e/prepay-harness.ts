// The other half of the booking prepayment's end-to-end test (#582; apps/web/e2e/booking-prepayment.spec.ts),
// in the provider's test mode. The web app may not import a payment provider, and the e2e worker
// beside it builds only the simulated one, so this process, on the worker's side, runs the payment
// jobs through the real provider for one run:
//
//   1. a worker on the same queue with only the payment jobs, the platform's prepayment gate open
//      (`prepaymentsAllowed`), and the providers the environment names (`paymentProviders`:
//      `STRIPE_SECRET_KEY`, `PAYMENTS_ENV=test`); it prints one JSON line `prepay_harness_ready`;
//   2. it reads commands on stdin: `confirm <tenant id> <venue id> <reservation id>` is the club's
//      Confirm, sent as the hostess's screen sends it (`reservation.confirm`, its owed payment step
//      queued with it), answered by `prepay_harness_confirmed`; `state <tenant id> <reservation id>`
//      prints where the booking's prepayment stands (`prepay_harness_state`). Closing stdin stops it.
//
// The venue, its booking page and its connected test account are the web seed's
// (scripts/seed-booking-e2e.ts `prepay`). It refuses a database that is not on this machine, and the
// provider refuses a live key outside production. Its own log goes to stderr, so stdout carries only
// the JSON lines. Test keys only.
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

import type { VenueId } from '@restro/core'
import { applyService, type ServiceCommand } from '@restro/core/service'
import { createPool } from '@restro/db'
import pg from 'pg'

import { loadConfig } from '../config'
import { paymentProviders } from '../connectors'
import { queueOwedJobs } from '../jobs/guest-email'
import { createPaymentJobs } from '../jobs/payments'
import type { JobQueue } from '../jobs/types'
import { createLogger } from '../logger'
import { startWorker } from '../worker'

/** Only a database on this machine: the harness reads as the owner. */
function assertLocal(url: string, name: string): void {
  const { hostname } = new URL(url)
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
    throw new Error(
      `${name} is not on this machine: the prepay harness runs against a local database`,
    )
  }
}

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`the prepay harness needs ${name}`)
  return value
}

const print = (line: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(line)}\n`)
}

async function main(): Promise<void> {
  const appUrl = required('DATABASE_URL')
  const ownerUrl = required('DATABASE_URL_OWNER')
  assertLocal(appUrl, 'DATABASE_URL')
  assertLocal(ownerUrl, 'DATABASE_URL_OWNER')
  const config = loadConfig({
    ...process.env,
    WORKER_ID: 'e2e-prepay-harness',
    WORKER_POS_SYNC: 'off',
  })
  const log = await createLogger({
    level: 'warn',
    pretty: false,
    destination: { write: (line: string) => process.stderr.write(line) },
  })
  const pool = createPool(appUrl, { applicationName: 'restro-e2e-prepay-harness', max: 4 })
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 })
  const query = async <Row extends object>(sql: string, values: unknown[] = []) =>
    (await owner.query(sql, values)).rows as Row[]

  // 1. The worker: the payment jobs only. It shares the e2e worker's queue, so it leaves the
  // schedules alone; its health endpoint takes any free port.
  const worker = await startWorker(
    { ...config, healthPort: 0 },
    {
      logger: log,
      schedules: false,
      jobs: createPaymentJobs({
        sim: config.sim,
        providers: paymentProviders(process.env),
        prepaymentsAllowed: true,
      }),
    },
  )
  const queue = worker.boss as unknown as JobQueue

  let stopping = false
  const stop = async (exitCode: number) => {
    if (stopping) return
    stopping = true
    await worker.stop().catch(() => undefined)
    await pool.end().catch(() => undefined)
    await owner.end().catch(() => undefined)
    process.exit(exitCode)
  }

  /** The club's owner, for the hostess's Confirm. */
  async function ownerOf(tenantId: string): Promise<string> {
    const [member] = await query<{ user_id: string }>(
      `select sm.user_id from restro.role_assignments a
         join restro.roles r on r.id = a.role_id and r.kind = 'owner'
         join restro.staff_members sm on sm.id = a.staff_member_id and sm.user_id is not null
        where a.tenant_id = $1 and a.ended_at is null limit 1`,
      [tenantId],
    )
    if (member === undefined) throw new Error('the club has no owner')
    return member.user_id
  }

  async function confirm(tenantId: string, venueId: string, reservationId: string) {
    const userId = await ownerOf(tenantId)
    const { result } = await applyService(
      pool,
      { type: 'reservation.confirm', reservationId } as ServiceCommand,
      {
        tenantId,
        venueId: venueId as VenueId,
        origin: 'staff',
        actor: { kind: 'user', userId, sessionId: `e2e-${randomUUID()}` },
        jobId: `e2e-prepay-${randomUUID()}`,
        signedInAt: new Date(),
      },
      { queueJobs: queueOwedJobs(queue) },
    )
    print({
      event: 'prepay_harness_confirmed',
      status: result.status,
      ...(result.status === 'accepted' ? {} : { code: result.code }),
    })
  }

  async function state(reservationId: string) {
    const [row] = await query<{ prepay_state: string; payment_state: string | null }>(
      `select r.prepay_state, p.state as payment_state
         from restro.reservations r
         left join restro.payments p on p.id = r.prepay_payment_id
        where r.id = $1`,
      [reservationId],
    )
    print({
      event: 'prepay_harness_state',
      prepayState: row?.prepay_state ?? null,
      paymentState: row?.payment_state ?? null,
    })
  }

  print({ event: 'prepay_harness_ready' })
  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    const [command, ...args] = line.trim().split(/\s+/)
    const run =
      command === 'confirm' && args.length === 3
        ? confirm(args[0] as string, args[1] as string, args[2] as string)
        : command === 'state' && args.length >= 1
          ? state(args[args.length - 1] as string)
          : Promise.resolve(print({ event: 'prepay_harness_unknown', line }))
    run.catch((error: unknown) => {
      process.stderr.write(`prepay harness: ${String(error)}\n`)
      print({ event: 'prepay_harness_failed_command', command })
    })
  })
  lines.on('close', () => void stop(0))
  process.on('SIGTERM', () => void stop(0))
}

main().catch((error: unknown) => {
  process.stderr.write(
    `prepay harness failed: ${error instanceof Error ? error.stack : String(error)}\n`,
  )
  process.exit(1)
})
