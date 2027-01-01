// What staff are told when a table's card payment stopped before its close (#1516): the case
// Tonight shows, and the text the venue's Telegram group gets through the worker's real delivery,
// in both languages. Read from the payment's alert, whoever raised it.
import { readTonight, type ServiceContext } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { deliverAlerts } from '../src/alerts/deliver'
import type { TelegramClient } from '../src/alerts/telegram'
import { providerDisplayName } from '../src/connectors'

const VENUE_CHAT = '-1001516'

/** The texts as agreed on the ticket, and the ones that name no charged card. */
const TELEGRAM = {
  en: {
    charged:
      'The bill changed, its payment table was busy or a card was refused, so it stopped before it closed. At least one card was already charged. Restro sends a full refund to each charged card.',
    not_charged:
      'The bill changed, its payment table was busy or the card was refused, so it stopped before it closed. The card was not charged.',
    access_refused: (provider: string) =>
      `Restro’s access was refused by ${provider}. The card was not charged. Take the payment in `,
  },
  bg: {
    charged:
      'Сметката се промени, масата ѝ за плащане беше заета или някоя карта беше отказана, затова плащането спря преди приключване. Поне една карта вече е таксувана. За всяка таксувана карта Restro изпраща връщане на цялата сума.',
    not_charged:
      'Сметката се промени, масата ѝ за плащане беше заета или картата беше отказана, затова плащането спря преди приключване. Картата не е таксувана.',
    access_refused: (provider: string) =>
      `Достъпът на Restro е отказан от ${provider}. Картата не е таксувана. Приемете плащането в `,
  },
} as const

export interface CheckFailedToldDeps {
  /** Read at each call: the suites open their pool and make their venue before their tests. */
  readonly pool: () => DbPool
  readonly query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>
  readonly venue: () => { readonly tenantId: string; readonly venueId: string }
  readonly staff: () => ServiceContext['actor']
}

export function checkFailedTold(deps: CheckFailedToldDeps) {
  const { query } = deps

  const alertOf = async (paymentId: string) => {
    const rows = await query(
      `select id, details->>'providerKind' as provider, telegram_message_ref as ref
         from restro.alerts where subject_id = $1 and kind = 'payment_check_failed'`,
      [paymentId],
    )
    if (rows.length !== 1) throw new Error(`${rows.length} check-failed alerts of ${paymentId}`)
    return rows[0] as { id: string; provider: string | null; ref: string | null }
  }

  /** The text of the group's first message about the alert, sent as new in this language. */
  async function telegramText(paymentId: string, language: 'en' | 'bg'): Promise<string> {
    const { venueId } = deps.venue()
    const sent = new Map<string, string>()
    const telegram: TelegramClient = {
      async sendMessage(chatId, text) {
        sent.set(`${chatId}:${sent.size + 1}`, text)
        return { chatId, messageId: sent.size }
      },
      async editMessage() {},
      async answerCallback() {},
      async getMe() {
        return { username: 'restro_bot' }
      },
      async getUpdates() {
        return []
      },
    }
    const [before] = await query(
      'select settings, default_locale from restro.venues where id = $1',
      [venueId],
    )
    await query(
      `update restro.venues
          set default_locale = $2,
              settings = jsonb_set(settings, '{ordering,telegramChatId}', to_jsonb($3::text))
        where id = $1`,
      [venueId, language === 'bg' ? 'bg_BG' : 'en_US', VENUE_CHAT],
    )
    await query(
      `update restro.alerts set telegram_message_ref = null, details = details - 'delivery'
        where subject_id = $1`,
      [paymentId],
    )
    try {
      await deliverAlerts({
        pool: deps.pool(),
        log: { warn: console.warn, error: console.error },
        now: () => new Date(Date.now() + 5 * 60_000),
        push: null,
        telegram,
        teamChatId: null,
      })
    } finally {
      await query('update restro.venues set settings = $2, default_locale = $3 where id = $1', [
        venueId,
        before?.settings,
        before?.default_locale,
      ])
    }
    const text = sent.get((await alertOf(paymentId)).ref ?? '')
    if (text === undefined) throw new Error('the venue’s group was sent nothing about the payment')
    return text
  }

  /** Which of the agreed texts it is, or the whole text where it is none of them. */
  function caseOf(text: string, language: 'en' | 'bg', provider: string | null): string {
    const [, ...body] = text.split('\n')
    const words = TELEGRAM[language]
    const said = body.join('\n')
    if (said === words.charged) return 'charged'
    if (said === words.not_charged) return 'not_charged'
    const refused = words.access_refused(providerDisplayName(provider) ?? '')
    return said.startsWith(refused) ? 'access_refused' : text
  }

  /** What the open alert of this payment says on Tonight and in the venue's group. */
  return async function told(paymentId: string) {
    const night = await readTonight(deps.pool(), { ...deps.venue(), actor: deps.staff() })
    if (!night.ok) throw new Error(night.code)
    const alert = night.tonight.alerts.find(
      (one) => one.kind === 'payment_check_failed' && one.subjectId === paymentId,
    )
    const { provider } = await alertOf(paymentId)
    return {
      tonight: alert?.checkFailed,
      en: caseOf(await telegramText(paymentId, 'en'), 'en', provider),
      bg: caseOf(await telegramText(paymentId, 'bg'), 'bg', provider),
    }
  }
}

/** The same case in both places; Telegram has no text of its own for a removed account. */
export const toldEverywhere = (
  tonight: 'charged' | 'not_charged' | 'access_refused' | 'access_removed',
) => {
  const telegram = tonight === 'access_removed' ? 'not_charged' : tonight
  return { tonight, en: telegram, bg: telegram }
}
