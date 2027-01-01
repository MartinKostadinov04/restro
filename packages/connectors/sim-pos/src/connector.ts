// The service connector over the simulated POS's wire (#68; spec #64, Implementation Decisions
// 1): the first implementation of the whole seam, so the platform can be built and tested
// against it before any real POS is wired. It only does what the POS lets it (its switches'
// capabilities), the safest way: it reads before it writes, writes once, and never retries.
//
//   - One deadline per step, from the platform's timings: a step that runs out is `unknown`
//     (a write) or incomplete (a read), never refused (D115).
//   - A list is read page by page and checked against the count the POS states: a failed or
//     short page makes the whole reading incomplete (rule 6).
//   - Every POS id leaves inside a PosRef (rule 3); money is minor units through the money
//     module, from the exact text of each JSON number (rule 8).
//   - Writes go through `./write` only (D110); an undefined behaviour of the POS (501), or a
//     request it calls malformed, throws: that is a bug here, never a guess.
//   - Every call on the wire takes its place in the login's per-second budget first (`ctx.pace`).
//     The simulated POS answers a rate limit `busy` before it does anything (its engine checks
//     the limit first; test-POS design §2.6 lists `busy` among the refusals), so here, and only
//     here, that answer is a definite "no": nothing was written. No other POS is assumed to do so.

import {
  addMinor,
  type Currency,
  chooseTargetBill,
  closeAdvanceRefusal,
  closeAsReadRefusal,
  closePaymentsRefusal,
  decimalToMinor,
  type Floor,
  type FloorBar,
  type FloorTable,
  type IsolatedHandle,
  minorToDecimal,
  type PayAndCloseResult,
  type PosBill,
  type PosRef,
  posRef,
  type Reading,
  type Refusal,
  type RefusalCode,
  type RefusalScope,
  type ServiceConnector,
  type ServiceContext,
  safeReceiptFile,
  samePosRef,
  signedMinorToDecimal,
  subtractMinor,
  sumSignedMinor,
  type TableBills,
} from '@restro/core'
import { z } from 'zod'

import { type Sent, type SimClient, type SimTransport, segment, simClient } from './client'
import { capabilitiesOf, type SimSwitches } from './switches'
import * as write from './write'

export const SIM_KIND = 'sim'

export interface SimPosConnectorOptions {
  readonly transport: SimTransport
  readonly login: { readonly user: string; readonly password: string }
  /** The simulated POS's switches: the connector declares what they allow. */
  readonly switches: SimSwitches
  readonly currency?: Currency
  /** The logins whose rows read as Restro's (`whoEnteredLine`). Default: this login. */
  readonly restroLogins?: readonly string[]
  /**
   * The POS's tip article: a tip on close is one row of it (`tipAsLine`, Q41; D127's tip line in
   * group А). Without it `recordTipOnClose` is not declared, whatever the switches allow.
   */
  readonly tipItem?: string
  /**
   * The venue's part-payment article (ЧАСТИЧНИ ПЛАЩАНИЯ, D175), set up by the venue in its POS:
   * a prepayment's receipt is one row of it (`prepaymentSale`, M1). Without it
   * `prepaymentReceipt` is not declared, whatever the switches allow. A booking's advance taken
   * off a bill on close is one row of it at minus the advance (`prepaymentDiscountOnClose`, M4,
   * D181): without it `advanceDiscountOnClose` is not declared either.
   */
  readonly partPaymentItem?: string
}

/** A POS answer the connector cannot take: an undefined behaviour, a malformed request, or a shape it doesn't know. */
export class SimPosConnectorError extends Error {
  override name = 'SimPosConnectorError'
  constructor(
    readonly code: 'undefined_behaviour' | 'bad_request' | 'unexpected_answer',
    detail: string,
  ) {
    super(detail)
  }
}

// ---------------------------------------------------------------------------------------------
// Answer shapes (every JSON number arrives as its source text)

const Id = z.string().min(1).max(200)
const Count = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number)
const Money = z
  .string()
  .regex(/^(0|[1-9]\d*)(\.\d+)?$/)
  .transform((text) => decimalToMinor(text))

const PageShape = z.object({ page: Count, pages: Count, count: Count, items: z.array(z.unknown()) })
const TableItem = z.object({
  id: Id,
  number: z.string().min(1),
  hall: z.string().min(1),
  bar: Id.optional(),
})
const BarItem = z.object({ id: Id, name: z.string().min(1) })
// A row's amount is the POS's own and may be below 0: a booking's advance taken off on a close is
// one row of the part-payment article at minus the advance (D181).
const SignedMoney = z
  .string()
  .regex(/^-?(0|[1-9]\d*)(\.\d+)?$/)
  .transform((text) =>
    text.startsWith('-') ? 0 - decimalToMinor(text.slice(1)) : decimalToMinor(text),
  )
const BillItem = z.object({ id: Id, total: Money, paid: Money })
const ClosedBillItem = BillItem.extend({
  receipt: z.string().min(1).max(200).optional(),
  // Each payment the close took, with the caller's reference (Q20). Any caller's are read back;
  // closeProof matches only the references Restro sent.
  payments: z.array(z.object({ ref: z.string().nullable().optional() })).optional(),
})
/** What an article costs or an option adds, now (Q43): an option may take something off. */
const PriceItem = z.object({ kind: z.enum(['article', 'option']), id: Id, price: SignedMoney })
const RowItem = z.object({
  id: Id,
  article: Id,
  name: z.string(),
  quantity: z.string(),
  amount: SignedMoney,
  by: z.string().optional(),
  at: z.string().optional(),
  ref: z.string().nullable().optional(),
})
const AddAnswer = z.object({ bill: Id, opened: z.boolean() })
const MoveAnswer = z.object({ bill: Id })
const CloseAnswer = z.object({
  bill: Id,
  receipt: z.string().min(1).optional(),
  electronicReceipt: z.enum(['issued', 'not_issued']).optional(),
  // Checked on its own (`safeReceiptFile`): a bad file never fails a finished close.
  receiptFile: z.unknown().optional(),
})
const PingAnswer = z.object({ mode: z.enum(['live', 'training']).optional() })
const ErrorAnswer = z.object({
  error: z.string(),
  detail: z.string().optional(),
  line: Count.optional(),
})

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new SimPosConnectorError('unexpected_answer', `${what}: ${parsed.error.message}`)
  }
  return parsed.data
}

// ---------------------------------------------------------------------------------------------
// From an answer to an outcome

type Failure =
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'unknown'; readonly reason: string }

function refusal(
  code: RefusalCode,
  scope: RefusalScope,
  detail: string | null,
  line: number | null = null,
): { readonly kind: 'refused'; readonly refusal: Refusal } {
  const index = scope === 'line' ? line : null
  // A line refusal must name its line; where the POS named none, it reaches the bill.
  const reach: RefusalScope = scope === 'line' && index === null ? 'bill' : scope
  return {
    kind: 'refused',
    refusal: { code, scope: reach, line: index, detail: detail?.slice(0, 500) ?? null },
  }
}

/** A definite refusal where the POS said one; else `unknown`. Throws on what is our bug. */
function failureOf(sent: Sent): Failure {
  if (sent.kind === 'lost') return { kind: 'unknown', reason: sent.reason }
  if (sent.kind === 'not_left') return refusal('busy', 'bill', 'the call never left: no room left')
  const body = ErrorAnswer.safeParse(sent.body)
  const error = body.success ? body.data.error : 'unreadable'
  const detail = body.success ? (body.data.detail ?? null) : null
  const line = body.success ? (body.data.line ?? null) : null
  switch (sent.status) {
    case 501:
      throw new SimPosConnectorError('undefined_behaviour', detail ?? 'undefined behaviour')
    case 400:
    case 404:
      throw new SimPosConnectorError('bad_request', `${sent.status} ${error}: ${detail ?? ''}`)
    case 401:
      return refusal('credentials', 'login', detail)
    case 403:
      // An outside app may not add to a waiter's bill: the guest asks the waiter (D124 §3).
      return error === 'staff_bill'
        ? refusal('needs_first_item', 'bill', detail)
        : refusal('no_rights', 'login', detail)
    case 409:
      if (
        error === 'bill_closed' ||
        error === 'bill_locked' ||
        error === 'needs_first_item' ||
        error === 'bill_changed' ||
        error === 'bill_not_empty'
      ) {
        return refusal(error, 'bill', detail)
      }
      break
    case 422:
      if (error === 'sold_out') return refusal('item_unavailable', 'line', detail, line)
      if (error === 'article_unknown') return refusal('line_refused', 'line', detail, line)
      if (error === 'amount_mismatch') return refusal('amount_mismatch', 'bill', detail)
      if (error === 'fiscal_device') return refusal('fiscal_device', 'venue', detail)
      break
    case 429:
      // Answered before anything is done (the engine's first check), so nothing was written.
      if (error === 'busy') return refusal('busy', 'bill', detail)
      break
  }
  // Failed, offline or anything else: the POS did not say it didn't (D115).
  return { kind: 'unknown', reason: `the POS answered ${sent.status} ${error}`.slice(0, 500) }
}

const ok = (sent: Sent): sent is Extract<Sent, { kind: 'answer' }> =>
  sent.kind === 'answer' && sent.status === 200

/** Runs a step under one deadline. */
async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

type Listed<T> =
  | { readonly ok: true; readonly items: T[] }
  | { readonly ok: false; readonly reason: string; readonly busy: boolean }

function incomplete(
  reason: string,
  busy = false,
): { readonly complete: false; readonly reason: string; readonly busy?: true } {
  return { complete: false, reason: reason.slice(0, 500), ...(busy ? { busy: true as const } : {}) }
}

function unknown(reason: string): { readonly kind: 'unknown'; readonly reason: string } {
  return { kind: 'unknown', reason: reason.slice(0, 500) }
}

/** Quantity text to thousandths, or null where it has more decimals than the POS keeps. */
function thousandths(text: string): number | null {
  return /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/.test(text) ? decimalToMinor(text, 3) : null
}

// ---------------------------------------------------------------------------------------------

export function createSimPosConnector(options: SimPosConnectorOptions): ServiceConnector {
  const tipItem = options.tipItem ?? null
  const partPaymentItem = options.partPaymentItem ?? null
  const declared = capabilitiesOf(options.switches)
  const capabilities = Object.freeze({
    ...declared,
    recordTipOnClose: declared.recordTipOnClose && tipItem !== null,
    prepaymentReceipt: declared.prepaymentReceipt && partPaymentItem !== null,
    advanceDiscountOnClose: declared.advanceDiscountOnClose && partPaymentItem !== null,
  })
  const client: SimClient = simClient(options.transport, options.login)
  const currency: Currency = options.currency ?? 'EUR'
  const restro = new Set(options.restroLogins ?? [options.login.user])

  /** The client for one seam call: each call on the wire waits for its place in the budget. */
  const paced = ({ pace }: ServiceContext): SimClient =>
    pace === undefined ? client : simClient(options.transport, options.login, pace)
  /** Isolated bills of payments in flight: id → the bill and table they came from. */
  const inFlight = new Map<string, { readonly origin: string; readonly table: string }>()

  /** Every item of a paged list, or why the reading is incomplete (rule 6). */
  async function list<T>(
    calls: SimClient,
    path: string,
    item: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<Listed<T>> {
    const items: T[] = []
    let stated: { pages: number; count: number } | null = null
    for (let page = 1; stated === null || page <= stated.pages; page += 1) {
      const sent = await calls.get(`${path}${path.includes('?') ? '&' : '?'}page=${page}`, signal)
      if (!ok(sent)) {
        const failure = failureOf(sent)
        return failure.kind === 'unknown'
          ? { ok: false, reason: failure.reason, busy: false }
          : {
              ok: false,
              reason: `refused ${failure.refusal.code}`,
              busy: failure.refusal.code === 'busy',
            }
      }
      const answer = parse(PageShape, sent.body, `page ${page} of ${path}`)
      if (stated !== null && (answer.pages !== stated.pages || answer.count !== stated.count)) {
        return { ok: false, reason: `${path} changed while it was read`, busy: false }
      }
      stated = { pages: answer.pages, count: answer.count }
      items.push(...answer.items.map((value) => parse(item, value, `an item of ${path}`)))
    }
    if (stated === null || items.length !== stated.count) {
      return {
        ok: false,
        reason: `${path} gave ${items.length} items of the ${stated?.count ?? 0} it states`,
        busy: false,
      }
    }
    return { ok: true, items }
  }

  async function tableBills(
    calls: SimClient,
    table: PosRef,
    signal: AbortSignal,
  ): Promise<Reading<TableBills>> {
    const heads = await list(
      calls,
      `/api/tables/${segment(table.pos)}/bills?state=open`,
      BillItem,
      signal,
    )
    if (!heads.ok) return incomplete(heads.reason, heads.busy)
    const bills: PosBill[] = []
    for (const head of heads.items) {
      const rows = await list(calls, `/api/bills/${segment(head.id)}/rows`, RowItem, signal)
      if (!rows.ok) return incomplete(rows.reason, rows.busy)
      bills.push({
        ref: posRef(head.id),
        totalMinor: head.total,
        paidMinor: head.paid,
        // No switch says the POS gives either (D124 §2, §3): not claimed.
        openedAt: null,
        openedByRestro: null,
        paymentInFlight: inFlight.has(head.id),
        lines: rows.items.map((row) => ({
          ref: posRef(row.id),
          item: posRef(row.article),
          name: row.name,
          quantity: row.quantity,
          amountMinor: row.amount,
          enteredBy:
            capabilities.whoEnteredLine && row.by !== undefined
              ? restro.has(row.by)
                ? 'restro'
                : 'staff'
              : null,
          enteredAt: capabilities.whoEnteredLine ? (row.at ?? null) : null,
          restroRef: capabilities.ownLineReference ? (row.ref ?? null) : null,
        })),
      })
    }
    return { complete: true, value: { table, currency, bills } }
  }

  /** What the named articles and options cost now (Q43): an id the POS does not answer is a gap. */
  const readCurrentPrices: ServiceConnector['readCurrentPrices'] = (ctx, asked) =>
    within(ctx.timings.readTimeoutMs, async (signal) => {
      const query = new URLSearchParams()
      for (const item of asked.items) query.append('article', item.pos)
      for (const option of asked.options) query.append('option', option.pos)
      const listed = await list(paced(ctx), `/api/prices?${query}`, PriceItem, signal)
      if (!listed.ok) return incomplete(listed.reason, listed.busy)
      const of = (kind: 'article' | 'option') =>
        new Map(listed.items.flatMap((p) => (p.kind === kind ? [[p.id, p.price] as const] : [])))
      const [articles, options] = [of('article'), of('option')]
      const items = asked.items.flatMap((item) => {
        const priceMinor = articles.get(item.pos)
        return priceMinor === undefined || priceMinor < 0 ? [] : [{ item, priceMinor }]
      })
      const adds = asked.options.flatMap((option) => {
        const priceMinor = options.get(option.pos)
        return priceMinor === undefined ? [] : [{ option, priceMinor }]
      })
      if (items.length !== asked.items.length || adds.length !== asked.options.length) {
        return incomplete('the POS gave no price for everything asked')
      }
      return { complete: true, value: { items, options: adds } }
    })

  /** The bill if it is among the table's closed ones (Q24), else null. */
  const readClosedBill: ServiceConnector['readClosedBill'] = (ctx, bill) =>
    within(ctx.timings.readTimeoutMs, async (signal) => {
      const calls = paced(ctx)
      const heads = await list(
        calls,
        `/api/tables/${segment(bill.table.pos)}/bills?state=closed`,
        ClosedBillItem,
        signal,
      )
      if (!heads.ok) return incomplete(heads.reason, heads.busy)
      const head = heads.items.find((closed) => closed.id === bill.ref.pos)
      if (head === undefined) return { complete: true, value: null }
      const rows = await list(calls, `/api/bills/${segment(head.id)}/rows`, RowItem, signal)
      if (!rows.ok) return incomplete(rows.reason, rows.busy)
      return {
        complete: true,
        value: {
          ref: bill.ref,
          totalMinor: head.total,
          // The advance taken off on the close (D181): the part-payment article's rows below 0,
          // as the POS shows them on the closed bill. 0 where there are none.
          ...(capabilities.advanceDiscountOnClose ? { advanceMinor: advanceOf(rows.items) } : {}),
          receiptNumber: capabilities.receiptNumberOnClose ? (head.receipt ?? null) : null,
          restroRefs: capabilities.ownLineReference
            ? rows.items.flatMap((row) => (row.ref ? [row.ref] : []))
            : [],
          ...(capabilities.closeWithSeveralPayments
            ? {
                paymentRefs: (head.payments ?? []).flatMap((payment) =>
                  payment.ref ? [payment.ref] : [],
                ),
              }
            : {}),
        },
      }
    })

  /** The advance on a closed bill's rows: minus the sum of the part-payment article's rows below 0. */
  function advanceOf(rows: readonly z.output<typeof RowItem>[]): number {
    const discounts = rows.filter((row) => row.article === partPaymentItem && row.amount < 0)
    return 0 - sumSignedMinor(discounts.map((row) => row.amount))
  }

  /** A close's or a sale's answer as its result: the number, and what became of the email. */
  function receiptResult(
    answer: z.output<typeof CloseAnswer>,
    receiptEmail: string | undefined,
  ): PayAndCloseResult {
    const receiptNumber = capabilities.receiptNumberOnClose ? (answer.receipt ?? null) : null
    if (receiptEmail === undefined) return { receiptNumber }
    // The close is done whatever became of the receipt. A receipt not issued, or a file Restro
    // cannot pass on, is "not issued": the waiter brings paper (D127, #186).
    if (answer.electronicReceipt !== 'issued') {
      return { receiptNumber, electronicReceipt: 'not_issued' }
    }
    if (!capabilities.electronicReceiptFile) return { receiptNumber, electronicReceipt: 'sent' }
    const receiptFile = safeReceiptFile(answer.receiptFile)
    return receiptFile === null
      ? { receiptNumber, electronicReceipt: 'not_issued' }
      : { receiptNumber, electronicReceipt: 'file', receiptFile }
  }

  /**
   * A prepayment's receipt (D175): one sale with no table, posted once and never retried; an
   * email only where the POS issues an electronic receipt.
   */
  const issuePrepaymentReceipt: ServiceConnector['issuePrepaymentReceipt'] = async (
    ctx,
    request,
  ) => {
    if (!capabilities.prepaymentReceipt || partPaymentItem === null) {
      return refusal('not_supported', 'bill', "the POS takes no prepayment's sale from Restro")
    }
    if (request.receiptEmail !== undefined && !capabilities.electronicReceipt) {
      return refusal('not_supported', 'bill', 'the POS issues no electronic receipt')
    }
    const amount = minorToDecimal(request.amountMinor)
    const body = {
      rows: [
        {
          article: partPaymentItem,
          quantity: '1',
          amount,
          ...(capabilities.ownLineReference ? { ref: request.ref } : {}),
        },
      ],
      payments: [
        { ...(request.paymentType === null ? {} : { type: request.paymentType.pos }), amount },
      ],
      ...(request.receiptEmail === undefined ? {} : { receiptEmail: request.receiptEmail }),
    }
    const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
      write.postSale(paced(ctx), body, signal),
    )
    if (!ok(sent)) return failureOf(sent)
    const answer = parse(CloseAnswer, sent.body, "the prepayment's sale")
    return { kind: 'done', result: receiptResult(answer, request.receiptEmail) }
  }

  /**
   * One call and no reading first: whether the bill is empty is the POS's to say in the step that
   * closes it (D221). A bill already closed answers as done.
   */
  const closeEmptyBill: ServiceConnector['closeEmptyBill'] = async (ctx, request) => {
    const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
      write.closeEmptyBill(paced(ctx), request.bill.pos, { table: request.table.pos }, signal),
    )
    if (!ok(sent)) return failureOf(sent)
    inFlight.delete(request.bill.pos)
    return { kind: 'done', result: {} }
  }

  return {
    kind: SIM_KIND,
    capabilities,
    callsPerSecond: options.switches.rateLimit.perSecond,
    ...(capabilities.readClosedBills ? { readClosedBill } : {}),
    ...(capabilities.currentPrices ? { readCurrentPrices } : {}),
    ...(capabilities.closeEmptyBill ? { closeEmptyBill } : {}),
    ...(capabilities.prepaymentReceipt ? { issuePrepaymentReceipt } : {}),

    async probe(ctx) {
      const sent = await within(ctx.timings.probeBudgetMs, (signal) =>
        paced(ctx).get('/api/ping', signal),
      )
      if (!ok(sent)) {
        const failure = failureOf(sent)
        return failure.kind === 'refused' ? failure : unknown(failure.reason)
      }
      const answer = parse(PingAnswer, sent.body, 'the ping')
      return {
        kind: 'answered',
        mode: capabilities.trainingMode ? (answer.mode ?? null) : null,
        degraded: null,
        fiscalDevice: null,
      }
    },

    async readFloor(ctx): Promise<Reading<Floor>> {
      return within(ctx.timings.readTimeoutMs, async (signal) => {
        const calls = paced(ctx)
        const tables = await list(calls, '/api/tables', TableItem, signal)
        if (!tables.ok) return incomplete(tables.reason, tables.busy)
        let bars: FloorBar[] = []
        if (capabilities.tableBar) {
          const listed = await list(calls, '/api/bars', BarItem, signal)
          if (!listed.ok) return incomplete(listed.reason, listed.busy)
          bars = listed.items.map((bar) => ({ ref: posRef(bar.id), name: bar.name }))
        }
        const floor: FloorTable[] = tables.items.map((table) => ({
          ref: posRef(table.id),
          name: table.number,
          area: table.hall,
          bar: capabilities.tableBar && table.bar !== undefined ? posRef(table.bar) : null,
          // The POS has no mark for a payment table: they are ordinary tables only Restro uses.
          paymentTable: null,
        }))
        return { complete: true, value: { tables: floor, bars } }
      })
    },

    readTable(ctx, table) {
      return within(ctx.timings.readTimeoutMs, (signal) => tableBills(paced(ctx), table, signal))
    },

    async readIsolated(ctx, isolated) {
      const reading = await within(ctx.timings.readTimeoutMs, (signal) =>
        tableBills(paced(ctx), isolated.table, signal),
      )
      if (!reading.complete) return reading
      const bill = reading.value.bills.find((b) => samePosRef(b.ref, isolated.ref)) ?? null
      return { complete: true, value: { currency, bill } }
    },

    async addLines(ctx, request) {
      for (const [index, line] of request.lines.entries()) {
        if (!capabilities.notesReachTicket && (line.note !== null || line.options.length > 0)) {
          return refusal('not_supported', 'line', 'notes and options do not reach the bar', index)
        }
      }
      // Nothing is written before this read answers: a read that fails here is a definite "no"
      // (D116: Not sent, "it never went out"), and a busy one stays what it is.
      let before: Reading<TableBills>
      try {
        before = await within(ctx.timings.readTimeoutMs, (signal) =>
          tableBills(paced(ctx), request.table, signal),
        )
      } catch (error) {
        if (error instanceof SimPosConnectorError && error.code === 'unexpected_answer') {
          return refusal('read_failed', 'bill', error.message)
        }
        throw error
      }
      if (!before.complete) {
        return refusal(before.busy === true ? 'busy' : 'read_failed', 'bill', before.reason)
      }
      const target = chooseTargetBill({
        bills: before.value.bills,
        capabilities,
        serviceDayStartsAt: new Date(request.serviceDayStartsAt),
        excludeBills: request.excludeBills,
      })
      if (target.kind === 'refuse') {
        return refusal(target.code, 'bill', 'Ask your waiter to put your first item on')
      }
      const body = {
        bill: target.kind === 'join' ? target.bill.pos : 'new',
        rows: request.lines.map((line) => ({
          article: line.item.pos,
          quantity: line.quantity,
          ...(capabilities.notesReachTicket
            ? { note: line.note, options: line.options.map((option) => option.pos) }
            : {}),
          ...(capabilities.ownLineReference ? { ref: request.ref } : {}),
        })),
        ...(capabilities.idempotentAdd ? { ref: request.ref } : {}),
      }
      const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
        write.postRows(paced(ctx), request.table.pos, body, signal),
      )
      if (!ok(sent)) {
        const failure = failureOf(sent)
        // Names the bill it chose, so the platform can ask for the next one (D115).
        return failure.kind === 'refused' &&
          target.kind === 'join' &&
          (failure.refusal.code === 'bill_closed' || failure.refusal.code === 'bill_locked')
          ? { kind: 'refused', refusal: { ...failure.refusal, bill: target.bill } }
          : failure
      }
      const answer = parse(AddAnswer, sent.body, 'the add')
      return { kind: 'done', result: { bill: posRef(answer.bill), opened: answer.opened } }
    },

    async isolateLines(ctx, request) {
      const split = capabilities.severalBillsPerTable
      if (!split && !capabilities.moveLinesToTable) {
        return refusal('not_supported', 'bill', 'Ask your waiter to split this bill')
      }
      const paymentTable = split ? null : request.paymentTable
      if (!split && paymentTable === null) {
        return refusal('not_supported', 'bill', 'isolating here needs a payment table')
      }
      const first = request.picks[0]
      if (first === undefined || request.picks.some((pick) => !samePosRef(pick.bill, first.bill))) {
        return refusal('not_supported', 'bill', 'the picks come from more than one POS bill')
      }
      const real = await within(ctx.timings.readTimeoutMs, (signal) =>
        tableBills(paced(ctx), request.table, signal),
      )
      if (!real.complete)
        return unknown(`the table read incomplete, nothing was moved: ${real.reason}`)
      const bill = real.value.bills.find((b) => samePosRef(b.ref, first.bill))
      if (bill === undefined) return refusal('bill_closed', 'bill', 'the bill is no longer open')
      if (bill.paymentInFlight) return refusal('busy', 'bill', 'another payment holds this bill')
      const sum = bill.lines.reduce((total, line) => addMinor(total, line.amountMinor), 0)
      if (sum !== bill.totalMinor) {
        // A charge of the bill's own (Q37): moving lines off it is not defined.
        return refusal('not_supported', 'bill', 'Ask your waiter to split this bill')
      }
      const rows: { row: string; quantity?: string }[] = []
      const seen = new Set<string>()
      for (const [index, pick] of request.picks.entries()) {
        const line = bill.lines.find((l) => samePosRef(l.ref, pick.line))
        const held = line === undefined ? null : thousandths(line.quantity)
        const wanted = thousandths(pick.quantity)
        if (line === undefined || held === null || wanted === null || seen.has(pick.line.pos)) {
          return refusal(
            'line_refused',
            'line',
            'the pick does not match a line of the bill',
            index,
          )
        }
        seen.add(pick.line.pos)
        if (wanted > held) return refusal('line_refused', 'line', 'more than the line holds', index)
        if (wanted < held && !capabilities.movePartOfLineQuantity) {
          return refusal('not_supported', 'line', 'only whole lines move', index)
        }
        rows.push(
          wanted < held ? { row: pick.line.pos, quantity: pick.quantity } : { row: pick.line.pos },
        )
      }
      // One payment over several tables (D160 §2, #542): these picks join the bill an earlier
      // isolate of the payment made on the payment table, named, never "the only open bill".
      const into = request.into
      if (
        into !== undefined &&
        (split || request.paymentTable === null || !samePosRef(into.table, request.paymentTable))
      ) {
        return refusal('not_supported', 'bill', 'picks join a bill only on their payment table')
      }
      let target: PosRef = request.table
      if (paymentTable !== null) {
        const busy = await within(ctx.timings.readTimeoutMs, (signal) =>
          tableBills(paced(ctx), paymentTable, signal),
        )
        if (!busy.complete) return unknown(`the payment table read incomplete: ${busy.reason}`)
        // An open bill with nothing on it is no payment: a POS whose emptied bill stays open keeps
        // the one an undone payment left there, and the next payment's lines land on it (Q30).
        const others = busy.value.bills.filter(
          (held) =>
            (into === undefined || !samePosRef(held.ref, into.ref)) &&
            (held.lines.length > 0 || held.totalMinor !== 0 || held.paidMinor !== 0),
        )
        if (others.length > 0) {
          return refusal('busy', 'bill', 'the payment table holds another payment')
        }
        if (into !== undefined && !busy.value.bills.some((b) => samePosRef(b.ref, into.ref))) {
          return refusal('bill_closed', 'bill', "the payment's bill is no longer open")
        }
        target = paymentTable
      }
      const body = {
        rows,
        to: split
          ? { table: request.table.pos, bill: 'new' }
          : into !== undefined
            ? { table: target.pos, bill: into.ref.pos }
            : { table: target.pos },
      }
      const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
        write.moveRows(paced(ctx), bill.ref.pos, body, signal),
      )
      if (!ok(sent)) return failureOf(sent)
      const answer = parse(MoveAnswer, sent.body, 'the move')
      inFlight.set(answer.bill, { origin: bill.ref.pos, table: request.table.pos })
      const isolated: IsolatedHandle = { ref: posRef(answer.bill), table: target }
      return { kind: 'done', result: { isolated } }
    },

    async payAndClose(ctx, request) {
      // D160 §3: several card payments on one close only where declared, and only payments that
      // add up to the close (rule 8). Nothing is written.
      const paymentsRefusal = closePaymentsRefusal(request, capabilities.closeWithSeveralPayments)
      if (paymentsRefusal !== null) {
        return refusal(paymentsRefusal.code, 'bill', paymentsRefusal.detail)
      }
      // D181: an advance comes off the bill as the part-payment row, or it isn't taken. Nothing
      // is written.
      const advanceRefusal = closeAdvanceRefusal(
        request,
        capabilities.advanceDiscountOnClose && partPaymentItem !== null,
      )
      if (advanceRefusal !== null) {
        return refusal(advanceRefusal.code, 'bill', advanceRefusal.detail)
      }
      // D127: a tip goes on the same bill and receipt, or it isn't taken. Nothing is written.
      if (request.tipMinor > 0 && (!capabilities.recordTipOnClose || tipItem === null)) {
        return refusal('not_supported', 'bill', 'the POS records no tip from Restro')
      }
      if (!capabilities.closeWithPaymentType) {
        return refusal('not_supported', 'bill', 'the POS takes no payment from Restro')
      }
      // D127: an email asks for an electronic receipt, or it isn't taken. Nothing is written.
      if (request.receiptEmail !== undefined && !capabilities.electronicReceipt) {
        return refusal('not_supported', 'bill', 'the POS issues no electronic receipt')
      }
      // D221: a POS that cannot say the bill changed closes nothing for a caller who asks it to.
      const asReadRefusal = closeAsReadRefusal(request, capabilities.closeRefusesChangedBill)
      if (asReadRefusal !== null) return refusal(asReadRefusal.code, 'bill', asReadRefusal.detail)
      const asRead = request.billAsRead
      if (request.tipMinor > 0 && tipItem !== null && asRead === undefined) {
        // The tip row and the close are two calls: read first, so a bill that won't close for
        // this amount gets no tip row; then the row, as a waiter adds it at the till, then the
        // close. A tip row that landed before a failed close stays for staff (undoIsolate).
        const reading = await within(ctx.timings.readTimeoutMs, (signal) =>
          tableBills(paced(ctx), request.isolated.table, signal),
        )
        if (!reading.complete) {
          return unknown(
            `the isolated bill read incomplete, nothing was written: ${reading.reason}`,
          )
        }
        const bill = reading.value.bills.find((b) => samePosRef(b.ref, request.isolated.ref))
        if (bill === undefined) return refusal('bill_closed', 'bill', 'the bill is no longer open')
        const balance = subtractMinor(bill.totalMinor, bill.paidMinor)
        // A retry after a timeout (D115): this close's tip row may already be on the bill. It is
        // found by Restro's reference where the POS carries one, else as the tip article's row of
        // exactly this tip; then it is not posted again and the bill closes as it stands.
        const landed = bill.lines.some(
          (line) =>
            line.item?.pos === tipItem &&
            (capabilities.ownLineReference
              ? line.restroRef === request.ref
              : line.amountMinor === request.tipMinor),
        )
        const tipped = landed ? balance : addMinor(balance, request.tipMinor)
        const expected = subtractMinor(tipped, request.advanceMinor ?? 0)
        if (expected !== request.amountMinor) {
          return refusal('amount_mismatch', 'bill', 'the bill and the tip are not the amount')
        }
        if (!landed) {
          const tip = {
            bill: bill.ref.pos,
            rows: [
              {
                article: tipItem,
                quantity: '1',
                amount: minorToDecimal(request.tipMinor),
                ...(capabilities.ownLineReference ? { ref: request.ref } : {}),
              },
            ],
            ...(capabilities.idempotentAdd ? { ref: `${request.ref}-tip` } : {}),
          }
          const added = await within(ctx.timings.writeTimeoutMs, (signal) =>
            write.postRows(paced(ctx), request.isolated.table.pos, tip, signal),
          )
          if (!ok(added)) return failureOf(added)
        }
      }
      const type = request.paymentType === null ? {} : { type: request.paymentType.pos }
      const body = {
        // One payment as before (#541: unchanged); where several are declared, one each with its
        // reference (Q20: a POS without the switch takes no reference on a payment). The tips are
        // on the bill as its tip row, so each payment's amount holds its own.
        payments:
          request.payments === undefined || !capabilities.closeWithSeveralPayments
            ? [{ ...type, amount: minorToDecimal(request.amountMinor) }]
            : request.payments.map((payment) => ({
                ...type,
                amount: minorToDecimal(payment.amountMinor),
                ref: payment.ref,
              })),
        ...(request.receiptEmail === undefined ? {} : { receiptEmail: request.receiptEmail }),
        // The advance goes with the close itself, as the waiter applies it at the till: the POS
        // takes it off and the payment together, or neither (D181).
        ...((request.advanceMinor ?? 0) > 0 && partPaymentItem !== null
          ? {
              advance: {
                article: partPaymentItem,
                amount: minorToDecimal(request.advanceMinor ?? 0),
              },
            }
          : {}),
        // The bill as Restro read it, and the tip with it in the one call: a tip row added first
        // would change the bill, and stay on it if the close is then refused (D221).
        ...(asRead === undefined
          ? {}
          : {
              asRead: {
                total: signedMinorToDecimal(asRead.totalMinor),
                paid: minorToDecimal(asRead.paidMinor),
                rows: asRead.lines.map((line) => ({
                  id: line.ref.pos,
                  quantity: line.quantity,
                  amount: signedMinorToDecimal(line.amountMinor),
                })),
              },
              ...(request.tipMinor > 0 && tipItem !== null
                ? {
                    tip: {
                      article: tipItem,
                      amount: minorToDecimal(request.tipMinor),
                      ...(capabilities.ownLineReference ? { ref: request.ref } : {}),
                    },
                  }
                : {}),
            }),
      }
      const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
        write.closeBill(paced(ctx), request.isolated.ref.pos, body, signal),
      )
      if (!ok(sent)) return failureOf(sent)
      const answer = parse(CloseAnswer, sent.body, 'the close')
      inFlight.delete(request.isolated.ref.pos)
      return { kind: 'done', result: receiptResult(answer, request.receiptEmail) }
    },

    async undoIsolate(ctx, request) {
      const reading = await within(ctx.timings.readTimeoutMs, (signal) =>
        tableBills(paced(ctx), request.isolated.table, signal),
      )
      if (!reading.complete) return unknown(`the isolated bill read incomplete: ${reading.reason}`)
      const isolated = reading.value.bills.find((b) => samePosRef(b.ref, request.isolated.ref))
      if (isolated === undefined) {
        return refusal('bill_closed', 'bill', 'the isolated bill is no longer open')
      }
      if (tipItem !== null && isolated.lines.some((line) => line.item?.pos === tipItem)) {
        // A tip row from a close that failed: moved back, it would charge the table a tip.
        return refusal('not_supported', 'bill', 'a tip is on this bill: staff take it off')
      }
      // Only the named lines go back (one payment over several tables, each line to its own
      // table, #542); a named line the bill no longer holds is not this undo's to guess.
      const wanted = request.lines
      const back =
        wanted === undefined
          ? isolated.lines
          : isolated.lines.filter((line) => wanted.some((ref) => samePosRef(ref, line.ref)))
      if (wanted !== undefined && back.length !== new Set(wanted.map((ref) => ref.pos)).size) {
        return refusal('line_refused', 'line', 'a named line is not on the isolated bill')
      }
      const rest = isolated.lines.length - back.length
      if (back.length > 0) {
        let to: { table: string; bill?: string } = { table: request.table.pos }
        if (capabilities.severalBillsPerTable) {
          const real = await within(ctx.timings.readTimeoutMs, (signal) =>
            tableBills(paced(ctx), request.table, signal),
          )
          if (!real.complete) return unknown(`the table read incomplete: ${real.reason}`)
          const origin = inFlight.get(request.isolated.ref.pos)?.origin
          const open = real.value.bills.some((b) => b.ref.pos === origin)
          to = { table: request.table.pos, bill: open && origin !== undefined ? origin : 'new' }
        }
        const body = { rows: back.map((line) => ({ row: line.ref.pos })), to }
        const sent = await within(ctx.timings.writeTimeoutMs, (signal) =>
          write.moveRows(paced(ctx), isolated.ref.pos, body, signal),
        )
        if (!ok(sent)) return failureOf(sent)
      }
      if (rest === 0) inFlight.delete(request.isolated.ref.pos)
      return { kind: 'done', result: {} }
    },
  }
}
