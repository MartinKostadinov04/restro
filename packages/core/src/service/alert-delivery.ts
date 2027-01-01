// What to send, to whom, and when (D120 "How often"; ticket #83): the delivery planner. Pure: the
// worker gives it a venue's alerts with the state of what each receiver was already told, the
// venue's service hours and who can be reached, and gets back the messages to send. The worker
// sends them and records each with `alert.delivered`, which applies `recordStep` below.
//
// Per receiver (the ticked accounts' push, the venue's Telegram group, the Restro team's chat):
// - a new alert goes after the kind's first delay, grouped, with at most one message per minute
//   (push) or per 10 minutes (team) for the kind at the venue;
// - nothing goes outside service hours, except the kinds whose rule says `outsideServiceHours`: any
//   other alert raised while the venue is closed is dropped, never sent late. A venue that has
//   opened no weekday is never closed: its alerts go at any hour (#1336). While a table staff opened
//   outside opening hours is open, alerts go as in service hours (#1338);
// - reminders follow the kind's rules while nobody has acted; a money alert every 5 minutes until
//   a person closes it (D122 §7);
// - a pause that ends is announced ("Ordering is back") to those told it began, once it has been
//   over for 10 minutes; one still on when the venue opens is announced once ("still paused");
// - any other alert that closes by itself (its kind's `closesItself` or `resolvedNotice`, and
//   closed by Restro, never a person nor the night's end: `closedByItself`) is announced resolved
//   once, on the next pass, to each receiver told it began (#1060; Alertmanager's
//   `send_resolved`, PagerDuty's resolve event).
//   A receiver never told hears nothing, and neither does anyone when a person closed it: they know;
// - an alert answered in Restro gets its Telegram message edited to "Done by …" (one resolved by
//   itself gets its resolved message instead).

import { z } from 'zod'
import type { VenueKey } from '../access'

import { type KindRule, ruleOf, type ServiceHoursWindow } from './alert-rules'

/**
 * A new alert older than this was raised for another night: it is not announced now. Nor is an
 * alert resolved longer ago than this (#1060).
 */
export const STALE_NEW_MS = 6 * 3_600_000

/** Who is told. */
export const RECEIVERS = ['push', 'venueTelegram', 'team'] as const

/** One receiver. */
export type Receiver = (typeof RECEIVERS)[number]

/** The kind of message a step sends. */
export const STEPS = ['new', 'reminder', 'back', 'still_paused', 'done_edit', 'resolved'] as const

/** One step. */
export type Step = (typeof STEPS)[number]

const Instant = z.iso.datetime()

/** What one receiver was told about one alert. */
const ReceiverStateSchema = z.strictObject({
  firstAt: Instant,
  lastAt: Instant,
  /** Messages sent: the first and each reminder (and "still paused"). */
  count: z.int().min(1),
  backAt: Instant.optional(),
  /** When it was told the alert closed by itself (#1060). */
  resolvedAt: Instant.optional(),
  editedDoneAt: Instant.optional(),
  /** The service day it was last told "still paused". */
  stillPausedOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
})

/** What each receiver was told about an alert; kept in the alert's details under `delivery`. */
export const DeliveryStateSchema = z.strictObject({
  push: ReceiverStateSchema.optional(),
  venueTelegram: ReceiverStateSchema.optional(),
  team: ReceiverStateSchema.optional(),
  /** Raised while the venue was closed: never sent (D120). */
  suppressed: z.literal(true).optional(),
})

/** What each receiver was told about an alert. */
export type DeliveryState = z.infer<typeof DeliveryStateSchema>

/** One receiver's state. */
export type ReceiverState = z.infer<typeof ReceiverStateSchema>

/** The delivery state in an alert's details; empty when none is kept or it does not parse. */
export function readDelivery(details: Readonly<Record<string, unknown>>): DeliveryState {
  const parsed = DeliveryStateSchema.safeParse(details.delivery)
  return parsed.success ? parsed.data : {}
}

/** The alert's details with this delivery state. */
export function withDelivery(
  details: Readonly<Record<string, unknown>>,
  state: DeliveryState,
): Record<string, unknown> {
  return { ...details, delivery: state }
}

/** What an alert's `details.clearedAt` and its Log line's `at` say: the day's close cleared it. */
export const CLEARED_AT_DAY_CLOSE = 'day_close'

/**
 * True when Restro itself closed the alert because what it was about ended (#1060): the row's
 * `done_by` is the system's or an integration's, never a person's (`user:`, `staff:`, `operator:`,
 * `guest`), and the day's close did not clear it (nothing got better there, the night only ended).
 * A closed row with no `done_by` is not counted: who closed it is unknown. One exception: a kind
 * only Restro's team can close (`resolvedByRestro`, #1081) counts an operator's close too, since
 * there it is the trouble ending, not a person who read it.
 */
export function closedByItself(row: {
  readonly kind?: string
  readonly doneAt: Date | null
  readonly doneBy: string | null
  readonly details: Readonly<Record<string, unknown>>
}): boolean {
  if (row.doneAt === null || row.details.clearedAt === CLEARED_AT_DAY_CLOSE) return false
  if (row.doneBy === 'system' || (row.doneBy?.startsWith('integration:') ?? false)) return true
  return (
    row.kind !== undefined &&
    ruleOf(row.kind, 'venue').resolvedByRestro === true &&
    (row.doneBy?.startsWith('operator:') ?? false)
  )
}

/** The state after a step was sent to a receiver at `at`. */
export function recordStep(
  state: DeliveryState,
  receiver: Receiver,
  step: Step,
  at: Date,
  options: { readonly day?: string } = {},
): DeliveryState {
  const when = at.toISOString()
  const before = state[receiver]
  const next: ReceiverState =
    before === undefined
      ? { firstAt: when, lastAt: when, count: 1 }
      : step === 'back' || step === 'done_edit' || step === 'resolved'
        ? { ...before }
        : { ...before, lastAt: when, count: before.count + 1 }
  if (step === 'back') next.backAt = when
  if (step === 'resolved') next.resolvedAt = when
  if (step === 'done_edit') next.editedDoneAt = when
  if (step === 'still_paused' && options.day !== undefined) next.stillPausedOn = options.day
  return { ...state, [receiver]: next }
}

/** An alert as the planner sees it. */
export interface PlannedAlert {
  readonly id: string
  readonly kind: string
  readonly audience: 'venue' | 'restro'
  readonly raisedAt: Date
  readonly doneAt: Date | null
  /** Closed by Restro because it ended ({@link closedByItself}); left out, it was not. */
  readonly closedByItself?: boolean
  readonly delivery: DeliveryState
  /** The venue group's message to edit, once sent. */
  readonly telegramRef: string | null
  /** Receivers this alert is kept from although its kind's rule names them (`quietReceivers`). */
  readonly quietFor?: readonly Receiver[]
}

/** What the planner is given. */
export interface PlanInput {
  readonly now: Date
  readonly window: ServiceHoursWindow
  readonly alerts: readonly PlannedAlert[]
  /** Who can be reached: ticked accounts with a device, the venue's group, the team's chat. */
  readonly reachable: Readonly<Record<Receiver, boolean>>
}

/** One message to send. A venue group's message names one alert; the others group several. */
export interface DeliveryStep {
  readonly receiver: Receiver
  readonly step: Step
  readonly alertIds: readonly string[]
  /** Push only: the permission it asks in place of its kind's own; null: the kind's. */
  readonly asks: VenueKey | null
}

/** What to do now. */
export interface DeliveryPlan {
  readonly steps: readonly DeliveryStep[]
  /** Alerts raised while the venue was closed: record that they are never sent. */
  readonly suppress: readonly string[]
}

/** The rule of a kind for a receiver. */
function receiverRule(rule: KindRule, receiver: Receiver) {
  return rule[receiver]
}

/** Plans the messages due now (see the header). */
export function planDelivery(input: PlanInput): DeliveryPlan {
  const { now, window, alerts, reachable } = input
  const nowMs = now.getTime()
  const steps: DeliveryStep[] = []
  const suppress = new Set<string>()

  const kinds = [...new Set(alerts.map((alert) => alert.kind))]
  for (const receiver of RECEIVERS) {
    if (!reachable[receiver]) continue
    for (const kind of kinds) {
      const ofKind = alerts.filter(
        (alert) => alert.kind === kind && alert.quietFor?.includes(receiver) !== true,
      )
      if (ofKind.length === 0) continue
      const audience = ofKind[0]?.audience ?? 'venue'
      const rule = ruleOf(kind, audience)
      const forReceiver = receiverRule(rule, receiver)
      if (forReceiver === null) continue
      const stateOf = (alert: PlannedAlert) => alert.delivery[receiver]
      const open = ofKind.filter((alert) => alert.doneAt === null)
      const speaking = rule.outsideServiceHours || window.inService
      // A kind whose phones ask a permission of their own (money, #111) keeps it for every message.
      const add = (
        step: Step,
        group: readonly PlannedAlert[],
        asks: VenueKey | null = forReceiver.asks ?? null,
      ) => {
        if (group.length === 0) return
        if (receiver === 'venueTelegram') {
          for (const alert of group) {
            steps.push({ receiver, step, alertIds: [alert.id], asks: null })
          }
        } else {
          steps.push({ receiver, step, alertIds: group.map((alert) => alert.id), asks })
        }
      }

      // Still paused when the venue opens: once a service day, to those who can be told.
      const stillPaused =
        rule.closesItself &&
        window.inService &&
        window.opensAt !== null &&
        // A table opened before the doors puts the venue in service, but it has not opened yet.
        window.opensAt.getTime() <= nowMs
          ? open.filter(
              (alert) =>
                alert.raisedAt.getTime() < (window.opensAt as Date).getTime() &&
                stateOf(alert)?.stillPausedOn !== window.date,
            )
          : []
      add('still_paused', stillPaused)
      const announced = new Set(stillPaused.map((alert) => alert.id))

      // A new alert, after its first delay.
      const fresh = open.filter(
        (alert) =>
          stateOf(alert) === undefined &&
          // A money alert is never given up on (D122 §7), even one dropped before that was the rule.
          (rule.untilDone === true || !alert.delivery.suppressed) &&
          !announced.has(alert.id) &&
          (rule.closesItself ||
            rule.untilDone === true ||
            nowMs - alert.raisedAt.getTime() <= STALE_NEW_MS) &&
          alert.raisedAt.getTime() + forReceiver.firstDelayMs <= nowMs,
      )
      if (fresh.length > 0) {
        if (!speaking) {
          for (const alert of fresh) suppress.add(alert.id)
        } else {
          const lastSent = Math.max(
            0,
            ...ofKind.map((alert) => Date.parse(stateOf(alert)?.lastAt ?? '1970-01-01T00:00:00Z')),
          )
          if (forReceiver.minGapMs === 0 || lastSent + forReceiver.minGapMs <= nowMs) {
            add('new', fresh)
          }
        }
      }

      // Reminders while nobody has acted.
      const reminder = forReceiver.reminder
      if (reminder !== null && speaking) {
        const due = open.filter((alert) => {
          const state = stateOf(alert)
          if (state === undefined || announced.has(alert.id)) return false
          return (
            state.count - 1 < reminder.max && Date.parse(state.lastAt) + reminder.afterMs <= nowMs
          )
        })
        add('reminder', due, reminder.asks ?? forReceiver.asks ?? null)
      }

      // Told it ended, once it has stayed over.
      if (rule.back) {
        add(
          'back',
          ofKind.filter((alert) => {
            const state = stateOf(alert)
            return (
              alert.doneAt !== null &&
              state !== undefined &&
              state.backAt === undefined &&
              alert.doneAt.getTime() + rule.backAfterMs <= nowMs
            )
          }),
        )
      } else {
        // Resolved by itself (#1060): told once, on the next pass, to a receiver told it began.
        // Alertmanager sends a resolved notice on the group's next notification cycle, and a
        // pass is ours; waiting longer could send it after the alarm of the same trouble's return,
        // which is a new alert (its own row), and so read as the wrong way round. One that closed
        // on another night (a pass that could not run for hours) is not news any more.
        const resolves = (alert: PlannedAlert) =>
          (rule.closesItself || rule.resolvedNotice === true) &&
          alert.doneAt !== null &&
          alert.closedByItself === true
        add(
          'resolved',
          ofKind.filter((alert) => {
            const state = stateOf(alert)
            return (
              resolves(alert) &&
              state !== undefined &&
              state.resolvedAt === undefined &&
              nowMs - (alert.doneAt as Date).getTime() <= STALE_NEW_MS
            )
          }),
        )
        if (receiver === 'venueTelegram') {
          // Answered in Restro: the group's message says who, and when.
          add(
            'done_edit',
            ofKind.filter((alert) => {
              const state = stateOf(alert)
              return (
                alert.doneAt !== null &&
                !resolves(alert) &&
                alert.telegramRef !== null &&
                state !== undefined &&
                state.editedDoneAt === undefined
              )
            }),
          )
        }
      }
    }
  }
  return { steps, suppress: [...suppress] }
}
