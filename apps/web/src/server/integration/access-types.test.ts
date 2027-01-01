// The lists of an organisation's POS connections and their venues do not compile without their proof
// (D212; the permissions plan, §4). Each function below is never called: `tsc` is what tests it,
// because an `@ts-expect-error` above a line that compiles is itself an error. Core's own reads:
// `place-types.test.ts` there.

import type { Can } from '@restro/core'
import type { DbPool } from '@restro/db'
import { expect, it } from 'vitest'

import { listNewVenueSources, loadTillVenueToAdd } from '../venues'
import {
  type IntegrationScope,
  type IntegrationServices,
  loadIntegrationsView,
  loadMenuSourceView,
} from './service'

declare const pool: DbPool
declare const services: IntegrationServices
declare const venue: Parameters<typeof loadMenuSourceView>[0]
declare const organization: IntegrationScope
declare const menu: Can<'menu.see'>
declare const connect: Can<'pos.edit'>
declare const maybe: Can<'venue_pos.see'> | null
const at = { tenantId: 'tn_x', venueId: 'vn_x' }

const neverCalled = [
  // @ts-expect-error naming the organisation is not a proof
  () => loadIntegrationsView(organization, at, services),
  // @ts-expect-error seeing the menu is not seeing the connections
  () => loadIntegrationsView(organization, menu, services),
  // @ts-expect-error the answer may be a no
  () => loadIntegrationsView(organization, maybe, services),
  // @ts-expect-error naming the venue is not a proof
  () => loadMenuSourceView(venue, at),
  // @ts-expect-error changing a connection is not seeing this venue's POS
  () => loadMenuSourceView(venue, connect),
  // @ts-expect-error naming the organisation is not a proof
  () => listNewVenueSources(pool, at),
  // @ts-expect-error changing a connection is not adding a venue
  () => listNewVenueSources(pool, connect),
  // @ts-expect-error changing a connection is not adding a venue
  () => loadTillVenueToAdd(pool, connect, 'in_x', 1),
]

it('a list of POS connections or their venues without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(8)
})
