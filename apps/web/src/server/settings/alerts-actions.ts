'use server'

// The Alerts section's server actions (#87): who gets alerts on their phone (`venue.alerts`) and the
// Telegram group (`venue.telegram`), through `settings.alerts_set` (a `record` Log entry and a
// sign-in of the last 15 minutes); a person's Telegram id is unlinked through `staff.link_telegram`
// (`people.edit`); a link to open and the test message come from the worker (it holds the bot),
// which asks `venue.telegram` too.
import { idSchema } from '@restro/core'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { revealConfig } from '../reveal'
import { qrSvg } from '../tables/qr-image'
import { askTelegram, type TelegramAsk } from '../telegram-link'
import { inSettingsScope, refusedSettings, runSettingsCommand, type SettingsResult } from './scope'

const venueId = idSchema('vn')
const staffMemberId = idSchema('sm')

const SetRecipients = z.strictObject({
  venueId,
  userIds: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)).max(50),
})
const OnVenue = z.strictObject({ venueId })
const OnPerson = z.strictObject({ venueId, staffMemberId })

/** A link to open (and when it ends), or a refusal. */
export type LinkResult =
  | {
      readonly ok: true
      readonly url: string
      readonly expiresAt: string
      /** The link as a QR code (SVG), for a person's link to scan; null for the group's. */
      readonly svg: string | null
    }
  | { readonly ok: false; readonly error: string }

/** A link that may not be made, as the screen reads it. */
const refusedLink = (why: readonly Refusal[]): LinkResult => {
  const said = refusedSettings(why)
  return { ok: false, error: said.ok ? 'failed' : said.error }
}

/** Chooses whose installed devices get the venue's alerts. */
export const setRecipientsAction = action(
  {
    permission: 'venue.alerts',
    input: SetRecipients,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'settings.alerts_set',
        changes: { alertRecipientUserIds: input.userIds },
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** The venue forgets its Telegram group (the bot stays in it until someone removes it there). */
export const unlinkGroupAction = action(
  {
    permission: 'venue.telegram',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'settings.alerts_set',
        changes: { telegramChatId: null },
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** A person's Telegram is unlinked: they can no longer press Done in the group. */
export const unlinkPersonAction = action(
  {
    permission: 'people.edit',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await runSettingsCommand(scope, {
        type: 'staff.link_telegram',
        staffMemberId: input.staffMemberId,
        telegramUserId: null,
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** Asks the worker for something Telegram: a link to open, or the test message. */
async function ask(
  venue: string,
  request: TelegramAsk,
): Promise<SettingsResult<{ url?: string; expiresAt?: string }>> {
  return inSettingsScope(venue, async (scope) => {
    const reply = await askTelegram(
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
      request,
    )
    return reply.ok
      ? ({
          ok: true,
          details: {},
          ...(reply.url === undefined ? {} : { url: reply.url }),
          ...(reply.expiresAt === undefined ? {} : { expiresAt: reply.expiresAt }),
        } as const)
      : ({ ok: false, error: reply.error } as const)
  }) as Promise<SettingsResult<{ url?: string; expiresAt?: string }>>
}

/** The link that adds the bot to the venue's Telegram group (`t.me/<bot>?startgroup=…`). */
export const linkGroupAction = action(
  {
    permission: 'venue.telegram',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedLink,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<LinkResult> =>
    linkOf(await ask(input.venueId, { action: 'link_group' }), false),
)

/** The link a person opens on their phone to link their Telegram (`t.me/<bot>?start=…`). */
export const linkPersonAction = action(
  {
    permission: 'venue.telegram',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedLink,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<LinkResult> =>
    linkOf(
      await ask(input.venueId, { action: 'link_person', staffMemberId: input.staffMemberId }),
      true,
    ),
)

/** Sends the test message to the linked group. */
export const testTelegramAction = action(
  {
    permission: 'venue.telegram',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => ask(input.venueId, { action: 'test' }),
)

async function linkOf(
  result: SettingsResult<{ url?: string; expiresAt?: string }>,
  withQr: boolean,
): Promise<LinkResult> {
  if (!result.ok) return { ok: false, error: result.error }
  if (result.url === undefined || result.expiresAt === undefined) {
    return { ok: false, error: 'telegram_failed' }
  }
  return {
    ok: true,
    url: result.url,
    expiresAt: result.expiresAt,
    svg: withQr ? await qrSvg(result.url) : null,
  }
}
