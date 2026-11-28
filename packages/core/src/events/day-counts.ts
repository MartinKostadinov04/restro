// What a service day's guest events add up to (D144 §2; #358): the phone's funnel, counted in one
// pass over the day's rows. A read only: `record.ts` stays the one writer. The table is named here
// and nowhere in `core/service` (`write-targets.test.ts`), which asks for the counts.

import type { ReadTx } from '@restro/db'
import { sql } from 'drizzle-orm'

/** The counts of one day's events. A day with no events gives zeros and an empty object. */
export interface GuestEventCounts {
  readonly menusOpened: number
  readonly itemsOpened: number
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly sendsTried: number
  /** `order.send_attempted` with an outcome other than `ok`. */
  readonly sendsRefused: number
  readonly paysStarted: number
  readonly paysFinished: number
  /** `pay.finished` with an outcome other than `ok`. */
  readonly paysFailed: number
  readonly callsOpened: number
  /** Distinct sittings, so scan-to-send is a rate over sittings and not over taps. */
  readonly sittingsWithMenuOpened: number
  readonly sittingsWithLinesAdded: number
  /** Locale to the number of times it was chosen. */
  readonly languageChosen: Readonly<Record<string, number>>
}

const COUNT_KEYS = [
  'menusOpened',
  'itemsOpened',
  'linesAdded',
  'linesRemoved',
  'sendsTried',
  'sendsRefused',
  'paysStarted',
  'paysFinished',
  'paysFailed',
  'callsOpened',
  'sittingsWithMenuOpened',
  'sittingsWithLinesAdded',
] as const satisfies readonly (keyof GuestEventCounts)[]

/** The day's guest events of one venue, counted: the `(venue_id, service_date, kind)` index serves it. */
export async function guestEventCountsOfDay(
  tx: Pick<ReadTx, 'execute'>,
  venueId: string,
  day: string,
): Promise<GuestEventCounts> {
  const result = await tx.execute<Record<string, unknown>>(sql`
    select
      count(*) filter (where kind = 'menu.opened') as "menusOpened",
      count(*) filter (where kind = 'item.opened') as "itemsOpened",
      count(*) filter (where kind = 'order.line_added') as "linesAdded",
      count(*) filter (where kind = 'order.line_removed') as "linesRemoved",
      count(*) filter (where kind = 'order.send_attempted') as "sendsTried",
      count(*) filter (where kind = 'order.send_attempted' and outcome is distinct from 'ok')
        as "sendsRefused",
      count(*) filter (where kind = 'pay.started') as "paysStarted",
      count(*) filter (where kind = 'pay.finished') as "paysFinished",
      count(*) filter (where kind = 'pay.finished' and outcome is distinct from 'ok')
        as "paysFailed",
      count(*) filter (where kind = 'waiter.call_opened') as "callsOpened",
      count(distinct sitting_id) filter (where kind = 'menu.opened') as "sittingsWithMenuOpened",
      count(distinct sitting_id) filter (where kind = 'order.line_added')
        as "sittingsWithLinesAdded",
      coalesce(
        (select jsonb_object_agg(chosen.locale, chosen.n)
           from (select locale, count(*) as n from restro.guest_events
                  where venue_id = ${venueId} and service_date = ${day}
                    and kind = 'language.chosen' and locale is not null
                  group by locale) chosen),
        '{}'::jsonb) as "languageChosen"
    from restro.guest_events
    where venue_id = ${venueId} and service_date = ${day}`)
  const row = result.rows[0]
  if (row === undefined) throw new Error('the guest event counts query returned no row')
  const language = row.languageChosen as Record<string, number | string>
  return {
    ...(Object.fromEntries(COUNT_KEYS.map((key) => [key, Number(row[key])])) as unknown as Pick<
      GuestEventCounts,
      (typeof COUNT_KEYS)[number]
    >),
    languageChosen: Object.fromEntries(
      Object.entries(language).map(([locale, n]) => [locale, Number(n)]),
    ),
  }
}
