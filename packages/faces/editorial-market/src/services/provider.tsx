// The services layer of the face: the table's shared order, the service sheets that live in the
// address (`#bag`, `#tab`, `#call`, `#pay`) and the way a command goes to the host. It is a
// provider around the whole face, so a quick-add button in a card, the buttons in the header, the
// bar at the bottom and the sheets all share one order.
//
// The face never succeeds on its own (D72). The order is the table's (D117, D121): every phone at
// the table sees and edits the same lines, and the face draws `state.order` and sends `order.add`,
// `order.change`, `order.remove`, `order.undo`, `order.restore` and `order.send`; it keeps no bag
// of its own. A bill is only what `state.tableBill` holds; a waiter is "on the way" only when a
// request of the host's says so; a payment is "paid" only after the host accepted it and issued a
// receipt. Without `services`, or for a service the view model has switched off (R15), nothing
// here draws.

import {
  ANSWER_LOST_CODE,
  type BagLine,
  type CommandResult,
  DUPLICATE_ASK_SECONDS,
  freeLines,
  type GuestCommand,
  type GuestStrings,
  isOutOfStock,
  itemsById,
  LOST_SEND_HOLD_MS,
  type Locale,
  learnPrices,
  minutesSinceSent,
  type NewerPrices,
  type NewPricesQuestion,
  NO_NEWER_PRICES,
  NO_TIP,
  newPricesToAsk,
  type OrderLineView,
  orderLines,
  type PayFirstLine,
  type PayFirstPlan,
  type PayFirstState,
  type PriceChangeView,
  payFirstStateOf,
  payingOffHere,
  payMoney,
  planPayFirst,
  priceKey,
  type ResolvedBag,
  refusalText,
  refusedOutOfStock,
  resolveBag,
  type SentOrderView,
  type ServiceBinding,
  type ServiceState,
  type ServiceStrings,
  stringsFor,
  type TableOrderView,
  type TipChoice,
  typedMinor,
  type ViewFeatures,
  type ViewItem,
  type ViewModel,
  type ViewText,
} from '@restro/shell'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { type HashRoute, useHashRoute } from '../use-dish-route'
import { newActionId, type Outcome, runCommand } from './command'

/* ---------------------------------------------------------------------------------------------
 * Sheets
 * ------------------------------------------------------------------------------------------- */

/** The service sheets, by their address. */
export const SHEETS = ['bag', 'tab', 'call', 'pay'] as const

/** One service sheet. */
export type Sheet = (typeof SHEETS)[number]

function sheetOf(value: string | null): Sheet | null {
  return SHEETS.find((name) => name === value) ?? null
}

const SHEET_ROUTE: HashRoute = {
  parse: (hash) => sheetOf(hash.slice(1)),
  format: (id) => `#${id}`,
  stateKey: 'rmSheet',
  replaceWhenOpen: true,
}

/** Whether the view model lets the guest have this sheet (R15: a switched-off service has no page at all). */
export function sheetAllowed(features: ViewFeatures, sheet: Sheet): boolean {
  switch (sheet) {
    case 'bag':
      return features.ordering
    case 'tab':
      return features.bill
    case 'call':
      return features.callWaiter !== null
    case 'pay':
      return features.pay
  }
}

/** Whether the face draws anything of the services for this view model and binding. */
export function servicesShown(view: ViewModel, services: ServiceBinding | undefined): boolean {
  if (services === undefined) return false
  const { features } = view
  return features.callWaiter !== null || features.bill || features.ordering || features.pay
}

/** Whether the bar at the bottom of the page (the waiter and the bag) is drawn. */
export function serviceBarShown(view: ViewModel, services: ServiceBinding | undefined): boolean {
  return services !== undefined && (view.features.callWaiter !== null || view.features.ordering)
}

/* ---------------------------------------------------------------------------------------------
 * The table's order
 * ------------------------------------------------------------------------------------------- */

/** A command before its action id is made (one per kind, as the union says). */
export type CommandDraft = GuestCommand extends infer C
  ? C extends GuestCommand
    ? Omit<C, 'actionId'>
    : never
  : never

/** The duplicate check that is open: the sent order it names and how long ago it went. */
export interface DuplicateAsk {
  readonly of: string
  readonly minutes: number | null
}

/** One item of the price popup (D222): the price of one with its options, as agreed and as it is now. */
export interface PriceCheckItem {
  readonly key: string
  readonly itemId: string
  readonly options: readonly ViewText[]
  readonly oldMinor: number
  /** What the order shows and the next Send carries, so the popup never names another price. */
  readonly newMinor: number
}

/** The order as the face draws it: the host's lines with names and estimates from the view. */
export interface OrderDraw {
  /** The host's lines (empty before the host has an order, or while the phone has no pass). */
  readonly lines: readonly OrderLineView[]
  readonly removed: NonNullable<TableOrderView['removed']>
  readonly earlier: TableOrderView['earlier']
  /** The host has an order (its lines may be none); false while the phone has no pass. */
  readonly known: boolean
  /** The lines looked up in the view (key = the line's id) with the estimate. */
  readonly resolved: ResolvedBag
  /** Out of stock now: sold out on the menu, or named by the POS when it refused the last Send. */
  readonly soldOut: (itemId: string) => boolean
  /** A line a Send leaves out: held, still saving, pay-first, sold out or gone from the view. */
  readonly sendable: (entry: ResolvedBag['lines'][number]) => boolean
  /**
   * The pay-first lines no payment holds that can still be ordered (#258, D113), with the view's
   * estimate of each. A Send pays for them only where pay-first is `on` (`Services.payFirst`).
   */
  readonly payFirstLines: readonly PayFirstLine[]
  /** How many things the next Send carries (the quantities of the sendable lines). */
  readonly sendCount: number
  /** Some on-the-bill line stays back (sold out), so the button says "Send the other N". */
  readonly keptBack: boolean
  /** How many things are on the order (the quantities of all its lines). */
  readonly count: number
}

/** What the screens get from the provider. */
export interface Services {
  readonly view: ViewModel
  /** Where the published files live, for the few pictures a sheet draws (a line's photo, the logo). */
  readonly assetBase: string
  readonly state: ServiceState
  /** The confirmed table's label ("12"), or null. */
  readonly tableLabel: string | null
  /** The host's binding: the form slot and the payment's controls (#114). */
  readonly binding: ServiceBinding
  readonly words: ServiceStrings
  readonly guest: GuestStrings
  readonly locale: Locale
  /** R15, narrowed by the server's paying state: `pay` is false while paying is off here (#346). */
  readonly features: ViewFeatures
  /** The venue wants Pay but paying is off here: the bill says "Ask your waiter to pay." (D127). */
  readonly payOffAtVenue: boolean
  /** Sends a command; never throws. */
  readonly run: (command: GuestCommand) => Promise<Outcome>
  /**
   * `run`, and `settle` with what came of it. A command the host keeps for the location check is
   * settled a second time, with the answer the sheet's Allow brings (#1343).
   */
  readonly runAwaiting: <T>(command: GuestCommand, settle: (outcome: Outcome) => T) => Promise<T>
  /** The location sheet's Allow: the waiting command's answer goes to its `settle`. */
  readonly allowLocation: () => Promise<void>
  /** "Not now" or closing the location sheet: no command waits any more. */
  readonly forgetWaiting: () => void
  /** The host draws a location screen of its own now, so that screen answers the location codes. */
  readonly hostAsks: () => boolean
  readonly items: ReadonlyMap<string, ViewItem>
  readonly order: OrderDraw
  /** Notes and options reach the POS's ticket (#78); otherwise the face draws no note field. */
  readonly notesAndOptions: boolean
  /** The last refusal's words, or null. */
  readonly notice: string | null
  /**
   * A Send over the phone limit (`over_phone_limit`, D118) pauses the table, and its refusal line
   * already says so: while it shows, the bag draws no second "paused" line (lane 3 S10).
   */
  readonly noticeIsPhoneLimit: boolean
  readonly dismissNotice: () => void
  /**
   * A tap the host refused for the location check while it draws no prompt of its own (DA-22):
   * after "Not now" or "Stop location check" the check asks no more that day (D119), so a "+" on
   * the menu would do nothing and say nothing. The page then says why the order is hidden and
   * offers the consent screen again on the guest's own tap, never by itself.
   */
  readonly locationBlocked: boolean
  /** Puts an item on the table's order. */
  readonly add: (
    item: ViewItem,
    pick?: {
      readonly optionIds?: OrderLineView['optionIds']
      readonly qty?: number
      readonly note?: string
    },
  ) => Promise<CommandResult | null>
  readonly change: (lineId: string, delta: number) => Promise<CommandResult | null>
  readonly remove: (lineId: string) => Promise<CommandResult | null>
  readonly undo: (lineId: string) => Promise<CommandResult | null>
  readonly restore: (setAsideAt: number) => Promise<CommandResult | null>
  /** Ordering controls for this item: the service is on (R15) and the item has controls (R11). */
  readonly canOrder: (item: ViewItem) => boolean
  readonly openDish: (itemId: string, opener: HTMLElement) => void
  /** Pay-first at this table (`ordering.payFirst`; absent is off): says what a pay-first line carries. */
  readonly payFirstState: PayFirstState
  /**
   * The pay-first part of the next Send (#258): set only where pay-first is `on` and the order has
   * free pay-first lines. It makes the Send "Send and pay" (or "Pay" when nothing else goes).
   */
  readonly payFirst: PayFirstPlan | null
  /**
   * Why the pay-first part cannot go with this Send (#293, DA-1; Martin 11-01): `below_minimum`
   * where it and its tip are under the venue's smallest card payment. The part is drawn greyed, the
   * Send carries the bill lines alone, and the guest is offered "Pay cash" (a waiter with the bill).
   */
  readonly payFirstBlock: 'below_minimum' | null
  /**
   * The pay-first part of the last Send was refused on its own while the bill lines went (DA-1):
   * the server's code, for the face to word. The next Send clears it.
   */
  readonly payFirstRefused: string | null
  /** The tip chosen for the pay-first part, and the text typed in "Other amount" (none to start). */
  readonly tip: { readonly choice: TipChoice; readonly other: string }
  readonly setTip: (choice: TipChoice) => void
  readonly setTipOther: (text: string) => void
  /** A Send is with the host. */
  readonly sending: boolean
  /** The duplicate check, while it is open. */
  readonly asked: DuplicateAsk | null
  readonly cancelAsk: () => void
  /** Sends the order's sendable lines; `confirmDuplicateOf` is the sent order "Send another" names. */
  readonly sendOrder: (confirmDuplicateOf?: string) => Promise<void>
  /**
   * The items whose price is no longer the one this phone showed at its Send (D222), while the
   * popup is open. Nothing was sent: `confirmPrices` sends the order at the prices it names.
   */
  readonly priceCheck: readonly PriceCheckItem[] | null
  /** How far the card of the payment the popup follows had come (#1479); null where there was none. */
  readonly priceCheckCard: NewPricesQuestion['card']
  readonly confirmPrices: () => void
  /** Takes one of them off the order; the rest stays, and nothing is sent. */
  readonly removeChanged: (key: string) => void
  /** Closes the popup and changes nothing. */
  readonly cancelPrices: () => void
  /** The last Send's answer was lost: the host's word, or this face's until the host's state says it (D120). */
  readonly sendLost: { readonly ref: string | null } | null
  /**
   * The lost Send has landed: the host lists a new order as Added with the lines this phone sent, so
   * the lost-Send line is no longer true and goes (RR-O43). The hold on a second Send runs on.
   */
  readonly sendLanded: boolean
  readonly sentOrders: readonly SentOrderView[]
  /** The sheet that is drawn (it stays drawn while it slides out), or null. */
  readonly sheet: Sheet | null
  readonly leaving: boolean
  readonly openSheet: (sheet: Sheet, opener?: HTMLElement | null) => void
  readonly closeSheet: () => void
  /**
   * The single-step Call a waiter (D127: only `waiter` ticked): the guest's tap on the waiter button
   * arms the call and opens the sheet, which sends it once when it opens. Armed by a tap alone, so
   * a reloaded `#call` address never calls.
   */
  readonly armCall: () => void
  /** Takes the armed call (true once), as the sheet opens. */
  readonly takeCall: () => boolean
  /**
   * The bill's "Pay N" (lane 3 S14): the tap arms the whole bill, so the Pay sheet opens with every
   * free line ticked; a line another phone is paying stays unticked, so Pay can read less than the
   * bill's button. Armed by a tap alone, so a reloaded `#pay` address ticks nothing.
   */
  readonly armWholeBill: () => void
  /** Takes the armed whole bill (true once), as the Pay sheet opens. */
  readonly takeWholeBill: () => boolean
}

const ServicesContext = createContext<Services | null>(null)

/** The services of the face, or null when there are none to draw (not bound). */
export function useServices(): Services | null {
  return useContext(ServicesContext)
}

/** The services, for a component that is only ever drawn inside the provider. */
export function useServicesRequired(): Services {
  const services = useContext(ServicesContext)
  if (services === null) throw new Error('a service screen was drawn without services')
  return services
}

/** The lines of an order as one string, the same for the same items, choices and quantities in any order. */
function linesSignature(
  lines: readonly {
    readonly itemId: string
    readonly optionIds: readonly string[]
    readonly qty: number
  }[],
): string {
  return lines
    .map((line) => `${line.itemId}|${[...line.optionIds].sort().join(',')}|${line.qty}`)
    .sort()
    .join(';')
}

/** Whether the bag's place in the bar has something to open: the order, a sent order, or why it is hidden. */
export function orderBusy(
  o: Pick<Services, 'order' | 'sentOrders' | 'state' | 'sendLost'>,
): boolean {
  return (
    o.order.lines.length > 0 ||
    o.order.removed.length > 0 ||
    o.order.earlier !== null ||
    o.sentOrders.length > 0 ||
    o.sendLost !== null ||
    o.state.location?.state === 'needed'
  )
}

/* ---------------------------------------------------------------------------------------------
 * The provider
 * ------------------------------------------------------------------------------------------- */

export function ServicesProvider({
  view,
  assetBase,
  services,
  tableLabel,
  openDish,
  children,
}: {
  readonly view: ViewModel
  readonly assetBase: string
  /** The confirmed table's label, or null. */
  readonly tableLabel: string | null
  /** The host's binding, or undefined: the face then draws no service at all. */
  readonly services: ServiceBinding | undefined
  /** Opens the dish page (the element that asked gets the focus back). */
  readonly openDish: (itemId: string, opener: HTMLElement) => void
  readonly children: ReactNode
}) {
  if (!servicesShown(view, services) || services === undefined) return <>{children}</>
  return (
    <ActiveServices
      view={view}
      assetBase={assetBase}
      services={services}
      tableLabel={tableLabel}
      openDish={openDish}
    >
      {children}
    </ActiveServices>
  )
}

const LOST_WITHOUT_REF = { ref: null }
const NO_LINES: readonly OrderLineView[] = []
const NO_SENT: readonly SentOrderView[] = []
const NO_REMOVED: NonNullable<TableOrderView['removed']> = []

function ActiveServices({
  view,
  assetBase,
  services,
  tableLabel,
  openDish,
  children,
}: {
  readonly view: ViewModel
  readonly assetBase: string
  readonly tableLabel: string | null
  readonly services: ServiceBinding
  readonly openDish: (itemId: string, opener: HTMLElement) => void
  readonly children: ReactNode
}) {
  const { state } = services
  // One place for the rule (#346, D127): the venue's Pay switch (R15) is not enough, the server must
  // be able to take payments too. Every entry to Pay (the header, the bill, the progress line, the
  // sheet's address) reads `features.pay` from here, so none shows a button that leads nowhere.
  const payOffAtVenue = view.features.pay && payingOffHere(state)
  // A table that is not open (the night has ended, the code is retired) with nothing left to pay and
  // no payment of this phone under way has nothing to act on: the bill and card icons go from the
  // header. A bill with lines still to pay, or where staff moved the party (the sheet says where the
  // bill is), keeps them. Read from the table's state alone (rule 4).
  const nothingToActOn =
    state.ordering?.state === 'closed' &&
    state.ordering.movedAway !== true &&
    state.payment == null &&
    (state.tableBill == null || freeLines(state.tableBill).length === 0)
  const features = useMemo(
    () =>
      nothingToActOn
        ? { ...view.features, bill: false, pay: false }
        : payOffAtVenue
          ? { ...view.features, pay: false }
          : view.features,
    [view.features, payOffAtVenue, nothingToActOn],
  )
  const strings = stringsFor(view.locale)
  const words = strings.services
  const route = useHashRoute(SHEET_ROUTE)

  // The latest of everything an async handler reads when it finishes.
  const latest = useRef({ services, view, features, sheet: null as Sheet | null })
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const shown = sheetOf(route.shownId)
  const sheet = shown !== null && sheetAllowed(features, shown) ? shown : null
  latest.current = { services, view, features, sheet }

  // The screen the face has open, for the host's polls (RR-52, D121): the bag asks every 2 seconds,
  // the bill (and paying from it) reads the bill fresh, anything else is the menu.
  const setScreen = services.setScreen
  const screen = sheet === 'bag' ? 'bag' : sheet === 'tab' || sheet === 'pay' ? 'bill' : 'menu'
  useEffect(() => setScreen?.(screen), [setScreen, screen])

  const run = useCallback(
    (command: GuestCommand) => runCommand((c) => latest.current.services.dispatch(c), command),
    [],
  )

  const hostAsks = useCallback(
    () => (latest.current.services.state.location?.prompt ?? 'none') !== 'none',
    [],
  )
  // The command the host keeps for the location check: only the latest, as the host keeps it.
  const waiting = useRef<{ actionId: string; settle: (outcome: Outcome) => void } | null>(null)
  const runAwaiting = useCallback(
    async <T,>(command: GuestCommand, settle: (outcome: Outcome) => T): Promise<T> => {
      const outcome = await run(command)
      if (outcome.ok && outcome.result.code === 'location_needed' && hostAsks()) {
        waiting.current = { actionId: command.actionId, settle }
      }
      return settle(outcome)
    },
    [run, hostAsks],
  )
  const allowLocation = useCallback(async () => {
    const controls = latest.current.services.location
    if (controls === undefined) return
    const kept = waiting.current
    waiting.current = null
    try {
      const result = await controls.allow()
      if (result !== null && result.actionId === kept?.actionId) kept.settle({ ok: true, result })
    } catch {
      kept?.settle({ ok: false })
    }
  }, [])
  const forgetWaiting = useCallback(() => {
    waiting.current = null
  }, [])

  const { open: openRoute, close: closeSheet } = route
  const openSheet = useCallback(
    (name: Sheet, opener: HTMLElement | null = null) => openRoute(name, opener),
    [openRoute],
  )

  /* --- the order, as the host has it ---------------------------------------------------- */
  const items = useMemo(() => itemsById(view), [view])
  const refused = useMemo(() => refusedOutOfStock(state.sentOrders), [state.sentOrders])
  // What the host said in a refused Send (D222): a venue that publishes by hand keeps the old price on
  // the menu until it does, and the order must show the one it is sent at.
  const [newerPrices, setNewerPrices] = useState<NewerPrices>(NO_NEWER_PRICES)
  const order = useMemo<OrderDraw>(() => {
    const lines = state.order?.lines ?? NO_LINES
    const bag: readonly BagLine[] = lines.map((line) => ({
      key: line.id,
      itemId: line.itemId,
      qty: line.qty,
      optionIds: line.optionIds,
      note: line.note,
    }))
    const resolved = resolveBag(view, bag, newerPrices)
    const soldOut = (itemId: string) => isOutOfStock(itemId, view.hiddenItems, refused)
    const sendable = (entry: ResolvedBag['lines'][number]) => {
      const line = lines.find((candidate) => candidate.id === entry.line.key)
      return (
        line !== undefined &&
        line.mode === 'on_bill' &&
        !line.held &&
        !line.pending &&
        entry.available &&
        !soldOut(line.itemId)
      )
    }
    // A line the next Send takes is on the bill and free; the ones that stay back are held, saving,
    // pay-first (ordered from the waiter) or out of stock. Only the last kind changes the button.
    const live = resolved.lines.filter((entry) => {
      const line = lines.find((candidate) => candidate.id === entry.line.key)
      return line !== undefined && line.mode === 'on_bill' && !line.held && !line.pending
    })
    const taking = live.filter(sendable)
    // The pay-first lines a "Send and pay" names (#258, D113): free, and still orderable. A sold-out
    // one stays on the order, marked, and is not named (the host counts only the orderable ones).
    const payFirstLines = resolved.lines.flatMap((entry): PayFirstLine[] => {
      const line = lines.find((candidate) => candidate.id === entry.line.key)
      if (
        line === undefined ||
        line.mode !== 'pay_first' ||
        line.held ||
        line.pending ||
        !entry.available ||
        entry.unit === null ||
        entry.total === null ||
        soldOut(line.itemId)
      ) {
        return []
      }
      return [
        {
          itemId: line.itemId,
          optionIds: line.optionIds,
          qty: line.qty,
          note: line.note,
          unitMinor: entry.unit.minor,
          amountMinor: entry.total.minor,
        },
      ]
    })
    return {
      lines,
      removed: state.order?.removed ?? NO_REMOVED,
      earlier: state.order?.earlier ?? null,
      known: state.order != null,
      resolved,
      soldOut,
      sendable,
      payFirstLines,
      sendCount: taking.reduce((sum, entry) => sum + entry.line.qty, 0),
      keptBack: live.length > taking.length,
      count: resolved.count,
    }
  }, [state.order, view, refused, newerPrices])

  /* --- pay first at Send (#258) ----------------------------------------------------------- */
  const payFirstState = payFirstStateOf(state.ordering)
  const tipsOffered = state.ordering?.tips === true
  const [tipChoice, setTipChoice] = useState<TipChoice>(NO_TIP)
  const [tipOther, setTipOther] = useState('')
  // The tip the running payment took with it: a payment a new price stopped gives it back (#1479).
  const sentTip = useRef<{ readonly choice: TipChoice; readonly other: string } | null>(null)
  const payFirst = useMemo(
    () =>
      payFirstState === 'on' ? planPayFirst(order.payFirstLines, tipChoice, tipsOffered) : null,
    [payFirstState, order.payFirstLines, tipChoice, tipsOffered],
  )
  const tip = useMemo(() => ({ choice: tipChoice, other: tipOther }), [tipChoice, tipOther])
  // The smallest card payment, for the words of a refusal that names it (`below_minimum`) and for
  // greying the pay-first part before the Send (#293, DA-1).
  const minCardMinor = state.paying?.minCardMinor ?? null
  // D117 "Pay unlocks at the minimum": under the venue's smallest card payment the pay-first part
  // cannot be paid by card, so the Send takes the bill lines alone and the part is drawn greyed.
  const payFirstBlock: Services['payFirstBlock'] =
    payFirst !== null && minCardMinor !== null && payFirst.totals.totalMinor < minCardMinor
      ? 'below_minimum'
      : null
  // The last Send's pay-first refusal, where its bill lines went without it.
  const [payFirstRefused, setPayFirstRefused] = useState<string | null>(null)

  /* --- commands on the order ------------------------------------------------------------ */
  const [notice, setNoticeText] = useState<string | null>(null)
  const [noticeIsPhoneLimit, setNoticeIsPhoneLimit] = useState(false)
  const setNotice = useCallback((text: string | null, phoneLimit = false) => {
    setNoticeText(text)
    setNoticeIsPhoneLimit(text !== null && phoneLimit)
  }, [])
  const dismissNotice = useCallback(() => setNotice(null), [setNotice])
  // A tap the check refused while the host asks nothing (DA-22). It goes the moment the host does
  // ask, or the phone holds a pass: then the sheet or the order itself answers.
  const [locationBlocked, setLocationBlocked] = useState(false)
  const locationAsks = (state.location?.prompt ?? 'none') !== 'none'
  const locationHeld = state.location?.state === 'held'
  useEffect(() => {
    if (locationAsks || locationHeld) setLocationBlocked(false)
  }, [locationAsks, locationHeld])
  // The last Send's answer was lost, before the host's state says so (it draws the line from then).
  // It is no notice: the line is `state.sendLost`'s, and this only bridges the moment before it.
  const [answerLost, setAnswerLost] = useState(false)
  const hostLost = state.sendLost != null
  const hostSaid = useRef(false)
  useEffect(() => {
    if (hostLost) hostSaid.current = true
    else if (hostSaid.current) {
      hostSaid.current = false
      setAnswerLost(false)
    }
  }, [hostLost])
  // A host that never says it still lets the guest send again after the hold (D120).
  useEffect(() => {
    if (!answerLost) return
    const timer = setTimeout(() => setAnswerLost(false), LOST_SEND_HOLD_MS)
    return () => clearTimeout(timer)
  }, [answerLost])
  const sendLost = state.sendLost ?? (answerLost ? LOST_WITHOUT_REF : null)
  // What this phone's last Send carried and which sent orders were listed when it went. A new order
  // that the host lists as Added with the same lines is that Send landing; one that was already
  // listed, one of other lines or one still sending is not (sent orders carry no action id).
  const [lastSend, setLastSend] = useState<{
    readonly before: ReadonlySet<string>
    readonly signature: string
  } | null>(null)
  const sendLanded =
    sendLost !== null &&
    lastSend !== null &&
    (state.sentOrders ?? NO_SENT).some(
      (sent) =>
        sent.state === 'added' &&
        !lastSend.before.has(sent.id) &&
        linesSignature(sent.lines) === lastSend.signature,
    )

  const [sending, setSending] = useState(false)
  const sendingNow = useRef(false)
  const [asked, setAsked] = useState<DuplicateAsk | null>(null)
  // The duplicate check closes itself (D117).
  useEffect(() => {
    if (asked === null) return
    const timer = setTimeout(() => setAsked(null), DUPLICATE_ASK_SECONDS * 1000)
    return () => clearTimeout(timer)
  }, [asked])
  const cancelAsk = useCallback(() => setAsked(null), [])

  // The price popup (D222): this phone's Send was refused because a price changed. It is drawn from
  // the order, so a line another phone takes off, or a price the menu changes, shows in it at once.
  const [priceAsk, setPriceAsk] = useState<{
    readonly changes: readonly PriceChangeView[]
    readonly confirmDuplicateOf: string | undefined
    readonly card: NewPricesQuestion['card']
  } | null>(null)
  const cancelPrices = useCallback(() => setPriceAsk(null), [])
  // A new price stopped the order after the Send was accepted (#1482, #1479): it ended Not sent, its
  // lines are back, and the same popup asks, once per order. A payment that ended for it gives the
  // sheet back to the order, with its tip, and a closed order opens for the question; another open
  // sheet is left alone.
  const askedFor = useRef(new Set<string>())
  useEffect(() => {
    const questions = newPricesToAsk(state.sentOrders, state.payment).flatMap((question) => {
      if (askedFor.current.has(question.id)) return []
      // The payment is read on its own, so the order may still be the one from before it ended.
      if (!order.known) return []
      const lines = order.lines.filter((line) =>
        question.changes.some((change) => priceKey(change) === priceKey(line)),
      )
      const back = lines.filter((line) => !line.held && !line.pending)
      if (lines.length > 0 && back.length === 0) return []
      // None of them is in the order any more: the payment's own screen, or the sent order, says why.
      const changes = question.changes.filter((change) =>
        back.some((line) => priceKey(change) === priceKey(line)),
      )
      if (changes.length === 0) askedFor.current.add(question.id)
      return changes.length === 0 ? [] : [{ ...question, changes }]
    })
    if (questions.length === 0) return
    for (const question of questions) askedFor.current.add(question.id)
    const changes = questions.flatMap((question) => question.changes)
    const changed = new Set(changes.map(priceKey))
    const paid = questions.find((question) => question.card !== null)
    setNewerPrices((known) => learnPrices(view, known, changes))
    setPriceAsk((ask) => ({
      changes: [...(ask?.changes ?? []).filter((of) => !changed.has(priceKey(of))), ...changes],
      confirmDuplicateOf: ask?.confirmDuplicateOf,
      card: paid?.card ?? ask?.card ?? null,
    }))
    if (paid !== undefined) {
      // A page loaded again knows the tip by its amount alone.
      const tipMinor = state.payment?.tipMinor ?? 0
      const back =
        sentTip.current ??
        (tipMinor > 0
          ? { choice: { kind: 'other' as const, minor: tipMinor }, other: typedMinor(tipMinor) }
          : null)
      sentTip.current = null
      if (back !== null) {
        setTipChoice(back.choice)
        setTipOther(back.other)
      }
      services.payControls?.dismiss()
    }
    if (sheet === null) openSheet('bag')
  }, [state.sentOrders, state.payment, view, services, sheet, openSheet, order])
  const priceCheck = useMemo<Services['priceCheck']>(() => {
    if (priceAsk === null) return null
    const drawn = priceAsk.changes.flatMap((change): PriceCheckItem[] => {
      const key = priceKey(change)
      const entry = order.resolved.lines.find((candidate) => {
        const line = order.lines.find((of) => of.id === candidate.line.key)
        return (
          priceKey(candidate.line) === key &&
          line !== undefined &&
          !line.held &&
          !line.pending &&
          candidate.available &&
          !order.soldOut(line.itemId)
        )
      })
      if (entry === undefined || entry.unit === null || entry.unit.minor === change.oldMinor) {
        return []
      }
      return [
        {
          key,
          itemId: change.itemId,
          options: entry.options.map((option) => option.name),
          oldMinor: change.oldMinor,
          newMinor: entry.unit.minor,
        },
      ]
    })
    return drawn.length === 0 ? null : drawn
  }, [priceAsk, order])
  // An item that left the order is asked about no more, also when somebody adds it again later.
  useEffect(() => {
    if (priceAsk === null) return
    const there = new Set(order.resolved.lines.map((entry) => priceKey(entry.line)))
    const changes = priceAsk.changes.filter((change) => there.has(priceKey(change)))
    if (changes.length === priceAsk.changes.length) return
    setPriceAsk(changes.length === 0 ? null : { ...priceAsk, changes })
  }, [priceAsk, order])
  // Every changed item left the order, or sold out, while the Send was on its way: there is nothing
  // to ask about, so the refusal says why nothing was sent and the rest can go with the next Send.
  const pricesAsked = useRef(false)
  useEffect(() => {
    if (priceAsk === null) pricesAsked.current = false
    else if (priceCheck !== null) pricesAsked.current = true
    else if (!pricesAsked.current) {
      setPriceAsk(null)
      setNotice(words.refusals.price_changed)
    }
  }, [priceAsk, priceCheck, setNotice, words])

  /**
   * Sends one order command; a refusal is worded here (the location panel answers its own codes).
   * `then` is what the caller does with the answer, the one after Allow too.
   */
  const act = useCallback(
    async (
      draft: CommandDraft,
      then?: (result: CommandResult | null) => void,
    ): Promise<CommandResult | null> => {
      setNotice(null)
      const command = { ...draft, actionId: newActionId() } as GuestCommand
      const isSend = command.kind === 'order.send'
      if (isSend) setAnswerLost(false)
      const word = (outcome: Outcome): CommandResult | null => {
        if (!alive.current) return null
        if (!outcome.ok) {
          // A Send with no usable answer: the order may already be in the POS, so D120's line speaks
          // and the guest is never offered "Try again".
          if (isSend) setAnswerLost(true)
          else setNotice(words.refusedOther)
          return null
        }
        const { result } = outcome
        if (result.status === 'pending' && result.code === ANSWER_LOST_CODE) {
          // A Send may already be in the POS, so D120's line speaks and no re-send is offered. An
          // edit is taken back by the host, and the weak-connection line says so rather than the
          // counter sliding back with nothing said (DA-23).
          if (isSend) setAnswerLost(true)
          else setNotice(words.offline)
          return result
        }
        if (result.status === 'rejected') {
          const code = result.code ?? null
          // The location sheet answers these itself (the consent screen, the failed check), and the
          // order sheet the duplicate check.
          if (code === 'location_failed' || code === 'duplicate_order') return result
          // The price popup answers this one, where the host named the items (D222).
          if (code === 'price_changed' && (result.priceChanges ?? []).length > 0) return result
          if (code === 'location_needed') {
            // While the host asks, its sheet answers. After "Not now" or "Stop location check" it
            // asks no more (D119), so the tap would do nothing: the page says why instead (DA-22).
            if (!hostAsks()) setLocationBlocked(true)
            return result
          }
          const named =
            code === 'item_unavailable' && result.subjectId != null
              ? items.get(result.subjectId)?.name.text
              : undefined
          setNotice(
            named !== undefined
              ? words.itemUnavailableNamed(named)
              : refusalText(words, code, {
                  command: command.kind,
                  minCard:
                    minCardMinor === null
                      ? null
                      : payMoney(minCardMinor, view.currency, view.locale),
                }),
            code === 'over_phone_limit',
          )
        }
        return result
      }
      return runAwaiting(command, (outcome) => {
        const result = word(outcome)
        then?.(result)
        return result
      })
    },
    [runAwaiting, hostAsks, words, items, minCardMinor, view.currency, view.locale, setNotice],
  )

  const add = useCallback<Services['add']>(
    (item, pick = {}) =>
      act({
        kind: 'order.add',
        itemId: item.id,
        optionIds: [...(pick.optionIds ?? [])],
        qty: pick.qty ?? 1,
        note: pick.note ?? '',
      }),
    [act],
  )
  const change = useCallback(
    (lineId: string, delta: number) => act({ kind: 'order.change', lineId, delta }),
    [act],
  )
  const remove = useCallback((lineId: string) => act({ kind: 'order.remove', lineId }), [act])
  const undo = useCallback((lineId: string) => act({ kind: 'order.undo', lineId }), [act])
  const restore = useCallback(
    (setAsideAt: number) => act({ kind: 'order.restore', setAsideAt }),
    [act],
  )

  const sendOrder = useCallback(
    async (confirmDuplicateOf?: string) => {
      if (sendingNow.current) return // two quick taps are one send
      const taking = order.resolved.lines.filter(order.sendable)
      // Under the venue's smallest card payment the pay-first part stays behind (#293, DA-1): the
      // Send is the bill lines alone, or nothing at all when there are none.
      const paying = payFirstBlock === null ? payFirst : null
      // The Send may be pay-first lines alone (#258): "Pay", which is such a Send with no bill lines.
      if (taking.length === 0 && paying === null) return
      // A tip over the lines is refused by the host: the sheet greys the button, and so is this.
      if (paying !== null && !paying.totals.tipValid) return
      // Send is blocked while the phone is offline, never queued (D121); the sheet greys the button.
      if (latest.current.services.state.offline === true) return
      // Nor while ordering is paused (D120): the sheet greys Send, and the bag stays as it is.
      if (latest.current.services.state.ordering?.state === 'paused') return
      sendingNow.current = true
      setAsked(null)
      setPriceAsk(null)
      setSending(true)
      setPayFirstRefused(null)
      setLastSend({
        before: new Set(
          (latest.current.services.state.sentOrders ?? NO_SENT).map((sent) => sent.id),
        ),
        signature: linesSignature(
          taking.map((entry) => ({
            itemId: entry.line.itemId,
            optionIds: entry.line.optionIds,
            qty: entry.line.qty,
          })),
        ),
      })
      try {
        const draft: CommandDraft = {
          kind: 'order.send',
          // Each line with the price of one the guest sees (D222): the host compares, and charges
          // its own.
          lines: orderLines(taking),
          ...(confirmDuplicateOf === undefined ? {} : { confirmDuplicateOf }),
          // One tap, one Send: the pay-first lines go with it and open their payment (D113).
          ...(paying === null ? {} : { payFirst: paying.part }),
        }
        await act(draft, (result) => {
          if (alive.current && result?.status === 'accepted') {
            // The pay part may have been refused on its own while the bill lines went (DA-1): its
            // code is drawn in the bag.
            const refusedPay = paying === null ? null : (result.payFirstRefused ?? null)
            setPayFirstRefused(refusedPay)
            // A payment that did start takes the tip with it, so the next one opens with nothing
            // selected (D127, DA-6).
            if (paying !== null && refusedPay === null) {
              sentTip.current = { choice: tipChoice, other: tipOther }
              setTipChoice(NO_TIP)
              setTipOther('')
            }
          }
          const changes = result?.code === 'price_changed' ? (result.priceChanges ?? []) : []
          if (changes.length > 0 && alive.current) {
            setNewerPrices((known) => learnPrices(latest.current.view, known, changes))
            setPriceAsk({ changes, confirmDuplicateOf, card: null })
          }
          if (result?.code === 'duplicate_order' && result.subjectId != null && alive.current) {
            setAsked({
              of: result.subjectId,
              minutes: minutesSinceSent(
                latest.current.services.state.sentOrders ?? [],
                result.subjectId,
                Date.now(),
              ),
            })
          }
        })
      } finally {
        sendingNow.current = false
        if (alive.current) setSending(false)
      }
    },
    [act, order, payFirst, payFirstBlock, tipChoice, tipOther],
  )

  const askedOf = priceAsk?.confirmDuplicateOf
  const priceCheckCard = priceAsk?.card ?? null
  const confirmPrices = useCallback(() => void sendOrder(askedOf), [sendOrder, askedOf])
  const removeChanged = useCallback(
    (key: string) => {
      for (const entry of order.resolved.lines) {
        const line = order.lines.find((candidate) => candidate.id === entry.line.key)
        if (line !== undefined && !line.held && !line.pending && priceKey(entry.line) === key) {
          void remove(line.id)
        }
      }
    },
    [order, remove],
  )

  // Escape closes the price popup first, then the sheet, unless the location sheet is over it: that
  // one is the top and takes the key.
  const locationUp =
    services?.location !== undefined && state.location != null && state.location.prompt !== 'none'
  const pricesUp = sheet === 'bag' && priceCheck !== null
  useEffect(() => {
    if (sheet === null || locationUp) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (pricesUp) cancelPrices()
      else closeSheet()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sheet, closeSheet, locationUp, pricesUp, cancelPrices])

  // The single-step Call a waiter (D127): the waiter button arms one call and opens the sheet.
  const armed = useRef(false)
  const armCall = useCallback(() => {
    armed.current = true
  }, [])
  const takeCall = useCallback(() => {
    const was = armed.current
    armed.current = false
    return was
  }, [])
  // The bill's "Pay N" (lane 3 S14): its tap arms the whole bill for the Pay sheet it opens.
  const wholeBillArmed = useRef(false)
  const armWholeBill = useCallback(() => {
    wholeBillArmed.current = true
  }, [])
  const takeWholeBill = useCallback(() => {
    const was = wholeBillArmed.current
    wholeBillArmed.current = false
    return was
  }, [])
  // A Pay sheet closed before its bill came leaves nothing armed for the next one.
  useEffect(() => {
    if (sheet !== 'pay') wholeBillArmed.current = false
  }, [sheet])
  const setTip = useCallback((choice: TipChoice) => setTipChoice(choice), [])

  // A table not open for phones shows the menu read-only (lane 3 S17): no Add, no dish order.
  const tableClosed = state.ordering?.state === 'closed'
  const canOrder = useCallback(
    (item: ViewItem) => features.ordering && !tableClosed && item.order.controls,
    [features.ordering, tableClosed],
  )

  const value = useMemo<Services>(
    () => ({
      view,
      assetBase,
      state,
      tableLabel,
      binding: services,
      words,
      guest: strings.guest,
      locale: view.locale,
      features,
      payOffAtVenue,
      run,
      runAwaiting,
      allowLocation,
      forgetWaiting,
      hostAsks,
      items,
      order,
      notesAndOptions: state.ordering?.notesAndOptions === true,
      notice,
      noticeIsPhoneLimit,
      dismissNotice,
      locationBlocked,
      add,
      change,
      remove,
      undo,
      restore,
      canOrder,
      openDish,
      payFirstState,
      payFirst,
      payFirstBlock,
      payFirstRefused,
      tip,
      setTip,
      setTipOther,
      sending,
      asked,
      cancelAsk,
      sendOrder,
      priceCheck,
      priceCheckCard,
      confirmPrices,
      removeChanged,
      cancelPrices,
      sendLost,
      sendLanded,
      sentOrders: state.sentOrders ?? NO_SENT,
      sheet,
      leaving: route.leaving,
      openSheet,
      closeSheet,
      armCall,
      takeCall,
      armWholeBill,
      takeWholeBill,
    }),
    [
      view,
      assetBase,
      state,
      tableLabel,
      services,
      words,
      strings,
      features,
      payOffAtVenue,
      run,
      runAwaiting,
      allowLocation,
      forgetWaiting,
      hostAsks,
      items,
      order,
      notice,
      noticeIsPhoneLimit,
      dismissNotice,
      locationBlocked,
      add,
      change,
      remove,
      undo,
      restore,
      canOrder,
      openDish,
      payFirstState,
      payFirst,
      payFirstBlock,
      payFirstRefused,
      tip,
      setTip,
      sending,
      asked,
      cancelAsk,
      sendOrder,
      priceCheck,
      priceCheckCard,
      confirmPrices,
      removeChanged,
      cancelPrices,
      sendLost,
      sendLanded,
      sheet,
      route.leaving,
      openSheet,
      closeSheet,
      armCall,
      takeCall,
      armWholeBill,
      takeWholeBill,
    ],
  )

  return <ServicesContext.Provider value={value}>{children}</ServicesContext.Provider>
}
