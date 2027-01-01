// What applyService answers (D72): a command is accepted or refused with a code, never a local
// success. The face shows *pending* until this answer, then words the code through the shell's
// strings. A repeat of an action id gets the stored answer (idempotency), so the answer is plain
// data that can be kept on the order row.
//
// Pure: no I/O.

import { z } from 'zod'

import { idSchema } from '../ids'

/**
 * Why a command was refused. The machinery's codes are here; the tickets that build a command add
 * its own (the shared order's are `ORDER_EDIT_REFUSALS`: `order_changed`, `line_held`, …).
 */
export const REFUSAL_CODES = [
  /** The command failed its schema. */
  'invalid_command',
  /** The command may not come from this origin (a guest sending a staff command). */
  'origin_not_allowed',
  /** The actor lacks the command's permission at this venue. */
  'permission_denied',
  /** A staff write on a shared device needs the person's own PIN (D122 §7). */
  'pin_required',
  /** A settings change needs a person's own sign-in, never a PIN (D122 §7). */
  'own_sign_in_required',
  /** A settings change needs the password again: the sign-in is older than 15 minutes (D122 §7). */
  'sign_in_again',
  /** The PIN's person, the shared device or the operator is unknown, archived or revoked. */
  'actor_unknown',
  /** This tenant has no such venue. */
  'venue_missing',
  /** The venue was deleted (archived). */
  'venue_archived',
  /** This venue has no such table. */
  'table_missing',
  /** The table has no open sitting: it is not open for phones (D122 §4). */
  'table_not_open',
  /** A payment table takes payments only: it is never opened for phones (D122 §7, §8). */
  'payment_table',
  /** The table is Not assigned: only a Guest table is opened for phones (D194 §8). */
  'table_not_assigned',
  /** The table or its area is hidden: it has no guest page, so it is not opened for phones (D95). */
  'table_hidden',
  /** The table left the POS's floor and its pause is active: it opens again once it is back (#71). */
  'table_vanished',
  /**
   * It is outside the venue's opening hours: a person confirms that the table is opened all the
   * same (#1338). The details say why, and how many tables Open all would open.
   */
  'outside_hours',
  /** The table is open for phones: close it before it becomes a payment table or leaves Guest. */
  'table_open',
  /** A payment holds this payment table: it cannot stop being one until the payment is done. */
  'payment_table_busy',
  /**
   * It would leave the organisation without an owner who can sign in (D212): make another owner
   * first.
   */
  'last_owner',
  /** The organisation already has an owner: only an owner or Restro's team adds another. */
  'owner_exists',
  /** The person holds no Owner role, so there is none to end. */
  'owner_missing',
  /** A row it needs is locked by another write longer than `lock_timeout`; try again. */
  'busy',
  /** The command exists but its ticket has not built it yet. */
  'not_built',
  /**
   * The command belongs to a module the venue has switched off (D155, #461): Ordering or
   * Reservations. Switch it on in Venue › Settings › Modules.
   */
  'module_off',
  /** A guest's table code is no longer the table's, or the table lost its guest page (D121). */
  'code_retired',
  /** The guest's tap is older than the command allows (30 s for an order edit, D121). */
  'stale_action',
  /** The table edited its order more than 60 times in the last minute (D121, #75). */
  'rate_limited',
  /** The venue has no such payment (#108: a notice about a payment Restro did not make). */
  'payment_missing',
  /** The provider's reading does not match the payment: another provider payment or amount. */
  'payment_mismatch',
  /** The payment is not captured on Restro's side yet; a later reading tries again. */
  'payment_not_captured',
] as const

/** One refusal code. */
export type RefusalCode = (typeof REFUSAL_CODES)[number]

/** Facts an answer may carry for the face: short, flat, never a note or guest data. */
export const ResultDetailsSchema = z.record(
  z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
  z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
)

/** An answer's details. */
export type ResultDetails = z.infer<typeof ResultDetailsSchema>

/**
 * One item whose price is no longer the one the guest saw (D222): our own ids and two unit prices in
 * minor units, options included.
 */
export const PriceChangeSchema = z.strictObject({
  itemId: idSchema('nd'),
  optionIds: z.array(idSchema('nd')),
  /** The price the phone showed. */
  oldMinor: z.int(),
  /** The newest price Restro has read from the POS, or published on a hand-made menu. */
  newMinor: z.int(),
})

/** One item whose price is no longer the one the guest saw. */
export type PriceChange = z.infer<typeof PriceChangeSchema>

/** The answer to one command. `actionId` echoes the command's, when it has one. */
export const ServiceResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('accepted'),
    actionId: z.uuid().nullable(),
    /** A short reference to show (a sent order's code a waiter reads), or null. */
    ref: z.string().max(16).nullable(),
    details: ResultDetailsSchema,
  }),
  z.strictObject({
    status: z.literal('refused'),
    actionId: z.uuid().nullable(),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    details: ResultDetailsSchema,
    /** Only with `price_changed`: every changed item, which the flat details can't hold. */
    priceChanges: z.array(PriceChangeSchema).optional(),
  }),
])

/** The answer to one command. */
export type ServiceResult = z.infer<typeof ServiceResultSchema>

/** An accepted answer. */
export type Accepted = Extract<ServiceResult, { status: 'accepted' }>

/** A refused answer. */
export type Refused = Extract<ServiceResult, { status: 'refused' }>

/** Builds an accepted answer. */
export function accepted(
  actionId: string | null,
  options: { readonly ref?: string | null; readonly details?: ResultDetails } = {},
): Accepted {
  return { status: 'accepted', actionId, ref: options.ref ?? null, details: options.details ?? {} }
}

/**
 * Builds a refused answer. `code` is one of the machinery's codes or a command's own (snake case);
 * `details` carries what the face needs to word it.
 */
export function refused(
  actionId: string | null,
  code: RefusalCode | (string & {}),
  details: ResultDetails = {},
): Refused {
  return { status: 'refused', actionId, code, details }
}
