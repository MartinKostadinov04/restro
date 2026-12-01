// The worker's side of the guest's song flow end-to-end test (#524; apps/web/e2e/songs-guest.spec.ts).
// A guest's request opens a card step through the payment jobs, and the e2e worker beside the web
// servers runs with the POS sync off, which leaves it no payment jobs at all (they sit with the
// floor's). Like the pay and prepay harnesses, this process runs the payment jobs for one spec on
// the same queue:
//
//   a worker with only the payment jobs, through the simulated provider (never a real one) whose
//   engine knows the venue's account (`WORKER_PAYMENTS_SIM_ACCOUNT`) and whose bank accepts the
//   card as the hold is made (`WORKER_PAYMENTS_SIM_CARD=accept`: nothing outside this process can
//   play the guest at the simulator's form). It prints one JSON line `songs_harness_ready`, and
//   stops when its stdin closes.
//
// It leaves the schedules alone, as the other harnesses do: a short list would remove the e2e
// worker's ticks for the specs after this one. It refuses a database that is not on this machine.
// Its own log goes to stderr, so stdout carries only the JSON lines.
import { loadConfig } from '../config'
import { paymentProviders } from '../connectors'
import { createPaymentJobs } from '../jobs/payments'
import { createLogger } from '../logger'
import { startWorker } from '../worker'

function assertLocal(url: string, name: string): void {
  const { hostname } = new URL(url)
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
    throw new Error(
      `${name} is not on this machine: the songs harness runs against a local database`,
    )
  }
}

async function main(): Promise<void> {
  const appUrl = process.env.DATABASE_URL
  if (appUrl === undefined || appUrl === '') throw new Error('the songs harness needs DATABASE_URL')
  assertLocal(appUrl, 'DATABASE_URL')
  const environment = {
    ...process.env,
    WORKER_ID: 'e2e-songs-harness',
    WORKER_POS_SYNC: 'off',
    PAYMENTS_ENV: 'test',
    STRIPE_SECRET_KEY: '',
    WORKER_PAYMENTS_SIM: 'on',
    WORKER_PAYMENTS_SIM_ACCOUNT: 'simpay_songs_e2e',
    WORKER_PAYMENTS_SIM_CARD: 'accept',
  }
  const config = loadConfig(environment)
  const log = await createLogger({
    level: 'warn',
    pretty: false,
    destination: { write: (line: string) => process.stderr.write(line) },
  })
  const worker = await startWorker(
    { ...config, healthPort: 0 },
    {
      logger: log,
      schedules: false,
      jobs: createPaymentJobs({ sim: config.sim, providers: paymentProviders(environment) }),
    },
  )

  let stopping = false
  const stop = async (exitCode: number) => {
    if (stopping) return
    stopping = true
    await worker.stop().catch(() => undefined)
    process.exit(exitCode)
  }
  process.stdout.write(`${JSON.stringify({ event: 'songs_harness_ready' })}\n`)
  process.stdin.on('end', () => void stop(0))
  process.stdin.resume()
  process.on('SIGTERM', () => void stop(0))
}

main().catch((error: unknown) => {
  process.stderr.write(
    `songs harness failed: ${error instanceof Error ? error.stack : String(error)}\n`,
  )
  process.exit(1)
})
