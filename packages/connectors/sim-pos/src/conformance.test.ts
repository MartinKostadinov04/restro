// The conformance kit on the simulated POS (#68 done-when): both profiles, in process and over
// HTTP through MSW, plus one run with every capability the switches can declare switched on, so
// the kit's declared branches (several bills, first items open a bill, part quantities, who
// entered a line, Restro's reference, bars, receipt numbers, training mode, a tip on close) run
// too. Both profiles keep the tip switch off (Q41 is open); `pilot` runs once more with it on,
// and once more closing one bill with several card payments read back (Q20, D160 §3, #541), and
// once for each answer of D221's two facts: an emptied bill, and a bill changed since its reading.

import { serviceConnectorSuite } from '@restro/core/connectors/testing'
import { setupServer } from 'msw/node'
import { afterAll, beforeAll } from 'vitest'

import { fetchTransport } from './client'
import { ManualClock } from './engine/clock'
import { SimEngine } from './engine/engine'
import { DEFAULT_SCENARIO, type SimScenario } from './engine/scenario'
import { PROFILE_NAMES, type SimSwitches, switchesOf } from './switches'
import { inProcessTransport, simPosHandlers, simPosHarness } from './testing'

function engineOf(switches: Parameters<typeof switchesOf>[0], changes: Partial<SimSwitches> = {}) {
  const clock = new ManualClock()
  return { clock, engine: new SimEngine({ switches: switchesOf(switches, changes), clock }) }
}

for (const profile of PROFILE_NAMES) {
  const { clock, engine } = engineOf(profile)
  serviceConnectorSuite(
    simPosHarness({
      name: `sim-pos ${profile}, in process`,
      engine,
      clock,
      transport: inProcessTransport(engine),
    }),
  )
}

const overHttp = PROFILE_NAMES.map((profile) => ({
  profile,
  base: `http://${profile}.sim-pos.localhost`,
  ...engineOf(profile),
}))
const tipInProcess = engineOf('pilot', { tipAsLine: true })
const tipOverHttp = {
  base: 'http://pilot-tip.sim-pos.localhost',
  ...engineOf('pilot', { tipAsLine: true }),
}
// The electronic receipt (D127, #186): the POS sends it, and the close returns its file.
const sendsInProcess = engineOf('pilot', { electronicReceipt: true })
const fileInProcess = engineOf('pilot', { electronicReceipt: true, electronicReceiptFile: true })
const fileOverHttp = {
  base: 'http://pilot-file.sim-pos.localhost',
  ...engineOf('pilot', { electronicReceipt: true, electronicReceiptFile: true }),
}
// Several card payments on one close, each reference read back on the closed bill (#541).
const severalSwitches = { severalPaymentsPerClose: true, readClosedBills: true }
const severalInProcess = engineOf('pilot', severalSwitches)
const severalOverHttp = {
  base: 'http://pilot-several.sim-pos.localhost',
  ...engineOf('pilot', severalSwitches),
}
// D221's two facts (#1465): the profiles declare neither.
const closesItself = engineOf('pilot', { saysEmptiedBillCloses: true })
const refusesChanged = engineOf('pilot', {
  closeRefusesChangedBill: true,
  tipAsLine: true,
  receiptNumberOnClose: true,
  readClosedBills: true,
  prepaymentSale: true,
  prepaymentDiscountOnClose: true,
})
const appClosesSwitches = {
  emptiedBill: 'staysOpen',
  closeEmptyBill: true,
  closeRefusesChangedBill: true,
  tipAsLine: true,
  // Both, so that the kit can see that an empty bill closes with no receipt.
  readClosedBills: true,
  receiptNumberOnClose: true,
} as const
const appCloses = engineOf('pilot', appClosesSwitches)
const appClosesOverHttp = {
  base: 'http://pilot-closes.sim-pos.localhost',
  ...engineOf('pilot', appClosesSwitches),
}
// What articles and options cost now (Q43, D222, #1482): the profiles declare it no more than D221's.
const PRICED: SimScenario = {
  ...DEFAULT_SCENARIO,
  options: [
    { id: 'large', priceMinor: 150 },
    { id: '501', priceMinor: 0 },
  ],
}
const pricesOf = () => {
  const clock = new ManualClock()
  const switches = switchesOf('pilot', { readsCurrentPrices: true })
  // One price a page, so that a reading of several is a list of pages (rule 6).
  return { clock, engine: new SimEngine({ switches, scenario: PRICED, clock, pageSize: 1 }) }
}
const pricesInProcess = pricesOf()
const pricesOverHttp = { base: 'http://pilot-prices.sim-pos.localhost', ...pricesOf() }
const server = setupServer(
  ...simPosHandlers(pricesOverHttp.engine, pricesOverHttp.base),
  ...overHttp.flatMap(({ engine, base }) => simPosHandlers(engine, base)),
  ...simPosHandlers(tipOverHttp.engine, tipOverHttp.base),
  ...simPosHandlers(fileOverHttp.engine, fileOverHttp.base),
  ...simPosHandlers(severalOverHttp.engine, severalOverHttp.base),
  ...simPosHandlers(appClosesOverHttp.engine, appClosesOverHttp.base),
)
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())

for (const { profile, base, clock, engine } of overHttp) {
  serviceConnectorSuite(
    simPosHarness({
      name: `sim-pos ${profile}, over HTTP`,
      engine,
      clock,
      transport: fetchTransport(base, { env: 'test' }),
    }),
  )
}

serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot with a tip line on close, in process',
    engine: tipInProcess.engine,
    clock: tipInProcess.clock,
    transport: inProcessTransport(tipInProcess.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot with a tip line on close, over HTTP',
    engine: tipOverHttp.engine,
    clock: tipOverHttp.clock,
    transport: fetchTransport(tipOverHttp.base, { env: 'test' }),
  }),
)

serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose POS sends the electronic receipt, in process',
    engine: sendsInProcess.engine,
    clock: sendsInProcess.clock,
    transport: inProcessTransport(sendsInProcess.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose close returns the receipt file, in process',
    engine: fileInProcess.engine,
    clock: fileInProcess.clock,
    transport: inProcessTransport(fileInProcess.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose close returns the receipt file, over HTTP',
    engine: fileOverHttp.engine,
    clock: fileOverHttp.clock,
    transport: fetchTransport(fileOverHttp.base, { env: 'test' }),
  }),
)

serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot closing one bill with several card payments, in process',
    engine: severalInProcess.engine,
    clock: severalInProcess.clock,
    transport: inProcessTransport(severalInProcess.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot closing one bill with several card payments, over HTTP',
    engine: severalOverHttp.engine,
    clock: severalOverHttp.clock,
    transport: fetchTransport(severalOverHttp.base, { env: 'test' }),
  }),
)

serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose emptied bill closes by itself, in process',
    engine: closesItself.engine,
    clock: closesItself.clock,
    transport: inProcessTransport(closesItself.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot that refuses to close a changed bill, in process',
    engine: refusesChanged.engine,
    clock: refusesChanged.clock,
    transport: inProcessTransport(refusesChanged.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose emptied bill an outside app closes, in process',
    engine: appCloses.engine,
    clock: appCloses.clock,
    transport: inProcessTransport(appCloses.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot whose emptied bill an outside app closes, over HTTP',
    engine: appClosesOverHttp.engine,
    clock: appClosesOverHttp.clock,
    transport: fetchTransport(appClosesOverHttp.base, { env: 'test' }),
  }),
)

serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot that reads current prices, in process',
    engine: pricesInProcess.engine,
    clock: pricesInProcess.clock,
    transport: inProcessTransport(pricesInProcess.engine),
  }),
)
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos pilot that reads current prices, over HTTP',
    engine: pricesOverHttp.engine,
    clock: pricesOverHttp.clock,
    transport: fetchTransport(pricesOverHttp.base, { env: 'test' }),
  }),
)

const wide = engineOf('pilot', {
  readsCurrentPrices: true,
  billsPerTable: 'several',
  firstItemsOpenBill: true,
  lineShowsWhoAndWhen: true,
  lineCarriesCallerRef: true,
  repeatSafeAdd: true,
  movePartialQuantity: true,
  readsTableBar: true,
  oneLoginPerBar: false,
  notesReachTicket: true,
  receiptNumberOnClose: true,
  trainingMode: true,
  tipAsLine: true,
  severalPaymentsPerClose: true,
  emptiedBill: 'staysOpen',
  closeEmptyBill: true,
  closeRefusesChangedBill: true,
})
serviceConnectorSuite(
  simPosHarness({
    name: 'sim-pos with every capability on, in process',
    engine: wide.engine,
    clock: wide.clock,
    transport: inProcessTransport(wide.engine),
  }),
)
