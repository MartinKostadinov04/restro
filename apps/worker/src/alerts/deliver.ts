// Delivery of alerts (#83; D120 "Alerts reach everyone", D122 §7): one pass over every venue.
//
// For each venue the pass keeps its pauses as alerts (`alerts.sync_pauses`), reads its open alerts
// and the ones closed in the last day, asks the planner (`planDelivery`, core) what is due, sends
// it and records each message with `alert.delivered`, so a later pass never repeats it. A message
// is recorded after it went: a crash between the two sends it twice, never loses it.
//
// Receivers: the ticked accounts' installed devices (Web Push), the venue's Telegram group (each
// alert its own message, with a Done button where someone can answer it) and the Restro team's
// chat. A receiver with nobody to reach is left out. Texts carry no note and no guest data.
//
// An alert that closed by itself is announced resolved (#1060) to each receiver told it began, as
// a new message like any other step, never an edit: a new message rings, an edit does not.

import { randomUUID } from 'node:crypto'

import {
  connectorLabel,
  homeLanguage,
  isIntegrationKind,
  readModules,
  readOrderingSettings,
  venuePath,
} from '@restro/core'
import {
  type AlertLocale,
  type AlertMessage,
  alertLocale,
  alertMessage,
  alertPermission,
  applyService,
  type ChargedCard,
  CLEARED_AT_DAY_CLOSE,
  CONNECTIONS_PAUSED_TOGETHER_KIND,
  chargedAfterNotCharged,
  clearedLine,
  closedByItself,
  type DeliveryStep,
  digestMessage,
  doneButtonText,
  doneLine,
  endedAccounts,
  FLOOR_TABLES_GONE_KIND,
  FLOOR_TABLES_NEW_KIND,
  linkedMessage,
  type MessageContext,
  PAUSED_KIND,
  PAYMENT_CHECK_FAILED_KIND,
  type PlannedAlert,
  paymentsWithChargedCard,
  planDelivery,
  quietReceivers,
  readDelivery,
  reminderMessage,
  restroTeamName,
  rolesHold,
  rolesOfEverybodyAt,
  ruleOf,
  serviceHoursWindow,
  staffNames,
  tableLabel,
} from '@restro/core/service'
import {
  alerts,
  authOrganization,
  authUser,
  type DbPool,
  integrations,
  pauses,
  places,
  pushSubscriptions,
  sittings,
  venues,
  venueTables,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, eq, gt, inArray, isNull, ne, or } from 'drizzle-orm'

import { providerDisplayName } from '../connectors'
import type { Logger } from '../logger'
import type { DeviceSubscription, PushSender } from './push'
import { type PushRecipient, pushTargets } from './push-targets'
import type { MessageRef, TelegramClient } from './telegram'

/** What a pass needs. */
export interface DeliveryDeps {
  readonly pool: DbPool
  readonly log: Pick<Logger, 'warn' | 'error'>
  readonly now: () => Date
  /** Null without the VAPID keys: nothing is pushed. */
  readonly push: PushSender | null
  /** Null without the bot token: nothing goes to Telegram. */
  readonly telegram: TelegramClient | null
  /** The Restro team's chat, or null. */
  readonly teamChatId: string | null
  /** When a send last failed, so a down service is not asked every pass. Kept between passes. */
  readonly retryAfter?: Map<string, number>
}

/** Closed alerts still looked at: a "back", a resolved notice or an edit to "Done by …" may be due. */
const CLOSED_LOOKBACK_MS = 24 * 3_600_000
/** After a failed send, the same message waits this long. */
const RETRY_AFTER_MS = 30_000

/**
 * The path a tap on a push opens: the venue's Log (D120 "a tap opens it in the Log"). A role without
 * the Log falls to Tonight's first view. The floor's new and gone tables (#960) open the Table
 * manager, where the owner tags them or removes them.
 */
export function pushUrlOf(venueId: string, kind?: string): string {
  if (kind === FLOOR_TABLES_NEW_KIND || kind === FLOOR_TABLES_GONE_KIND) {
    return venuePath(venueId, 'tables')
  }
  return venuePath(venueId, 'tonight', { view: 'log' })
}

/** The kind a push's alerts open with: a floor alert's when every one of them is one (#960). */
function floorKindOf(alerts: readonly (LoadedAlert | undefined)[]): string | undefined {
  const kinds = alerts.map((alert) => alert?.planned.kind)
  return kinds.length > 0 &&
    kinds.every((kind) => kind === FLOOR_TABLES_NEW_KIND || kind === FLOOR_TABLES_GONE_KIND)
    ? kinds[0]
    : undefined
}

interface Recipient extends PushRecipient {
  readonly devices: readonly (DeviceSubscription & { readonly endpointHash: string })[]
}

interface VenueForDelivery {
  readonly id: string
  readonly name: string
  readonly timezone: string
  readonly serviceDayEndsAt: string
  readonly defaultLocale: string
  readonly settings: Record<string, unknown>
}

/** The language of this venue's alerts: its home language, whatever its menu opens in (D218). */
const staffLocale = (venue: VenueForDelivery): AlertLocale => alertLocale(homeLanguage(venue))

/** The alert as the pass reads it: the planner's view, and what the words and the edit need. */
interface LoadedAlert {
  readonly planned: PlannedAlert
  readonly details: Record<string, unknown>
  readonly subjectId: string
  readonly doneAt: Date | null
  readonly doneBy: string | null
  readonly telegramRef: string | null
}

/** The kind of an alert's row, and whose it is. */
const kindOf = (row: { readonly kind: string; readonly audience: string }) => ({
  kind: row.kind,
  audience: row.audience as 'venue' | 'restro',
})

/** What the phones of this alert are asked: its kind's permission, or none for the Restro team's. */
const permissionOf = ({ kind, audience }: Pick<PlannedAlert, 'kind' | 'audience'>) =>
  alertPermission(kind, audience)

/** True when it may ring somebody who isn't switched on (`pushTargets`). */
const ringsHolders = (alert: Pick<PlannedAlert, 'kind' | 'audience'>): boolean =>
  permissionOf(alert) !== null && ruleOf(alert.kind, alert.audience).listedOnly !== true

/** Runs one pass; answers how many messages it sent. */
export async function deliverAlerts(deps: DeliveryDeps): Promise<number> {
  if (deps.push === null && deps.telegram === null) return 0
  const organisations = await withSystem(deps.pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  let sent = 0
  for (const organisation of organisations) {
    const venueRows = await withTenant(deps.pool, organisation.id, (tx) =>
      tx
        .select({
          id: venues.id,
          name: venues.name,
          timezone: venues.timezone,
          serviceDayEndsAt: venues.serviceDayEndsAt,
          defaultLocale: venues.defaultLocale,
          settings: venues.settings,
        })
        .from(venues)
        .where(isNull(venues.archivedAt)),
    )
    for (const venue of venueRows) {
      try {
        sent += await deliverForVenue(deps, organisation.id, venue as VenueForDelivery)
      } catch (error) {
        deps.log.error({ venueId: venue.id, err: error }, 'alerts could not be delivered')
      }
    }
  }
  return sent
}

/**
 * True when the venue may have pause alerts to raise or close: a pause is active anywhere in the
 * organisation (a connection pause names its venues, which the sync works out), or the venue has
 * a pause alert open. Spares a write for every venue on every pass.
 */
async function hasPauseWork(pool: DbPool, tenantId: string, venueId: string): Promise<boolean> {
  return withTenant(pool, tenantId, async (tx) => {
    const [active] = await tx
      .select({ id: pauses.id })
      .from(pauses)
      .where(and(isNull(pauses.liftedAt), ne(pauses.scope, 'table')))
      .limit(1)
    if (active !== undefined) return true
    const [open] = await tx
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(eq(alerts.venueId, venueId), eq(alerts.kind, PAUSED_KIND), isNull(alerts.doneAt)))
      .limit(1)
    return open !== undefined
  })
}

const workerContext = (tenantId: string, venueId: string, job: string) => ({
  tenantId,
  venueId,
  origin: 'worker' as const,
  actor: { kind: 'system' as const },
  jobId: `${job}-${randomUUID()}`,
})

/** A tenant-scoped transaction, as `withTenant` hands it out. */
type TenantTx = Parameters<Parameters<typeof withTenant>[2]>[0]

/**
 * Everyone a push of this venue may go to, with their live devices: the people switched on in the
 * Alerts settings, and with `holders` also everyone with a role here (their devices ring only when no
 * switched-on person holds the alert's permission, push-targets.ts). Nobody whose membership
 * has ended (#1252), whatever the list or their device rows still say.
 */
async function recipientsOf(
  tx: TenantTx,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly settings: Record<string, unknown>
    readonly holders: boolean
  },
): Promise<Recipient[]> {
  const ended = await endedAccounts(tx, input.tenantId)
  const switchedOn = new Set(
    readOrderingSettings(input.settings).alertRecipientUserIds.filter((id) => !ended.has(id)),
  )
  // Everybody with an account and a role here, those for the whole organisation included.
  const held = await rolesOfEverybodyAt(tx, input)
  const userIds = [...new Set([...switchedOn, ...(input.holders ? held.keys() : [])])]
  if (userIds.length === 0) return []
  const devices = await tx
    .select({
      userId: pushSubscriptions.userId,
      endpointHash: pushSubscriptions.endpointHash,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
    .where(and(inArray(pushSubscriptions.userId, userIds), isNull(pushSubscriptions.revokedAt)))
  return userIds.flatMap((userId): Recipient[] => {
    const own = devices.filter((device) => device.userId === userId)
    if (own.length === 0) return []
    const theirs = held.get(userId) ?? []
    return [
      {
        userId,
        switchedOn: switchedOn.has(userId),
        // The ticks of their roles (#366, #1275), edits included, whatever kind a role is.
        holds: (key) => rolesHold(theirs, key),
        devices: own,
      },
    ]
  })
}

/** `recipientsOf` as things stand now, the venue's list included. */
async function recipientsNow(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  holders: boolean,
): Promise<Recipient[]> {
  return withTenant(pool, tenantId, async (tx) => {
    const [venue] = await tx
      .select({ settings: venues.settings })
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt)))
    if (venue === undefined) return []
    return recipientsOf(tx, {
      tenantId,
      venueId,
      settings: venue.settings as Record<string, unknown>,
      holders,
    })
  })
}

async function deliverForVenue(
  deps: DeliveryDeps,
  tenantId: string,
  venue: VenueForDelivery,
): Promise<number> {
  if (await hasPauseWork(deps.pool, tenantId, venue.id)) {
    await applyService(
      deps.pool,
      { type: 'alerts.sync_pauses' },
      workerContext(tenantId, venue.id, 'alerts-pauses'),
    )
  }

  // Read after the sync, so an alert it just raised is not "from the future".
  const now = deps.now()
  const settings = readOrderingSettings(venue.settings)
  const modules = readModules(venue.settings)
  const loaded = await withTenant(deps.pool, tenantId, async (tx) => {
    const since = new Date(now.getTime() - CLOSED_LOOKBACK_MS)
    const rows = await tx
      .select()
      .from(alerts)
      .where(and(eq(alerts.venueId, venue.id), or(isNull(alerts.doneAt), gt(alerts.doneAt, since))))
      .orderBy(alerts.raisedAt, alerts.id)
    const recipients =
      deps.push === null || rows.length === 0
        ? []
        : await recipientsOf(tx, {
            tenantId,
            venueId: venue.id,
            settings: venue.settings,
            holders: rows.some((row) => ringsHolders(kindOf(row))),
          })
    const [outside] =
      rows.length === 0
        ? []
        : await tx
            .select({ id: sittings.id })
            .from(sittings)
            .where(
              and(
                eq(sittings.venueId, venue.id),
                isNull(sittings.endedAt),
                eq(sittings.openedOutsideHours, true),
              ),
            )
            .limit(1)
    return { rows, recipients, openedOutsideHours: outside !== undefined }
  })

  const loadedAlerts: LoadedAlert[] = loaded.rows.map((row) => ({
    planned: {
      id: row.id,
      kind: row.kind,
      audience: kindOf(row).audience,
      raisedAt: row.raisedAt,
      doneAt: row.doneAt,
      closedByItself: closedByItself(row),
      delivery: readDelivery(row.details),
      telegramRef: row.telegramMessageRef,
      quietFor: quietReceivers(row.kind, row.details, modules),
    },
    details: row.details,
    subjectId: row.subjectId,
    doneAt: row.doneAt,
    doneBy: row.doneBy,
    telegramRef: row.telegramMessageRef,
  }))
  if (loadedAlerts.length === 0) return 0

  const window = serviceHoursWindow(
    settings,
    venue.timezone,
    venue.serviceDayEndsAt,
    now,
    loaded.openedOutsideHours,
  )
  const venueChatId = settings.telegramChatId
  const plan = planDelivery({
    now,
    window,
    alerts: loadedAlerts.map((alert) => alert.planned),
    reachable: {
      // A person switched on, or (for an alert that may ring every holder) a holder with a device.
      push:
        deps.push !== null &&
        (loaded.recipients.some((recipient) => recipient.switchedOn) ||
          (loadedAlerts.some((alert) => ringsHolders(alert.planned)) &&
            loaded.recipients.length > 0)),
      venueTelegram: deps.telegram !== null && venueChatId !== null,
      team: deps.telegram !== null && deps.teamChatId !== null,
    },
  })

  if (plan.suppress.length > 0) {
    await applyService(
      deps.pool,
      { type: 'alert.suppressed', alertIds: [...plan.suppress] },
      workerContext(tenantId, venue.id, 'alerts-suppress'),
    )
  }
  if (plan.steps.length === 0) return 0

  const byId = new Map(loadedAlerts.map((alert) => [alert.planned.id, alert]))
  const words = await wordsFor(deps.pool, tenantId, venue, loadedAlerts)
  let sent = 0
  for (const step of plan.steps) {
    const retryKey = `${venue.id}:${step.receiver}:${step.step}:${step.alertIds.join(',')}`
    if ((deps.retryAfter?.get(retryKey) ?? 0) > now.getTime()) continue
    const carried = step.alertIds.flatMap((id) => byId.get(id) ?? [])
    const ok = await sendStep(deps, {
      tenantId,
      venue,
      step,
      carried,
      words,
      venueChatId,
      window,
    })
    if (ok) {
      sent += 1
      deps.retryAfter?.delete(retryKey)
    } else {
      deps.retryAfter?.set(retryKey, now.getTime() + RETRY_AFTER_MS)
    }
  }
  return sent
}

interface Words {
  readonly source: string
  readonly tableLabels: ReadonlyMap<string, string>
  /** The payments stopped before their close that had a card charged, each with its account now (#1516, #1529). */
  readonly withChargedCard: ReadonlyMap<string, ChargedCard>
  /** Those whose provider said later that the card was charged, with its kind (#1529). */
  readonly chargedLate: Awaited<ReturnType<typeof chargedAfterNotCharged>>
}

/** The table labels, the POS's name and the charged cards the texts of this venue's alerts need. */
async function wordsFor(
  pool: DbPool,
  tenantId: string,
  venue: VenueForDelivery,
  loaded: readonly LoadedAlert[],
): Promise<Words> {
  const tableIds = [
    ...new Set(
      loaded.flatMap((alert) => {
        const fromDetails = alert.details.tableId
        return [
          ...(alert.subjectId.startsWith('tb_') ? [alert.subjectId] : []),
          ...(typeof fromDetails === 'string' ? [fromDetails] : []),
        ]
      }),
    ),
  ]
  return withTenant(pool, tenantId, async (tx) => {
    const tableLabels = new Map<string, string>()
    if (tableIds.length > 0) {
      const tables = await tx
        .select({ id: venueTables.id, name: venueTables.name, number: venueTables.number })
        .from(venueTables)
        .where(and(eq(venueTables.venueId, venue.id), inArray(venueTables.id, tableIds)))
      for (const table of tables) {
        const label = tableLabel(staffLocale(venue), table)
        if (label !== null) tableLabels.set(table.id, label)
      }
    }
    const fallback = staffLocale(venue) === 'bg' ? 'POS системата' : 'the POS'
    let source = fallback
    if (tableIds.length > 0) {
      const [served] = await tx
        .select({ kind: integrations.kind })
        .from(places)
        .innerJoin(integrations, eq(integrations.id, places.integrationId))
        .where(inArray(places.tableId, tableIds))
        .limit(1)
      if (served !== undefined && isIntegrationKind(served.kind))
        source = connectorLabel(served.kind)
    }
    // A menu that changed a lot (D191) names the instance its menu came from, not a table.
    const integrationIds = [
      ...new Set(
        loaded.flatMap((alert) => {
          const id = alert.details.integrationId
          return typeof id === 'string' ? [id] : []
        }),
      ),
    ]
    if (source === fallback && integrationIds.length > 0) {
      const [instance] = await tx
        .select({ kind: integrations.kind })
        .from(integrations)
        .where(inArray(integrations.id, integrationIds))
        .limit(1)
      if (instance !== undefined && isIntegrationKind(instance.kind))
        source = connectorLabel(instance.kind)
    }
    const stoppedIds = loaded.flatMap((alert) =>
      alert.planned.kind === PAYMENT_CHECK_FAILED_KIND ? [alert.subjectId] : [],
    )
    const withChargedCard = await paymentsWithChargedCard(tx, venue.id, stoppedIds)
    const chargedLate = await chargedAfterNotCharged(tx, venue.id, stoppedIds)
    return { source, tableLabels, withChargedCard, chargedLate }
  })
}

interface StepInput {
  readonly tenantId: string
  readonly venue: VenueForDelivery
  readonly step: DeliveryStep
  readonly carried: readonly LoadedAlert[]
  readonly words: Words
  readonly venueChatId: string | null
  readonly window: { readonly date: string }
}

/** The label of the POS kind a grouped alert (#920) is about; null for any other alert. */
function groupSourceOf(alert: LoadedAlert): string | null {
  const kind = alert.details.posKind
  return alert.planned.kind === CONNECTIONS_PAUSED_TOGETHER_KIND && isIntegrationKind(kind)
    ? connectorLabel(kind)
    : null
}

/** The words of one alert for this step. */
function messageOf(input: StepInput, alert: LoadedAlert): AlertMessage {
  const { venue, words } = input
  const tableId =
    typeof alert.details.tableId === 'string'
      ? alert.details.tableId
      : alert.subjectId.startsWith('tb_')
        ? alert.subjectId
        : null
  // The alert of a stopped payment keeps no provider where its first words named none.
  const late = words.chargedLate.get(alert.subjectId)
  const providerKind = late?.providerKind ?? alert.details.providerKind
  const context: MessageContext = {
    locale: staffLocale(venue),
    venueName: venue.name,
    tableLabel: tableId === null ? null : (words.tableLabels.get(tableId) ?? null),
    // A grouped alert names the POS kind of its group, not the anchor venue's own (#920).
    source: groupSourceOf(alert) ?? words.source,
    provider: providerDisplayName(typeof providerKind === 'string' ? providerKind : null),
    timeZone: venue.timezone,
  }
  const base = alertMessage(
    {
      kind: alert.planned.kind,
      details: alert.details,
      cardCharged: words.withChargedCard.get(alert.subjectId),
      chargedLate: late?.late,
    },
    context,
    input.step.step,
    input.step.receiver,
  )
  // A reminder says so, except a pause, whose own words already say "still".
  return input.step.step === 'reminder' && alert.planned.kind !== PAUSED_KIND
    ? reminderMessage(base, staffLocale(venue))
    : base
}

/** Sends one planned message and records it. True when it went (so a later pass need not). */
async function sendStep(deps: DeliveryDeps, input: StepInput): Promise<boolean> {
  const { step, carried, venue, tenantId } = input
  const locale = staffLocale(venue)
  if (carried.length === 0) return true
  const messages = carried.map((alert) => messageOf(input, alert))
  const record = (extra: { telegramRef?: string } = {}) =>
    applyService(
      deps.pool,
      {
        type: 'alert.delivered',
        alertIds: carried.map((alert) => alert.planned.id),
        receiver: step.receiver,
        step: step.step,
        day: input.window.date,
        ...extra,
      },
      workerContext(tenantId, venue.id, 'alerts-delivered'),
    )

  try {
    switch (step.receiver) {
      case 'push': {
        if (deps.push === null) return true
        // Read again right before it goes: the plan may be some sends old, and somebody who left or
        // was taken off the list since must not be rung (#1252). A message already handed to the
        // push service can't be called back.
        const recipients = await recipientsNow(
          deps.pool,
          tenantId,
          venue.id,
          carried.some((alert) => ringsHolders(alert.planned)),
        )
        // Each person gets the alerts they may see: the switched-on people who hold what the alert
        // asks, or every holder when none is switched on; people who see the same alerts share one
        // message.
        const groups = new Map<string, { indexes: number[]; recipients: Recipient[] }>()
        const seenBy = new Map<Recipient, number[]>()
        for (const [index, alert] of carried.entries()) {
          const asks = step.asks ?? permissionOf(alert.planned)
          const { listedOnly } = ruleOf(alert.planned.kind, alert.planned.audience)
          for (const recipient of pushTargets(recipients, asks, listedOnly)) {
            seenBy.set(recipient, [...(seenBy.get(recipient) ?? []), index])
          }
        }
        for (const [recipient, indexes] of seenBy) {
          const key = indexes.join(',')
          const group = groups.get(key) ?? { indexes, recipients: [] }
          group.recipients.push(recipient)
          groups.set(key, group)
        }
        const sends = [...groups.values()].flatMap((group) => {
          const message = digestMessage(
            group.indexes.flatMap((index) => messages[index] ?? []),
            venue.name,
            locale,
          )
          const payload = {
            title: message.title,
            body: message.body,
            tag: `${venue.id}:${carried[group.indexes[0] ?? 0]?.planned.kind ?? 'alert'}`,
            url: pushUrlOf(venue.id, floorKindOf(group.indexes.map((index) => carried[index]))),
          }
          return group.recipients.flatMap((recipient) =>
            recipient.devices.map((device) => ({ device, payload })),
          )
        })
        const devices = sends.map((send) => send.device)
        // Nobody to push to (no device of anyone who may see it): nothing to retry. The step counts
        // as done, so it is not tried again every 30 seconds for nothing (RR-O31).
        if (devices.length === 0) {
          await record()
          return true
        }
        const outcomes = await Promise.all(
          sends.map((send) => deps.push?.send(send.device, send.payload)),
        )
        for (const [index, outcome] of outcomes.entries()) {
          const device = devices[index]
          if (outcome === 'gone' && device !== undefined) {
            await applyService(
              deps.pool,
              { type: 'push.expire', endpointHash: device.endpointHash },
              workerContext(tenantId, venue.id, 'alerts-push-expire'),
            )
          }
        }
        if (!outcomes.includes('sent')) return outcomes.every((outcome) => outcome === 'gone')
        await record()
        return true
      }
      case 'venueTelegram': {
        const telegram = deps.telegram
        const chatId = input.venueChatId
        const alert = carried[0]
        const message = messages[0]
        if (telegram === null || chatId === null || alert === undefined || message === undefined) {
          return true
        }
        if (step.step === 'done_edit') {
          const ref = parseRef(alert.telegramRef)
          if (ref === null) return true
          // The day's close cleared it (#162): the words say so and no person is named.
          const ending =
            alert.details.clearedAt === CLEARED_AT_DAY_CLOSE
              ? clearedLine(locale)
              : doneLine(
                  await doneByName(deps.pool, tenantId, alert.doneBy, locale),
                  alert.doneAt ?? deps.now(),
                  venue.timezone,
                  locale,
                )
          const text = `${linkedMessage(message)}\n\n${ending}`
          await telegram.editMessage(ref, text)
          await record()
          return true
        }
        // A button only where a person can answer it: not on a pause, nor on "back" or a resolved
        // notice, nor on a card payment's question, which is answered in Restro (#112). A money
        // alert's repeats carry it too (D122 §7), since each one asks for the Done that stops them.
        const rule = ruleOf(alert.planned.kind, alert.planned.audience)
        const asks = step.step === 'new' || (step.step === 'reminder' && rule.untilDone === true)
        const answerable = asks && !rule.closesItself && !rule.closesByAnswer
        const sentMessage = await telegram.sendMessage(chatId, linkedMessage(message), {
          ...(answerable ? { doneFor: alert.planned.id, doneLabel: doneButtonText(locale) } : {}),
        })
        await record(
          step.step === 'new'
            ? { telegramRef: `${sentMessage.chatId}:${sentMessage.messageId}` }
            : {},
        )
        return true
      }
      case 'team': {
        const telegram = deps.telegram
        const chatId = deps.teamChatId
        if (telegram === null || chatId === null) return true
        const lines = messages.map((message, index) => {
          const text = linkedMessage(message)
          // The team's alerts for a venue's own kinds name the venue.
          return carried[index]?.planned.audience === 'venue' && !text.includes(venue.name)
            ? `${venue.name}: ${text}`
            : text
        })
        await telegram.sendMessage(chatId, lines.join('\n\n'))
        await record()
        return true
      }
    }
  } catch (error) {
    deps.log.warn(
      { venueId: venue.id, receiver: step.receiver, step: step.step, err: error },
      'an alert message could not be sent',
    )
    return false
  }
}

/** `chat:message` as the alert keeps a Telegram message. */
function parseRef(text: string | null): MessageRef | null {
  const match = text === null ? null : /^(-?\d+):(\d+)$/.exec(text)
  return match === null ? null : { chatId: match[1] as string, messageId: Number(match[2]) }
}

/** The name to put after "Done by": the staff member, the account, Restro's team or Restro itself. */
export async function doneByName(
  pool: DbPool,
  tenantId: string,
  actor: string | null,
  locale: AlertLocale,
): Promise<string> {
  if (actor === null || actor === 'system') return 'Restro'
  const [actorKind, id] = actor.split(':', 2) as [string, string | undefined]
  if (id === undefined) return 'Restro'
  if (actorKind === 'operator') return restroTeamName(locale)
  return withTenant(pool, tenantId, async (tx) => {
    if (actorKind === 'staff') {
      const names = await staffNames(tx, { staffMemberIds: [id], userIds: [] })
      return names.get(actor) ?? 'staff'
    }
    if (actorKind === 'user') {
      const name = (await staffNames(tx, { staffMemberIds: [], userIds: [id] })).get(actor)
      if (name !== undefined) return name
      const [user] = await tx
        .select({ name: authUser.name })
        .from(authUser)
        .where(eq(authUser.id, id))
      return user?.name ?? 'staff'
    }
    return 'Restro'
  })
}
