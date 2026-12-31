// The Table manager's server side (briefs S3-07 and S5; D194): what the tab shows, and the actions
// behind its buttons. The writes are core/apply's (`tables.ts`, `menu-routes.ts`); this file decides
// who may ask (owners and admins, like the Integration tab), checks that what is named belongs to
// the venue, shapes the answers, and queues the worker's `publish-table-tokens` job whenever a
// public file must go or change. The web app never writes the publish store: the job is the one
// writer of the `t/<hash>.json` files.
//
// An Area or a Table change can change what the venue's booking page offers (#580 review): an
// Area's name and order, which Areas and spots are shown (D95: hiding an Area hides its tables
// from guests), and which Area a spot reaches through its Table. Renaming, moving, hiding or
// removing an Area, and moving, hiding or removing a Table, queue the worker's `publish-booking`
// job in the change's own transaction (`enqueueIn`, the outbox pattern of #592), as the plan's
// and the spots' edits do; the worker writes the file only when its bytes differ.
//
// A code is stored as its hash and a copy sealed for the worker (#70, D122 §9): the tab draws the
// codes the worker reveals to the signed-in owner or admin (`revealCodes`: once per page load and
// once per new code, never in the tab's own render, so an action's refresh waits on no worker),
// and a new code for a table that has one is a re-issue through the service write path
// (`table_code.reissue`, a `record` Log entry). Nothing here fetches an address: the codes lead to
// this installation's address (address.ts, D94).
import { createHash } from 'node:crypto'

import {
  type AreaId,
  type BarId,
  type Can,
  JOB_NAMES,
  type JobPayload,
  newId,
  type PayFirstSettings,
  type ProducedJobName,
  payFirstAppliesAt,
  proves,
  type TenantId,
  type VenueId,
} from '@restro/core'
import {
  type Authority,
  type ChangeTrace,
  createArea,
  createTable,
  deleteArea,
  deleteTable,
  findVenueTable,
  issueAllTableTokens,
  issueTableToken,
  listMenuRoutes,
  listMenus,
  listVenueAreas,
  listVenueTables,
  type MenuRouteError,
  type MenuRouteTarget,
  type MenuSummary,
  moveArea,
  moveTable,
  renameArea,
  resolveRoutes,
  retireTableToken,
  setAreaHidden,
  setMenuRoute,
  setTableHidden,
  setTableName,
  setTableNumber,
  type TablesOwedJobs,
  type TableWriteRefusal,
  tableLabel,
  type VenueTable,
} from '@restro/core/apply'
import {
  applyService,
  hasPaymentAccount,
  type PaymentLook,
  type PaymentTableBoard,
  type QueueExecutor,
  type RefusalCode,
  readPayFirstTablesBoard,
  readPayingOffer,
  readPaymentTableBoard,
  readTablesPaying,
} from '@restro/core/service'
import { type DbPool, integrations, type Venue, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'

import { tillVenueLinks } from '../../connectors/till-venues'
import { logError } from '../log'
import { looksView, payingFlagOf } from '../paying-flag'
import { type RevealActor, type RevealCodes, revealNothing } from '../reveal'
import { actorOfSignIn } from '../staff/acting'
import { tillLabelOfKind } from '../till-label'
import { codeAddress, codeBaseUrl } from './address'
import { type ManagerFacts, readManagerFacts } from './manager-read'
import { qrSvg } from './qr-image'
import type {
  HallView,
  MenuChoice,
  MenuLevel,
  MenuShown,
  PayFirstShown,
  RevealCodesResult,
  RevealedCode,
  TableRowView,
  TablesActionResult,
  TablesErrorCode,
  TablesView,
} from './view'

/** Who is asking about which venue. */
export interface TablesScope {
  readonly pool: DbPool
  /** The person's organisation: never taken from the request. */
  readonly tenantId: string
  /** The person may open Tables at this venue: every read here needs it. */
  readonly see: Can<'tables.see'>
  /** Who writes, at this venue: core asks what each change needs, in the change's transaction. */
  readonly authority: Authority<'edit'>
  readonly venue: Pick<Venue, 'id' | 'name'> & Partial<Pick<Venue, 'settings'>>
  /** An owner or admin of the organisation. */
  readonly canManage: boolean
  /** The signed-in person and their session, for a re-issue's Log entry; null when not known. */
  readonly actor?: RevealActor | null
  /** When they last entered their password: a re-issue needs it to be recent. */
  readonly signedInAt?: Date | undefined
  /**
   * The signed-in person, for payment tables: whether they hold `settings.payment_tables` (and are
   * not on a shared device, the page decides) and their email for the password again.
   */
  readonly person?: {
    readonly canMarkPaymentTables: boolean
    /** Holds `settings.connect_payments` on their own sign-in: offered Reconnect (#1290). */
    readonly canConnectPayments?: boolean
    readonly email: string
  }
  /**
   * Records in the Log what a change stores no actor for, for Restro's team only (`personRecord`).
   * Undefined for everybody else, and always said.
   */
  readonly trace: ChangeTrace | undefined
}

/** Who is reading: a read changes nothing, so it carries no `authority` and no `trace`. */
export type TablesReadScope = Omit<TablesScope, 'authority' | 'trace'>

/**
 * What the actions need besides the database: the queue (`enqueueJob`; a fake in tests) and the
 * worker's public seal key (`SEAL_PUBLIC_KEY`), which every new code is sealed with.
 */
export interface TablesServices {
  readonly enqueue: <N extends ProducedJobName>(
    name: N,
    data: JobPayload<N>,
  ) => Promise<string | null>
  readonly sealPublicKey: string | undefined
  /**
   * `enqueue` inside the change's own transaction (`enqueueJobIn`): the booking file's job is saved
   * with an Area or a Table change, or not at all. Without it (a test that does not ask) nothing is
   * owed.
   */
  readonly enqueueIn?: <N extends ProducedJobName>(
    queue: QueueExecutor,
    name: N,
    data: JobPayload<N>,
  ) => Promise<string | null>
}

/** The proof is for the venue the scope names; anything else is a mistake of ours, never an answer. */
function requireHere(scope: Pick<TablesScope, 'see' | 'tenantId' | 'venue'>): void {
  const here = { tenantId: scope.tenantId, venueId: scope.venue.id }
  if (!proves(scope.see, 'tables.see', here)) throw new Error('the proof is for another venue')
}

/** The venue's booking file, owed with an Area or a Table change (#580 review). */
function bookingFileOwed(
  scope: TablesScope,
  services: TablesServices | undefined,
): TablesOwedJobs | undefined {
  const enqueueIn = services?.enqueueIn
  if (enqueueIn === undefined) return undefined
  return async (queue, venueId) => {
    await enqueueIn(queue, JOB_NAMES.publishBooking, {
      tenantId: scope.tenantId as TenantId,
      venueId,
    })
  }
}

// --- reading ------------------------------------------------------------------------------------

/** The till's name when a till serves the venue (its areas and tables are the till's, D95), else null. */
export async function tillLabelOfVenue(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<string | null> {
  const [link] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ kind: integrations.kind })
      .from(tillVenueLinks)
      .leftJoin(integrations, eq(integrations.id, tillVenueLinks.integrationId))
      .where(eq(tillVenueLinks.venueId, venueId))
      .limit(1),
  )
  if (link === undefined) return null
  return tillLabelOfLink(link.kind)
}

/**
 * What the tab asks of its till, in the one read: its name, and whether the venue has a payment
 * account at all (#1290). One that takes no card payments reads nothing more about them.
 */
async function tillAndAccountOf(
  scope: Pick<TablesReadScope, 'pool' | 'tenantId'> & { readonly venue: Pick<Venue, 'id'> },
): Promise<{ readonly till: string | null; readonly account: boolean }> {
  const [row] = await withTenant(scope.pool, scope.tenantId, (tx) =>
    tx
      .select({
        linked: tillVenueLinks.venueId,
        kind: integrations.kind,
        account: hasPaymentAccount(scope.venue.id),
      })
      .from(venues)
      .leftJoin(tillVenueLinks, eq(tillVenueLinks.venueId, venues.id))
      .leftJoin(integrations, eq(integrations.id, tillVenueLinks.integrationId))
      .where(eq(venues.id, scope.venue.id))
      .limit(1),
  )
  return {
    till: row === undefined || row.linked === null ? null : tillLabelOfLink(row.kind),
    account: row?.account === true,
  }
}

/** The name of a linked till; '' for a link whose connection is gone. */
const tillLabelOfLink = (kind: string | null) => (kind === null ? '' : tillLabelOfKind(kind))

/**
 * The names the admin lists the venue's menus by: the header name, else the venue's name (D92).
 * Menus that would read alike are numbered in the venue's order, so a picker can tell them apart.
 */
function menuChoices(summaries: readonly MenuSummary[], venueName: string): MenuChoice[] {
  const names = summaries.map((menu) => menu.name ?? venueName)
  return summaries.map((menu, index) => {
    const name = names[index] ?? venueName
    const same = names.filter((other) => other === name).length
    const nth = names.slice(0, index + 1).filter((other) => other === name).length
    return { id: menu.id, name: same > 1 ? `${name} (${nth})` : name, live: menu.live }
  })
}

function shown<Level extends MenuLevel>(
  menus: ReadonlyMap<string, string>,
  menuId: string | null | undefined,
  level: Level,
): MenuShown<Level> | null {
  if (menuId === null || menuId === undefined) return null
  const name = menus.get(menuId)
  return name === undefined ? null : { id: menuId, name, level }
}

/**
 * The card's name for a code (`TableRowView.codeKey`): taken from the stored hash, so it changes
 * with the code, but it is neither the code nor its hash (the hash names the code's public file).
 */
function codeKeyOf(codeHash: string): string {
  return createHash('sha256').update(`code-key:${codeHash}`).digest('base64url').slice(0, 22)
}

async function toRow(
  table: VenueTable,
  code: string | null,
  active: boolean,
  baseUrl: string | null,
  render: (text: string) => Promise<string>,
  menu: MenuShown | null,
  routeMenuId: string | null,
  canReveal: boolean,
  bar: TableRowView['bar'],
  payFirst: PayFirstShown | null,
  looks: readonly PaymentLook[],
): Promise<TableRowView> {
  // A hidden table keeps its code for when it is shown again, but its code leads nowhere now.
  const text = code === null || !active ? null : codeAddress(baseUrl, code)
  return {
    id: table.id,
    number: table.number,
    label: table.name,
    shownAs: tableLabel(table),
    isPublic: !table.hidden,
    hasCode: table.codeHash !== null,
    codeKey:
      canReveal && active && baseUrl !== null && table.codeHash !== null
        ? codeKeyOf(table.codeHash)
        : null,
    address: text,
    qrSvg: text === null ? null : await render(text),
    menu,
    routeMenuId,
    isPaymentTable: table.isPaymentTable,
    tag: table.tag,
    isNew: table.isNew,
    bar,
    payFirst,
    ...(looks.length === 0 ? {} : { looks: looksView(looks) }),
  }
}

/** The payment-table part of the tab, only where a connector can take payments (never by hand). */
function payingOf(
  board: PaymentTableBoard | null,
  person: TablesScope['person'],
): TablesView['paying'] {
  if (board === null) return null
  return {
    canMark: person?.canMarkPaymentTables === true,
    email: person?.email ?? '',
    missing: board.queuesMissing.map((queue) => ({ name: queue.barName })),
  }
}

/** Pay first at a table that can take it: its own choice, what holds there, and what it would inherit. */
function payFirstOfTable(
  settings: PayFirstSettings,
  table: VenueTable,
  barId: string | undefined,
): PayFirstShown {
  const place = {
    tableId: table.id,
    barId: (barId as BarId | undefined) ?? null,
    areaId: table.areaId as AreaId,
  }
  const reading = payFirstAppliesAt(settings, place)
  const { [table.id]: own, ...otherTables } = settings.tables
  const inherited = payFirstAppliesAt({ ...settings, tables: otherTables }, place)
  return {
    own: own ?? null,
    applies: reading.applies,
    level: reading.level,
    inherited: {
      applies: inherited.applies,
      level: inherited.level === 'table' ? 'venue' : inherited.level,
    },
  }
}

/** Pay first for an area: its own choice over the venue's. */
function payFirstOfArea(settings: PayFirstSettings, areaId: string): PayFirstShown {
  const own = settings.groups[areaId as AreaId] ?? null
  return {
    own,
    applies: own ?? settings.applies,
    level: own === null ? 'venue' : 'area',
    inherited: { applies: settings.applies, level: 'venue' },
  }
}

/**
 * Reads the tab: the venue's tables by area, in the areas' and the tables' order, with their
 * codes drawn and the menu each area and table shows, and the venue's menus. `defaultBaseUrl` is
 * the installation's address from the environment (D94); `render` makes the SVG of a code (tests
 * pass a plain function); `reveal` opens the codes of the shown tables that have one, in one
 * batch (the worker's reveal endpoint, asked only for an owner or admin; a code it does not give
 * is drawn as none). The print sheet passes one; the tab does not: its codes come from
 * `revealCodes` once the page is up, so its refresh after each action waits on no worker.
 */
export async function loadTablesView(
  scope: TablesReadScope,
  defaultBaseUrl: string | null,
  render: (text: string) => Promise<string> = qrSvg,
  reveal: RevealCodes = revealNothing,
): Promise<TablesView> {
  requireHere(scope)
  const [areas, allTables, summaries, routes, resolved, { till, account }, offer, payFirstBoard] =
    await Promise.all([
      listVenueAreas(scope.pool, scope.see),
      listVenueTables(scope.pool, scope.see),
      listMenus(scope.pool, scope.tenantId, scope.venue.id),
      listMenuRoutes(scope.pool, scope.see),
      resolveRoutes(scope.pool, scope.see),
      tillAndAccountOf(scope),
      readPayingOffer(scope.pool, scope.tenantId, scope.venue.id),
      scope.venue.settings === undefined
        ? null
        : readPayFirstTablesBoard(scope.pool, scope.see, scope.venue.settings),
    ])
  // A POS venue's list is grouped by bar and never lists a table gone from the POS (D195): both
  // are read whatever paying offers. A venue made by hand has neither.
  const facts: ManagerFacts | null =
    till === null ? null : await readManagerFacts(scope.pool, scope.see)
  const tables = allTables.filter((table) => facts?.gone.has(table.id) !== true)
  // Payment tables are read only where a connector can take payments, never at a venue by hand.
  const board = offer.offered
    ? await readPaymentTableBoard(scope.pool, scope.tenantId, scope.venue.id)
    : null
  // Whether card payments work, and the tables whose payment needs a look: read once when the tab
  // opens, for the whole venue, and only where it has a payment account (#1290).
  const cards = account ? await readTablesPaying(scope.pool, scope.see) : null
  const baseUrl = codeBaseUrl(defaultBaseUrl)
  const choices = menuChoices(summaries, scope.venue.name)
  const names = new Map(choices.map((menu) => [menu.id, menu.name] as const))

  // The entries of the dictionary that name a menu in use (a binned menu's entry counts as none).
  const routeOfArea = new Map<string, string>()
  const routeOfTable = new Map<string, string>()
  for (const route of routes) {
    if (route.menuId === null || !names.has(route.menuId)) continue
    if ('areaId' in route.target) routeOfArea.set(route.target.areaId, route.menuId)
    else routeOfTable.set(route.target.tableId, route.menuId)
  }

  const areaHidden = new Map(areas.map((area) => [area.id as string, area.hidden] as const))
  const isActive = (table: VenueTable) => !table.hidden && areaHidden.get(table.areaId) === false
  // Only the codes that lead somewhere are drawn, so only those are revealed.
  const revealable = tables.filter((table) => table.codeHash !== null && isActive(table))
  const codes =
    scope.canManage && baseUrl !== null && revealable.length > 0
      ? await reveal(revealable.map((table) => table.id))
      : new Map<string, string>()
  const rows = await Promise.all(
    tables.map((table) => {
      const bar = facts?.barOfTable.get(table.id) ?? board?.barOfTable.get(table.id) ?? null
      const payFirst =
        payFirstBoard?.possible === true &&
        !table.isPaymentTable &&
        payFirstBoard.capable.has(table.id)
          ? payFirstOfTable(payFirstBoard.settings, table, payFirstBoard.barOfTable.get(table.id))
          : null
      const active = isActive(table)
      const resolvedId = resolved.tables.get(table.id) ?? null
      const own = routeOfTable.get(table.id) ?? null
      const level: MenuLevel =
        own !== null && own === resolvedId
          ? 'table'
          : routeOfArea.get(table.areaId) === resolvedId
            ? 'area'
            : 'venue'
      return toRow(
        table,
        codes.get(table.id) ?? null,
        active,
        baseUrl,
        render,
        shown(names, resolvedId, level),
        own,
        scope.canManage,
        bar,
        payFirst,
        cards?.looks.get(table.id) ?? [],
      )
    }),
  )
  const rowsByArea = new Map<string, TableRowView[]>()
  tables.forEach((table, index) => {
    const row = rows[index]
    if (row === undefined) return
    const list = rowsByArea.get(table.areaId) ?? []
    list.push(row)
    rowsByArea.set(table.areaId, list)
  })
  const halls: HallView[] = areas.map((area) => {
    const resolvedId = resolved.areas.get(area.id) ?? null
    const own = routeOfArea.get(area.id) ?? null
    return {
      id: area.id,
      name: area.name,
      isPublic: !area.hidden,
      menu: shown(names, resolvedId, own !== null && own === resolvedId ? 'area' : 'venue'),
      routeMenuId: own,
      payFirst:
        payFirstBoard !== null &&
        (rowsByArea.get(area.id) ?? []).some((row) => row.payFirst !== null)
          ? payFirstOfArea(payFirstBoard.settings, area.id)
          : null,
      tables: rowsByArea.get(area.id) ?? [],
    }
  })
  const withCode = tables.flatMap((table, index) => {
    const row = rows[index]
    return row !== undefined && isActive(table) && table.codeHash !== null ? [row] : []
  })
  const firstShown = withCode.find((row) => codes.has(row.id))
  const firstCode = firstShown === undefined ? undefined : codes.get(firstShown.id)
  return {
    venueId: scope.venue.id,
    venueName: scope.venue.name,
    canManage: scope.canManage,
    fromTill: till !== null,
    sourceLabel: till ?? '',
    baseUrl,
    menus: choices,
    paying: payingOf(board, scope.person),
    tags:
      facts === null
        ? null
        : {
            canTag: scope.person?.canMarkPaymentTables === true,
            email: scope.person?.email ?? '',
            goneIds: allTables.filter((table) => facts.gone.has(table.id)).map((table) => table.id),
          },
    payFirst: payFirstBoard?.possible
      ? { canSet: scope.person?.canMarkPaymentTables === true, email: scope.person?.email ?? '' }
      : null,
    halls,
    total: rows.length,
    guestTotal: rows.filter((row) => row.tag === 'guest').length,
    coded: withCode.length,
    sample:
      firstShown === undefined || firstCode === undefined
        ? null
        : { token: firstCode, shownAs: firstShown.shownAs },
    ...(cards === null || cards.cardsStopped === null
      ? {}
      : {
          flag: payingFlagOf(cards.cardsStopped, {
            source: till === '' ? null : till,
            held: scope.person?.canConnectPayments === true ? ['settings.connect_payments'] : [],
            device: false,
          }),
        }),
  }
}

/**
 * Opens the codes of the tab's tables (#70): the ones asked for that have a code leading
 * somewhere, in one call to the worker, each with its address and picture. Only an owner or admin
 * may; a code the worker does not give is left out. Writes nothing itself (the worker writes the
 * reveal's Log entry) and refreshes nothing.
 */
export async function revealCodes(
  scope: TablesReadScope,
  defaultBaseUrl: string | null,
  tableIds: readonly string[],
  reveal: RevealCodes,
  render: (text: string) => Promise<string> = qrSvg,
): Promise<RevealCodesResult> {
  if (!scope.canManage) return { ok: false, error: 'forbidden' }
  requireHere(scope)
  const baseUrl = codeBaseUrl(defaultBaseUrl)
  if (baseUrl === null) return { ok: true, codes: [] }
  const [areas, tables] = await Promise.all([
    listVenueAreas(scope.pool, scope.see),
    listVenueTables(scope.pool, scope.see),
  ])
  const asked = new Set(tableIds)
  const areaHidden = new Map(areas.map((area) => [area.id as string, area.hidden] as const))
  const revealable = tables.filter(
    (table) =>
      asked.has(table.id) &&
      table.codeHash !== null &&
      !table.hidden &&
      areaHidden.get(table.areaId) === false,
  )
  if (revealable.length === 0) return { ok: true, codes: [] }
  const codes = await reveal(revealable.map((table) => table.id))
  const revealed = await Promise.all(
    revealable.map(async (table): Promise<RevealedCode | null> => {
      const token = codes.get(table.id)
      if (token === undefined || table.codeHash === null) return null
      const address = codeAddress(baseUrl, token)
      if (address === null) return null
      return {
        id: table.id,
        codeKey: codeKeyOf(table.codeHash),
        token,
        address,
        qrSvg: await render(address),
      }
    }),
  )
  return { ok: true, codes: revealed.filter((code) => code !== null) }
}

// --- the actions ---------------------------------------------------------------------------------

const FORBIDDEN: TablesActionResult = { ok: false, error: 'forbidden' }
const NOT_FOUND: TablesActionResult = { ok: false, error: 'not_found' }
const FAILED: TablesActionResult = { ok: false, error: 'failed' }
const DONE: TablesActionResult = { ok: true, queued: true }

const REFUSALS: Record<TableWriteRefusal['error'], TablesErrorCode> = {
  invalid_input: 'invalid',
  unknown_venue: 'not_found',
  // A deleted venue (D76) is gone to this screen; its page is a 404 already.
  venue_archived: 'not_found',
  unknown_table: 'not_found',
  unknown_area: 'not_found',
  no_label: 'no_label',
  hidden: 'hidden',
  from_till: 'from_till',
  // Another person's change crossed this one (the screen was stale): nothing was written.
  has_code: 'failed',
  no_code: 'failed',
  payment_table: 'payment_table',
  // Only the tag command writes it; this screen never sends one (#961 shows the tags).
  hand_made_venue: 'failed',
}

/** The service write path's refusals of a re-issue, as the screen says them. */
function serviceRefusal(code: RefusalCode | (string & {})): TablesErrorCode {
  switch (code) {
    case 'permission_denied':
    case 'own_sign_in_required':
    case 'actor_unknown':
      return 'forbidden'
    case 'sign_in_again':
      return 'sign_in_again'
    case 'venue_missing':
    case 'venue_archived':
    case 'table_missing':
      return 'not_found'
    case 'hidden':
      return 'hidden'
    case 'payment_table':
      return 'payment_table'
    default:
      return 'failed'
  }
}

const ROUTE_REFUSALS: Record<MenuRouteError, TablesErrorCode> = {
  invalid_input: 'invalid',
  unknown_venue: 'not_found',
  venue_archived: 'not_found',
  unknown_target: 'not_found',
  unknown_menu: 'unknown_menu',
  // A binned menu is not one the venue offers.
  menu_deleted: 'unknown_menu',
}

function refused(refusal: TableWriteRefusal): TablesActionResult {
  return { ok: false, error: REFUSALS[refusal.error] }
}

/**
 * Queues the worker's job that writes the venue's `t/<hash>.json` files and removes the retired
 * ones. A failure is logged and reported as `queued: false` (the change is saved; the public file
 * is late): the next change to any code of the venue writes every file again.
 */
export async function queueTokenFiles(
  scope: Pick<TablesScope, 'tenantId'>,
  services: TablesServices,
  venueId: string,
  retired: readonly string[],
): Promise<boolean> {
  try {
    await services.enqueue(JOB_NAMES.publishTableTokens, {
      tenantId: scope.tenantId as TenantId,
      venueId: venueId as VenueId,
      retired: [...retired],
    })
    return true
  } catch (error) {
    logError('table_token_job_not_queued', error)
    return false
  }
}

/**
 * Answers a change that may touch the public files: the job is queued when a file must go
 * (`retired`) or a file must come or change (`publish`); a change that touches no file queues
 * nothing.
 */
async function answer(
  scope: TablesScope,
  services: TablesServices,
  venueId: string,
  retired: readonly string[],
  publish: boolean,
): Promise<TablesActionResult> {
  if (retired.length === 0 && !publish) return DONE
  return { ok: true, queued: await queueTokenFiles(scope, services, venueId, retired) }
}

/** The table, if it is a live table of this very venue. */
async function tableOfVenue(scope: TablesScope, tableId: string) {
  requireHere(scope)
  return findVenueTable(scope.pool, scope.see, tableId)
}

/** Where `moved` goes among `siblings` (already without it) for the 0-based `position`: after which one. */
function afterFor(siblings: readonly { readonly id: string }[], position: number): string | null {
  const at = Math.max(0, Math.min(position, siblings.length))
  return at === 0 ? null : (siblings[at - 1]?.id ?? null)
}

/** The worker's public seal key, or null (logged: the operator has to set SEAL_PUBLIC_KEY). */
function sealKeyOf(services: TablesServices): string | null {
  if (services.sealPublicKey !== undefined) return services.sealPublicKey
  logError('table_code_seal_key_missing', new Error('SEAL_PUBLIC_KEY is not set'))
  return null
}

/**
 * Gives a table a code, or a new one (the old sticker stops working at once). A first code is
 * core/apply's; a new one is a re-issue through the service write path, which also counts the
 * table's code generation and writes a `record` Log entry, so it needs the person's own sign-in.
 */
export async function issueCode(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const table = await tableOfVenue(scope, tableId)
  if (table === null) return NOT_FOUND
  const sealPublicKey = sealKeyOf(services)
  if (sealPublicKey === null) return FAILED
  if (table.codeHash === null) {
    const result = await issueTableToken(
      scope.pool,
      scope.authority,
      tableId,
      sealPublicKey,
      scope.trace,
    )
    if (!result.ok) return refused(result)
    return {
      ok: true,
      queued: await queueTokenFiles(scope, services, result.venueId, result.retired),
    }
  }
  if (scope.actor === undefined || scope.actor === null) return FORBIDDEN
  const { result } = await applyService(
    scope.pool,
    { type: 'table_code.reissue', tableId },
    {
      tenantId: scope.tenantId,
      venueId: scope.venue.id,
      origin: 'staff',
      actor: actorOfSignIn(scope.actor, scope.actor.operator),
      jobId: newId('jb'),
      signedInAt: scope.signedInAt,
    },
    { sealPublicKey },
  )
  if (result.status !== 'accepted') {
    return {
      ok: false,
      error: result.status === 'refused' ? serviceRefusal(result.code) : 'failed',
    }
  }
  const retired = String(result.details.retired ?? '')
    .split(',')
    .filter((name) => name !== '')
  return { ok: true, queued: await queueTokenFiles(scope, services, scope.venue.id, retired) }
}

/** Turns a table's code off: `/t/<code>` says "code not active" from then on. */
export async function turnOffCode(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const result = await retireTableToken(scope.pool, scope.authority, tableId, scope.trace)
  if (!result.ok) return refused(result)
  if (result.retired.length === 0) return DONE
  return {
    ok: true,
    queued: await queueTokenFiles(scope, services, result.venueId, result.retired),
  }
}

/** Names a table for the guest page, or clears the name (`null`). */
export async function renameTable(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
  label: string | null,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const result = await setTableName(scope.pool, scope.authority, tableId, label, scope.trace)
  if (!result.ok) return refused(result)
  // Only a table with a code has a file that says its name.
  return answer(scope, services, result.venueId, [], result.table.codeHash !== null)
}

/** Gives every shown table that has none a code. */
export async function createAllCodes(
  scope: TablesScope,
  services: TablesServices,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const sealPublicKey = sealKeyOf(services)
  if (sealPublicKey === null) return FAILED
  const result = await issueAllTableTokens(
    scope.pool,
    scope.authority,
    scope.venue.id,
    sealPublicKey,
    scope.trace,
  )
  if (!result.ok) return refused(result)
  const queued =
    result.issued === 0 ? true : await queueTokenFiles(scope, services, result.venueId, [])
  return { ok: true, queued, issued: result.issued, skippedNoLabel: result.skippedNoLabel }
}

// --- areas (brief S5) -----------------------------------------------------------------------------

/** Adds an area to a venue made by hand, last in order. */
export async function addArea(scope: TablesScope, name: string): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const result = await createArea(scope.pool, scope.authority, scope.venue.id, name, scope.trace)
  return result.ok ? DONE : refused(result)
}

/** Renames an area; a till's area keeps its key, only our name changes. */
export async function renameAreaOf(
  scope: TablesScope,
  areaId: string,
  name: string,
  services?: TablesServices,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const areas = await listVenueAreas(scope.pool, scope.see)
  if (!areas.some((area) => area.id === areaId)) return NOT_FOUND
  const result = await renameArea(
    scope.pool,
    scope.authority,
    areaId,
    name,
    bookingFileOwed(scope, services),
    scope.trace,
  )
  return result.ok ? DONE : refused(result)
}

/** Hides an area and its tables (their files go) or shows it again (their files come back). */
export async function hideArea(
  scope: TablesScope,
  services: TablesServices,
  areaId: string,
  hidden: boolean,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const areas = await listVenueAreas(scope.pool, scope.see)
  if (!areas.some((area) => area.id === areaId)) return NOT_FOUND
  const result = await setAreaHidden(
    scope.pool,
    scope.authority,
    areaId,
    hidden,
    bookingFileOwed(scope, services),
    scope.trace,
  )
  if (!result.ok) return refused(result)
  return answer(scope, services, result.venueId, result.retired, !hidden)
}

/** Puts an area at the 0-based `position` among the venue's areas. */
export async function moveAreaOf(
  scope: TablesScope,
  areaId: string,
  position: number,
  services?: TablesServices,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const areas = await listVenueAreas(scope.pool, scope.see)
  if (!areas.some((area) => area.id === areaId)) return NOT_FOUND
  const siblings = areas.filter((area) => area.id !== areaId)
  const result = await moveArea(
    scope.pool,
    scope.authority,
    areaId,
    afterFor(siblings, position),
    bookingFileOwed(scope, services),
    scope.trace,
  )
  return result.ok ? DONE : refused(result)
}

/** Deletes an area of a venue made by hand, with its tables; their codes stop working. */
export async function removeArea(
  scope: TablesScope,
  services: TablesServices,
  areaId: string,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const areas = await listVenueAreas(scope.pool, scope.see)
  if (!areas.some((area) => area.id === areaId)) return NOT_FOUND
  const result = await deleteArea(
    scope.pool,
    scope.authority,
    areaId,
    bookingFileOwed(scope, services),
    scope.trace,
  )
  if (!result.ok) return refused(result)
  return answer(scope, services, result.venueId, result.retired, false)
}

// --- tables (brief S5) ----------------------------------------------------------------------------

/** Adds a table to an area of a venue made by hand, last in the area. */
export async function addTable(
  scope: TablesScope,
  areaId: string,
  input: { readonly number: string | null; readonly name: string | null },
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const areas = await listVenueAreas(scope.pool, scope.see)
  if (!areas.some((area) => area.id === areaId)) return NOT_FOUND
  const result = await createTable(scope.pool, scope.authority, { areaId, ...input }, scope.trace)
  return result.ok ? DONE : refused(result)
}

/** Sets the number of a table of a venue made by hand (a till's number follows the till). */
export async function renumberTable(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
  number: string | null,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  if ((await tableOfVenue(scope, tableId)) === null) return NOT_FOUND
  const result = await setTableNumber(scope.pool, scope.authority, tableId, number, scope.trace)
  if (!result.ok) return refused(result)
  // The number is what the file says while the table has no name.
  return answer(scope, services, result.venueId, [], result.table.codeHash !== null)
}

/** Hides a table (its file goes, its code stays) or shows it again (its file comes back). */
export async function hideTable(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
  hidden: boolean,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  if ((await tableOfVenue(scope, tableId)) === null) return NOT_FOUND
  const result = await setTableHidden(
    scope.pool,
    scope.authority,
    tableId,
    hidden,
    bookingFileOwed(scope, services),
    scope.trace,
  )
  if (!result.ok) return refused(result)
  return answer(
    scope,
    services,
    result.venueId,
    result.retired,
    !hidden && result.table.codeHash !== null,
  )
}

/**
 * Puts a table at the 0-based `position` of an area of the venue (its own area unless `areaId`
 * names another). On a venue with a till the tables stay in the till's halls: only the order
 * within them changes, and a move to another area is refused.
 */
export async function moveTableOf(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
  areaId: string | undefined,
  position: number,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const table = await tableOfVenue(scope, tableId)
  if (table === null) return NOT_FOUND
  const target = areaId ?? table.areaId
  const [areas, tables] = await Promise.all([
    listVenueAreas(scope.pool, scope.see),
    listVenueTables(scope.pool, scope.see),
  ])
  if (!areas.some((area) => area.id === target)) return NOT_FOUND
  // A till's tables stay in the till's halls (D95): only their order here is ours.
  if (
    target !== table.areaId &&
    (await tillLabelOfVenue(scope.pool, scope.tenantId, scope.venue.id)) !== null
  ) {
    return { ok: false, error: 'from_till' }
  }
  const siblings = tables.filter((other) => other.areaId === target && other.id !== tableId)
  const result = await moveTable(
    scope.pool,
    scope.authority,
    { tableId, areaId: target, after: afterFor(siblings, position) },
    bookingFileOwed(scope, services),
    scope.trace,
  )
  if (!result.ok) return refused(result)
  // Another area may show another menu (D95): the table's file says which.
  return answer(
    scope,
    services,
    result.venueId,
    [],
    target !== table.areaId && result.table.codeHash !== null && !result.table.hidden,
  )
}

/** Deletes a table of a venue made by hand; its code stops working. */
export async function removeTable(
  scope: TablesScope,
  services: TablesServices,
  tableId: string,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  if ((await tableOfVenue(scope, tableId)) === null) return NOT_FOUND
  const result = await deleteTable(
    scope.pool,
    scope.authority,
    tableId,
    bookingFileOwed(scope, services),
    scope.trace,
  )
  if (!result.ok) return refused(result)
  return answer(scope, services, result.venueId, result.retired, false)
}

// --- menu routing (brief S5, D95) ------------------------------------------------------------------

/**
 * Sets the menu an area or a table shows, or takes the choice away (`menuId` null: it takes the
 * next level up again). The files of the tables are written again by the token job.
 */
export async function chooseMenu(
  scope: TablesScope,
  services: TablesServices,
  target: MenuRouteTarget,
  menuId: string | null,
): Promise<TablesActionResult> {
  if (!scope.canManage) return FORBIDDEN
  const result = await setMenuRoute(
    scope.pool,
    scope.authority,
    {
      venueId: scope.venue.id,
      target,
      menuId,
    },
    scope.trace,
  )
  if (!result.ok) return { ok: false, error: ROUTE_REFUSALS[result.error] }
  return { ok: true, queued: await queueTokenFiles(scope, services, scope.venue.id, []) }
}
