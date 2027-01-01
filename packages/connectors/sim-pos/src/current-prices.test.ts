// What articles and options cost now (Q43, D222 point 5, #1482): the venue changes a price at the
// simulated POS, and the connector's next reading gives it with no menu read between them.

import { posRef, type ServiceContext } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { createSimPosConnector } from './connector'
import { runWaiterOp } from './control/ops'
import { ManualClock } from './engine/clock'
import { SimEngine } from './engine/engine'
import { DEFAULT_SCENARIO } from './engine/scenario'
import { type SimSwitches, switchesOf } from './switches'
import { inProcessTransport } from './testing'

const CTX: ServiceContext = {
  now: () => new Date(0),
  timings: {
    readTimeoutMs: 1_000,
    writeTimeoutMs: 1_000,
    probeBudgetMs: 1_000,
    readBackWindowMs: 1_000,
  },
}
const ASKED = { items: [posRef('1001'), posRef('gin tonic')], options: [posRef('large')] }

function world(changes: Partial<SimSwitches> = { readsCurrentPrices: true }) {
  const engine = new SimEngine({
    switches: switchesOf('pilot', changes),
    scenario: { ...DEFAULT_SCENARIO, options: [{ id: 'large', priceMinor: 150 }] },
    clock: new ManualClock(),
  })
  const login = engine.apiLogins()[0]
  if (login === undefined) throw new Error('no API login')
  const connector = createSimPosConnector({
    transport: inProcessTransport(engine),
    login: { user: login.id, password: login.password },
    switches: engine.switches,
  })
  return { engine, connector }
}

describe('the current prices of the simulated POS', () => {
  it('gives the prices as the venue changed them, by hand on the control side', async () => {
    const { engine, connector } = world()
    runWaiterOp(engine, 'price', { article: 'gin tonic', priceMinor: 1_350 })
    runWaiterOp(engine, 'option-price', { option: 'large', priceMinor: '200' })

    expect(await connector.readCurrentPrices?.(CTX, ASKED)).toEqual({
      complete: true,
      value: {
        items: [
          { item: posRef('1001'), priceMinor: 450 },
          { item: posRef('gin tonic'), priceMinor: 1_350 },
        ],
        options: [{ option: posRef('large'), priceMinor: 200 }],
      },
    })
  })

  it('charges the new price for the next row and keeps the old one on a bill', () => {
    const { engine } = world()
    const add = () =>
      engine.waiter.addRound('30007', [{ article: 'gin tonic', quantity: '1' }]) as unknown
    add()
    engine.waiter.setPrice('gin tonic', 1_350)
    add()
    const rows = engine.state.bills.find((bill) => bill.table === '30007')?.rows ?? []
    expect(rows.map((row) => row.amountMinor)).toEqual([1_200, 1_350])
  })

  it('is incomplete where the POS has no price for one of the ids', async () => {
    const { connector } = world()
    const asked = { items: [posRef('1001'), posRef('gone')], options: [] }
    expect(await connector.readCurrentPrices?.(CTX, asked)).toEqual({
      complete: false,
      reason: 'the POS gave no price for everything asked',
    })
  })

  it('is not declared, and not answered, with the switch off', () => {
    const { engine, connector } = world({})
    expect(connector.capabilities.currentPrices).toBe(false)
    expect(connector.readCurrentPrices).toBeUndefined()
    expect(() => engine.waiter.setPrice('gone', 1)).toThrow('no article gone')
  })
})
