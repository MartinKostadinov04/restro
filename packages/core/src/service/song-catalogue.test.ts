// The catalogue's one writer, on a real Postgres as the restro_app role (D173; #1232). Skipped
// without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// Every other test of a song request puts its songs in the table beforehand, so until #1232 nothing
// ever saved a song a guest chose for the first time, and two of the table's own checks refused it:
// any song with a cover, and any whose id starts with `-` or `_`.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { type RecordSongsInput, recordSongs } from './song-catalogue'

/** Eleven characters, as the service's ids are, and new on every run. */
const refOf = (first: string) => `${first}${randomUUID().replaceAll('-', '').slice(0, 10)}`
const coverOf = (ref: string) => `https://i.ytimg.com/vi/${ref}/hqdefault.jpg`
/** An address with `length` characters after `https://`. */
const addressOf = (length: number) => `https://${'a'.repeat(length)}`

describe.skipIf(!hasDatabase)(
  'a song remembered for the first time (as the restro_app role)',
  () => {
    let world: ServiceWorld
    const refs: string[] = []

    const newRef = (first: string) => {
      const ref = refOf(first)
      refs.push(ref)
      return ref
    }
    const record = (
      providerRef: string,
      artworkUrl: string | null,
      reason: RecordSongsInput['reason'] = 'seen',
    ) =>
      recordSongs(world.app, {
        providerKind: 'youtube',
        reason,
        actor: 'guest',
        jobId: `songs-choose-${randomUUID()}`,
        songs: [
          {
            providerRef,
            title: 'Midnight Drive',
            artist: 'A Band',
            durationMs: 200_000,
            artworkUrl,
          },
        ],
      })
    const stored = async (providerRef: string) =>
      (
        await world.owner.query(
          `select id, title, artwork_url from restro.songs
         where provider_kind = 'youtube' and provider_ref = $1`,
          [providerRef],
        )
      ).rows as { id: string; title: string; artwork_url: string | null }[]

    beforeAll(async () => {
      world = await openServiceWorld('song-catalogue')
    }, 180_000)

    afterAll(async () => {
      if (world === undefined) return
      await world.owner.query('delete from restro.songs where provider_ref = any($1::text[])', [
        refs,
      ])
      await world.close()
    })

    it.each([
      ['a letter', 'k'],
      ['a digit', '7'],
      ['a hyphen', '-'],
      ['an underscore', '_'],
    ])('saves a song with its cover where the id starts with %s', async (_case, first) => {
      const ref = newRef(first)
      const [recorded] = await record(ref, coverOf(ref))
      expect(await stored(ref)).toEqual([
        { id: recorded?.id, title: 'Midnight Drive', artwork_url: coverOf(ref) },
      ])
    })

    it('answers the same song again with the row it already holds', async () => {
      const ref = newRef('k')
      const [first] = await record(ref, coverOf(ref))
      const [second] = await record(ref, coverOf(ref))
      expect(second).toEqual(first)
      expect(await stored(ref)).toHaveLength(1)
    })

    it('takes the service’s newer cover on a refresh', async () => {
      const ref = newRef('-')
      await record(ref, null)
      await record(ref, coverOf(ref), 'refreshed')
      expect((await stored(ref))[0]?.artwork_url).toBe(coverOf(ref))
    })

    it('saves the longest address the boundary takes, and refuses a longer one', async () => {
      const ref = newRef('k')
      await record(ref, addressOf(2000))
      expect((await stored(ref))[0]?.artwork_url).toHaveLength(2008)
      await expect(record(newRef('k'), addressOf(2001))).rejects.toThrow()
    })

    // The table's own checks, met directly: the boundary above them must not be what holds the line.
    it.each([
      ['an address longer than the boundary takes', { artwork_url: addressOf(2001) }],
      ['an address that is not https', { artwork_url: 'http://i.ytimg.com/a.jpg' }],
      ['an address with a space in it', { artwork_url: 'https://i.ytimg.com/a b.jpg' }],
      ['a preview longer than the boundary takes', { preview_url: addressOf(2001) }],
      ['an id that starts with a full stop', { provider_ref: '.bcdefghijk' }],
    ])('the table itself refuses %s', async (_case, over) => {
      const row = {
        provider_ref: newRef('k'),
        artwork_url: null,
        preview_url: null,
        ...over,
      }
      await expect(
        world.owner.query(
          `insert into restro.songs
           (id, provider_kind, provider_ref, title, artist, artwork_url, preview_url,
            source, actor, job_id)
         values ($1, 'youtube', $2, 'A song', 'A Band', $3, $4, 'restro', 'system', 'test-seed')`,
          [
            `sg_${randomUUID().replaceAll('-', '')}`,
            row.provider_ref,
            row.artwork_url,
            row.preview_url,
          ],
        ),
        // 23514 is a refused check; the fault of #1232 was 2201B, a check that could not run at all.
      ).rejects.toMatchObject({ code: '23514' })
    })
  },
)
