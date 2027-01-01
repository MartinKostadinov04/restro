// The publish jobs (brief S3-01b). They need no barsy credentials, so they are registered whether
// or not the worker holds the sealing keys (jobs/index.ts).
//
//   publish-menu     publishMenu (core/apply), then the files; records a job run
//   publish-files    only the files of the current publish (after a rollback; a repair)
//   publish-live     live.json, the sold-out overlay (S3-08 triggers it)
//   publish-live-tick  every minute: remakes live.json when a venue's service day has changed
//   asset-variants   the webp variants of one photo (jobs/barsy.ts and the web app queue it); for a
//                    barsy photo it then queues the automatic publish of the menus that use it
//   publish-table-tokens  the t/<token>.json files of a venue's table QR codes: writes the active
//                    ones, removes the retired ones (S3-07; the only writer of those files)
//   publish-booking  b/<venue id>.json, what the venue's booking page shows (#577); also written
//                    after every publish
//   publish-song-queue  q/<venue id>.json, the song queue the whole room reads (#525); queued by
//                    every write that moves the queue, merged per venue, and by a venue's deletion,
//                    which removes it (#1111); also written after every publish
//   publish-withdraw-tick  at the worker's start and every hour: withdraws the guest files of every
//                    deleted venue that still has some out (#819, ../publish/withdraw-sweep.ts)
//
// The publish queues keep one job waiting and one running per key, menu + venue for the three
// publish queues (core/jobs.ts `ONE_RUN_PER_GROUP_JOBS`: pg-boss's `short` policy and a group per
// key; never `stately`, #308). An automatic publish is sent with a 30 s delay, so
// syncs close together find one waiting job (their `send` returns null) and publish once, with
// everything that changed by the time it runs.
import type { AssetStore, PublishStore } from '@restro/assets'
import {
  AssetVariantsJobSchema,
  JOB_NAMES,
  type PublishBookingJob,
  PublishBookingJobSchema,
  type PublishMenuJob,
  PublishMenuJobSchema,
  type PublishOrganizationIndexJob,
  PublishOrganizationIndexJobSchema,
  type PublishScopeJob,
  PublishScopeJobSchema,
  type PublishSongQueueJob,
  PublishSongQueueJobSchema,
  type PublishTableTokensJob,
  PublishTableTokensJobSchema,
  prepareJob,
} from '@restro/core'
import { type MenuChangedALot, PublishError, publishMenu } from '@restro/core/apply'
import { applyService } from '@restro/core/service'
import { systemAuthority } from '@restro/core/system-authority'
import { withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import type { Job } from 'pg-boss'
import type { z } from 'zod'

import { WAITED_FOR_BACKSTOP_SECONDS } from '../connection'
import { tillVenueLinks } from '../connectors'
import { autoPublishIsPaused, queuePublishForAsset, resumeAutoPublish } from '../publish/after-sync'
import { writeBookingFile } from '../publish/booking'
import { type PublishFilesDeps, writeLiveOverlay, writePublishFiles } from '../publish/files'
import { writeOrganizationIndex } from '../publish/organization-index'
import { type LiveAsks, queueLiveRollovers } from '../publish/rollover'
import { writeSongQueueFile } from '../publish/song-queue'
import { writeTableTokenFiles } from '../publish/table-tokens'
import { runAssetVariants } from '../publish/variants'
import { venueState } from '../publish/venue-state'
import { withdrawDeletedVenues } from '../publish/withdraw-sweep'
import { type RunReport, trackedRun } from '../sync/run'
import { checkPaymentsAtOldPrices } from './price-while-paying'
import { defineJob, defineQueue, type JobDefinition, type WorkerContext } from './types'

export interface PublishJobDeps {
  /** Where published files go. */
  readonly publishStore: PublishStore
  /** Where the photo originals are (the variants job reads them). */
  readonly assetStore: Pick<AssetStore, 'get'>
}

function parsePayload<S extends z.ZodType>(schema: S, job: Job<object>, name: string): z.output<S> {
  const parsed = schema.safeParse(job.data)
  if (!parsed.success) throw new Error(`the ${name} job has an invalid payload`)
  return parsed.data
}

/** What a refused publish says in its run: the code and the checks that failed, never values. */
function refusal(error: PublishError): RunReport {
  const issues = error.issues.length > 0 ? ` (${error.issues.join(', ')})` : ''
  return {
    status: 'failed',
    notes: [`publish refused: ${error.code}${issues}`],
    counters: { refused: 1 },
  }
}

export const publishMenuQueue = defineQueue({
  name: JOB_NAMES.publishMenu,
  options: {
    // One waiting and one running per key, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: {
      pollingIntervalSeconds: 2,
      // An automatic publish starts after its merge window, which wakes no one.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      groupConcurrency: 1,
    },
  },
})

export const publishFilesQueue = defineQueue({
  name: JOB_NAMES.publishFiles,
  options: {
    // One waiting and one running per key, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2, groupConcurrency: 1 },
  },
})

export const publishLiveQueue = defineQueue({
  name: JOB_NAMES.publishLive,
  options: {
    // One waiting and one running per key, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      // A mark the guests do not see is the thing this job exists to prevent: try a few times.
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 2 * 60,
      retentionSeconds: 10 * 60,
      deleteAfterSeconds: 60 * 60,
    },
    work: {
      pollingIntervalSeconds: 1,
      // A retry in 5 s, which wakes no one: guests still see what sold out.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      groupConcurrency: 1,
    },
  },
})

export const assetVariantsQueue = defineQueue({
  name: JOB_NAMES.assetVariants,
  options: {
    policy: 'exclusive',
    queue: {
      retryLimit: 3,
      retryDelay: 20,
      retryBackoff: true,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2 },
  },
})

export const publishTableTokensQueue = defineQueue({
  name: JOB_NAMES.publishTableTokens,
  options: {
    // One waiting and one running per venue + set of retired tokens, through its group
    // (`ONE_RUN_PER_GROUP_JOBS` in core/jobs.ts), so two jobs that must remove different tokens
    // are both kept. Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      retryLimit: 3,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 2 * 60,
      retentionSeconds: 10 * 60,
      deleteAfterSeconds: 60 * 60,
    },
    work: {
      pollingIntervalSeconds: 1,
      // A retry in 10 s, which wakes no one: a new table code does not open yet, an old one does.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      groupConcurrency: 1,
    },
  },
})

export const publishOrganizationIndexQueue = defineQueue({
  name: JOB_NAMES.publishOrganizationIndex,
  options: {
    // One waiting and one running per key, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 5 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2, groupConcurrency: 1 },
  },
})

export const publishBookingQueue = defineQueue({
  name: JOB_NAMES.publishBooking,
  options: {
    // One waiting and one running per venue, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately` (#308).
    policy: 'short',
    queue: {
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 2 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2, groupConcurrency: 1 },
  },
})

export const publishSongQueueQueue = defineQueue({
  name: JOB_NAMES.publishSongQueue,
  options: {
    // One waiting and one running per venue, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts): a room asking at once is one file write. Never `stately` (#308).
    policy: 'short',
    queue: {
      // A queue the guests cannot see is what this job exists to prevent: try a few times, soon.
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 2 * 60,
      retentionSeconds: 10 * 60,
      deleteAfterSeconds: 60 * 60,
    },
    work: {
      pollingIntervalSeconds: 1,
      // Every write starts after its merge window, which wakes no one, and guests wait for it.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      groupConcurrency: 1,
    },
  },
})

export function createPublishJobs(deps: PublishJobDeps): JobDefinition[] {
  const filesDeps = (context: WorkerContext): PublishFilesDeps => ({
    pool: context.pool,
    store: deps.publishStore,
    now: context.now,
  })

  /**
   * live.json after a publish or a repair: its `version` names the snapshot it was made for, so
   * it is remade whenever the pointer is written. A failure is logged and does not fail the
   * publish: the files that matter are already out.
   */
  async function refreshLive(context: WorkerContext, scope: PublishScopeJob): Promise<void> {
    try {
      await writeLiveOverlay(filesDeps(context), scope)
    } catch (error) {
      context.log.warn({ err: error }, 'live.json could not be written after a publish')
    }
  }

  /**
   * The organisation's index after a publish or a withdrawal (D84): the venue joins or leaves
   * `o/<organisation>.json`. Idempotent; a failure is logged and does not fail the publish, and
   * the next publish or the index job repairs it.
   */
  async function refreshOrganizationIndex(context: WorkerContext, tenantId: string): Promise<void> {
    try {
      await writeOrganizationIndex({ pool: context.pool, store: deps.publishStore }, tenantId)
    } catch (error) {
      context.log.warn(
        { err: error },
        'the organisation index could not be written after a publish',
      )
    }
  }

  /**
   * The venue's booking file after a publish (#577): the venue's name may have changed with it.
   * Idempotent; a failure is logged and does not fail the publish, and the next publish or the
   * booking job repairs it.
   */
  async function refreshBooking(
    context: WorkerContext,
    scope: { tenantId: string; venueId: string },
  ): Promise<void> {
    try {
      await writeBookingFile(
        { pool: context.pool, store: deps.publishStore, now: context.now },
        scope,
      )
    } catch (error) {
      context.log.warn({ err: error }, 'the booking file could not be written after a publish')
    }
  }

  /**
   * The venue's song queue file after a publish (#1111): a deleted venue's file is removed, and
   * this is what writes it again once the restored venue is published. Idempotent; a failure is
   * logged and does not fail the publish, and the queue's next change repairs it.
   */
  async function refreshSongQueue(
    context: WorkerContext,
    scope: { tenantId: string; venueId: string },
  ): Promise<void> {
    try {
      await writeSongQueueFile(
        { pool: context.pool, store: deps.publishStore, now: context.now },
        scope,
      )
    } catch (error) {
      context.log.warn({ err: error }, 'the song queue file could not be written after a publish')
    }
  }

  /**
   * The table files of the venue, brought in line after a publish: a venue that was deleted and
   * restored has its files withdrawn, and this is what writes them again once its till is linked
   * and its menu published (D76). Idempotent (it writes only what differs), one waiting job per
   * venue; a failure is logged and does not fail the publish.
   */
  async function queueTableFiles(
    context: WorkerContext,
    tenantId: string,
    venueId: string,
  ): Promise<void> {
    try {
      const tokens = prepareJob(JOB_NAMES.publishTableTokens, { tenantId, venueId, retired: [] })
      await context.queue.send(JOB_NAMES.publishTableTokens, tokens.data, {
        singletonKey: tokens.singletonKey,
        ...(tokens.group === undefined ? {} : { group: tokens.group }),
      })
    } catch (error) {
      context.log.warn({ err: error }, 'the table files could not be queued after a publish')
    }
  }

  // --- publish-menu ----------------------------------------------------------------------

  const publish = defineJob<PublishMenuJob>({
    ...publishMenuQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishMenuJobSchema, job, JOB_NAMES.publishMenu)
        const { tenantId, menuId, venueId } = payload
        // A venue that was deleted after this job was queued publishes nothing (D76): no run is
        // recorded and nothing is written; the log says so. (A deletion that lands after this
        // look is refused by `publishMenu` itself, and ends the run as skipped below.)
        if ((await venueState(context.pool, tenantId, venueId)) === 'archived') {
          context.log.info({ menuId, venueId }, 'publish skipped: the venue was deleted')
          continue
        }
        // A rollback pauses automatic publishing (S3-05). Every automatic publish, a sync's or a
        // photo's, is `auto_sync`, so this stops exactly those; the pause is read now, not when
        // the job was queued, so a job that was waiting out its delay cannot undo a rollback. No
        // run is recorded: nothing was published or refused, and the log says so.
        if (
          payload.reason === 'auto_sync' &&
          (await autoPublishIsPaused(context, { tenantId, venueId }))
        ) {
          context.log.info(
            { menuId, venueId },
            'automatic publish skipped: publishing is paused after a rollback',
          )
          continue
        }
        await trackedRun(
          { pool: context.pool, log: context.log, now: context.now },
          { tenantId, kind: 'publish_menu', reason: 'publish' },
          async (run) => {
            let result: Awaited<ReturnType<typeof publishMenu>>
            try {
              result = await publishMenu(
                context.pool,
                systemAuthority({ tenantId, reason: 'publish' }),
                {
                  menuId,
                  venueId,
                  reason: payload.reason,
                  actor: payload.actor,
                  ...(payload.approveHold === undefined
                    ? {}
                    : { approveHold: payload.approveHold }),
                },
                { now: context.now() },
              )
            } catch (error) {
              // The venue was deleted between the look above and the publish: skipped, not failed.
              if (error instanceof PublishError && error.code === 'venue_archived') {
                return { notes: ['skipped: the venue was deleted; nothing was published'] }
              }
              // A refusal (V10, a blocked menu, an outdated hold …) is an answer, not a fault:
              // retrying the same document would be refused again.
              if (error instanceof PublishError) return refusal(error)
              throw error
            }
            const counters = { snapshot_version: result.snapshot.version }
            // A price that is not the POS's, as of an option made in Restro, is new to guests from here
            // on (D222, #1479).
            await checkPaymentsAtOldPrices(
              {
                pool: context.pool,
                log: context.log,
                enqueue: (name, data, options) => context.queue.send(name, data, options),
              },
              { tenantId, venueId },
            )

            // A person's publish (or approval) is the word to resume automatic publishing after a
            // rollback. The publish stands whatever happens here; a failure is said in the run.
            const resumeNotes: string[] = []
            if (payload.reason === 'manual') {
              try {
                if (await resumeAutoPublish(context, { tenantId, venueId })) {
                  resumeNotes.push('automatic publishing is on again')
                }
              } catch (error) {
                context.log.warn({ err: error }, 'automatic publishing could not be resumed')
                resumeNotes.push('automatic publishing could not be resumed: publish again')
              }
            }

            // V11 holds nothing any more (D191): an automatic publish that took a big share of the
            // menu away went out, and the venue's alert recipients and Restro's team are told.
            const changedNotes =
              result.changedALot === null
                ? []
                : await tellMenuChangedALot(
                    context,
                    { tenantId, venueId, menuId, runId: run.id },
                    result.changedALot,
                  )

            // `unchanged` writes files too: they are normally there already (nothing is written
            // then), and a publish whose files failed halfway is repaired by the next one.
            const files = await writePublishFiles(filesDeps(context), { tenantId, menuId, venueId })
            await refreshOrganizationIndex(context, tenantId)
            if (files.status === 'withdrawn') {
              // Deleted while this publish ran: the snapshot is stored, and the address is not out.
              return {
                counters,
                notes: [
                  'the venue was deleted while this was published: its address is not served',
                ],
              }
            }
            await refreshLive(context, { tenantId, menuId, venueId })
            await refreshBooking(context, { tenantId, venueId })
            await refreshSongQueue(context, { tenantId, venueId })
            await queueTableFiles(context, tenantId, venueId)
            const written = files.status === 'checked' ? files.written.length : 0
            return {
              counters: {
                ...counters,
                published: result.status === 'published' ? 1 : 0,
                unchanged: result.status === 'unchanged' ? 1 : 0,
                files_written: written,
              },
              notes: [
                result.status === 'published'
                  ? `published version ${result.snapshot.version}`
                  : `nothing to publish: the menu is as version ${result.snapshot.version}`,
                ...changedNotes,
                ...resumeNotes,
              ],
            }
          },
        )
      }
    },
  })

  // --- publish-files ---------------------------------------------------------------------

  const files = defineJob<PublishScopeJob>({
    ...publishFilesQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishScopeJobSchema, job, JOB_NAMES.publishFiles)
        await trackedRun(
          { pool: context.pool, log: context.log, now: context.now },
          { tenantId: payload.tenantId, kind: 'publish_files', reason: 'publish' },
          async (): Promise<RunReport> => {
            const result = await writePublishFiles(filesDeps(context), payload)
            await refreshOrganizationIndex(context, payload.tenantId)
            if (result.status === 'nothing_published') {
              return { notes: ['nothing is published for this menu yet'] }
            }
            if (result.status === 'withdrawn') {
              // A deleted venue: its address is taken out, which is what the files must say (D76).
              return {
                counters: { files_removed: result.removed ? 1 : 0 },
                notes: ['the venue was deleted: its menu address is not served'],
              }
            }
            await refreshLive(context, payload)
            await refreshBooking(context, payload)
            await refreshSongQueue(context, payload)
            return {
              counters: { snapshot_version: result.version, files_written: result.written.length },
              notes: [`files of version ${result.version} are in place`],
            }
          },
        )
      }
    },
  })

  // --- publish-live ----------------------------------------------------------------------

  const live = defineJob<PublishScopeJob>({
    ...publishLiveQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishScopeJobSchema, job, JOB_NAMES.publishLive)
        // Sold-out marks come and go all night: no job run each time, only the log.
        const result = await writeLiveOverlay(filesDeps(context), payload)
        context.log.info({ menuId: payload.menuId, ...result }, 'live overlay')
      }
    },
  })

  // --- publish-live-tick -----------------------------------------------------------------

  // The 07:00 rollover (S3-08, see ../publish/rollover.ts). It lives here, with the other publish
  // jobs, and not in the barsy sync tick: those jobs exist only when the worker holds the sealing
  // keys, and a venue's sold-out marks must lapse whether or not it syncs with barsy.
  const liveAsks: LiveAsks = new Map()
  const liveTick = defineJob({
    name: JOB_NAMES.publishLiveTick,
    schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
    options: {
      // The next tick comes soon enough; a missed one is not retried.
      queue: {
        retryLimit: 0,
        expireInSeconds: 120,
        retentionSeconds: 10 * 60,
        deleteAfterSeconds: 60 * 60,
      },
    },
    async handler(_jobs, context) {
      const report = await queueLiveRollovers({
        pool: context.pool,
        log: context.log,
        now: context.now,
        enqueue: (name, data, options) => context.queue.send(name, data, options),
        asks: liveAsks,
      })
      // Every minute: say so only when something was queued or went wrong.
      const level = report.rolledOver + report.reasserted + report.failed > 0 ? 'info' : 'debug'
      context.log[level](report, 'live rollover tick')
    },
  })

  // --- asset-variants --------------------------------------------------------------------

  const variants = defineJob({
    ...assetVariantsQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(AssetVariantsJobSchema, job, JOB_NAMES.assetVariants)
        const result = await runAssetVariants(
          { pool: context.pool, assets: deps.assetStore, store: deps.publishStore },
          payload,
        )
        context.log.info({ status: result.status }, 'photo variants')
        // The publish that followed the pull usually ran before this picture was ready: a barsy
        // picture whose variants were just made publishes the menus that use it (S3-04).
        if (result.status === 'made') {
          const notes = await queuePublishForAsset(
            {
              pool: context.pool,
              log: context.log,
              enqueue: (name, data, options) => context.queue.send(name, data, options),
            },
            payload,
          )
          for (const note of notes) context.log.info({ assetId: payload.assetId }, note)
        }
      }
    },
  })

  // --- publish-table-tokens --------------------------------------------------------------

  const tableTokens = defineJob<PublishTableTokensJob>({
    ...publishTableTokensQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishTableTokensJobSchema, job, JOB_NAMES.publishTableTokens)
        // A manager edits a table at a time, all night: no job run each time, only the log.
        const result = await writeTableTokenFiles(
          { pool: context.pool, store: deps.publishStore },
          payload,
        )
        context.log.info(
          { venueId: payload.venueId, retired: payload.retired.length, ...result },
          'table token files',
        )
      }
    },
  })

  // --- publish-organization-index ------------------------------------------------------

  const organizationIndex = defineJob<PublishOrganizationIndexJob>({
    ...publishOrganizationIndexQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(
          PublishOrganizationIndexJobSchema,
          job,
          JOB_NAMES.publishOrganizationIndex,
        )
        const result = await writeOrganizationIndex(
          { pool: context.pool, store: deps.publishStore },
          payload.tenantId,
        )
        context.log.info({ tenantId: payload.tenantId, ...result }, 'organisation index')
      }
    },
  })

  // --- publish-booking -----------------------------------------------------------------

  const booking = defineJob<PublishBookingJob>({
    ...publishBookingQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishBookingJobSchema, job, JOB_NAMES.publishBooking)
        const result = await writeBookingFile(
          { pool: context.pool, store: deps.publishStore, now: context.now },
          payload,
        )
        context.log.info({ venueId: payload.venueId, ...result }, 'booking file')
      }
    },
  })

  // --- publish-song-queue --------------------------------------------------------------

  const songQueue = defineJob<PublishSongQueueJob>({
    ...publishSongQueueQueue,
    async handler(jobs, context) {
      for (const job of jobs) {
        const payload = parsePayload(PublishSongQueueJobSchema, job, JOB_NAMES.publishSongQueue)
        // The queue moves all night: no job run each time, only the log.
        const result = await writeSongQueueFile(
          { pool: context.pool, store: deps.publishStore, now: context.now },
          payload,
        )
        context.log.info({ venueId: payload.venueId, ...result }, 'song queue file')
      }
    },
  })

  // --- publish-withdraw-tick -------------------------------------------------------------

  // A deletion whose file jobs could not be queued leaves the venue's address and table codes
  // answering (#819). The worker sends this at its start; the hourly run is the safety net.
  const withdrawTick = defineJob({
    name: JOB_NAMES.publishWithdrawTick,
    schedule: { cron: '17 * * * *', tz: 'Europe/Sofia' },
    options: {
      // The next run comes within the hour; a missed one is not retried.
      queue: {
        retryLimit: 0,
        expireInSeconds: 10 * 60,
        retentionSeconds: 60 * 60,
        deleteAfterSeconds: 24 * 60 * 60,
      },
      work: { pollingIntervalSeconds: 30 },
    },
    async handler(_jobs, context) {
      const report = await withdrawDeletedVenues(
        { pool: context.pool, store: deps.publishStore },
        (error) =>
          context.log.warn({ err: error }, "a deleted venue's guest files could not be withdrawn"),
      )
      // Every hour: say so only when something was removed or went wrong.
      const level =
        report.indexesRemoved +
          report.tableFilesRemoved +
          report.songQueuesRemoved +
          report.failed >
        0
          ? 'info'
          : 'debug'
      context.log[level](report, 'deleted venues: guest files withdrawn')
    },
  })

  return [
    publish,
    files,
    live,
    liveTick,
    variants,
    tableTokens,
    organizationIndex,
    booking,
    songQueue,
    withdrawTick,
  ] as JobDefinition[]
}

/**
 * Raises D191's notice for an automatic publish that changed the menu a lot. Counts and the
 * venue's instance only. When a read announced this change since the menu's previous published
 * snapshot, this adds none (`menu.changed_a_lot`); otherwise (a big hide no read reported) it
 * raises its own. The publish stands whatever happens here.
 */
async function tellMenuChangedALot(
  context: WorkerContext,
  scope: {
    readonly tenantId: string
    readonly venueId: string
    readonly menuId: string
    readonly runId: string
  },
  change: MenuChangedALot,
): Promise<string[]> {
  const note = `the menu changed a lot: ${change.hidden} of ${change.previouslyVisible} items gone, ${change.added} new`
  try {
    const [link] = await withTenant(context.pool, scope.tenantId, (tx) =>
      tx
        .select({ integrationId: tillVenueLinks.integrationId })
        .from(tillVenueLinks)
        .where(eq(tillVenueLinks.venueId, scope.venueId))
        // A venue links to one till venue at most (`venue_id` is unique there), so this is its
        // menu source's connection; the order only makes the pick explicit.
        .orderBy(tillVenueLinks.integrationId)
        .limit(1),
    )
    const { result } = await applyService(
      context.pool,
      {
        type: 'menu.changed_a_lot',
        hidden: change.hidden,
        added: change.added,
        integrationId: link?.integrationId ?? null,
        raisedBy: 'publish',
        menuId: scope.menuId,
      },
      {
        tenantId: scope.tenantId,
        venueId: scope.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: scope.runId,
        now: context.now(),
      },
    )
    if (result.status !== 'accepted') return [`${note}; the alert was refused (${result.code})`]
    return [Number(result.details.raised ?? 0) > 0 ? `${note}; alert raised` : note]
  } catch (error) {
    context.log.warn({ err: error, venueId: scope.venueId }, 'the menu-change alert failed')
    return [`${note}; the alert could not be raised`]
  }
}
