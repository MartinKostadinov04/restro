// How somebody reached us, and how strong that is (the permissions plan, §3 and §6). One closed
// list: `scripts/actor-ways-in.test.ts` finds every place in the code that names who is acting and
// holds each to a way in from here. Pure data: no I/O.

import type { SignInLevel } from './entry'
import type { PermissionKey } from './list'

/** What a way in may use of the permissions there are. */
type Reach =
  /** What the person's roles hold, up to `signIn`. */
  | 'roles'
  /** The tablet's own role, whoever is near it. */
  | 'tablet_list'
  /** The person's roles but Owner and Admin, and the tablet's list at a tap. */
  | 'roles_and_tablet_list'
  /** Of the person's roles, only answering an alert. */
  | 'alert_answer'
  /** Everything, Restro's own permissions included. */
  | 'everything'
  /** Nothing: it runs only commands that need no permission. */
  | 'nothing'

export interface WayInRow {
  /** How strong it is. A session and Restro's team reach `fresh` once confirmed (`fresh`). */
  readonly signIn: SignInLevel | 'not_asked' | null
  readonly reach: Reach
}

export const WAYS_IN = {
  /** A person's own session, by password or passkey. */
  session: { signIn: 'own', reach: 'roles' },
  /** The shared tablet, nobody named. */
  tablet: { signIn: 'tap', reach: 'tablet_list' },
  /** The shared tablet, with a person's PIN. */
  tablet_pin: { signIn: 'pin', reach: 'roles_and_tablet_list' },
  /** A press in Telegram by a person linked to it. */
  telegram: { signIn: 'pin', reach: 'alert_answer' },
  /** Something a person set for later, checked again when it runs. */
  set_for_later: { signIn: 'not_asked', reach: 'roles' },
  /** Restro's own team. */
  restro: { signIn: 'own', reach: 'everything' },
  guest: { signIn: null, reach: 'nothing' },
  /** Restro's own jobs: syncing, publishing, the clock. */
  system: { signIn: null, reach: 'nothing' },
  /** A POS, through its connection. */
  integration: { signIn: null, reach: 'nothing' },
} as const satisfies Record<string, WayInRow>

export type WayInName = keyof typeof WAYS_IN

/** A way in that a person of the club can have. */
export type PersonWayIn =
  /** `fresh`: confirmed in the last 15 minutes. */
  | { readonly way: 'session'; readonly fresh: boolean }
  /** A tablet belongs to one venue and answers only there. */
  | {
      readonly way: 'tablet' | 'tablet_pin'
      readonly venueId: string
      /** What the tablet's own role contains. A permission this release doesn't know is no right. */
      readonly keys: readonly string[]
    }
  | { readonly way: 'telegram' | 'set_for_later' }

/**
 * What the shared tablet may do with nobody named, at its own venue. It is not the venue's Staff
 * role, so editing that role changes nothing here. It is what the shipped "Shared tablet" role is
 * made with (`shippedRole`); what a tablet may do is what its own role contains (D212).
 */
export const TABLET_PERMISSIONS = [
  'tonight.see',
  'tonight.bill_see',
  'tonight.orders_see',
  'tonight.table_open',
  'tonight.new_guests',
  'tonight.share_cancel',
  'tonight.pause',
  'calls.see',
  'calls.answer',
  'calls.receipt',
  'calls.receipt_number',
  'calls.push',
  // What is waiting about money, seen and not answered, and the end of the night with its payments
  // and no tips: the tablet showed them before the list said so.
  'payments.todo_see',
  'payments.see',
  'records.night',
  'records.past',
  'bookings.see',
  'bookings.arrive',
  'bookings.no_show',
  'bookings.tables',
  'bookings.waiting',
  'booking_money.till',
  'guests.see',
] as const satisfies readonly PermissionKey[]

/** What a press in Telegram may do, for somebody whose roles hold it. */
export const TELEGRAM_PERMISSIONS = ['calls.alert_done'] as const satisfies readonly PermissionKey[]
