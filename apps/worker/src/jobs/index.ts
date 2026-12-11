// The one list of background jobs. A job exists when it is in this list (see ./types.ts for the
// convention); removing it here stops its worker and removes its schedule on the next start.
//
// `jobs` are the ones every worker runs (the heartbeat, the idle order tick of #75, the end of
// the service day of #84 and the daily sweep of expired pairing pointers of #873, which need
// nothing but the database). The publish jobs (./publish.ts)
// need the asset store and the publish store but no credentials, so every worker runs them. The barsy sync jobs need the
// sealing keys (they open the integrations' credentials) and the asset store, so they are built
// from the configuration by `buildJobs`: without SEAL_PUBLIC_KEY and SEAL_PRIVATE_KEY the worker
// still starts, runs the heartbeat, the floor reading, the publish jobs and the provider notices
// (#108), and registers no sync job (one warning in the log). `seal-table-codes` (#70) needs only
// the public key; WORKER_POS_SYNC=off keeps the sync jobs out while the keys are set. The table
// readings (#74) run beside the floor reading when BILL_ID_KEY is set (one warning in the log
// when it is not). The Send jobs (#77) add guests' sent orders to a POS as a waiter would; WORKER_SEND
// switches them (unset, they follow WORKER_POS_SYNC), and they need no sealing key. The closing-hour
// tick (#82) needs nothing but the database. The connection probe (#79) runs wherever a POS is
// read or written to: a breaker that pauses must probe to lift; the pre-opening check (#82) and
// the idle check of a quiet connection (D192) run with it.
// The database backup (ticket #320) runs where the backup role's connection is set; without it no
// dump is taken, and the log says so once.
// The payment jobs (#110) read the POS too, so they run beside the floor reading when the worker
// has a payment provider.
// The guest emails (#576) need no POS and no sealing key: every worker runs the job, and without
// GUEST_EMAIL_FROM_ADDRESS it sends nothing (one warning in the log).
import { randomBytes } from 'node:crypto'

import { createAssetStore, createBackupStore, createPublishStore } from '@restro/assets'

import { ConfigError, requireSealKeys, type SealKeys, type WorkerConfig } from '../config'
import { paymentProviders } from '../connectors'
import { createResendSender } from '../email/sender'
import type { Logger } from '../logger'
import { createAlertJobs, telegramClientOf } from './alerts'
import { createBarsyJobs } from './barsy'
import { createCatalogueUploadJob } from './catalogue-upload'
import { createConnectionJobs } from './connection'
import { createDbBackupJob, pgDump } from './db-backup'
import { createFloorJobs } from './floor'
import { createGuestEmailJob } from './guest-email'
import { createIdleCheckJobs } from './idle-check'
import { jobRunsSweep } from './job-runs-sweep'
import { createSendJobs } from './order-send'
import { orderTidyTick } from './order-tidy'
import { pairingPointerSweep } from './pairing-pointer-sweep'
import { createPaymentRecoveryJob } from './payment-recovery'
import { createNightlyRefundJob } from './payment-refund-nightly'
import { createPaymentRefundJob } from './payment-refunds'
import { createPaymentJobs } from './payments'
import { createProviderNoticesJob } from './provider-notices'
import { createPublishJobs } from './publish'
import { createPurgeJobs } from './purge'
import { createReadingJobs } from './readings'
import { createSealTableCodesJob } from './seal-table-codes'
import { createServiceDayJob, serviceDayTick } from './service-day'
import { createPreOpeningJobs, serviceHoursTick } from './service-hours'
import { songDoorTick } from './song-door'
import { songNightTick } from './song-nights'
import { hasMusicKey, songRefreshJob } from './song-refresh'
import { createStockJobs } from './stock'
import type { JobDefinition } from './types'
import { createWalletDomainJob } from './wallet-domain'
import { workerHeartbeat } from './worker-heartbeat'

export const jobs: readonly JobDefinition[] = [
  workerHeartbeat,
  orderTidyTick,
  serviceDayTick,
  serviceHoursTick,
  songNightTick,
  songDoorTick,
  pairingPointerSweep,
  jobRunsSweep,
]

/** Every job this worker runs: the fixed ones, the publish jobs, and the sync jobs when the keys are set. */
export async function buildJobs(config: WorkerConfig, log: Logger): Promise<JobDefinition[]> {
  // With a Telegram bot token the end of the service day also sends the venue's group its
  // end-of-night message (#86); without one the tick only closes the day.
  const telegram = config.alerts === undefined ? null : telegramClientOf(config.alerts)
  // The nightly song refresh (#522; D174) needs the platform's music key and nothing else: without
  // it no row is refreshed, the log says so once, and the catalogue ages out through the purge,
  // which is the cautious direction.
  const musicRefresh = songRefreshJob()
  const fixedJobs = [
    ...jobs.map((job) =>
      job === serviceDayTick && telegram !== null ? createServiceDayJob({ telegram }) : job,
    ),
    ...(hasMusicKey() ? [musicRefresh] : []),
  ]
  if (!hasMusicKey()) {
    log.warn('MUSIC_SEARCH_API_KEY is not set: the song-refresh job is not registered')
  }
  // The worker only stores photos; the signing secret is for links the web app hands out, which
  // this process never makes. A random one keeps the local store's constructor satisfied.
  const assetStore = await createAssetStore(config.assets, randomBytes(32).toString('hex'))
  const publishStore = await createPublishStore(config.publish)
  const publishJobs = createPublishJobs({ publishStore, assetStore })
  // The provider notices (#108) need no POS and no sealing key: every worker handles them.
  const providers = paymentProviders()
  // A reservation's news to its guest (#576) goes through the same sender as the receipt, from
  // its own address; without one the queued emails are taken and dropped, and the log says so.
  const guestSender =
    config.guestEmail === null || config.guestEmail === undefined
      ? null
      : createResendSender({ ...config.guestEmail, fromSetting: 'GUEST_EMAIL_FROM_ADDRESS' })
  if (guestSender === null) {
    log.warn('GUEST_EMAIL_FROM_ADDRESS is not set: no guest is emailed about a reservation')
  }
  const noticeJobs = [createProviderNoticesJob({ providers }), createWalletDomainJob({ providers })]
  // The guest's own link to an online booking (#579) is worked out from GUEST_LINK_KEY; without it
  // the emails go without one, and the log says so once.
  const guestLink = config.guestLink ?? null
  if (guestSender !== null && guestLink === null) {
    log.warn('GUEST_LINK_KEY is not set: guest emails carry no link to the booking')
  }
  const guestEmailJobs = [createGuestEmailJob({ sender: guestSender, guestLink })]
  // The floor reading (#71) needs no credentials (the simulated POS has none) and no sealing keys,
  // so every worker runs it unless WORKER_POS_SYNC is off (it is a POS read); a `sim` instance is
  // refused in production inside it.
  // The table readings (#74) are POS reads like the floor's; they need the bill-id key, without
  // which no reading is recorded (the log says so once).
  const billIdKey = config.billIdKey ?? null
  if (config.posSync && billIdKey === null) {
    log.warn('BILL_ID_KEY is not set: the table reading jobs are not registered')
  }
  // The venue's electronic receipt (#186): where a connector returns the POS's file, it is emailed
  // through the stack's email service; with no sender (RECEIPT_FROM_ADDRESS unset) no guest is
  // offered the email field there.
  const receiptSender =
    config.receiptEmail === null || config.receiptEmail === undefined
      ? null
      : createResendSender(config.receiptEmail)
  if (receiptSender === null) {
    log.warn(
      'RECEIPT_FROM_ADDRESS is not set: no receipt file is emailed, and no guest is offered the receipt email where a POS returns the file',
    )
  }
  const floorJobs = [
    ...createFloorJobs({ sim: config.sim, receiptSender: receiptSender !== null }),
    ...(billIdKey === null ? [] : createReadingJobs({ sim: config.sim, billIdKey })),
    // Paying (#110) prices from a fresh POS reading and holds through a provider; the recovery
    // (#112) takes every open payment on from its last step.
    ...(providers.size === 0
      ? []
      : [
          ...createPaymentJobs({ sim: config.sim, providers, receiptSender }),
          createPaymentRecoveryJob({ sim: config.sim, providers, receiptSender }),
          // Restro's own refunds (148): the one job that calls the provider's refund step.
          createPaymentRefundJob({ providers }),
          // A lost notice can't hide a refund: each night is read back once (#503).
          createNightlyRefundJob({ providers }),
        ]),
  ]
  // The Send (#77) needs no credentials either (the simulated POS has none); like the readings, a
  // `sim` instance is refused in production inside it.
  // Stock from the POS (#80) runs with it: a mark is found by a Send, and taken off by the tick.
  const sendJobs = config.send
    ? [...createSendJobs({ sim: config.sim }), ...createStockJobs({ sim: config.sim })]
    : []
  // The pre-opening check (#82) and the idle check of a quiet connection during service hours
  // (D192) probe a POS like the connection probe does, so they run with it.
  const connectionJobs =
    config.send || config.posSync
      ? [
          ...createConnectionJobs({ sim: config.sim }),
          ...createIdleCheckJobs({ sim: config.sim }),
          ...createPreOpeningJobs({ sim: config.sim }),
        ]
      : []
  // An operator's test catalogue (#895, D190): where the web app and the worker share an import
  // folder. It needs no sealing key and no POS sync: the simulated POS has no credentials, and the
  // job refuses itself in production.
  const upload = config.catalogueUpload ?? null
  const uploadJobs =
    upload === null ? [] : [createCatalogueUploadJob({ ...upload, sim: config.sim })]
  // The alerts (#83) need no POS and no sealing key: delivery runs where the Telegram token or the
  // Web Push keys are set, and the watchdog ping where its address is.
  const alertJobs = config.alerts === undefined ? [] : createAlertJobs({ alerts: config.alerts })
  // The purge (D83) runs only where the purge role's connection is set; without it nothing is
  // ever erased, and the log says so once.
  const purgeDatabaseUrl = config.purgeDatabaseUrl ?? null
  // The team's chat, which a failed purge and a failed backup both tell: neither belongs to a
  // venue, so neither can raise an alert row (D83, ticket #320).
  const teamChat = config.alerts?.teamChatId ?? null
  const teamTelegram = config.alerts === undefined ? null : telegramClientOf(config.alerts)
  const tellTheTeam =
    teamTelegram === null || teamChat === null
      ? null
      : async (text: string) => {
          await teamTelegram.sendMessage(teamChat, text)
        }
  const purgeJobs =
    purgeDatabaseUrl === null
      ? []
      : createPurgeJobs({ purgeDatabaseUrl, publishStore, notify: tellTheTeam })
  if (purgeDatabaseUrl === null) {
    log.warn('DATABASE_URL_PURGE is not set: the purge jobs are not registered (nothing is erased)')
  } else if (tellTheTeam === null) {
    log.warn(
      'TELEGRAM_BOT_TOKEN and TELEGRAM_TEAM_CHAT_ID are not both set: a failed purge run is only in the log and in job_runs',
    )
  }

  // The backup (ticket #320, D103) runs only where the backup role's connection is set. A failed
  // dump tells the Restro team's Telegram chat; without a bot and a team chat it is only logged.
  const backupJobs: JobDefinition[] = []
  if (config.backup == null) {
    log.warn('DATABASE_URL_BACKUP is not set: the db-backup job is not registered (no dumps)')
  } else {
    const backup = config.backup
    if (tellTheTeam === null) {
      log.warn(
        'TELEGRAM_BOT_TOKEN and TELEGRAM_TEAM_CHAT_ID are not both set: a failed database backup is only in the log and the db-backup.dead queue',
      )
    }
    backupJobs.push(
      createDbBackupJob({
        databaseUrl: backup.databaseUrl,
        store: await createBackupStore(backup.store),
        dump: pgDump(backup.pgDumpPath ?? undefined),
        notify: tellTheTeam,
      }),
    )
  }

  let keys: SealKeys
  try {
    keys = requireSealKeys(config)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    log.warn(
      'SEAL_PUBLIC_KEY and SEAL_PRIVATE_KEY are not set: the barsy sync jobs and seal-table-codes are not registered',
    )
    return [
      ...fixedJobs,
      ...(config.posSync ? floorJobs : []),
      ...sendJobs,
      ...connectionJobs,
      ...publishJobs,
      ...uploadJobs,
      ...noticeJobs,
      ...guestEmailJobs,
      ...alertJobs,
      ...purgeJobs,
      ...backupJobs,
    ]
  }
  const sealJobs = [createSealTableCodesJob({ publishStore, publicKey: keys.publicKey })]
  if (!config.posSync) {
    log.warn('WORKER_POS_SYNC is off: the POS sync jobs are not registered')
    return [
      ...fixedJobs,
      ...sendJobs,
      ...connectionJobs,
      ...publishJobs,
      ...uploadJobs,
      ...noticeJobs,
      ...guestEmailJobs,
      ...alertJobs,
      ...purgeJobs,
      ...backupJobs,
      ...sealJobs,
    ]
  }
  return [
    ...fixedJobs,
    ...createBarsyJobs({ keys, policy: config.barsy, store: assetStore }),
    ...floorJobs,
    ...sendJobs,
    ...connectionJobs,
    ...publishJobs,
    ...uploadJobs,
    ...noticeJobs,
    ...guestEmailJobs,
    ...alertJobs,
    ...purgeJobs,
    ...backupJobs,
    ...sealJobs,
  ]
}
