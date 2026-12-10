// The DJ's night for the song requests end-to-end test (#526), as the service paths leave it. Raw
// SQL on the song tables, so it lives under `e2e/` like the other fixtures do (the write-target
// guard skips such folders; a fixture is not app code). Run by the test itself, as the database
// owner, after `seed-songs-e2e.ts seed`:
//
//   night   the night as it runs: the door open, a set of three songs, a free-standing greeting to
//           read on its own list, a tied greeting and a free-standing one waiting for his eyes, five
//           requests in the queue behind the set, and two songs already played. Every request is a
//           free one (a fixture holds no money; the money's own rules are core's tests).
//   many    the same with a hundred and twenty requests in the queue.
//   empty   no request yet, and the door closed.
//   read    prints one line of JSON per request of the night: title, status, reason, greeting state.
//
// Refuses a database that is not on this machine.
import { createHash } from 'node:crypto'

import { newId, serviceDate } from '@restro/core'
import pg from 'pg'

import { assertDevEnvironment } from '../lib/guard'

const SEED = ['restro', 'system', 'e2e-songs-night'] as const
const PROVIDER = 'e2e-music'

const [state] = process.argv.slice(2)
if (state !== 'night' && state !== 'many' && state !== 'empty' && state !== 'read') {
  console.error('songs-night <night|many|empty|read>')
  process.exit(1)
}

const url = process.env.DATABASE_URL_OWNER
if (!url) throw new Error('songs-night needs DATABASE_URL_OWNER (see .env.example).')
assertDevEnvironment({ ...process.env, DATABASE_URL: url })
const owner = new pg.Pool({ connectionString: url, max: 1 })

try {
  const { rows } = await owner.query<{
    tenant_id: string
    id: string
    timezone: string
    service_day_ends_at: string
  }>(
    `select tenant_id, id, timezone, service_day_ends_at::text from restro.venues where slug = 'songs-club'`,
  )
  const venue = rows[0]
  if (!venue) throw new Error('Run scripts/seed-songs-e2e.ts first: there is no Songs Club.')
  const night = serviceDate(new Date(), venue.timezone, venue.service_day_ends_at)

  if (state === 'read') {
    const read = await owner.query(
      `select s.title, r.status, r.reason, r.greeting_state, r.kind, r.settled_at is not null as settled
         from restro.song_requests r left join restro.songs s on s.id = r.song_id
        where r.venue_id = $1 and r.service_date = $2
        order by r.asked_at`,
      [venue.id, night],
    )
    console.log(JSON.stringify(read.rows))
  } else {
    await clear(venue.id)
    await write(venue.tenant_id, venue.id, night, state)
  }
} finally {
  await owner.end()
}

/** Every run starts the night again, so no story inherits another's. */
async function clear(venueId: string) {
  for (const table of [
    'song_awaiting',
    'song_cooldowns',
    'song_supports',
    'song_requests',
    'song_nights',
    'song_settings',
  ]) {
    await owner.query(`delete from restro.${table} where venue_id = $1`, [venueId])
  }
  await owner.query('delete from restro.songs where provider_kind = $1', [PROVIDER])
}

async function write(tenantId: string, venueId: string, night: string, scene: string) {
  await owner.query(
    `insert into restro.song_settings
       (tenant_id, venue_id, requests_on, free_requests_on, awaiting_set_size, source, actor, job_id)
     values ($1, $2, true, true, 3, $3, $4, $5)`,
    [tenantId, venueId, ...SEED],
  )
  const open = scene !== 'empty'
  await owner.query(
    `insert into restro.song_nights
       (tenant_id, venue_id, service_date, requests_open, opened_at, closed_at, source, actor, job_id)
     values ($1, $2, $3, $4, now(), case when $4 then null else now() end, $5, $6, $7)`,
    [tenantId, venueId, night, open, ...SEED],
  )
  if (scene === 'empty') return

  let entered = 0
  let minutes = 120
  let counter = 0

  async function song(title: string): Promise<string> {
    counter += 1
    const id = newId('sg')
    await owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, PROVIDER, `e2e-songs-${counter}`, title, `Artist ${counter}`, ...SEED],
    )
    return id
  }

  async function request(input: {
    readonly title?: string
    readonly status: 'waiting' | 'with_dj' | 'played'
    readonly greeting?: { readonly text: string; readonly state: 'waiting' | 'approved' }
    readonly supporters?: number
    readonly guestName?: string
  }) {
    const id = newId('sq')
    const hash = createHash('sha256').update(id).digest('hex')
    const songId = input.title === undefined ? null : await song(input.title)
    minutes -= 1
    const played = input.status === 'played'
    await owner.query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, guest_name,
          greeting_text, greeting_state, greeting_by, greeting_at, status, is_free, amount_minor,
          currency, supporters, asked_at, release_by, marked_at, marked_by, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true, 0, 'EUR', $14,
          now() - make_interval(mins => $15), now() + interval '60 minutes', $16, $17, $18, $19, $20, $21)`,
      [
        id,
        tenantId,
        venueId,
        night,
        songId === null ? 'greeting' : 'song',
        songId,
        hash,
        input.guestName ?? null,
        input.greeting?.text ?? null,
        input.greeting?.state ?? null,
        input.greeting?.state === 'approved' ? 'user:e2e' : null,
        input.greeting?.state === 'approved' ? new Date() : null,
        input.status,
        input.supporters ?? 1,
        minutes,
        played ? new Date(Date.now() - 3_600_000) : null,
        played ? 'user:e2e' : null,
        played ? new Date(Date.now() - 3_600_000) : null,
        ...SEED,
      ],
    )
    await owner.query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
          amount_minor, greeting_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, true, 0, 0, $7, $8, $9)`,
      [newId('sb'), tenantId, venueId, id, hash, input.guestName ?? null, ...SEED],
    )
    if (input.status === 'with_dj') {
      entered += 1
      await owner.query(
        `insert into restro.song_awaiting
           (tenant_id, venue_id, service_date, song_request_id, entered_no, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [tenantId, venueId, night, id, entered, ...SEED],
      )
    }
  }

  await request({ title: 'Earlier one', status: 'played' })
  await request({ title: 'Earlier two', status: 'played' })
  await request({ title: 'Set A', status: 'with_dj', supporters: 3, guestName: 'Ana' })
  await request({
    title: 'Set B',
    status: 'with_dj',
    greeting: { text: 'Happy birthday Boyan', state: 'approved' },
  })
  await request({ title: 'Set C', status: 'with_dj' })
  // A free-standing greeting the DJ approved waits on its own list: it is never with the DJ in the
  // awaiting-play set, and it is not a song in the night's count (D169).
  await request({
    status: 'waiting',
    greeting: { text: 'Hello to the table by the window', state: 'approved' },
  })
  await request({
    title: 'Gift song',
    status: 'waiting',
    greeting: { text: 'For Maria, with love', state: 'waiting' },
  })
  await request({
    status: 'waiting',
    greeting: { text: 'Cheers from the back room', state: 'waiting' },
  })
  const queued = scene === 'many' ? 120 : 5
  for (let index = 1; index <= queued; index += 1) {
    await request({ title: `Queue ${String(index).padStart(3, '0')}`, status: 'waiting' })
  }
  await owner.query(
    `update restro.song_nights set awaiting_entered = $4
      where venue_id = $1 and service_date = $2 and tenant_id = $3`,
    [venueId, night, tenantId, entered],
  )
}
