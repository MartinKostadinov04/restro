// The DJ's night for the song requests end-to-end test (#526), as the service paths leave it. Raw
// SQL on the song tables, so it lives under `e2e/` like the other fixtures do (the write-target
// guard skips such folders; a fixture is not app code). Run by the test itself, as the database
// owner, after `seed-songs-e2e.ts seed`:
//
//   night   the night as it runs: the door open, a set of three songs, three greeting orders in the
//           tray — two to read on their own and one naming a song in the queue (D203) — five
//           requests in the queue behind the set, and two songs already played. Every request is a
//           free one (a fixture holds no money; the money's own rules are core's tests).
//   many    the same with a hundred and twenty requests in the queue.
//   empty   no request yet, and the door closed.
//   off     no request yet, and 'Take song requests' switched off.
//   read    prints one line of JSON per request of the night: title, status, reason, kind, the
//           greeting's words and the song it names.
//
// Refuses a database that is not on this machine.
import { createHash } from 'node:crypto'

import { newId, serviceDate } from '@restro/core'
import pg from 'pg'

import { assertDevEnvironment } from '../lib/guard'

const SEED = ['restro', 'system', 'e2e-songs-night'] as const
const PROVIDER = 'e2e-music'

const [state] = process.argv.slice(2)
if (!['night', 'many', 'empty', 'off', 'read'].includes(state ?? '')) {
  console.error('songs-night <night|many|empty|off|read>')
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
      `select s.title, r.status, r.reason, r.kind, r.greeting_text, r.attached_to_id,
              r.settled_at is not null as settled
         from restro.song_requests r left join restro.songs s on s.id = r.song_id
        where r.venue_id = $1 and r.service_date = $2
        order by r.asked_at`,
      [venue.id, night],
    )
    console.log(JSON.stringify(read.rows))
  } else {
    await clear(venue.id)
    await write(venue.tenant_id, venue.id, night, state ?? '')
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
     values ($1, $2, $3, true, 3, $4, $5, $6)`,
    [tenantId, venueId, scene !== 'off', ...SEED],
  )
  const open = scene !== 'empty'
  await owner.query(
    `insert into restro.song_nights
       (tenant_id, venue_id, service_date, requests_open, opened_at, closed_at, source, actor, job_id)
     values ($1, $2, $3, $4, now(), case when $4 then null else now() end, $5, $6, $7)`,
    [tenantId, venueId, night, open, ...SEED],
  )
  if (scene === 'empty' || scene === 'off') return

  let entered = 0
  // How long ago each request was asked, oldest first. **Every one is inside the venue's release
  // time** (90 minutes by default), as on a real night: the worker runs beside this test and ends a
  // request whose time is over, and an Undo counts that time from the asking again. Half a minute
  // apart, so the hundred and twenty of `many` still fit between the oldest and now.
  let askedSecondsAgo = 75 * 60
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

  /**
   * One row of the night, song or greeting order (D203): a greeting carries its own words, no song
   * of its own, and at most the `sq_` id of the request it asks to be read with. A song's row
   * carries no words at all — that column is the greeting order's own subject now.
   */
  async function request(input: {
    readonly title?: string
    readonly status: 'waiting' | 'with_dj' | 'played'
    readonly greetingText?: string
    readonly attachedToId?: string
    readonly supporters?: number
    readonly guestName?: string
  }): Promise<string> {
    const id = newId('sq')
    const hash = createHash('sha256').update(id).digest('hex')
    const songId = input.title === undefined ? null : await song(input.title)
    askedSecondsAgo -= 30
    const played = input.status === 'played'
    await owner.query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, attached_to_id,
          guest_session_hash, guest_name, greeting_text, status, is_free, amount_minor,
          currency, supporters, asked_at, release_by, marked_at, marked_by, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, 0, 'EUR', $12,
          now() - make_interval(secs => $13),
          case when $16::timestamptz is null then now() - make_interval(secs => $13)
            + make_interval(mins =>
                (select release_minutes from restro.song_settings where venue_id = $3)) end,
          $14, $15, $16, $17, $18, $19)`,
      [
        id,
        tenantId,
        venueId,
        night,
        songId === null ? 'greeting' : 'song',
        songId,
        input.attachedToId ?? null,
        hash,
        input.guestName ?? null,
        input.greetingText ?? null,
        input.status,
        input.supporters ?? 1,
        askedSecondsAgo,
        played ? new Date(Date.now() - 3_600_000) : null,
        played ? 'user:e2e' : null,
        played ? new Date(Date.now() - 3_600_000) : null,
        ...SEED,
      ],
    )
    await owner.query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
          amount_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, true, 0, $7, $8, $9)`,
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
    return id
  }

  await request({ title: 'Earlier one', status: 'played' })
  await request({ title: 'Earlier two', status: 'played' })
  await request({ title: 'Set A', status: 'with_dj', supporters: 3, guestName: 'Ana' })
  await request({ title: 'Set B', status: 'with_dj' })
  await request({ title: 'Set C', status: 'with_dj' })
  // The tray: a greeting order waits for the DJ on its own, never in the awaiting-play set, and it
  // is not a song in the night's count (D169, D203).
  await request({ status: 'waiting', greetingText: 'Hello to the table by the window' })
  // One greeting names the song it asks to be read with, which is a request of the queue behind
  // the set: the note is on the greeting's own row and the song is marked on its own.
  const gift = await request({ title: 'Gift song', status: 'waiting' })
  await request({ status: 'waiting', greetingText: 'For Maria, with love', attachedToId: gift })
  await request({ status: 'waiting', greetingText: 'Cheers from the back room' })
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
