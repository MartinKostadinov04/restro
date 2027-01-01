'use server'

// The reads of Tonight's other three screens that the browser asks again (#86): the sent orders
// list and one sent order's sheet, and the Log. Read-only server actions, made with `action()`
// (`@/server/action`), which checks the input, who is asking and the permission; then each reads as
// that signed-in account, and the service read side checks again, by the day it reads. The answers
// to a sent order are `answerSentOrderAction` (actions.ts), not here.
import { idSchema } from '@restro/core'
import { getLocale } from 'next-intl/server'
import { z } from 'zod'

import { READ_FAILED } from '@/service/read-attempt'

import { action } from '../action'
import { loadLog, loadLogEnded, loadSentOrderDetail, loadSentOrders } from './night-load'
import type { LogLineView, LogView, SentDetailView, SentListView } from './night-view'
import { answer, REFUSED, type ReadAnswer, scopeOf } from './read-scope'

/** The event a broken read of the sent orders is logged under. */
const SENT_ORDERS_FAILED = 'tonight_sent_orders_failed'
/** The event a broken read of one sent order is logged under. */
const SENT_ORDER_FAILED = 'tonight_sent_order_failed'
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

/** The service day's sent orders (screen 2), or an earlier day's for the end of the night. */
export const sentOrdersAction = action(
  {
    permission: 'tonight.orders_see',
    alternative: 'records.past',
    input: SentOrders,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ list: SentListView }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: SENT_ORDERS_FAILED,
  },
  ({ input: { venueId: id, ...query } }) =>
    answer<{ list: SentListView }>(SENT_ORDERS_FAILED, async () => {
      const scope = await scopeOf(id)
      if (scope === null) return REFUSED
      return loadSentOrders(scope, {
        ...(query.day === undefined ? {} : { day: query.day }),
        ...(query.search === undefined ? {} : { search: query.search }),
        ...(query.notAddedOnly === undefined ? {} : { notAddedOnly: query.notAddedOnly }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
      })
    }),
)

/** One sent order's sheet: today's, an earlier day's, or one a line of the Log opens (#1243). */
export const sentOrderDetailAction = action(
  {
    permission: 'tonight.orders_see',
    alternative: ['records.past', 'records.log'],
    input: SentOrder,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ detail: SentDetailView | null }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: SENT_ORDER_FAILED,
  },
  ({ input }) =>
    answer<{ detail: SentDetailView | null }>(SENT_ORDER_FAILED, async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      return loadSentOrderDetail(scope, input.sentOrderId)
    }),
)

/** The Log of one service day (screen 3). */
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
