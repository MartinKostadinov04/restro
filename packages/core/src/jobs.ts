// The background jobs the web app and the worker talk about: their queue names and what each
// job's payload looks like (brief S2-03b). The web app only sends (`apps/web/src/server/jobs.ts`);
// the worker runs them. Both import this one module, so a name or a payload can never differ
// between the two sides. Pure: no I/O.
//
// Every payload carries the tenant id, but for the one job that is about an account and no venue
// (`team-passkey`, #1541). The database is isolated per tenant (row-level security), so the worker
// cannot even look an integration up without knowing whose it is; a payload whose tenant does not
// own the integration finds nothing.

import { z } from 'zod'

import { ActorSchema } from './change-set'
import { TABLE_TOKEN_PATTERN } from './guest-files'
import { sha256Hex } from './hash'
import { idSchema } from './ids'

/** Queue names. */
export const JOB_NAMES = {
  /** Publish a menu for a venue (brief S3-01b), then write its files. */
  publishMenu: 'publish-menu',
  /** Write the snapshot and pointer files of the current publish (after a rollback; a repair). */
  publishFiles: 'publish-files',
  /** Write the live overlay (`live.json`) of a menu + venue. */
  publishLive: 'publish-live',
  /**
   * Scheduled, every minute (S3-08): queues `publish-live` for each published menu whose service
   * day changed since it last did (the 07:00 rollover drops yesterday's sold-out marks from
   * `live.json`), and now and then for all of them as a repair. Not sent by anyone else.
   */
  publishLiveTick: 'publish-live-tick',
  /** Make the webp variants of one photo for the publish store. */
  assetVariants: 'asset-variants',
  /**
   * Write the `t/<code hash>.json` files of a venue's table codes and remove the retired ones
   * (S3-07; named by the code's SHA-256 since #70).
   */
  publishTableTokens: 'publish-table-tokens',
  /**
   * Scheduled, and sent by the worker at its start (#70, D122 §9): seals every table code still
   * stored in plain, writes the venue's files under the codes' hashes, removes the files named by
   * the plain code, then clears the plain code. Safe to run again; a run cut short is finished by
   * the next. Not sent by anyone else.
   */
  sealTableCodes: 'seal-table-codes',
  /**
   * Write an organisation's index `o/<slug>.json` and the redirect files of its earlier slugs
   * (D84): after a rename of the organisation, a venue, or a change of a venue's state. The
   * publish jobs write the index themselves after a publish.
   */
  publishOrganizationIndex: 'publish-organization-index',
  /**
   * Write a venue's booking file `b/<venue id>.json` (#577): what its booking page shows. Queued in
   * the same transaction as a change to what the file holds (the booking page switch, the closed
   * dates, the service hours); the publish jobs also write it after a publish. Idempotent.
   */
  publishBooking: 'publish-booking',
  /**
   * Write a venue's song queue `q/<venue id>.json` (#525): the list every phone in the room reads
   * instead of the database (rule 4). Queued in the same transaction as the write that moved the
   * queue (a guest's ask or withdrawal, the DJ's marks and his door, the night's releases and its
   * sweep), and merged: the queue of one venue is written at most once every
   * `SONG_QUEUE_MERGE_SECONDS`, so a room full of phones asking at once is one file write and not
   * a storm. Idempotent — the file is put only when its bytes differ.
   */
  publishSongQueue: 'publish-song-queue',
  /**
   * Scheduled, every hour, and sent by the worker at its start (#819, D76): withdraws the guest
   * files (the venue index, the table files) of every deleted venue that still has some out. A
   * deletion queues that work itself; this repairs one whose jobs could not be queued. Not sent by
   * anyone else.
   */
  publishWithdrawTick: 'publish-withdraw-tick',
  /**
   * Erase one deleted venue now (D83: "Delete permanently"): its own rows, files, codes and
   * tokens (tombstoned). Only the worker's purge job, through the role `restro_purge`.
   */
  purgeVenue: 'purge-venue',
  /**
   * Tell Restro's team that a passkey was added to, or removed from, an account of the team
   * (#1541). Queued in the same transaction as the change.
   */
  teamPasskey: 'team-passkey',
  /**
   * Scheduled, daily (D83, D96): purges what is due in every organisation: venues 30 days in the
   * bin, binned menus, deleted areas and tables, old versions, the change log past two months.
   * Not sent by anyone else.
   */
  purgeTick: 'purge-tick',
  /** Test the credentials and read what the installation holds (venues, languages, tree). */
  barsyConnect: 'barsy-connect',
  /** The full pull of one venue (collection path C). The only job that may conclude absence. */
  barsyFullPull: 'barsy-full-pull',
  /** The changes since the last run, or a full pull when the category tree changed. */
  barsyIncremental: 'barsy-incremental',
  /** Download one barsy picture into the asset store. */
  assetFetch: 'asset-fetch',
  /**
   * Read the tables of one mapped till venue (brief CF-16, T67). Needs no catalogue root: the
   * minute tick queues it for a mapped venue whose tables were never read.
   */
  placesRead: 'places-read',
  /**
   * Read the floor of one venue's till venue through the service connector (#71): its tables, the
   * payment tables among them and the bars where the POS has them. Only the simulated POS reads
   * a floor today; the worker refuses that kind in production.
   */
  floorRead: 'floor-read',
  /**
   * Scheduled, every minute (#71): queues `floor-read` for each mapped venue of a connector that
   * reads its floor whose last read is older than the floor read interval. Not sent by anyone else.
   */
  floorReadTick: 'floor-read-tick',
  /**
   * Load an operator's test catalogue (`menu.json`, #895, D190) into one venue of a simulated POS:
   * the simulator serves it, and the venue's menu is brought to it through `apply()` as one full
   * read. Sent only by the upload route outside production; the worker refuses it in production.
   */
  catalogueUpload: 'catalogue-upload',
  /**
   * Read one table's POS bills through the service connector and record the reading (#74): the
   * bill every phone at the table is served, and the sitting's end when it shows the bill closed.
   * One per table at a time. The minute tick queues it for open tables; the guest API queues it
   * when a guest opens a bill read more than 15 s ago (`wantsFreshReading`).
   */
  tableRead: 'table-read',
  /**
   * Scheduled, every minute (#74): queues `table-read` for each table open for phones whose bill
   * was not read within the table read interval. Not sent by anyone else.
   */
  tableReadTick: 'table-read-tick',
  /**
   * Scheduled, every minute (#75, D121): sets aside the order of each open table that nobody
   * touched for the idle time ("Earlier order · Restore"), through `applyService` (`order.tidy`).
   * A phone's read does the same at once; this tick covers the tables nobody is reading. Not sent
   * by anyone else.
   */
  orderTidyTick: 'order-tidy-tick',
  /**
   * Scheduled, every hour (#84, D111): closes each venue's ended service days through
   * `applyService` (`service_day.close`): the day's sittings and sent orders are kept 18 months,
   * its action ids are cleared and its totals kept in `service_days`. Not sent by anyone else.
   */
  serviceDayTick: 'service-day-tick',
  /**
   * Send a table's waiting sent orders to its POS, one at a time (#77, D115): take the table's
   * slot, read the bill, add the sent order once, and when the answer is unknown read it back for a
   * minute. The guest API queues it after an accepted Send; the sweep queues it for a table with a
   * waiting sent order and no slot holder. One waiting and one running per table
   * (`ONE_RUN_PER_GROUP_JOBS`): a Send while one runs waits behind it.
   */
  orderSend: 'order-send',
  /**
   * Scheduled, every minute (#77): settles the sent order of each table whose slot lease passed
   * its deadline (`sent_order.expire`: Unconfirmed when it may have reached the POS), and queues
   * `order-send` for each table with a waiting sent order and no slot holder. Not sent by anyone
   * else.
   */
  orderSlotSweep: 'order-slot-sweep',
  /**
   * Probe one POS instance's connection (#79, D120): while it is paused, and for the five minutes
   * after a lift. Each run sends the next at the breaker's next probe time. One waiting and one
   * running per instance (`ONE_RUN_PER_GROUP_JOBS`).
   */
  connectionProbe: 'connection-probe',
  /**
   * Scheduled, every minute (#79): queues `connection-probe` for each paused connection, so a
   * restarted worker probes again at the time the pause row says. Not sent by anyone else.
   */
  connectionTick: 'connection-tick',
  /**
   * Check one quiet POS instance's connection during service hours, or while a table staff opened
   * by hand outside them is open (D192, #925, #1346): the connector's read-only probe, about once a
   * minute while no other call succeeded, its answer fed to the breaker like any POS call's. Each
   * run sends the next at its time. One waiting and one running per instance
   * (`ONE_RUN_PER_GROUP_JOBS`).
   */
  connectionIdleCheck: 'connection-idle-check',
  /**
   * Scheduled, every minute (D192, #925): queues `connection-idle-check` for each connection that
   * serves a venue with Ordering on, between its opening and closing or with a table staff opened
   * by hand outside them (#1346), and is not paused. Not sent by anyone else.
   */
  connectionIdleTick: 'connection-idle-tick',
  /**
   * Scheduled, every minute (#82, D122 §4): at a venue's closing hour closes every table for
   * phones (`hours.close_tables`, a Log entry per table). Not sent by anyone else.
   */
  serviceHoursTick: 'service-hours-tick',
  /**
   * Scheduled, every minute (#523; D163, decision log rows 1.13 and 1.22): releases every song
   * request whose release time has run out (`songs.release_expired`, the ninety minutes), then
   * sweeps each song night whose service day has passed (`song_night.sweep`). Both owe the holds
   * their release, which rides in the command's own transaction. Not sent by anyone else.
   */
  songNightTick: 'song-night-tick',
  /**
   * Scheduled, every minute (#709; D168, D171): at a venue's automatic stop (its closing hour, less
   * the song settings' minutes) closes the door to song requests (`songs.auto_stop`). Not sent by
   * anyone else.
   */
  songDoorTick: 'song-door-tick',
  /**
   * Scheduled, every minute (#82, D120, D122 §4): from 2 hours before a venue opens, every 10
   * minutes, checks that Restro can work with its POS (the connector's probe) and, from 30
   * minutes before, alerts when it cannot. Nothing on a closed night. Not sent by anyone else.
   */
  preOpeningTick: 'pre-opening-tick',
  /**
   * Scheduled, every 5 minutes (#80): takes stock marks off again. It reads the marked items where
   * the POS instance declares item availability (a complete reading that says one is back clears
   * its mark), and lapses the marks of an earlier service day. Not sent by anyone else.
   */
  stockTick: 'stock-tick',
  /**
   * Scheduled, every minute (S3-04): queues the change check and the full pull of each connected
   * venue that the integration's schedule settings say are due (`dueSyncs`). It replaced the two
   * fixed schedules `barsy-incremental-tick` (every 5 minutes) and `barsy-full-pull-tick`
   * (daily at 12:00).
   */
  barsySyncTick: 'barsy-sync-tick',
  /**
   * Scheduled, every minute (#108): handles the stored provider notices (the notice route only
   * stores them): reads each one's payment back from its provider and records the refund total
   * and the dispute (`payment.observe`). Not sent by anyone else.
   */
  providerNotices: 'provider-notices',
  /**
   * Scheduled, every 15 minutes (#167): registers the guest page's host for wallets on each
   * connected account that takes cards and has no registration for it yet, so a registration the
   * provider did not take is retried on its own schedule. Not sent by anyone else.
   */
  walletDomain: 'wallet-domain',
  /**
   * Scheduled, every minute (#83, D120): runs the alert delivery pass every few seconds for the
   * minute: keeps pauses as alerts, then sends what is due by Web Push and Telegram. Not sent by
   * anyone else.
   */
  alertDelivery: 'alert-delivery',
  /**
   * Scheduled, every minute (#83, D120): pings the outside watchdog (Healthchecks.io) after a
   * database read. Not sent by anyone else.
   */
  healthcheckPing: 'healthcheck-ping',
  /**
   * Take one payment forward from where it stands (#110; design §5.1): read the table fresh and
   * price it, create the hold, release a cancelled one. Queued by `pay.start`, and again by the
   * paying phone's poll while the payment waits for the worker. One per payment at a time.
   */
  paymentPrepare: 'payment-prepare',
  /**
   * Read one payment's hold back from its provider (#110): queued by `pay.returned`, a provider's
   * `payment` notice, a cancel and the paying phone's poll past the confirm deadline. Takes the
   * payment forward the same way as `payment-prepare`. One per payment at a time.
   */
  paymentCheck: 'payment-check',
  /**
   * Scheduled, every minute, and sent once when the worker starts (#112): the payment recovery,
   * twice a minute. Takes every open payment on from its last recorded step (a stale one is
   * queued again), reads back the holds that may have run out, tells Restro's team of a payment
   * that stays stuck, and probes a paused payment provider. Not sent by anyone else.
   */
  paymentRecoveryTick: 'payment-recovery-tick',
  /**
   * Scheduled, every minute (the 11-18 refund decision, 148): sends the refunds Restro owes for lines
   * staff marked "Not served" (`payment.refund_line`), and reads each back from the provider, which
   * is the only thing that makes one "refunded". Not sent by anyone else.
   */
  paymentRefundTick: 'payment-refund-tick',
  /**
   * Scheduled, every hour (#503): two hours after each venue's service day ended, reads back every
   * payment that night captured, with its refunds, so a lost provider notice can't hide a refund.
   * Reads only; it moves no money. Not sent by anyone else.
   */
  paymentRefundNightly: 'payment-refund-nightly',
  /**
   * Email one guest about his reservation (#576; D136, D101): what happened, from the venue's name,
   * in his language. Queued by the caller of the service command that made the news, from the
   * accepted answer (`guestEmailJobOf` in core/service), never by anyone else; sent only by the
   * worker, which reads the reservation again and sends nothing when the news is no longer true.
   * One per piece of news (`ONE_RUN_PER_GROUP_JOBS`).
   */
  guestEmail: 'guest-email',
  /**
   * Scheduled, nightly (#522; D174): asks the music service again about the song rows something
   * still refers to, before their thirty days are up, fifty ids a call out of the cheap bucket.
   * A row the service no longer returns is left for the purge, never deleted here. Not sent by
   * anyone else.
   */
  songRefresh: 'song-refresh',
  /**
   * Scheduled, daily (#873; D153, D83): deletes the bar tablet codes' pointers (Better Auth
   * `verification` rows named `device-pairing:<selector>`) whose expiry has passed. Only those rows:
   * Better Auth's own verification rows are its own. Not sent by anyone else.
   */
  pairingPointerSweep: 'pairing-pointer-sweep',
  /**
   * Scheduled, hourly, and sent by the worker at its start (#821, T58): fails the runs
   * (`job_runs`) a stopped or hung worker left `running` past `JOB_RUN_STUCK_AFTER_MS`, with the
   * note `run_interrupted`. Not sent by anyone else.
   */
  jobRunsSweep: 'job-runs-sweep',
} as const

/** One of the queue names. */
export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES]

const tenantId = idSchema('tn')
const integrationId = idSchema('in')
const venueId = idSchema('vn')

/** `barsy-connect`. */
export const BarsyConnectJobSchema = z.strictObject({ tenantId, integrationId })
export type BarsyConnectJob = z.output<typeof BarsyConnectJobSchema>

/**
 * A job about one venue of an integration: the two pulls and the places read. `venueId` is OUR
 * venue (`vn_`), never a till's own venue id.
 */
export const VenueSyncJobSchema = z.strictObject({ tenantId, integrationId, venueId })
export type VenueSyncJob = z.output<typeof VenueSyncJobSchema>

/**
 * `table-read`: one table of one venue (`tb_`, never the POS's id for it). The worker finds the
 * table's POS instance itself, so a sender needs no more than the guest API knows.
 */
export const TableReadJobSchema = z.strictObject({ tenantId, venueId, tableId: idSchema('tb') })
export type TableReadJob = z.output<typeof TableReadJobSchema>

/** `connection-probe`: one POS instance (the instance owns the connection, not a venue). */
export const ConnectionProbeJobSchema = z.strictObject({ tenantId, integrationId })
export type ConnectionProbeJob = z.output<typeof ConnectionProbeJobSchema>

/** `connection-idle-check` (D192): one POS instance, like `connection-probe`. */
export const ConnectionIdleCheckJobSchema = ConnectionProbeJobSchema
export type ConnectionIdleCheckJob = ConnectionProbeJob

/** Payload of `order-send`: the table whose waiting sent orders go to its POS. */
export const OrderSendJobSchema = TableReadJobSchema
export type OrderSendJob = TableReadJob

/** `barsy-full-pull` and `barsy-incremental`: `venueId` is OUR venue (`vn_`), never a barsy `bid`. */
export const BarsyPullJobSchema = VenueSyncJobSchema
export type BarsyPullJob = VenueSyncJob

/**
 * `asset-fetch`: one picture of one article. `url` is the one the mapping built from barsy's
 * `picture_url`; the worker only follows it when it points at the integration's own host.
 */
export const AssetFetchJobSchema = z.strictObject({
  tenantId,
  integrationId,
  articleExternalId: z.string().regex(/^[1-9]\d{0,14}$/, 'expected a barsy article id'),
  pictureName: z.string().min(1).max(400),
  url: z.url({ protocol: /^https$/ }).max(2000),
})
export type AssetFetchJob = z.output<typeof AssetFetchJobSchema>

/** Why a publish job runs (the same two reasons as `publishMenu`). */
export const PUBLISH_JOB_REASONS = ['manual', 'auto_sync'] as const

/** Automatic publishes within this many seconds are merged into one snapshot (doc "Publish policy"). */
export const AUTO_PUBLISH_DELAY_SECONDS = 30

/**
 * `publish-menu`: publish one menu for one venue and write its files. `approveHold` is the held
 * snapshot (`sn_` id) a manual publish approves.
 */
export const PublishMenuJobSchema = z
  .strictObject({
    tenantId,
    menuId: idSchema('nd'),
    venueId,
    reason: z.enum(PUBLISH_JOB_REASONS),
    actor: ActorSchema,
    approveHold: idSchema('sn').optional(),
  })
  .refine(
    (job) => job.approveHold === undefined || job.reason === 'manual',
    'only a manual publish approves a held snapshot',
  )
export type PublishMenuJob = z.output<typeof PublishMenuJobSchema>

/** `publish-files` and `publish-live`: one menu of one venue. */
export const PublishScopeJobSchema = z.strictObject({
  tenantId,
  menuId: idSchema('nd'),
  venueId,
})
export type PublishScopeJob = z.output<typeof PublishScopeJobSchema>

/** `asset-variants`: the webp variants of one stored photo. */
export const AssetVariantsJobSchema = z.strictObject({ tenantId, assetId: idSchema('as') })
export type AssetVariantsJob = z.output<typeof AssetVariantsJobSchema>

/** The most tokens one `publish-table-tokens` job removes (a venue has far fewer tables). */
export const MAX_RETIRED_TOKENS = 500

/**
 * `publish-table-tokens` (S3-07): the venue whose table files `t/<code hash>.json` are brought up
 * to date, and the hashes of the codes that stopped working since (their files are removed). The
 * pattern also takes a plain code, so a job queued before #70 still removes its file. The job writes the
 * file of EVERY active code of the venue, so what it writes does not depend on the payload; only
 * `retired` does, which is why two jobs of one venue are merged only when `retired` is the same.
 */
export const PublishTableTokensJobSchema = z.strictObject({
  tenantId,
  venueId,
  retired: z.array(z.string().regex(TABLE_TOKEN_PATTERN)).max(MAX_RETIRED_TOKENS),
})
export type PublishTableTokensJob = z.output<typeof PublishTableTokensJobSchema>

/** `publish-organization-index`: one organisation. */
export const PublishOrganizationIndexJobSchema = z.strictObject({ tenantId })
export type PublishOrganizationIndexJob = z.output<typeof PublishOrganizationIndexJobSchema>

/** `publish-booking`: one venue's booking file. */
export const PublishBookingJobSchema = z.strictObject({ tenantId, venueId })
export type PublishBookingJob = z.output<typeof PublishBookingJobSchema>

/**
 * A venue's song queue is written at most once every this many seconds (#525): in a full room the
 * queue moves with every ask, every second ask and every mark, and the phones read the file at the
 * cache's own 15 seconds anyway, so the writes within one window are merged into one (the waiting
 * job of the key is replaced, `ONE_RUN_PER_GROUP_JOBS`). Short enough that a guest who has just
 * asked sees himself in the room's list on his next look, long enough that a hundred asks in a
 * minute are a handful of file writes.
 */
export const SONG_QUEUE_MERGE_SECONDS = 5

/** `publish-song-queue`: one venue's song queue (#525). */
export const PublishSongQueueJobSchema = z.strictObject({ tenantId, venueId })
export type PublishSongQueueJob = z.output<typeof PublishSongQueueJobSchema>

/** `payment-prepare` and `payment-check`: one payment (`py_`) of one venue. */
export const PaymentJobSchema = z.strictObject({ tenantId, venueId, paymentId: idSchema('py') })
export type PaymentJob = z.output<typeof PaymentJobSchema>

/** `purge-venue`: one deleted venue, erased now. */
export const PurgeVenueJobSchema = z.strictObject({ tenantId, venueId })
export type PurgeVenueJob = z.output<typeof PurgeVenueJobSchema>

/**
 * What a guest email tells him (#576): one kind per piece of news. Every one is about a reservation
 * today: cancelled (#576), confirmed and declined (#578; a request the night's end declines is the
 * same news, "the club could not take your reservation"). The next tickets add theirs here (the
 * request received, the prepayment's) and the worker words each, so the job and the sender keep
 * their shape. A paper receipt by email (Q80), if it comes back, is a kind of its own here too.
 */
export const GUEST_EMAIL_KINDS = [
  'reservation_cancelled',
  'reservation_confirmed',
  'reservation_declined',
  // The booking page's request was taken (#579): it carries the guest's own link.
  'reservation_requested',
  // A booking's prepayment was taken, or its card is no longer held (#582). Neither is a receipt.
  'prepayment_taken',
  'prepayment_released',
  // Staff sent the guest the link to pay a booking's prepayment (#583): it carries the guest's own
  // link.
  'prepayment_link',
] as const

/** One kind of guest email. */
export type GuestEmailKind = (typeof GUEST_EMAIL_KINDS)[number]

/**
 * `guest-email`: one piece of news about one reservation. `entry` is the Log entry that recorded
 * it (`log_entries.seq`): the worker sends only while that entry is still the reservation's latest
 * news of its kind, and the email service sees it in the idempotency key, so the same news goes
 * out once and later news about the same reservation is an email of its own. No address and no
 * name: the worker reads them from the guest record when it sends, so a guest erased meanwhile
 * is not emailed.
 */
export const GuestEmailJobSchema = z.strictObject({
  tenantId,
  venueId,
  reservationId: idSchema('rv'),
  kind: z.enum(GUEST_EMAIL_KINDS),
  entry: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
})
export type GuestEmailJob = z.output<typeof GuestEmailJobSchema>

/**
 * The largest test catalogue (`menu.json`) an operator may upload (#895, D190): the web app refuses
 * a bigger body while it streams it, and the worker's loader refuses a bigger file again.
 */
export const MAX_CATALOGUE_UPLOAD_BYTES = 2 * 1024 * 1024

/**
 * `catalogue-upload` (#895): the upload `importId` names the folder its `menu.json` waits in, and
 * `userId` is the operator who sent it (the worker checks the grant again before it loads).
 */
export const CatalogueUploadJobSchema = z.strictObject({
  tenantId,
  integrationId,
  venueId,
  importId: idSchema('im'),
  userId: z.string().min(1).max(200),
})
export type CatalogueUploadJob = z.output<typeof CatalogueUploadJobSchema>

/** `team-passkey` (#1541): whose account, what happened, on what kind of device and when. */
export const TeamPasskeyJobSchema = z.strictObject({
  userId: z.string().min(1).max(200),
  step: z.enum(['added', 'removed']),
  /** The kind of device as the passkey list names it; null for one it has no name for. */
  device: z.string().min(1).max(32).nullable(),
  at: z.iso.datetime(),
})
export type TeamPasskeyJob = z.output<typeof TeamPasskeyJobSchema>

/**
 * The retries of the `team-passkey` queue: after 1, 2, 4… minutes and then hourly, for weeks, so a
 * chat that is down for a night or a weekend loses nothing. Here because two sides create the queue
 * (the worker, and the web app before it sends) and a job keeps what its queue said when it was sent.
 */
export const TEAM_PASSKEY_QUEUE = {
  // Every change has its own key, so none is ever dropped for another.
  policy: 'exclusive',
  retryLimit: 1000,
  retryDelay: 60,
  retryBackoff: true,
  retryDelayMax: 60 * 60,
  expireInSeconds: 2 * 60,
  retentionSeconds: 60 * 24 * 60 * 60,
  deleteAfterSeconds: 7 * 24 * 60 * 60,
} as const

/** The payload schema of each job that carries one. */
export const JOB_PAYLOADS = {
  [JOB_NAMES.barsyConnect]: BarsyConnectJobSchema,
  [JOB_NAMES.barsyFullPull]: BarsyPullJobSchema,
  [JOB_NAMES.barsyIncremental]: BarsyPullJobSchema,
  [JOB_NAMES.assetFetch]: AssetFetchJobSchema,
  [JOB_NAMES.placesRead]: VenueSyncJobSchema,
  [JOB_NAMES.floorRead]: VenueSyncJobSchema,
  [JOB_NAMES.catalogueUpload]: CatalogueUploadJobSchema,
  [JOB_NAMES.tableRead]: TableReadJobSchema,
  [JOB_NAMES.orderSend]: OrderSendJobSchema,
  [JOB_NAMES.connectionProbe]: ConnectionProbeJobSchema,
  [JOB_NAMES.connectionIdleCheck]: ConnectionIdleCheckJobSchema,
  [JOB_NAMES.publishMenu]: PublishMenuJobSchema,
  [JOB_NAMES.publishFiles]: PublishScopeJobSchema,
  [JOB_NAMES.publishLive]: PublishScopeJobSchema,
  [JOB_NAMES.assetVariants]: AssetVariantsJobSchema,
  [JOB_NAMES.publishTableTokens]: PublishTableTokensJobSchema,
  [JOB_NAMES.publishOrganizationIndex]: PublishOrganizationIndexJobSchema,
  [JOB_NAMES.publishBooking]: PublishBookingJobSchema,
  [JOB_NAMES.publishSongQueue]: PublishSongQueueJobSchema,
  [JOB_NAMES.purgeVenue]: PurgeVenueJobSchema,
  [JOB_NAMES.teamPasskey]: TeamPasskeyJobSchema,
  [JOB_NAMES.paymentPrepare]: PaymentJobSchema,
  [JOB_NAMES.paymentCheck]: PaymentJobSchema,
  [JOB_NAMES.guestEmail]: GuestEmailJobSchema,
} as const

/** The jobs a producer may send (the ticks are only ever created by the scheduler). */
export type ProducedJobName = keyof typeof JOB_PAYLOADS

/** The payload type of a produced job. */
export type JobPayload<N extends ProducedJobName> = z.output<(typeof JOB_PAYLOADS)[N]>

/** True if `name` is a job a producer may send. */
export function isProducedJob(name: string): name is ProducedJobName {
  return Object.hasOwn(JOB_PAYLOADS, name)
}

/**
 * The queue policies the worker creates its queues with (pg-boss, docs "Queue policies"):
 * `exclusive` allows one queued-or-running job per queue and singleton key. Kept here because
 * the producer relies on it: a second `send` with the same key returns null instead of piling up.
 */
export const EXCLUSIVE_JOBS: ReadonlySet<string> = new Set<string>([
  JOB_NAMES.barsyConnect,
  JOB_NAMES.barsyFullPull,
  JOB_NAMES.barsyIncremental,
  JOB_NAMES.assetFetch,
  JOB_NAMES.assetVariants,
  JOB_NAMES.placesRead,
  JOB_NAMES.floorRead,
  JOB_NAMES.catalogueUpload,
  JOB_NAMES.tableRead,
  JOB_NAMES.teamPasskey,
])

/**
 * The pg-boss singleton key of a job: one key per integration for connect; one per integration
 * and venue for the two pulls and the places read (brief CF-16, T50), so a venue's pull is never
 * dropped because another venue's is queued; one picture is fetched once at a time. The
 * `exclusive` policy applies per queue AND key, so it only keeps two jobs of the SAME queue apart:
 * a full pull and an incremental run can both be active. What keeps pulls from overlapping (one
 * at a time per installation) is the worker's Postgres advisory lock
 * (apps/worker/src/sync/pull-lock.ts).
 *
 * Publishing is keyed by menu + venue. An automatic publish has its own key, so a person's
 * "Publish" is never swallowed by an automatic one still waiting out its delay (their reasons
 * differ: only a manual publish may approve a hold or get past V11); a manual one is keyed by
 * the hold it approves too.
 */
export function jobSingletonKey<N extends ProducedJobName>(name: N, data: JobPayload<N>): string {
  switch (name) {
    case JOB_NAMES.assetFetch: {
      const fetch = data as AssetFetchJob
      return `${fetch.integrationId}:${fetch.articleExternalId}`
    }
    case JOB_NAMES.assetVariants:
      return (data as AssetVariantsJob).assetId
    case JOB_NAMES.publishTableTokens: {
      // The venue, plus a short hash of the tokens to remove: a waiting job is replaced only by an
      // identical one, so a job that must remove a token is never dropped for another.
      const tokens = data as PublishTableTokensJob
      const retired = [...tokens.retired].sort().join(',')
      return retired === ''
        ? tokens.venueId
        : `${tokens.venueId}:${sha256Hex(retired).slice(0, 16)}`
    }
    case JOB_NAMES.publishOrganizationIndex:
      return (data as PublishOrganizationIndexJob).tenantId
    case JOB_NAMES.publishBooking:
      return (data as PublishBookingJob).venueId
    case JOB_NAMES.publishSongQueue:
      // One queue file per venue (#525): the asks of a whole room merge into one write.
      return (data as PublishSongQueueJob).venueId
    case JOB_NAMES.purgeVenue:
      return (data as PurgeVenueJob).venueId
    case JOB_NAMES.teamPasskey: {
      const news = data as TeamPasskeyJob
      return `${news.userId}:${news.step}:${news.at}`
    }
    case JOB_NAMES.guestEmail: {
      // One per piece of news: the reservation, the kind and the Log entry that recorded it.
      const email = data as GuestEmailJob
      return `${email.reservationId}:${email.kind}:${email.entry}`
    }
    case JOB_NAMES.paymentPrepare:
    case JOB_NAMES.paymentCheck:
      // One per payment (#110).
      return (data as PaymentJob).paymentId
    case JOB_NAMES.tableRead:
      // One reading job per table (#74): a second send while one is queued or running is dropped.
      return (data as TableReadJob).tableId
    case JOB_NAMES.orderSend:
      // One sender per table (#77): a Send while one waits is the same job, while it runs one more
      // run waits behind it.
      return (data as OrderSendJob).tableId
    case JOB_NAMES.publishFiles:
    case JOB_NAMES.publishLive: {
      const scope = data as PublishScopeJob
      return `${scope.menuId}:${scope.venueId}`
    }
    case JOB_NAMES.publishMenu: {
      const publish = data as PublishMenuJob
      const base = `${publish.menuId}:${publish.venueId}`
      return publish.reason === 'auto_sync'
        ? `${base}:auto`
        : `${base}:manual:${publish.approveHold ?? 'new'}`
    }
    default: {
      // Connect carries no venue: one per integration. A venue job: one per integration and venue.
      const keyed = data as { integrationId: string; venueId?: string }
      return keyed.venueId === undefined
        ? keyed.integrationId
        : `${keyed.integrationId}:${keyed.venueId}`
    }
  }
}

/**
 * The key for a pull that a running pull sends again for later (its integration was busy):
 * `key` is the running job's own singleton key (integration and venue). The running job still
 * holds that key, and the `exclusive` policy would drop a second job with it (`send` returns
 * null), so the later copy carries a key of its own. The second makes it unique per deferral: a
 * copy that is busy again can send its own successor.
 */
export function deferredSingletonKey(key: string, at: Date): string {
  return `${key}:later:${Math.floor(at.getTime() / 1000)}`
}

/**
 * Seconds to wait before a job may start: an automatic publish waits `AUTO_PUBLISH_DELAY_SECONDS`
 * so that syncs close together are published once, a venue's song queue waits
 * `SONG_QUEUE_MERGE_SECONDS` so that a room asking at once is one file write (#525); every other
 * job starts at once.
 */
export function jobStartAfter<N extends ProducedJobName>(
  name: N,
  data: JobPayload<N>,
): number | undefined {
  if (name === JOB_NAMES.publishSongQueue) return SONG_QUEUE_MERGE_SECONDS
  return name === JOB_NAMES.publishMenu && (data as PublishMenuJob).reason === 'auto_sync'
    ? AUTO_PUBLISH_DELAY_SECONDS
    : undefined
}

/**
 * The queues that run one run at a time per key, and keep one waiting job per key: a table's Send
 * and a payment's steps (which the route runs several keys of at once, `work.localConcurrency`), a
 * menu's publish, files and live overlay, a venue's table files and purge, an organisation's index
 * and a connection's probe and idle check. They use pg-boss's `short` policy, so a send while one waits is the
 * same job (`send` returns null; two automatic publishes within the delay are one job) and a send
 * while one runs waits behind it (the run may have read the document already, so the later change
 * needs its own run). Each job is sent in a group of its key and the worker fetches with
 * `groupConcurrency: 1`: pg-boss skips a job whose group has a run going, read live in the fetch
 * itself, so one key's run never holds up another's and a key never runs twice at once. (Two
 * fetches in the same instant, in two worker processes or with `localConcurrency` above one, could
 * each take a job of one group only when the group has two ready at once: a retry, or a payment's
 * deadline check, beside its waiting job. A sent job wakes all of a queue's fetchers together
 * (#1202), so inside one worker process the registry does not start the second: it queues that job
 * again (apps/worker/src/one-run-per-group.ts). Between two processes the jobs hold it themselves: a
 * table's Send and a probe are never retried; a publish is serialised per menu + venue by its
 * advisory lock (core/apply/publish.ts), the files and the purge are idempotent, and the payment
 * route tolerates two runs, see apps/worker/src/jobs/payments.ts.)
 *
 * Not `stately` (#286, #308): pg-boss fetches past the singleton keys of `singleton` and `stately`
 * queues that were active at its monitor's last count (`queue.singletons_active`, written about
 * once a minute and cached by each worker for a minute more). A job whose key ran at that count was
 * skipped for up to two minutes after its run had ended, and after every restart: a table's next
 * sent order, a payment's next step, a menu's next publish. `short` keeps the one waiting job per key
 * and is never in that list; the group keeps the one run. What `stately` kept and `short` does
 * not: one job per key in `retry`; several failed runs of a key can wait for their retry.
 */
export const ONE_RUN_PER_GROUP_JOBS: ReadonlySet<ProducedJobName> = new Set<ProducedJobName>([
  JOB_NAMES.orderSend,
  JOB_NAMES.paymentPrepare,
  JOB_NAMES.paymentCheck,
  JOB_NAMES.publishMenu,
  JOB_NAMES.publishFiles,
  JOB_NAMES.publishLive,
  JOB_NAMES.publishTableTokens,
  JOB_NAMES.publishOrganizationIndex,
  JOB_NAMES.publishBooking,
  JOB_NAMES.publishSongQueue,
  JOB_NAMES.purgeVenue,
  JOB_NAMES.connectionProbe,
  JOB_NAMES.connectionIdleCheck,
  JOB_NAMES.guestEmail,
])

/** Validates a payload for `name` and returns it with the options `send` needs. */
export function prepareJob<N extends ProducedJobName>(
  name: N,
  data: unknown,
): {
  readonly data: JobPayload<N>
  readonly singletonKey: string
  /** Seconds before the job may start; absent for a job that starts at once. */
  readonly startAfter?: number
  /** The group a job runs in: one run at a time per group (`ONE_RUN_PER_GROUP_JOBS`). */
  readonly group?: { readonly id: string }
} {
  const parsed = JOB_PAYLOADS[name].safeParse(data)
  if (!parsed.success) {
    throw new TypeError(`invalid payload for job ${name}: ${z.prettifyError(parsed.error)}`)
  }
  const payload = parsed.data as JobPayload<N>
  const startAfter = jobStartAfter(name, payload)
  return {
    data: payload,
    singletonKey: jobSingletonKey(name, payload),
    ...(startAfter === undefined ? {} : { startAfter }),
    ...(ONE_RUN_PER_GROUP_JOBS.has(name) ? { group: { id: jobSingletonKey(name, payload) } } : {}),
  }
}
