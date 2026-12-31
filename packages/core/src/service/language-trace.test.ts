// Who changed the venue's menu languages (D218), on Postgres: one line in the venue's Log for each
// change, whoever made it, saved with the change or neither is. Skipped without a database.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import { changeVenueLanguages, readVenueLanguages } from '../apply'
import { hasDatabase } from '../apply/test-database'
import type { LanguageChange } from '../languages'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { languageTrace } from './language-trace'

describe.skipIf(!hasDatabase)('who changed the languages (as the restro_app role)', () => {
  let world: ServiceWorld
  let userId = ''

  beforeAll(async () => {
    world = await openServiceWorld('language-trace')
    userId = await world.addUser('owner')
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  const lines = async () =>
    (
      await world.owner.query(
        `select kind, reason, retention, service_date::text as day, source, actor, details
           from restro.log_entries where venue_id = $1 and reason = 'languages' order by seq`,
        [world.venueId],
      )
    ).rows
  const change = (step: LanguageChange, trace: Parameters<typeof changeVenueLanguages>[3]) =>
    changeVenueLanguages(
      world.app,
      seedAuthority(world.tenantId),
      { venueId: world.venueId, change: step },
      trace,
    )

  it('one line per change, with the person, or as Restro’s team; none when nothing changed', async () => {
    // 03:00 in Sofia is still the night before.
    const now = new Date('2026-12-05T01:00:00Z')
    const by = { userId, sessionId: 'sess-1' }
    const person = { trace: languageTrace({ actor: { kind: 'user', ...by }, now }) }
    const team = { trace: languageTrace({ actor: { kind: 'operator', ...by }, now }) }
    await change({ kind: 'add', language: 'de_DE' }, person)
    await change({ kind: 'add', language: 'de_DE' }, person)
    await change({ kind: 'show', language: 'de_DE', shown: true }, team)
    const line = {
      kind: 'settings.changed',
      reason: 'languages',
      retention: 'record',
      day: '2026-12-04',
    }
    expect(await lines()).toEqual([
      {
        ...line,
        source: 'staff',
        actor: `user:${userId}`,
        details: { change: 'add', language: 'de_DE' },
      },
      {
        ...line,
        source: 'restro',
        actor: `operator:${userId}`,
        details: { change: 'show', language: 'de_DE', shown: true },
      },
    ])
  })

  it('a change whose line cannot be written is not made', async () => {
    const { app, tenantId, venueId } = world
    const may = seedCan('venue.features', tenantId, venueId)
    const [before, written] = [await readVenueLanguages(app, may), await lines()]
    const trace = async () => {
      throw new Error('the record could not be written')
    }
    await expect(change({ kind: 'add', language: 'it_IT' }, { trace })).rejects.toThrow(
      'the record could not be written',
    )
    expect(await readVenueLanguages(app, may)).toEqual(before)
    expect(await lines()).toEqual(written)
  })
})
