'use server'

// The reads of Tonight's other three screens that the browser asks again (#86): the sent orders
// list and one sent order's sheet, and the Log. Read-only server actions: each checks its input
// with Zod, finds who is asking (`requireTenant`: the tenant is the person's organisation, never
// the request's) and that the venue is theirs, then reads as that signed-in account; the service
// read side checks the permission again. The answers to a sent order are `answerSentOrderAction`
// (actions.ts), not here. The Log and those payments go through the wrapper (`@/server/action`),
// which does all of that before the read and asks for `records.log`.
import { idSchema } from '@restro/core'
import { getLocale } from 'next-intl/server'
import { z } from 'zod'

import { READ_FAILED } from '@/service/read-attempt'

import { action } from '../action'
import { loadLog, loadLogEnded, loadSentOrderDetail, loadSentOrders } from './night-load'
import type { LogLineView, LogView, SentDetailView, SentListView } from './night-view'
import { answer, REFUSED, type ReadAnswer, scopeOf } from './read-scope'

/** The event a broken read of the Log is logged under. */
const LOG_FAILED = 'tonight_log_failed'
/** The event a broken read of what a stop ended is logged under. */
const LOG_ENDED_FAILED = 'tonight_log_ended_failed'

const venueId = idSchema('vn')
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const search = z.string().max(60)
const limit = z.int().min(1).max(2000)
/** A line of the Log, by its number. */
const seq = z.int().positive()

const SentOrders = z.strictObject({
  venueId,
  day: day.optional(),
  search: search.optional(),
  notAddedOnly: z.boolean().optional(),
  limit: limit.optional(),
})
const SentOrder = z.strictObject({ venueId, sentOrderId: idSchema('so') })
const Log = z.strictObject({
  venueId,
  day: day.optional(),
  search: search.optional(),
  group: z.string().max(20).optional(),
  limit: limit.optional(),
  reach: seq.optional(),
})
const Ended = z.strictObject({ venueId, seq })

/** The service day's sent orders (screen 2), or a day's for the end of the night. */
export async function sentOrdersAction(
  input: unknown,
): Promise<ReadAnswer<{ list: SentListView }>> {
  const parsed = SentOrders.safeParse(input)
  if (!parsed.success) return REFUSED
  const { venueId: id, ...query } = parsed.data
  return answer('tonight_sent_orders_failed', async () => {
    const scope = await scopeOf(id)
    if (scope === null) return REFUSED
    return loadSentOrders(scope, {
      ...(query.day === undefined ? {} : { day: query.day }),
      ...(query.search === undefined ? {} : { search: query.search }),
      ...(query.notAddedOnly === undefined ? {} : { notAddedOnly: query.notAddedOnly }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    })
  })
}

/** One sent order's sheet. */
export async function sentOrderDetailAction(
  input: unknown,
): Promise<ReadAnswer<{ detail: SentDetailView | null }>> {
  const parsed = SentOrder.safeParse(input)
  if (!parsed.success) return REFUSED
  return answer('tonight_sent_order_failed', async () => {
    const scope = await scopeOf(parsed.data.venueId)
    if (scope === null) return REFUSED
    return loadSentOrderDetail(scope, parsed.data.sentOrderId)
  })
}

/** The Log of one service day (screen 3), for those who hold `log.view`. */
export const logAction = action(
  {
    permission: 'records.log',
    input: Log,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ log: LogView }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: LOG_FAILED,
  },
  ({ input: { venueId: id, ...query } }) =>
    answer<{ log: LogView }>(LOG_FAILED, async () => {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      const locale = (await getLocale()) === 'en' ? 'en' : 'bg'
      return loadLog(scope, {
        locale,
        ...(query.day === undefined ? {} : { day: query.day }),
        ...(query.search === undefined ? {} : { search: query.search }),
        ...(query.group === undefined ? {} : { group: query.group }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(query.reach === undefined ? {} : { reach: query.reach }),
      })
    }),
)

/** The payments one line of the Log ended (#1290): the same reader, and the same reach, as the Log. */
export const logEndedAction = action(
  {
    permission: 'records.log',
    input: Ended,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ rows: readonly LogLineView[] }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: LOG_ENDED_FAILED,
  },
  ({ input }) =>
    answer<{ rows: readonly LogLineView[] }>(LOG_ENDED_FAILED, async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      const locale = (await getLocale()) === 'en' ? 'en' : 'bg'
      return loadLogEnded(scope, { locale, seq: input.seq })
    }),
)
