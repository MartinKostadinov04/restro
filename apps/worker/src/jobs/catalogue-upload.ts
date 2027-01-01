// An operator's test catalogue, loaded into one venue of a simulated POS (#895; D190, 3 of 3).
//
//   catalogue-upload   check the upload, turn its `menu.json` into a scenario the simulator serves,
//                      then bring the venue's menu to it through `apply()` as one full read
//
// What the job keeps to:
// - Outside production only, for a venue whose source is this simulated POS instance, for an
//   operator who still holds the grant, and for a `menu.json` that is a regular file inside its own
//   upload folder (no link of any kind, one name, at most 2 MiB). Anything else is refused before
//   the file is read, and the run says why.
// - The package is checked whole by the loader before anything is written: a refused package
//   records the loader's line and changes nothing.
// - The simulator is told to load the scenario through its control route (it writes its own
//   `active.json`). A simulator that refuses it leaves the scenario folder as it was; one that does
//   not answer leaves the file (it may have loaded it). Either way the menu is untouched.
// - The menu is written only through `apply()`, with till-layer values citing source records, as
//   the demo seed writes a sim venue's menu (core `simCataloguePullChangeSet`): no picture, no
//   description, no manual-layer value. A second upload collapses onto the nodes that exist.
// - Absence is concluded the full sync's own way (rule 6): the package is one complete read,
//   `concludeVenuePull` decides, and its moves are `setLinkState` ops through `apply()`. Nothing
//   is ever deleted. A package that replaces most of the menu is adopted as it is (D191), and the
//   venue's alert recipients and Restro's team are told (`menu.changed_a_lot`).
// - Run lines and logs carry ids and counts only (D190): never a name or a price of the package.
// - The upload folder is removed at the end, whatever happened.

import { lstat, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

import {
  type CatalogueItemLink,
  type CatalogueUploadJob,
  CatalogueUploadJobSchema,
  type ChangeSetOp,
  type ChildLink,
  concludeVenuePull,
  isActor,
  JOB_NAMES,
  prepareJob,
  type ScopedLink,
  type SimCatalogue,
  type SimCatalogueSection,
  simCataloguePullChangeSet,
  simCatalogueSourceRecords,
  simRecordKey,
  tillSource,
} from '@restro/core'
import {
  appendSourceRecords,
  finishJobRun,
  provisionMenu,
  startJobRun,
  updateIntegration,
} from '@restro/core/apply'
import { applyService, holdsOperatorGrant } from '@restro/core/service'
import { systemAuthority } from '@restro/core/system-authority'
import { type DbPool, integrations, type RunNoteCode, venues, withTenant } from '@restro/db'
import {
  assertUploadableName,
  type Catalogue,
  checkSimHost,
  loadMenuPackage,
  MAX_MENU_JSON_BYTES,
  MENU_PACKAGE_BASE,
  MenuPackageError,
  readScenarioFile,
  type ScenarioFile,
  ScenarioFileError,
  SIM_KIND,
  SimHostNotAllowedError,
  TOKEN_HEADER,
  uploadedScenarioDir,
} from '@restro/sim-pos'
import { and, eq } from 'drizzle-orm'
import type { Job } from 'pg-boss'

import type { CatalogueUploadConfig, SimPolicy } from '../config'
import { tillVenueLinks } from '../connectors'
import type { Logger } from '../logger'
import { SIM_SCENARIO_KEY } from '../service-connectors'
import { type AppliedTotals, applyMapped, applyOps, emptyTotals } from '../sync/apply-chunks'
import { readLinks, type StoredLink } from '../sync/data'
import { SYNC_NOTE, UPLOAD_NOTE } from '../sync/note-codes'
import {
  defineJob,
  defineQueue,
  type JobDefinition,
  type JobQueue,
  type WorkerContext,
} from './types'

/** The `job_runs.kind` of an upload: the instance's run history lists it beside its syncs. */
export const CATALOGUE_UPLOAD_RUN_KIND = 'catalogue_upload'

/** The name of the file the web app leaves in an upload's folder. */
export const MENU_JSON_FILE = 'menu.json'

/** How long the simulator has to load the scenario. */
const CONTROL_TIMEOUT_MS = 15_000

/** The one catalogue a simulated POS holds: every item link of the instance is in it. */
const SIM_CATALOGUE_ID = 1

export interface CatalogueUploadEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  readonly queue: Pick<JobQueue, 'send'>
  readonly signal?: AbortSignal | undefined
}

export interface CatalogueUploadDeps extends CatalogueUploadConfig {
  readonly sim: SimPolicy
  /** The simulator's folder of uploaded scenarios; default SIM_POS_SCENARIO_DIR. */
  readonly scenarioDir?: string | null
  /** Tells the simulator to load a scenario; tests pass their own. Throws when it did not. */
  readonly loadScenario?: (request: LoadScenarioRequest) => Promise<void>
}

/** What the simulator is asked to do. */
export interface LoadScenarioRequest {
  /** The simulator's base URL, already checked against the policy. */
  readonly baseUrl: URL
  readonly name: string
  readonly token: string | null
  readonly signal: AbortSignal
}

/** What one upload did. */
export type CatalogueUploadOutcome =
  /** Not run at all: the tenant has no such instance (nothing to record a run against). */
  | { readonly kind: 'skipped'; readonly reason: string }
  /** Refused, or failed; nothing of the menu changed. The run holds the line. */
  | { readonly kind: 'failed'; readonly code: string }
  | {
      readonly kind: 'loaded'
      readonly counters: Readonly<Record<string, number>>
      /** Set when the package changed the menu a lot (D191): adopted, and people were told. */
      readonly menuChangedALot: MenuChangedALotCounts | null
    }

/** A big change a package made (D191): items gone, items new, items on the menu before. */
export interface MenuChangedALotCounts {
  readonly hidden: number
  readonly added: number
  readonly active: number
}

/**
 * Thrown inside the job for a refusal: it carries the code the run says (#955), a count where the
 * code has one, and the loader's own message for the one code that keeps it as a text note.
 */
class UploadRefused extends Error {
  override name = 'UploadRefused'
  constructor(
    readonly code: string,
    readonly count?: number,
    readonly text?: string,
  ) {
    super(code)
  }
}

const refuse = (code: string, extra: { count?: number; text?: string } = {}): never => {
  throw new UploadRefused(code, extra.count, extra.text)
}

const MIB = 1024 * 1024

/** The scenario an upload for a venue is written under: `upload-<venue id, lower case, _ → ->`. */
export function uploadScenarioName(venueId: string): string {
  return `upload-${venueId.toLowerCase().replaceAll('_', '-')}`
}

/** The folder an upload waits in. The id is checked by the payload's schema (`im_` + base62). */
export function importFolder(importDir: string, importId: string): string {
  return join(importDir, importId)
}

/**
 * Reads the upload's `menu.json`, refusing anything but a regular file of at most 2 MiB with one
 * name, inside its own folder: no symbolic link, no junction, no hard link to a file elsewhere.
 */
export async function readUploadedMenu(folder: string): Promise<string> {
  const notRegular = UPLOAD_NOTE.notAFile
  const tooBig = () => refuse(UPLOAD_NOTE.tooBig, { count: MAX_MENU_JSON_BYTES / MIB })
  let folderStat: Awaited<ReturnType<typeof lstat>>
  try {
    folderStat = await lstat(folder)
  } catch {
    return refuse(UPLOAD_NOTE.gone)
  }
  if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) return refuse(notRegular)
  const path = join(folder, MENU_JSON_FILE)
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(path)
  } catch {
    return refuse(UPLOAD_NOTE.gone)
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return refuse(notRegular)
  if (stat.size > MAX_MENU_JSON_BYTES) return tooBig()
  const [realFolder, realFile] = await Promise.all([realpath(folder), realpath(path)])
  if (!realFile.startsWith(`${realFolder}${sep}`)) return refuse(notRegular)
  const handle = await open(path, 'r')
  try {
    // The file opened is the one checked: a swap between the check and the open is refused.
    const opened = await handle.stat()
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile()) {
      return refuse(notRegular)
    }
    if (opened.size > MAX_MENU_JSON_BYTES) return tooBig()
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

/** The loader's catalogue in core's neutral shape: a section's groups flattened, as its scenario. */
export function neutralCatalogue(catalogue: Catalogue): SimCatalogue {
  const sections: SimCatalogueSection[] = catalogue.sections.map((section) => ({
    id: section.id,
    title: { bg_BG: section.name },
    items: [...section.items, ...section.groups.flatMap((group) => group.items)].map((item) => ({
      article: item.article,
      articleName: item.name,
      name: { bg_BG: item.name },
      priceMinor: item.priceMinor,
      ...(item.optionGroups.length === 0 ? {} : { optionGroups: item.optionGroups }),
    })),
  }))
  return { sections }
}

/** Tells the simulator to load a scenario through its control route. */
export async function loadScenarioOverControl(request: LoadScenarioRequest): Promise<void> {
  const response = await fetch(new URL('/control/api/scenario', request.baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(request.token === null ? {} : { [TOKEN_HEADER]: request.token }),
    },
    body: JSON.stringify({ name: request.name }),
    redirect: 'error',
    signal: request.signal,
  })
  // The body is not read into the run: it may name what the scenario holds.
  await response.body?.cancel()
  if (!response.ok) throw new SimulatorRefused(response.status)
}

/** The simulator answered, but not with a yes. */
export class SimulatorRefused extends Error {
  override name = 'SimulatorRefused'
  constructor(readonly status: number) {
    super(`the simulator answered HTTP ${status}`)
  }
}

/** Writes a scenario file in one step (a temporary file, then a rename); returns what it replaced. */
async function writeScenario(dir: string, scenario: ScenarioFile): Promise<string | null> {
  const path = join(dir, `${scenario.name}.json`)
  let previous: string | null = null
  try {
    const handle = await open(path, 'r')
    try {
      previous = await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    previous = null
  }
  // Not ending in `.json`: the simulator's readers never take it for a scenario.
  const temporary = join(dir, `.${scenario.name}.${process.pid}.tmp`)
  await writeFile(temporary, `${JSON.stringify(scenario, null, 2)}\n`, { encoding: 'utf8' })
  await rename(temporary, path)
  return previous
}

/** Puts the scenario folder back as it was before `writeScenario`. */
async function restoreScenario(dir: string, name: string, previous: string | null): Promise<void> {
  const path = join(dir, `${name}.json`)
  if (previous === null) {
    await rm(path, { force: true })
    return
  }
  const temporary = join(dir, `.${name}.${process.pid}.tmp`)
  await writeFile(temporary, previous, { encoding: 'utf8' })
  await rename(temporary, path)
}

/**
 * The article an option group (`<article>:<group>`) or an option (`<article>:<group>:<option>`)
 * belongs to: what is left once the group's (and option's) id is taken off the end, so an article
 * id with a colon of its own still finds its article. Group and option ids have none (the loader's
 * id rule).
 */
function articleOf(link: Pick<StoredLink, 'externalType' | 'externalId'>): string {
  const parts = link.externalId.split(':')
  return parts.slice(0, link.externalType === 'option' ? -2 : -1).join(':')
}

const linkOf = (integrationId: string, externalType: string, externalId: string) => ({
  integration: integrationId,
  externalType,
  externalId,
})

/** Loads one upload. Never throws for what the upload, the simulator or a refusal causes. */
export async function runCatalogueUpload(
  env: CatalogueUploadEnvironment,
  payload: CatalogueUploadJob,
  deps: CatalogueUploadDeps,
): Promise<CatalogueUploadOutcome> {
  const folder = importFolder(deps.importDir, payload.importId)
  try {
    return await upload(env, payload, deps, folder)
  } finally {
    // The upload's folder goes, success or failure (D190: the package is not kept).
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      env.log.warn(
        { errorName: error instanceof Error ? error.name : 'unknown' },
        'the upload folder could not be removed',
      )
    })
  }
}

async function upload(
  env: CatalogueUploadEnvironment,
  payload: CatalogueUploadJob,
  deps: CatalogueUploadDeps,
  folder: string,
): Promise<CatalogueUploadOutcome> {
  const { pool, log } = env
  const { tenantId, integrationId, venueId, userId } = payload
  const authority = systemAuthority({ tenantId, reason: 'catalogue_upload' })

  const [integration] = await withTenant(pool, tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.id, integrationId)),
  )
  if (integration === undefined) {
    return { kind: 'skipped', reason: 'this tenant has no such instance' }
  }

  const start = env.now()
  const startIso = start.toISOString()
  const run = await startJobRun(pool, authority, {
    kind: CATALOGUE_UPLOAD_RUN_KIND,
    integrationId,
    venueId,
    startedAt: start,
  })
  // The run stores the code (and the loader's own message for `upload_file_invalid`), nothing else.
  const fail = async (refused: UploadRefused): Promise<CatalogueUploadOutcome> => {
    await finishJobRun(pool, authority, run.id, {
      status: 'failed',
      noteCodes: [
        { code: refused.code, ...(refused.count === undefined ? {} : { count: refused.count }) },
      ],
      ...(refused.text === undefined ? {} : { notes: [refused.text] }),
      venueId,
      finishedAt: env.now(),
    })
    log.info({ runId: run.id, venueId, code: refused.code }, 'a test catalogue was not loaded')
    return { kind: 'failed', code: refused.code }
  }

  try {
    // 1. Who, where, what.
    if (deps.sim.env === 'production') refuse(UPLOAD_NOTE.inProduction)
    if (integration.kind !== SIM_KIND || integration.removedAt !== null) {
      refuse(UPLOAD_NOTE.notSimulated)
    }
    const linked = await withTenant(pool, tenantId, async (tx) => {
      // A hand-made venue has no link; a venue of another instance has another one.
      const [row] = await tx
        .select({ archivedAt: venues.archivedAt })
        .from(tillVenueLinks)
        .innerJoin(venues, eq(venues.id, tillVenueLinks.venueId))
        .where(
          and(eq(tillVenueLinks.integrationId, integrationId), eq(tillVenueLinks.venueId, venueId)),
        )
      const operator = await holdsOperatorGrant(tx, userId)
      return { linked: row !== undefined && row.archivedAt === null, operator }
    })
    if (!linked.linked) refuse(UPLOAD_NOTE.wrongVenue)
    if (!linked.operator) refuse(UPLOAD_NOTE.notOperator)
    const menuJson = await readUploadedMenu(folder)

    // 2. The package, checked whole.
    const name = uploadScenarioName(venueId)
    let base: ScenarioFile
    try {
      base = readScenarioFile(MENU_PACKAGE_BASE)
    } catch {
      return refuse(UPLOAD_NOTE.baseUnreadable)
    }
    let loaded: ReturnType<typeof loadMenuPackage>
    try {
      assertUploadableName(name)
      loaded = loadMenuPackage({ menuJson, name, base })
    } catch (error) {
      // The loader's message says which part of the file is wrong: kept, for the operator only.
      if (error instanceof MenuPackageError) {
        return refuse(UPLOAD_NOTE.fileInvalid, { text: error.message })
      }
      if (error instanceof ScenarioFileError) return refuse(UPLOAD_NOTE.nameTaken)
      throw error
    }

    // 3. The simulator serves it.
    const scenarioDir = deps.scenarioDir === undefined ? uploadedScenarioDir() : deps.scenarioDir
    if (scenarioDir === null) return refuse(UPLOAD_NOTE.noFolder)
    let baseUrl: URL
    try {
      baseUrl = checkSimHost(`http://${integration.host}`, {
        env: deps.sim.env,
        allowHosts: deps.sim.allowHosts,
      })
    } catch (error) {
      if (error instanceof SimHostNotAllowedError) return refuse(UPLOAD_NOTE.hostRefused)
      throw error
    }
    const previous = await writeScenario(scenarioDir, loaded.scenario)
    try {
      await (deps.loadScenario ?? loadScenarioOverControl)({
        baseUrl,
        name,
        token: deps.controlToken,
        signal: AbortSignal.any([
          AbortSignal.timeout(CONTROL_TIMEOUT_MS),
          ...(env.signal === undefined ? [] : [env.signal]),
        ]),
      })
    } catch (error) {
      // Only a definite no puts the folder back: after a timeout or a lost answer the simulator
      // may have loaded the scenario already, and must not be left naming a file that is gone.
      if (error instanceof SimulatorRefused) await restoreScenario(scenarioDir, name, previous)
      log.warn(
        {
          runId: run.id,
          errorName: error instanceof Error ? error.name : 'unknown',
          ...(error instanceof SimulatorRefused ? { status: error.status } : {}),
        },
        'the simulator did not load the test catalogue',
      )
      if (error instanceof SimulatorRefused) {
        // The status is in the log entry above.
        return refuse(error.status === 401 ? UPLOAD_NOTE.tokenRefused : UPLOAD_NOTE.refused)
      }
      return refuse(UPLOAD_NOTE.unconfirmed)
    }
    await updateIntegration(pool, authority, integrationId, {
      config: { [SIM_SCENARIO_KEY]: name },
    })

    // 4. The menu, through apply().
    const counters = await writeMenu(env, {
      tenantId,
      integrationId,
      venueId,
      runId: run.id,
      start,
      startIso,
      catalogue: neutralCatalogue(loaded.catalogue),
    })

    // 5. Published as a person's publish: the operator asked for it, and is recorded as Restro's
    //    team (D211), whose grant was read above.
    const operator = `operator:${userId}` as const
    const actor = isActor(operator) ? operator : ('system' as const)
    const job = prepareJob(JOB_NAMES.publishMenu, {
      tenantId,
      menuId: counters.menuId,
      venueId,
      reason: 'manual',
      actor,
    })
    await env.queue.send(JOB_NAMES.publishMenu, job.data, {
      singletonKey: job.singletonKey,
      startAfter: job.startAfter,
      ...(job.group === undefined ? {} : { group: job.group }),
    })

    // 6. A package that changed the menu a lot was adopted (D191): people are told, once.
    const changed = counters.changedALot
    const alertCodes =
      changed === null
        ? []
        : await tellMenuChangedALot(
            env,
            { tenantId, venueId, integrationId, runId: run.id },
            changed,
          )

    // 7. The run. A big change is in its details, so the run history words it in the reader's
    // language; the refused writes are in its counter. Neither needs a note.
    await finishJobRun(pool, authority, run.id, {
      status: 'completed',
      counters: counters.counters,
      noteCodes: alertCodes,
      venueId,
      deletionCheckSkipped: false,
      ...(changed === null ? {} : { menuChangedALot: changed }),
      finishedAt: env.now(),
    })
    log.info({ runId: run.id, venueId, ...counters.counters }, 'a test catalogue was loaded')
    return { kind: 'loaded', counters: counters.counters, menuChangedALot: changed }
  } catch (error) {
    // Every refusal finishes the run here, once: a failure to record it is not retried.
    if (error instanceof UploadRefused) return await fail(error)
    // Anything else: a fixed code, since an error's own text may quote what it read (D190).
    log.error(
      { runId: run.id, errorName: error instanceof Error ? error.name : 'unknown' },
      'the test catalogue could not be loaded',
    )
    return await fail(new UploadRefused(SYNC_NOTE.runFailed))
  }
}

interface MenuTarget {
  readonly tenantId: string
  readonly integrationId: string
  readonly venueId: string
  readonly runId: string
  readonly start: Date
  readonly startIso: string
  readonly catalogue: SimCatalogue
}

/** Writes the catalogue as one full read: records, the change set, then the seen marks and absence. */
async function writeMenu(
  env: CatalogueUploadEnvironment,
  target: MenuTarget,
): Promise<{
  menuId: string
  counters: Record<string, number>
  changedALot: MenuChangedALotCounts | null
  refused: number
}> {
  const { pool } = env
  const { tenantId, integrationId, venueId, runId, catalogue } = target
  const authority = systemAuthority({ tenantId, reason: 'catalogue_upload' })
  const menu = await provisionMenu(pool, authority, venueId)

  const sourceRecords = simCatalogueSourceRecords(catalogue)
  const stored = await appendSourceRecords(
    pool,
    authority,
    integrationId,
    sourceRecords.map((record) => ({
      externalType: record.externalType,
      externalId: record.externalId,
      scope: 'master',
      raw: record.raw,
      payload: record.payload,
    })),
  )
  const records = new Map<string, string>()
  sourceRecords.forEach((record, index) => {
    const row = stored[index]
    if (row !== undefined) records.set(simRecordKey(record.externalType, record.externalId), row.id)
  })

  const totals: AppliedTotals = emptyTotals()
  const before = await readLinks(env, tenantId, integrationId)
  await applyMapped(
    env,
    tenantId,
    authority,
    simCataloguePullChangeSet({
      catalogue,
      integrationId,
      venueId,
      menuId: menu.id,
      records,
      observedAt: target.startIso,
      jobId: runId,
      // A second upload never puts back an item a person moved in the composer.
      onlyIfUnplaced: true,
    }),
    totals,
  )

  // What the package holds, by link key.
  const sectionsSeen = new Set<string>()
  const itemsSeen = new Set<string>()
  const childrenSeen = new Set<string>()
  for (const record of sourceRecords) {
    const key = `${record.externalType}:${record.externalId}`
    if (record.externalType === 'category') sectionsSeen.add(key)
    else if (record.externalType === 'article') itemsSeen.add(key)
    else childrenSeen.add(key)
  }

  // Seen marks: every link of the package is active and seen now (one listed again comes back).
  const after = await readLinks(env, tenantId, integrationId)
  const seenOps: ChangeSetOp[] = []
  let reactivated = 0
  for (const key of [...sectionsSeen, ...itemsSeen, ...childrenSeen]) {
    const link = after.get(key)
    if (link === undefined) continue
    seenOps.push({
      op: 'setLinkState',
      link: linkOf(integrationId, link.externalType, link.externalId),
      state: 'active',
      seenAt: target.startIso,
    })
    if (before.get(key)?.state !== undefined && before.get(key)?.state !== 'active') {
      reactivated += 1
    }
  }

  // Rule 6: the package is one complete read of the simulator's one catalogue.
  const scoped = (key: string, link: StoredLink): ScopedLink => ({
    key,
    state: link.state,
    stateChangedAt: link.stateChangedAt,
    lastSeenAt: link.lastSeenAt,
  })
  const items: CatalogueItemLink[] = []
  const children: ChildLink[] = []
  const sections: ScopedLink[] = []
  for (const [key, link] of after) {
    if (link.externalType === 'article') {
      items.push({ ...scoped(key, link), catalogueId: SIM_CATALOGUE_ID })
    } else if (link.externalType === 'option_group' || link.externalType === 'option') {
      children.push({ ...scoped(key, link), parentKey: `article:${articleOf(link)}` })
    } else if (link.externalType === 'category') {
      sections.push(scoped(key, link))
    }
  }
  const conclusion = concludeVenuePull({
    pagesOk: [true],
    now: env.now(),
    start: target.start,
    catalogue: {
      catalogueId: SIM_CATALOGUE_ID,
      items,
      seen: itemsSeen,
      deletedSeen: new Set(),
    },
    venue: { sections, sectionsSeen, shown: new Set(), inRoot: itemsSeen },
    children,
    childrenSeen,
  })
  const moves: ChangeSetOp[] = []
  let missing = 0
  let deleted = 0
  let itemsRetired = 0
  for (const move of conclusion.moves) {
    const link = after.get(move.key)
    if (link === undefined || (move.to !== 'missing' && move.to !== 'deleted')) continue
    moves.push({
      op: 'setLinkState',
      link: linkOf(integrationId, link.externalType, link.externalId),
      state: move.to,
    })
    if (move.to === 'missing') missing += 1
    else deleted += 1
    if (link.externalType === 'article' && move.to === 'missing') itemsRetired += 1
  }
  await applyOps(
    env,
    tenantId,
    authority,
    {
      source: tillSource(integrationId),
      jobId: runId,
      actor: `integration:${integrationId}`,
      observedAt: target.startIso,
    },
    [...seenOps, ...moves],
    totals,
  )

  // D191: a package is adopted however much it changes; a big change is reported, never held. (A
  // package lists its items inside its sections, so the one hold left, no section while the root
  // still lists items, cannot happen here.)
  // `active` is how many items were on the menu before the package (the scope's own count takes in
  // the items the package added).
  const changedALot =
    conclusion.changedALot.length === 0
      ? null
      : {
          hidden: itemsRetired,
          added: [...itemsSeen].filter((key) => before.get(key) === undefined).length,
          active: [...before.values()].filter(
            (link) => link.externalType === 'article' && link.state === 'active',
          ).length,
        }
  const counters: Record<string, number> = {
    sections: catalogue.sections.length,
    items: itemsSeen.size,
    retired: itemsRetired,
    missing,
    deleted,
    reactivated,
    raced: conclusion.raced,
    nodes_created: totals.createdNodes,
    ops_applied: totals.applied,
    ops_unchanged: totals.unchanged,
    ops_skipped: totals.skipped,
    refused_writes: totals.rejected.length,
  }
  return { menuId: menu.id, counters, changedALot, refused: totals.rejected.length }
}

/**
 * Tells the venue's alert recipients and Restro's team that the package changed the menu a lot
 * (D191), through the service write path; counts and the instance only. The menu stands whatever
 * happens here, and the line says what did.
 */
async function tellMenuChangedALot(
  env: CatalogueUploadEnvironment,
  scope: {
    readonly tenantId: string
    readonly venueId: string
    readonly integrationId: string
    readonly runId: string
  },
  change: MenuChangedALotCounts,
): Promise<RunNoteCode[]> {
  try {
    const { result } = await applyService(
      env.pool,
      {
        type: 'menu.changed_a_lot',
        hidden: change.hidden,
        added: change.added,
        integrationId: scope.integrationId,
        raisedBy: 'read',
        menuId: null,
      },
      {
        tenantId: scope.tenantId,
        venueId: scope.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: scope.runId,
        now: env.now(),
      },
    )
    if (result.status !== 'accepted') {
      env.log.warn({ runId: scope.runId, code: result.code }, 'the menu-change alert was refused')
      return [{ code: SYNC_NOTE.alertFailed }]
    }
    return Number(result.details.raised ?? 0) > 0 ? [{ code: SYNC_NOTE.alertRaised }] : []
  } catch (error) {
    env.log.warn(
      { runId: scope.runId, errorName: error instanceof Error ? error.name : 'unknown' },
      'the menu-change alert failed',
    )
    return [{ code: SYNC_NOTE.alertFailed }]
  }
}

export const catalogueUploadQueue = defineQueue({
  name: JOB_NAMES.catalogueUpload,
  options: {
    policy: 'exclusive',
    queue: {
      // An upload is not retried: its folder is gone after the first run, whatever happened.
      retryLimit: 0,
      expireInSeconds: 10 * 60,
      retentionSeconds: 30 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2 },
  },
})

/** The upload job; registered only where the worker has an import folder. */
export function createCatalogueUploadJob(deps: CatalogueUploadDeps): JobDefinition {
  return defineJob<CatalogueUploadJob>({
    ...catalogueUploadQueue,
    async handler(jobs: Job<CatalogueUploadJob>[], context: WorkerContext) {
      for (const job of jobs) {
        const parsed = CatalogueUploadJobSchema.safeParse(job.data)
        if (!parsed.success) {
          throw new Error(`the ${JOB_NAMES.catalogueUpload} job has an invalid payload`)
        }
        const outcome = await runCatalogueUpload(
          {
            pool: context.pool,
            log: context.log,
            now: context.now,
            queue: context.queue,
            signal: job.signal,
          },
          parsed.data,
          deps,
        )
        context.log.info(
          { outcome: outcome.kind, venueId: parsed.data.venueId },
          'catalogue upload',
        )
      }
    },
  })
}
