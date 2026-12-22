// The guest's card step on a song request or a greeting, for the integration tests of
// `core/service/songs`: what the worker writes down once the provider has made the hold, and what it
// writes down when the provider answers. A paid request reaches the DJ only once this has happened
// (D207), so a test that asks as paid and expects the DJ says so by calling `confirmCard`.
//
// Everything here goes through the worker's own commands, never a write of its own: what a test then
// reads is what the service path left.
import { randomUUID } from 'node:crypto'
import type { ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import type { ServiceResult } from '../results'

/** One guest's payment behind a request, as the card step needs it. */
export interface GuestCard {
  readonly id: string
  readonly amountMinor: number
  readonly currency: string
  readonly state: string
  readonly ref: string | null
}

/** Runs one worker command and answers what it answered, refused or not. */
export async function workerRuns(
  world: ServiceWorld,
  command: Record<string, unknown>,
): Promise<ServiceResult> {
  const worker: ServiceContext = {
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `worker-${randomUUID()}`,
  }
  return (await applyService(world.app, command, worker)).result
}

async function workerDoes(world: ServiceWorld, command: Record<string, unknown>) {
  const result = await workerRuns(world, command)
  if (result.status !== 'accepted') {
    throw new Error(`${String(command.type)} refused: ${JSON.stringify(result)}`)
  }
}

/** The payment behind this guest's own ask on a request. */
export async function cardOf(
  world: ServiceWorld,
  songRequestId: string,
  sessionHash: string,
): Promise<GuestCard> {
  const { rows } = await world.owner.query(
    `select p.id, p.amount_minor::int as amount, p.currency, p.state, p.provider_payment_ref as ref
       from restro.payments p
       join restro.song_supports s on s.tenant_id = p.tenant_id and s.payment_id = p.id
      where s.song_request_id = $1 and s.guest_session_hash = $2`,
    [songRequestId, sessionHash],
  )
  const row = rows[0]
  if (row === undefined) throw new Error(`no payment of this guest's on ${songRequestId}`)
  return {
    id: row.id,
    amountMinor: row.amount,
    currency: row.currency,
    state: row.state,
    ref: row.ref,
  }
}

/** The provider made the hold and this guest's card form is open. */
export async function openCardForm(
  world: ServiceWorld,
  songRequestId: string,
  sessionHash: string,
): Promise<GuestCard> {
  const card = await cardOf(world, songRequestId, sessionHash)
  if (card.state !== 'priced') return card
  await workerDoes(world, {
    type: 'songs.hold_created',
    paymentId: card.id,
    providerPaymentRef: `sim_${randomUUID().replaceAll('-', '')}`,
    formValues: { clientSecret: 'sim-secret' },
  })
  return await cardOf(world, songRequestId, sessionHash)
}

/** The provider's reading of a hold for exactly this payment's amount. */
export const heldReading = (card: GuestCard) => ({
  type: 'songs.hold_checked',
  paymentId: card.id,
  reading: {
    // A payment whose hold call had no answer carries no reference; the reading still names one.
    ref: card.ref ?? 'sim_unanswered',
    status: 'held',
    needsGuestAction: false,
    currency: card.currency,
    amountMinor: card.amountMinor,
    heldMinor: card.amountMinor,
    capturedMinor: 0,
    captureBefore: null,
    threeDs: null,
    authorisationCode: null,
    // No card key: the same-card rule then compares nothing (#747).
    cardKey: null,
  },
})

/** This guest finished the card form: the hold stands, and so does what they asked for (D207). */
export async function confirmCard(
  world: ServiceWorld,
  songRequestId: string,
  sessionHash: string,
): Promise<GuestCard> {
  const card = await openCardForm(world, songRequestId, sessionHash)
  await workerDoes(world, heldReading(card))
  return await cardOf(world, songRequestId, sessionHash)
}

/**
 * `confirmCard` where this guest's ask opened a payment, and nothing where it opened none: a free
 * ask, or a tap on a song the DJ already has (D200), stands from the moment it is made.
 */
export async function confirmCardIfPaid(
  world: ServiceWorld,
  songRequestId: string,
  sessionHash: string,
): Promise<void> {
  const { rows } = await world.owner.query(
    `select 1 from restro.song_supports
      where song_request_id = $1 and guest_session_hash = $2 and payment_id is not null`,
    [songRequestId, sessionHash],
  )
  if (rows.length > 0) await confirmCard(world, songRequestId, sessionHash)
}

/** This guest's hold ended with nothing taken, for the reason the worker would write. */
export async function endCard(
  world: ServiceWorld,
  songRequestId: string,
  sessionHash: string,
  reason: string,
): Promise<void> {
  const card = await cardOf(world, songRequestId, sessionHash)
  await workerDoes(world, { type: 'songs.release_hold', paymentId: card.id, reason })
}
