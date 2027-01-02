// The worker's side of "Link Telegram" in the owner's Alerts settings (#87): `POST /internal/telegram`
// on the same private HTTP server as the reveal endpoint, for the web app's server only (same Host
// rule and bearer token). The web app names the signed-in account and its session; `applyService`
// checks it holds `venue.telegram` at the venue with a sign-in of the last 15 minutes (an empty
// `settings.alerts_set`, which changes nothing), and only then does the worker make a link (the
// bot's username is only known here, and so is the signing key) or send the test message.
// A link for a person also compares what both hold, as unlinking does (`refusalToLinkTelegram`).
// The link names whoever makes it, and is asked again when it is used whether they still may.
// Nothing here stores or logs a code or a message.

import { randomUUID } from 'node:crypto'

import { homeLanguage, idSchema } from '@restro/core'
import {
  alertLocale,
  applyService,
  asRestroGiver,
  refusalToLinkTelegram,
  type ServiceContext,
  telegramLinkText,
} from '@restro/core/service'
import { type DbPool, staffMembers, venues, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'

import { sessionIsLive } from '../session-check'
import type { TelegramClient } from './telegram'
import { TelegramError } from './telegram'
import { makeLinkCode } from './telegram-link'

/** Where the endpoint listens. */
export const TELEGRAM_PATH = '/internal/telegram'

/** The largest request body read, in bytes. */
export const MAX_TELEGRAM_BODY_BYTES = 4 * 1024

/** What the web app sends. */
export const TelegramRequestSchema = z.strictObject({
  tenantId: idSchema('tn'),
  venueId: idSchema('vn'),
  actor: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('user'),
      userId: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(256),
    }),
    z.strictObject({
      kind: z.literal('operator'),
      userId: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(256),
    }),
  ]),
  signedInAt: z.iso.datetime({ offset: true }).optional(),
  action: z.enum(['link_group', 'link_person', 'test']),
  /** The person to link, for `link_person`. */
  staffMemberId: idSchema('sm').optional(),
})

/** A request as parsed. */
export type TelegramRequest = z.output<typeof TelegramRequestSchema>

/** What the endpoint answers. */
export type TelegramApiAnswer =
  | {
      readonly status: 'accepted'
      /** The link to open, for the two link actions. */
      readonly url?: string
      /** When the link ends (ISO), for the two link actions. */
      readonly expiresAt?: string
    }
  | { readonly status: 'refused'; readonly code: string }

/** What the endpoint needs. */
export interface TelegramApiDeps {
  readonly pool: DbPool
  readonly telegram: TelegramClient
  /** The link-signing secret (`linkSecretOf`: the bot's token, never the service token). */
  readonly secret: string
  readonly now: () => Date
}

/** Makes the handler: the bot's username is asked once and kept. */
export function createTelegramApi(
  deps: TelegramApiDeps,
): (request: TelegramRequest) => Promise<TelegramApiAnswer> {
  let username: string | null = null

  async function bot(): Promise<string> {
    username ??= (await deps.telegram.getMe()).username
    return username
  }

  return async (request) => {
    if (!(await sessionIsLive(deps.pool, request.actor))) {
      return { status: 'refused', code: 'session_unknown' }
    }
    const context: ServiceContext = {
      tenantId: request.tenantId,
      venueId: request.venueId,
      origin: 'staff',
      actor: request.actor,
      jobId: `telegram-api-${randomUUID()}`,
      ...(request.signedInAt === undefined ? {} : { signedInAt: new Date(request.signedInAt) }),
    }
    // The right to change alert settings, with a fresh sign-in: nothing is changed by this.
    const { result } = await applyService(
      deps.pool,
      { type: 'settings.alerts_set', changes: {} },
      context,
    )
    if (result.status === 'refused') return { status: 'refused', code: result.code }

    try {
      if (request.action === 'test') return await test(request)
      if (request.action === 'link_person') {
        if (request.staffMemberId === undefined) return { status: 'refused', code: 'invalid' }
        const refusal = await refusalToLinkTelegram(deps.pool, {
          tenantId: context.tenantId,
          venueId: context.venueId,
          actor: request.actor,
          signedInAt: context.signedInAt,
          staffMemberId: request.staffMemberId,
        })
        if (refusal !== null) return { status: 'refused', code: refusal }
      }
      const madeBy = await makerOf(request)
      if (madeBy === null) return { status: 'refused', code: 'permission_denied' }
      const now = deps.now()
      const code = makeLinkCode(deps.secret, {
        venueId: request.venueId,
        madeBy,
        ...(request.action === 'link_person' && request.staffMemberId !== undefined
          ? { purpose: 'person', staffMemberId: request.staffMemberId }
          : { purpose: 'group' }),
        now,
      })
      const param = request.action === 'link_group' ? 'startgroup' : 'start'
      return {
        status: 'accepted',
        url: `https://t.me/${await bot()}?${param}=${code}`,
        expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
      }
    } catch (error) {
      if (error instanceof TelegramError) return { status: 'refused', code: 'telegram_failed' }
      throw error
    }
  }

  /** Whoever asks, as a link names them; null for an account of nobody in the team. */
  async function makerOf({ tenantId, actor }: TelegramRequest): Promise<string | null> {
    if (actor.kind === 'operator') return asRestroGiver(actor.userId)
    const [person] = await withTenant(deps.pool, tenantId, (tx) =>
      tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(eq(staffMembers.userId, actor.userId), isNull(staffMembers.archivedAt))),
    )
    return person?.id ?? null
  }

  async function test(request: TelegramRequest): Promise<TelegramApiAnswer> {
    const [venue] = await withTenant(deps.pool, request.tenantId, (tx) =>
      tx
        .select({
          name: venues.name,
          defaultLocale: venues.defaultLocale,
          settings: venues.settings,
        })
        .from(venues)
        .where(eq(venues.id, request.venueId)),
    )
    const chatId = (
      venue?.settings as { ordering?: { telegramChatId?: string | null } } | undefined
    )?.ordering?.telegramChatId
    if (venue === undefined || chatId === undefined || chatId === null) {
      return { status: 'refused', code: 'no_group' }
    }
    await deps.telegram.sendMessage(
      chatId,
      telegramLinkText(alertLocale(homeLanguage(venue)), 'test', venue.name),
    )
    return { status: 'accepted' }
  }
}
