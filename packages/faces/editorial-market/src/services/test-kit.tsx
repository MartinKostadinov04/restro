// What the tests of the service screens share: a menu that can be ordered from, a fake host whose
// answers the test controls (so "pending" can be looked at before the answer comes), builders for
// the host's state, and the page set-up of the other jsdom tests. Used by tests only.

import {
  type BillLineStatus,
  type BillLineView,
  type BillSentOrderView,
  type BillView,
  type CommandResult,
  EMPTY_SERVICE_STATE,
  type GuestCommand,
  type GuestScreen,
  type OrderLineView,
  type PayFormSlot,
  type PayingView,
  type PaymentView,
  type RequestView,
  SERVICE_KINDS,
  type SentOrderView,
  type ServiceBinding,
  type ServiceState,
  type TableBillLineView,
  type TableBillView,
  type TableOrderView,
  type ViewItem,
  type ViewModel,
  type ViewMoney,
  type ViewText,
} from '@restro/shell'
import { type Fixture, snapshotFromSpec } from '@restro/shell/testing'
import { act, render } from '@testing-library/react'

import { EditorialMarketFace, type EditorialMarketFaceProps } from '../face'
import { itemsOf, viewOf } from '../test-views'

/** jsdom has no `matchMedia`; `reduceMotion` is what the guest's device says. */
export function stubMatchMedia(reduceMotion: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduceMotion && query.includes('prefers-reduced-motion: reduce'),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

/** A clean page: instant sheets, an empty address, no scroll lock left over. */
export function resetPage() {
  stubMatchMedia(true)
  window.sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  document.body.style.overflow = ''
}

const both = (en: string, bg: string) => ({ en_US: en, bg_BG: bg })

/** The menu the service tests order from. Item ids are in the order below, from `nd_…02`. */
export function orderingFixture(): Fixture {
  return {
    name: 'ordering',
    note: 'Every service on; a plain dish, a dish with a required and an optional group, a sold-out dish (off the menu, D131), an ask-the-waiter dish.',
    snapshot: snapshotFromSpec({
      locales: { default: 'en_US', available: ['en_US', 'bg_BG'] },
      menuTitle: both('Late Menu', 'Късно меню'),
      features: {
        filters: false,
        call_waiter: { enabled: true, kinds: [...SERVICE_KINDS] },
        bill: true,
        ordering: true,
        pay: true,
      },
      sections: [
        {
          title: both('Food', 'Храна'),
          items: [
            { name: both('Hummus', 'Хумус'), price: 700 },
            {
              name: both('Bowl', 'Боул'),
              price: 1000,
              groups: [
                {
                  name: both('Size', 'Размер'),
                  min: 1,
                  max: 1,
                  options: [
                    { name: both('Regular', 'Стандартна'), delta: null },
                    { name: both('Large', 'Голяма'), delta: 250 },
                  ],
                },
                {
                  name: both('Extras', 'Добавки'),
                  min: 0,
                  max: 2,
                  options: [
                    { name: both('Avocado', 'Авокадо'), delta: 180 },
                    { name: both('Egg', 'Яйце'), delta: 120 },
                  ],
                },
              ],
            },
            { name: both('Steak', 'Стек'), price: 2400, soldOut: true },
            { name: both('Vodka', 'Водка'), price: 12000, askWaiter: true },
          ],
        },
        {
          title: both('Drinks', 'Напитки'),
          items: [{ name: both('Mojito', 'Мохито'), price: 1000 }],
        },
      ],
    }),
    overlay: null,
    context: {
      locale: 'en_US',
      now: '2026-10-07T20:30:00+03:00',
      orderingEnabled: true,
      tableToken: 'test-table-token',
      capabilities: { callWaiter: true, bill: true, ordering: true, pay: true },
    },
  }
}

/** The ordering menu as a view model. */
export function orderingView(locale: 'en_US' | 'bg_BG' = 'en_US'): ViewModel {
  const fixture = orderingFixture()
  return viewOf({ ...fixture, context: { ...fixture.context, locale } })
}

/** An item of the ordering menu, by its English name. */
export function itemNamed(view: ViewModel, name: string): ViewItem {
  const found = itemsOf(view).find((item) => item.name.text === name)
  if (found === undefined) throw new Error(`the test menu has no ${name}`)
  return found
}

/* ---------------------------------------------------------------------------------------------
 * The host's state, built by hand
 * ------------------------------------------------------------------------------------------- */

/** An amount with its text ("€12.50"), made without a division. Small amounts only (no thousands). */
export function eur(minor: number): ViewMoney {
  const digits = String(minor).padStart(3, '0')
  return { minor, currency: 'EUR', text: `€${digits.slice(0, -2)}.${digits.slice(-2)}` }
}

export const text = (value: string, lang: ViewText['lang'] = 'en_US'): ViewText => ({
  text: value,
  lang,
})

export function billLine(
  id: string,
  name: string,
  qty: number,
  minor: number,
  status: BillLineStatus = 'received',
): BillLineView {
  return { id, name: text(name), qty, total: eur(minor), status, options: [] }
}

export function billSentOrder(
  id: string,
  origin: 'guest' | 'staff',
  lines: readonly BillLineView[],
  actionId: string | null = null,
  time = '19:42',
): BillSentOrderView {
  return { id, origin, time, actionId, lines }
}

/** A bill; the total is the host's (given), not a sum. */
export function billOf(sentOrders: readonly BillSentOrderView[], totalMinor: number): BillView {
  return { revision: 1, sentOrders, total: eur(totalMinor), updatedAt: '2026-10-07T20:30:00+03:00' }
}

export function request(
  id: string,
  actionId: string,
  kind: RequestView['kind'],
  status: RequestView['status'],
): RequestView {
  return { id, actionId, kind, status, note: '' }
}

/** One line of the table's bill for paying: the POS's own amount. */
export function tableLine(
  id: number,
  name: string,
  amountMinor: number,
  options: { beingPaid?: boolean; quantity?: string } = {},
): TableBillLineView {
  return {
    id: `bn_${String(id).padStart(22, '0')}`,
    name: { en_US: name, bg_BG: name },
    quantity: options.quantity ?? '1',
    amountMinor,
    beingPaid: options.beingPaid ?? false,
  }
}

/** The table's bill for paying, with one bill part holding the lines. */
export function tableBillOf(
  lines: readonly TableBillLineView[] = [
    tableLine(1, 'House wine', 1250),
    tableLine(2, 'Mojito', 1000),
  ],
  changes: Partial<TableBillView> = {},
): TableBillView {
  const total = lines.reduce((sum, line) => sum + line.amountMinor, 0)
  return {
    readAgoSeconds: 4,
    complete: true,
    currency: 'EUR',
    totalMinor: total,
    paidMinor: 0,
    owedMinor: total,
    parts: [{ id: 'bill-1', beingPaid: false, totalMinor: total, paidMinor: 0, lines }],
    paidLines: [],
    ...changes,
  }
}

/** Paying at the venue: on, with the smallest card payment of €0.50. */
export function payingOf(changes: Partial<PayingView> = {}): PayingView {
  return {
    state: 'on',
    minCardMinor: 50,
    processor: 'The processor',
    venueName: 'Club X',
    legal: {
      name: 'Club X EOOD',
      eik: '123456789',
      address: 'Sofia, 1 Vitosha Blvd',
      privacyUrl: 'https://club-x.example/privacy',
    },
    electronicReceipt: false,
    recent: null,
    ...changes,
  }
}

/** This phone's payment as the host reads it. */
export function paymentOf(changes: Partial<PaymentView> = {}): PaymentView {
  return {
    id: 'py_1',
    mode: 'bill',
    number: 'K7Q4M',
    state: 'awaiting_guest',
    reason: null,
    currency: 'EUR',
    amountMinor: 2250,
    tipMinor: 0,
    lines: [
      { name: { en_US: 'House wine', bg_BG: 'Домашно вино' }, quantity: '1', amountMinor: 1250 },
      { name: { en_US: 'Mojito', bg_BG: 'Мохито' }, quantity: '1', amountMinor: 1000 },
    ],
    paidAt: null,
    taken: false,
    receiptEmailed: null,
    receiptEmail: null,
    timeZone: 'Europe/Sofia',
    form: { confirmSeconds: 120 },
    ...changes,
  }
}

/* ---------------------------------------------------------------------------------------------
 * The fake host
 * ------------------------------------------------------------------------------------------- */

/** One command the face sent, waiting for the test to answer it. */
export interface Call {
  readonly command: GuestCommand
  /** Answers it; the status is `accepted` and the `actionId` its own unless the test says otherwise. */
  readonly answer: (result?: Partial<CommandResult>) => void
  /** The host throws instead of answering. */
  readonly fail: (error?: Error) => void
}

export interface FakeHost {
  /** Every command sent, in order. */
  readonly calls: Call[]
  /** The binding to give the face, with the state as it is now. */
  readonly binding: () => ServiceBinding
  /** The card form slot's mounts: the element it was given, its props, and whether it is still up. */
  readonly forms: {
    target: object
    label: string
    buttonClass: string
    locale: string
    failedText: string
    mounted: boolean
  }[]
  /** How many times the payment's screen was dismissed ("Back to the bill"). */
  readonly dismissed: () => number
  /** How many times the share's screen was dismissed ("Back to the bill", "Start again"). */
  readonly shareDismissed: () => number
  /** The location controls the guest used, by name, in order ("allow", "decline", "stop"…). */
  readonly located: string[]
  /** What the next "Allow location" answers (null by default), or the error it throws. */
  readonly allowAnswers: (answer: CommandResult | null | Error) => void
  /** The screens the face told the host it had open, in order (RR-52). */
  readonly screens: GuestScreen[]
  /** How many times the guest asked for the state now ("Try again", #542). */
  readonly refreshed: () => number
  readonly state: () => ServiceState
  readonly set: (patch: Partial<ServiceState>) => void
  /** The calls of one kind. */
  readonly of: <K extends GuestCommand['kind']>(
    kind: K,
  ) => (Call & { command: Extract<GuestCommand, { kind: K }> })[]
}

/** The invite a host hands the face for "Show the others" (#544): the table's address and its code. */
export const SHARE_INVITE = {
  url: 'https://club-x.example/m/sofia/club-x/t/7#pay',
  qrImage: 'data:image/png;base64,QRCODE',
} as const

/** A host that records every command and answers only when the test says so. */
export function fakeHost(
  initial: Partial<ServiceState> = {},
  options: {
    /** What "Show the others" shows; null for a host that has no invite to give. */
    readonly invite?: ServiceBinding['shareInvite']
    /** The venue's public code the host names (#1136); none by default. */
    readonly venue?: string
  } = {},
): FakeHost {
  let state: ServiceState = { ...EMPTY_SERVICE_STATE, ...initial }
  const calls: Call[] = []
  const forms: FakeHost['forms'] = []
  let dismissed = 0
  let shareDismissed = 0
  let refreshed = 0
  const located: string[] = []
  let allowed: CommandResult | null | Error = null
  const screens: GuestScreen[] = []
  const payForm: PayFormSlot = {
    mount(target, props) {
      const form = {
        target,
        label: props.label,
        buttonClass: props.buttonClass,
        locale: props.locale,
        failedText: props.failedText,
        mounted: true,
      }
      forms.push(form)
      return {
        update: (next) => {
          form.label = next.label
        },
        unmount: () => {
          form.mounted = false
        },
      }
    },
  }
  const dispatch = (command: GuestCommand) =>
    new Promise<CommandResult>((resolve, reject) => {
      calls.push({
        command,
        answer: (result = {}) =>
          resolve({
            actionId: command.actionId,
            status: 'accepted',
            message: null,
            ref: null,
            ...result,
          }),
        fail: (error = new Error('the host failed')) => reject(error),
      })
    })
  return {
    calls,
    binding: () => ({
      state,
      dispatch,
      payForm,
      payControls: {
        dismiss: () => {
          dismissed += 1
        },
      },
      shareControls: {
        dismiss: () => {
          shareDismissed += 1
        },
      },
      shareInvite: options.invite === undefined ? SHARE_INVITE : options.invite,
      location: {
        allow: async () => {
          located.push('allow')
          if (allowed instanceof Error) throw allowed
          return allowed
        },
        decline: () => void located.push('decline'),
        reopen: () => void located.push('reopen'),
        dismiss: () => void located.push('dismiss'),
        stop: () => void located.push('stop'),
      },
      ...(options.venue === undefined ? {} : { venue: options.venue }),
      setScreen: (screen) => void screens.push(screen),
      refresh: () => {
        refreshed += 1
      },
    }),
    refreshed: () => refreshed,
    located,
    allowAnswers: (answer) => {
      allowed = answer
    },
    screens,
    forms,
    dismissed: () => dismissed,
    shareDismissed: () => shareDismissed,
    state: () => state,
    set: (patch) => {
      state = { ...state, ...patch }
    },
    of: <K extends GuestCommand['kind']>(kind: K) =>
      calls.filter((call) => call.command.kind === kind) as (Call & {
        command: Extract<GuestCommand, { kind: K }>
      })[],
  }
}

/** The face on a page with a fake host; `update` gives it the host's new state, as a host would. */
export function drawFace(
  host: FakeHost,
  view: ViewModel = orderingView(),
  props: Partial<EditorialMarketFaceProps> = {},
) {
  const element = (nextView: ViewModel) => (
    <EditorialMarketFace view={nextView} services={host.binding()} {...props} />
  )
  const result = render(element(view))
  let current = view
  return {
    ...result,
    /** The host's state changed (or the view did): the face is given the new binding. */
    update(patch: Partial<ServiceState> = {}, nextView: ViewModel = current) {
      host.set(patch)
      current = nextView
      act(() => result.rerender(element(nextView)))
    },
  }
}

/* ---------------------------------------------------------------------------------------------
 * The table's shared order, built by hand
 * ------------------------------------------------------------------------------------------- */

let lineCounter = 0

/** One line of the table's order for an item (its id, a quantity), free and on the bill unless told otherwise. */
export function orderLine(
  item: ViewItem,
  qty = 1,
  changes: Partial<OrderLineView> = {},
): OrderLineView {
  lineCounter += 1
  return {
    id: `ol_${String(lineCounter).padStart(22, '0')}`,
    itemId: item.id,
    optionIds: [],
    qty,
    note: '',
    mode: 'on_bill',
    held: false,
    pending: false,
    ...changes,
  }
}

/** The table's order as the host has it. */
export function orderOf(
  lines: readonly OrderLineView[] = [],
  changes: Partial<TableOrderView> = {},
): TableOrderView {
  return { lines, removed: [], earlier: null, ...changes }
}

/** A sent order of the table, `minutesAgo` minutes ago by the phone's clock. */
export function sentOrderOf(
  id: string,
  state: SentOrderView['state'],
  items: readonly { readonly item: ViewItem; readonly qty: number }[],
  changes: Partial<SentOrderView> & { readonly minutesAgo?: number } = {},
): SentOrderView {
  const { minutesAgo = 0, ...rest } = changes
  return {
    id,
    state,
    reason: null,
    ref: 'K7Q',
    lines: items.map(({ item, qty }) => ({ itemId: item.id, optionIds: [], qty })),
    sentAt: Date.now() - minutesAgo * 60_000,
    sentClock: '19:42',
    mine: false,
    ...rest,
  }
}

/** A host with a table's order (empty unless told otherwise) on a POS ticket that takes choices and notes. */
export function orderHost(initial: Partial<ServiceState> = {}): FakeHost {
  return fakeHost({
    order: orderOf(),
    ordering: { state: 'on', notesAndOptions: true },
    ...initial,
  })
}
