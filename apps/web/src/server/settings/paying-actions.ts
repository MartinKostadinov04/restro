'use server'

// The Paying section's account actions (#109; the screens are #116, at
// `/venues/<id>/ordering/settings?section=paying`).
// Each is a person's settings change with a permission of its own (`account.connect`,
// `account.minimum`, `account.legal`, `account.pay_first`, `tables.pay_first`) and a sign-in of the
// last 15 minutes (D125 2.2), refused `sign_in_again` otherwise and worded by the screen. The provider is the
// worker's alone: connecting, refreshing the link and reading the account back on return ask it over
// the private network, and only the provider's hosted onboarding address comes back to the browser
// (no key, no account id). Disconnecting and the owner's ticks of the checks Restro cannot read
// (D125 2.3) are service commands, run here as the signed-in person.
import { ALL_OWNER_TICKS, CURRENCIES, type Currency, idSchema } from '@restro/core'
import { PayFirstChangeSchema, readPayingConnection } from '@restro/core/service'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { paymentsEnv } from '../../connectors/notices'
import { onboardingAddress } from '../../connectors/onboarding'
import { providerOf } from '../../connectors/providers'
import { askConnection, type ConnectionAsk } from '../payments-connection'
import { revealConfig } from '../reveal'
import { getVenue } from '../venues'
import { queueBookingFile } from './booking-file'
import { payingInstallation, payingReturnAddress } from './paying-addresses'
import { inSettingsScope, refusedSettings, runSettingsCommand, type SettingsResult } from './scope'

const venueId = idSchema('vn')
const OnVenue = z.strictObject({ venueId })
const Tick = z.strictObject({ venueId, check: z.enum(ALL_OWNER_TICKS), done: z.boolean() })

/** The onboarding address to open, or a refusal. */
export type ConnectLinkResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string }

/** A link that may not be made, as the screen reads it. */
const refusedLink = (why: readonly Refusal[]): ConnectLinkResult => {
  const said = refusedSettings(why)
  return { ok: false, error: said.ok ? 'failed' : said.error }
}

/** Asks the worker something about the venue's account, as the signed-in person. */
async function ask(
  venue: string,
  build: (where: { base: string; guestHost: string }, venueId: string) => ConnectionAsk,
): Promise<SettingsResult<{ url?: string; state?: string }>> {
  return inSettingsScope(venue, async (scope) => {
    const where = payingInstallation()
    if (where === null) return { ok: false, error: 'no_address' } as const
    const reply = await askConnection(
      revealConfig(),
      {
        tenantId: scope.tenantId,
        venueId: scope.venueId,
        actor: {
          userId: scope.userId,
          sessionId: scope.sessionId,
          signedInAt: scope.signedInAt,
          operator: scope.operator,
        },
      },
      build(where, scope.venueId),
    )
    if (!reply.ok) return { ok: false, error: reply.error } as const
    revalidateVenueScreens(scope.venueId)
    return {
      ok: true,
      details: {},
      ...(reply.url === undefined ? {} : { url: reply.url }),
      ...(reply.state === undefined ? {} : { state: reply.state }),
    } as const
  }) as Promise<SettingsResult<{ url?: string; state?: string }>>
}

/**
 * Connect, refresh the link, or "Reconnect": the provider's hosted onboarding address to send the
 * owner to. The same action serves all three; the account's state decides what the worker does.
 */
export const startConnectionAction = action(
  {
    permission: 'account.connect',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedLink,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<ConnectLinkResult> => {
    const result = await ask(input.venueId, (where, id) => ({
      action: 'start',
      returnUrl: payingReturnAddress(where.base, id, 'return'),
      refreshUrl: payingReturnAddress(where.base, id, 'refresh'),
      guestHost: where.guestHost,
    }))
    if (!result.ok) return { ok: false, error: result.error }
    if (result.url === undefined) return { ok: false, error: 'connection_failed' }
    // A provider whose hosted form is a page of this app (the simulated one, #398) gets that page;
    // every other provider's address goes through untouched.
    const where = payingInstallation()
    const venueId = input.venueId
    return {
      ok: true,
      url:
        where === null
          ? result.url
          : onboardingAddress(
              result.url,
              {
                venueId,
                returnUrl: payingReturnAddress(where.base, venueId, 'return'),
                refreshUrl: payingReturnAddress(where.base, venueId, 'refresh'),
              },
              paymentsEnv(),
            ),
    }
  },
)

/**
 * The owner came back from the provider's form: the account is read back and recorded. `ready`
 * says whether the provider now allows card payments on it (the screen's "connected" or "needs a
 * few more details" toast).
 */
export const finishConnectionAction = action(
  {
    permission: 'account.connect',
    // The return asks no password again (access/action-sign-in).
    act: 'account.return',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult<{ ready: boolean }>> => {
    const read = await ask(input.venueId, (where) => ({
      action: 'return',
      guestHost: where.guestHost,
    }))
    if (!read.ok) return { ok: false, error: read.error }
    const ready = await inSettingsScope(input.venueId, async (scope) => {
      const connection = await readPayingConnection(scope.pool, scope.tenantId, scope.venueId)
      return { ok: true, details: {}, ready: connection.checks.cardPayments } as const
    })
    return { ok: true, details: read.details, ready: ready.ok && 'ready' in ready && ready.ready }
  },
)

/** Stops Restro using the account; refused while any payment of the venue is not final. */
export const disconnectPayingAction = action(
  {
    permission: 'account.connect',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, { type: 'payment_account.disconnect' })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** The owner says a check Restro cannot read is done (or takes it back). */
export const tickPayingCheckAction = action(
  {
    permission: 'account.connect',
    input: Tick,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'payment_account.tick',
        check: input.check,
        done: input.done,
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

const Save = z.strictObject({
  venueId,
  /** The smallest card payment in minor units, or null for the provider's. */
  changes: z.strictObject({ minCardMinor: z.number().int().nullable() }),
})
const SaveLegal = z.strictObject({ venueId, legalDetails: z.unknown() })

/**
 * Saves the smallest card payment (#104). The provider's smallest charge is the server's to name,
 * from the venue's own account (or this deployment's provider before it connects), never the
 * browser's. The service path refuses a value below it or above €1,000.
 */
export const savePayingAction = action(
  {
    permission: 'account.minimum',
    input: Save,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const venue = await getVenue(scope.tenantId, scope.venueId)
      if (venue === null) return { ok: false, error: 'venue_missing' } as const
      const connection = await readPayingConnection(scope.pool, scope.tenantId, scope.venueId)
      const currency = CURRENCIES.find((c): c is Currency => c === venue.currency) ?? 'EUR'
      const provider = providerOf(connection.providerKind)
      // Without a known provider there is no minimum to hold the amount to: nothing is saved.
      if (provider === null) return { ok: false, error: 'no_provider' } as const
      const result = await runSettingsCommand(scope, {
        type: 'settings.paying_set',
        changes: input.changes,
        providerMinMinor: provider.minimumMinor(currency),
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/**
 * Saves the venue's legal details (#104, #198), or clears them. They need no provider: Settings ›
 * Ordering saves them too, at a venue that offers no paying (#288). Saving or clearing them queues
 * the venue's booking file, which carries the privacy notice address the guest screens and Restro's
 * notice page link (#1136), so it is republished without a menu publish.
 */
export const saveLegalDetailsAction = action(
  {
    permission: 'account.legal',
    input: SaveLegal,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(
        scope,
        {
          type: 'settings.paying_set',
          changes: { legalDetails: input.legalDetails },
          providerMinMinor: 0,
        },
        {
          service: queueBookingFile(scope),
        },
      )
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

const SavePayFirst = z.strictObject({
  venueId,
  /** One change: `itemMode`, `applies`, an area's choice or a table's. */
  change: PayFirstChangeSchema,
})

/**
 * Changes one pay-first setting of the venue (#216): the item default or whether it applies at every
 * table (Settings › Paying). Undo calls it again with the previous value. The service path asks the
 * permission of the change it is given.
 */
export const savePayFirstAction = action(
  {
    permission: 'account.pay_first',
    input: SavePayFirst,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'pay_first.set',
        change: input.change,
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** The same command for an area's, a bar's or a table's own choice (Table manager). */
export const saveTablePayFirstAction = action(
  {
    permission: 'tables.pay_first',
    input: SavePayFirst,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'pay_first.set',
        change: input.change,
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)
