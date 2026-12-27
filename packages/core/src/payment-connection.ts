// A venue's payment account as the platform reads it (D125 §The venue's side, 2.3 and 2.4; ticket
// #109): the checks stored on `payment_accounts.checks`, and the rule that paying turns on only when
// every check passes. Pure data and pure functions: no I/O, safe in the browser.
//
// The four checks of D125 2.3 and where each one comes from:
//   - `cardPayments`: the provider allows card payments on the account. Read from the provider
//     (`readConnection`), stored as last read.
//   - `paymentTables`: payment tables are marked. Read from the venue's own tables (a payment table
//     in every queue that has real tables), never stored.
//   - `cardTypeInTill`: the card payment type is chosen in the till. The connector seam gives no way
//     to read it, so it is the owner's explicit tick, stored with who and when. Not done until ticked.
//   - `receiptEmailsOff`: the provider's guest receipt emails are off. The provider seam gives no way
//     to read it, so it is the owner's explicit tick. Not done until ticked.
// An unknown is never a pass: a tick is the owner saying so, and the default is "not done".

import { z } from 'zod'

import type { LegalDetails } from './legal-details'

/** The checks, in the order D125 2.3 lists them. */
export const PAYING_CHECKS = [
  'cardPayments',
  'cardTypeInTill',
  'paymentTables',
  'receiptEmailsOff',
] as const
export type PayingCheck = (typeof PAYING_CHECKS)[number]

/** The checks only the owner can say are done (the platform cannot read them). */
export const OWNER_TICKS = ['cardTypeInTill', 'receiptEmailsOff'] as const
export type OwnerTick = (typeof OWNER_TICKS)[number]

/**
 * Ticks that are a note to the owner and **not** a check: they are never in `PAYING_CHECKS`, never
 * in `payingReadiness`'s `missing`, and nothing is held back for want of one.
 *
 * `publicDetails` is the venue's public details at the provider (#883, D189 point 5a). The provider
 * itself does not require them, so they never appear in its `requirements` and **nothing in our
 * code can read whether they are there**: the owner's word is the only source there is, and an
 * untouched tick means "not said", never "not done".
 */
export const OWNER_NOTE_TICKS = ['publicDetails'] as const
export type OwnerNoteTick = (typeof OWNER_NOTE_TICKS)[number]

/** Every tick the owner can set, of either kind: what `payment_account.tick` accepts. */
export const ALL_OWNER_TICKS = [...OWNER_TICKS, ...OWNER_NOTE_TICKS] as const
export type AnyOwnerTick = (typeof ALL_OWNER_TICKS)[number]

/** Why a venue's account that once took payments does not now (D125 2.4). */
export const LOST_REASONS = ['access_removed', 'account_closed', 'account_restricted'] as const
export type LostReason = (typeof LOST_REASONS)[number]

/** The reasons that end an account for good (D213, D214): only a new account takes payments again. */
export const GONE_REASONS = ['access_removed', 'account_closed'] as const
export type GoneReason = (typeof GONE_REASONS)[number]

/** `reason` when it ends the account for good, or null: a restricted account can come back. */
export function goneReason(reason: LostReason | null): GoneReason | null {
  return reason === 'access_removed' || reason === 'account_closed' ? reason : null
}

/**
 * Who ticked a check and when: the actor as the provenance columns write it. The stored shapes are
 * read with `z.looseObject` (an unknown key is kept and written back as it was) and every field
 * has its own `.catch`: a key a later version adds, or one bad value, must not make this reader
 * drop the whole row and save the reset, which would lose the owner's ticks and the mark that
 * Restro's access was taken away.
 */
export const TickSchema = z.looseObject({
  at: z.iso.datetime({ offset: true }),
  by: z.string().min(1).max(140),
})
export type Tick = z.output<typeof TickSchema>

/** A tick as stored, or "not done" when what is stored is not a tick. */
const StoredTick = TickSchema.nullable().default(null).catch(null)

/** Nothing ticked. Named once, so a tick added later cannot be forgotten in one of the three places. */
const NO_TICKS = { cardTypeInTill: null, receiptEmailsOff: null, publicDetails: null } as const

/**
 * An account the venue used before the one its row names now (D213 §3). `removedAt` is when the
 * provider said the venue took Restro's access to it away, or null while that was never said.
 * `removedSeq` is that removal's Log entry (#1290), null for one from before the link existed.
 */
export const EarlierAccountSchema = z.looseObject({
  providerKind: z.string().min(1).max(32),
  accountRef: z.string().min(1).max(255),
  removedAt: z.iso.datetime({ offset: true }).nullable().default(null).catch(null),
  removedSeq: z.number().int().positive().nullable().default(null).catch(null),
})
export type EarlierAccount = z.output<typeof EarlierAccountSchema>

/** `payment_accounts.checks` as stored. A key left out is "not done" or "none". */
export const AccountChecksSchema = z.looseObject({
  /** The provider allowed card payments when it was last read. */
  cardPayments: z.boolean().default(false).catch(false),
  /** The provider's own words for what it still asks of the owner, as last read. */
  missing: z.array(z.string().min(1).max(200)).max(100).default([]).catch([]),
  /** Set while the account is `lost_access`: whether it can come back by itself. */
  lostReason: z.enum(LOST_REASONS).nullable().default(null).catch(null),
  /**
   * The Log entry of that loss (#1290), which every payment it stopped or ended points at. Set and
   * cleared with `lostReason`; null for a loss from before the link existed.
   */
  lostSeq: z.number().int().positive().nullable().default(null).catch(null),
  /** The guest page's host the venue's wallets should work on (D125 3.6), as the web app named it. */
  guestHost: z.string().min(1).max(253).nullable().default(null).catch(null),
  /** The host registered for wallets on the account so far, or null. */
  domainHost: z.string().min(1).max(253).nullable().default(null).catch(null),
  /**
   * One connecting attempt, while no provider account is recorded: set when `connect` starts the
   * attempt and used for the provider's idempotency key, so a repeat press (or one after a
   * timeout, or after the owner's tick) asks for the same account again, not a second one.
   */
  connectAttempt: z.string().min(1).max(64).nullable().default(null).catch(null),
  /**
   * Restro's own account at the provider when this account was connected (#1290): a key that now
   * answers as another one is a fault at Restro. Null until read; then nothing is compared.
   */
  platformRef: z.string().min(1).max(255).nullable().default(null).catch(null),
  /**
   * The slow watch (#1290): when the account last answered a paying call, or was last looked at
   * because none did for a day. A new connection starts without it.
   */
  accessCheckedAt: z.iso.datetime({ offset: true }).nullable().default(null).catch(null),
  /**
   * The accounts left behind by a new connection, oldest first, each with its own removal: a
   * payment still open at one is judged by that account, never by the venue's account now.
   * Backend only (rule 3): no view, Log line or answer names one.
   *
   * Kept here as stored and never cleaned, so whoever writes the checks writes back an entry nobody
   * can read, too: it may be the only mark that a payment's account is gone (#1290).
   * `readEarlierAccounts` reads it.
   */
  earlierAccounts: z
    .unknown()
    .optional()
    .transform((stored) => stored ?? []),
  ticks: z
    .looseObject({
      cardTypeInTill: StoredTick,
      receiptEmailsOff: StoredTick,
      /** A note, not a check (`OWNER_NOTE_TICKS`): read by the settings screen alone. */
      publicDetails: StoredTick,
    })
    .default(NO_TICKS)
    .catch(NO_TICKS),
})
export type AccountChecks = z.output<typeof AccountChecksSchema>

/** Nothing read, nothing ticked: what a new account starts with. */
export const NO_CHECKS: AccountChecks = {
  cardPayments: false,
  missing: [],
  lostReason: null,
  lostSeq: null,
  guestHost: null,
  domainHost: null,
  connectAttempt: null,
  platformRef: null,
  accessCheckedAt: null,
  earlierAccounts: [],
  ticks: { ...NO_TICKS },
}

/** The checks from the stored JSON; anything that does not parse reads as nothing done. */
export function readAccountChecks(stored: unknown): AccountChecks {
  const parsed = AccountChecksSchema.safeParse(stored ?? {})
  return parsed.success ? parsed.data : NO_CHECKS
}

/** The earlier accounts as stored, one by one: a list that is no list is one unreadable entry. */
export function storedEarlierAccounts(checks: AccountChecks): readonly unknown[] {
  const stored = checks.earlierAccounts
  return Array.isArray(stored) ? stored : [stored]
}

/** One stored earlier account, or null when it cannot be read. */
export function readEarlierAccount(entry: unknown): EarlierAccount | null {
  const read = EarlierAccountSchema.safeParse(entry)
  return read.success ? read.data : null
}

/**
 * The accounts the venue used before that can be read. An entry that can't is left out alone, and
 * `unreadable` says there is one: Restro's team is told, and the record stays as it is (#1290).
 */
export function readEarlierAccounts(checks: AccountChecks): {
  readonly accounts: readonly EarlierAccount[]
  readonly unreadable: boolean
} {
  const read = storedEarlierAccounts(checks).map(readEarlierAccount)
  return {
    accounts: read.filter((earlier) => earlier !== null),
    unreadable: read.includes(null),
  }
}

/** The venue's account row, as far as "which account" goes. */
export interface AccountRowRef {
  readonly providerKind: string
  readonly accountRef: string | null
  readonly checks: unknown
}

/**
 * True when the provider said this very account is over for Restro: the venue removed Restro from
 * it (D213 §3) or closed it (D214): the account the row names now, or one the venue used before.
 * Anything else (a 401, a 403, an outage, an account the row never knew) is not a removal.
 */
export function accessRemovedAt(
  row: AccountRowRef | null,
  account: { readonly providerKind: string; readonly accountRef: string },
): boolean {
  if (row === null) return false
  const checks = readAccountChecks(row.checks)
  if (row.providerKind === account.providerKind && row.accountRef === account.accountRef) {
    return goneReason(checks.lostReason) !== null
  }
  return removedEarlier(checks, account) !== undefined
}

/** The earlier account of that name the provider said is over, or none. */
const removedEarlier = (
  checks: AccountChecks,
  account: { readonly providerKind: string; readonly accountRef: string },
) =>
  readEarlierAccounts(checks).accounts.find(
    (earlier) =>
      earlier.providerKind === account.providerKind &&
      earlier.accountRef === account.accountRef &&
      earlier.removedAt !== null,
  )

/** The Log entry of the removal of an earlier account, or null where there is none to name (#1290). */
export function earlierRemovalSeq(
  checks: AccountChecks,
  account: { readonly providerKind: string; readonly accountRef: string },
): number | null {
  return removedEarlier(checks, account)?.removedSeq ?? null
}

/** The states of `payment_accounts.state` (`PAYMENT_ACCOUNT_STATES` in `@restro/db`). */
export type AccountState = 'connecting' | 'connected' | 'lost_access' | 'disconnected'

/**
 * Paying is stopped at the venue: Restro lost the account, or the breaker paused it (#112). One
 * definition, for core's refusal of a capture and for the worker's wait.
 */
export const payingStopped = (account: {
  readonly state: string
  readonly payingPausedAt: Date | null
}): boolean => account.state === 'lost_access' || account.payingPausedAt !== null

/** What the venue's tables say about "payment tables are marked". */
export interface PaymentTableFacts {
  /** Payment tables marked in the venue. */
  readonly paymentTables: number
  /** Queues (a bar, or no bar) with real tables but no payment table of their own. */
  readonly queuesWithoutOne: number
}

/** One check's standing, with where it is decided. */
export interface CheckStanding {
  readonly check: PayingCheck
  readonly passed: boolean
  /** `provider` and `venue` are read; `owner` is the owner's tick. */
  readonly source: 'provider' | 'venue' | 'owner'
}

/**
 * What can still be missing before paying turns on: D125's four checks, then the venue's legal
 * details (#198, D127 log 1.6) as one more.
 */
export type PayingMissing = PayingCheck | 'legalDetails'

/** Whether paying is on, and what is missing when it is not. */
export interface PayingReadiness {
  /** True only when the account is connected, every check passes and the legal details are complete. */
  readonly on: boolean
  /** D125's four checks in order (the legal details are not one of them: see `missing`). */
  readonly checks: readonly CheckStanding[]
  /** What is not done: the checks not passed in D125's order, then `legalDetails` (#198). */
  readonly missing: readonly PayingMissing[]
  /** The provider's own words for what it still asks of the owner. */
  readonly providerMissing: readonly string[]
}

/**
 * The reading the settings show and `pay.start` obeys (D125 2.3, D127 log 1.6): paying is on only
 * when the account is connected, all four checks pass and the venue's legal details are complete
 * (`readLegalDetails` gave something). Any other state is off. The one predicate: the screen, Pay
 * first, Tonight and `pay.start` all read `on` from here.
 */
export function payingReadiness(input: {
  readonly state: AccountState | null
  readonly checks: AccountChecks
  readonly tables: PaymentTableFacts
  readonly legalDetails: LegalDetails | null
}): PayingReadiness {
  const { checks, tables } = input
  const standings: CheckStanding[] = [
    { check: 'cardPayments', passed: checks.cardPayments, source: 'provider' },
    { check: 'cardTypeInTill', passed: checks.ticks.cardTypeInTill !== null, source: 'owner' },
    {
      check: 'paymentTables',
      passed: tables.paymentTables > 0 && tables.queuesWithoutOne === 0,
      source: 'venue',
    },
    { check: 'receiptEmailsOff', passed: checks.ticks.receiptEmailsOff !== null, source: 'owner' },
  ]
  const missing: PayingMissing[] = standings
    .filter((standing) => !standing.passed)
    .map((s) => s.check)
  if (input.legalDetails === null) missing.push('legalDetails')
  return {
    on: input.state === 'connected' && missing.length === 0,
    checks: standings,
    missing,
    providerMissing: checks.cardPayments ? [] : checks.missing,
  }
}
