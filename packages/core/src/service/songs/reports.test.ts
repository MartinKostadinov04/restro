// Integration tests of a guest's report on his own song request and the reply that closes it
// (ticket #530; row 1.18, D120), on a real Postgres through `applyService`.
//
// What they pin: a report reaches the alert list and the Log; closing needs a written reply, and
// neither Done nor the day's close gets around that; a second report is refused `report_open`, while
// it is open and after it is closed; a reason that cannot apply to the request is refused; the same
// tap twice is one report; a report moves nothing the published queue carries.
//
// Round two adds what his phone reads back (`readGuestSongs`): the report on the row of the guest
// who asked, and **nothing at all** on the row of a guest who only added an ask to that request,
// whose list holds it too (#528) — the report and the venue's reply are the asker's. A stray
// `details` field reads cautiously rather than blanking their screen.
//
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { SONG_REPORT_REASONS } from '../../song-report'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readLog } from '../night-read'
import { readTonight } from '../read'
import { readGuestSongs } from './guest'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

describe.skipIf(!hasDatabase)('a guest’s report on his own song request', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let managerId: string
  const songIds: string[] = []

  const guest = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
  })
  const person = (userId: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: new Date(),
    via: 'tonight',
  })
  const run = async (command: Record<string, unknown>, context: ServiceContext) =>
    (await applyService(world.app, command, context)).result
  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = await run(command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }
  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

  /**
   * A new song for this test: a song already asked for tonight gets a second ask, not a second
   * request.
   */
  async function newSong(): Promise<string> {
    const id = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'A Song', 'A Band', 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`],
    )
    songIds.push(id)
    return id
  }
  /** A paid song request by `who`, optionally with a tied greeting. */
  async function ask(who: string, greetingText?: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: await newSong(),
        handleHash: handleOf(who),
        ...(greetingText === undefined ? {} : { greetingText }),
      },
      guest(),
    )
    return details.songRequestId as string
  }
  /** A greeting on its own, by `who`. */
  async function askGreeting(who: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        greetingText: 'Happy birthday',
        handleHash: handleOf(who),
      },
      guest(),
    )
    return details.songRequestId as string
  }
  const report = (who: string, songRequestId: string, reason: string, actionId = randomUUID()) =>
    run(
      {
        type: 'song_request.report',
        actionId,
        sessionHash: sessionOf(who),
        songRequestId,
        reason,
      },
      guest(),
    )
  const alertsOf = (songRequestId: string) =>
    rows(
      `select id, kind, audience, subject_id, permission, details, done_at, done_by, source, actor, job_id
         from restro.alerts where kind = 'song_report' and subject_id = $1`,
      [songRequestId],
    )

  beforeAll(async () => {
    world = await openServiceWorld('song-reports')
    ownerId = await world.addUser('owner')
    await setModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djId)
    // A person who may not work the request queue: a waiter's own key only.
    managerId = await world.addUser('staff')
    await world.addStaff(['alerts.answer'], managerId)
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        tiedGreetingsOn: true,
        freeStandingGreetingsOn: true,
        releaseMinutes: 90,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
  }, 180_000)

  afterAll(async () => {
    if (world !== undefined) {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await world.close()
    }
    if (songIds.length > 0) {
      const owner = openOwnerPool()
      try {
        await owner.query('delete from restro.songs where id = any($1::text[])', [songIds])
      } finally {
        await owner.end()
      }
    }
  })

  it('files a report that reaches the alert list and the Log, beside the request’s own lines', async () => {
    const id = await ask('ann')
    const details = await accepted(
      {
        type: 'song_request.report',
        actionId: randomUUID(),
        sessionHash: sessionOf('ann'),
        songRequestId: id,
        reason: 'song',
      },
      guest(),
    )
    expect(details).toMatchObject({ songRequestId: id, state: 'open' })

    // The alert list: one open alert of its own kind about this request, with service data's
    // provenance (source, actor and job; no layer) and the key that answers it.
    const [alert] = await alertsOf(id)
    expect(alert).toMatchObject({
      audience: 'venue',
      permission: 'songs.queue',
      done_at: null,
      source: 'guest',
    })
    expect(alert?.details).toMatchObject({ songRequestId: id, reason: 'song', state: 'open' })
    const tonight = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: 'sess-read' },
    })
    if (!tonight.ok) throw new Error(tonight.code)
    expect(tonight.tonight.alerts.map((row) => row.id)).toContain(alert?.id)

    // The Log: the report's own line names the request and carries codes only, and sits in the one
    // Log the request's money lines are written to.
    const lines = await rows(
      `select kind, to_state, reason, details, retention, source, actor, job_id
         from restro.log_entries where song_request_id = $1 order by seq`,
      [id],
    )
    const kinds = lines.map((line) => line.kind)
    expect(kinds).toContain('song_request.asked')
    expect(kinds).toContain('song_request.report')
    expect(kinds).toContain('alert.raised')
    expect(lines.find((line) => line.kind === 'song_request.report')).toMatchObject({
      to_state: 'open',
      reason: 'song',
      retention: 'record',
    })
    const log = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: 'sess-read' },
    })
    if (!log.ok) throw new Error(log.code)
    expect(log.page.rows.map((row) => row.kind)).toContain('song_request.report')
  })

  it('answers the same tap twice with the one report', async () => {
    const id = await ask('twice')
    const actionId = randomUUID()
    const first = await report('twice', id, 'money', actionId)
    const second = await report('twice', id, 'money', actionId)
    expect(first).toMatchObject({ status: 'accepted' })
    expect(second).toMatchObject({ status: 'accepted' })
    expect((second as { details: Record<string, unknown> }).details).toMatchObject({
      repeated: true,
    })
    expect(await alertsOf(id)).toHaveLength(1)
    const lines = await rows(
      `select 1 from restro.log_entries where song_request_id = $1 and kind = 'song_request.report'`,
      [id],
    )
    expect(lines).toHaveLength(1)
  })

  it('refuses a second report while one is open and after it is closed (report_open)', async () => {
    const id = await ask('once')
    expect(await report('once', id, 'song')).toMatchObject({ status: 'accepted' })
    // A different tap, even with another reason.
    expect(await report('once', id, 'other')).toMatchObject({
      status: 'refused',
      code: 'report_open',
    })
    const [alert] = await alertsOf(id)
    await accepted(
      {
        type: 'songs.reply_report',
        alertId: alert?.id,
        state: 'closed',
        reply: 'We checked the DJ’s list.',
      },
      person(ownerId),
    )
    expect(await report('once', id, 'song')).toMatchObject({
      status: 'refused',
      code: 'report_open',
    })
    expect(await alertsOf(id)).toHaveLength(1)
  })

  it('refuses a reason that cannot apply to the request’s kind', async () => {
    const greeting = await askGreeting('words')
    // A greeting on its own has no song that did not play.
    expect(await report('words', greeting, 'song')).toMatchObject({
      status: 'refused',
      code: 'reason_not_applicable',
    })
    // A song with no greeting has none to be read wrong.
    const plain = await ask('plain')
    expect(await report('plain', plain, 'greeting')).toMatchObject({
      status: 'refused',
      code: 'reason_not_applicable',
    })
    // A free request took no money.
    const free = await ask('free')
    await world.owner.query(
      `update restro.song_requests set is_free = true, amount_minor = 0, price_id = null where id = $1`,
      [free],
    )
    expect(await report('free', free, 'money')).toMatchObject({
      status: 'refused',
      code: 'reason_not_applicable',
    })
    for (const id of [greeting, plain, free]) expect(await alertsOf(id)).toHaveLength(0)

    // What does apply is taken: each kind with the reasons its screen offers.
    expect(await report('words', greeting, 'greeting')).toMatchObject({ status: 'accepted' })
    expect(await report('plain', plain, 'other')).toMatchObject({ status: 'accepted' })
    expect(await report('free', free, 'song')).toMatchObject({ status: 'accepted' })
    const tied = await ask('tied', 'Happy birthday')
    expect(await report('tied', tied, 'greeting')).toMatchObject({ status: 'accepted' })
  })

  it('takes only a reason from the fixed set, and only from the guest who asked', async () => {
    const id = await ask('owner-of-it')
    expect(await report('owner-of-it', id, 'free text')).toMatchObject({
      status: 'refused',
      code: 'invalid_command',
    })
    // Another guest's session: the same answer as a request this venue does not hold.
    expect(await report('stranger', id, 'song')).toMatchObject({
      status: 'refused',
      code: 'request_missing',
    })
    expect(await report('owner-of-it', newId('sq'), 'song')).toMatchObject({
      status: 'refused',
      code: 'request_missing',
    })
    expect(await alertsOf(id)).toHaveLength(0)
    expect([...SONG_REPORT_REASONS]).toEqual(['song', 'greeting', 'money', 'other'])
  })

  it('cannot be closed without a reply, and nothing else closes it', async () => {
    const id = await ask('closing')
    await accepted(
      {
        type: 'song_request.report',
        actionId: randomUUID(),
        sessionHash: sessionOf('closing'),
        songRequestId: id,
        reason: 'song',
      },
      guest(),
    )
    const [alert] = await alertsOf(id)
    const alertId = alert?.id as string

    // No reply, or an empty one.
    for (const reply of [undefined, '', '   ']) {
      expect(
        await run(
          {
            type: 'songs.reply_report',
            alertId,
            state: 'closed',
            ...(reply === undefined ? {} : { reply }),
          },
          person(ownerId),
        ),
      ).toMatchObject({ status: 'refused', code: 'reply_required' })
    }
    // Done, the one tap that closes other alerts, refuses this one.
    expect(await run({ type: 'alert.done', alertId }, person(ownerId))).toMatchObject({
      status: 'refused',
      code: 'alert_needs_answer',
    })
    // Only the request queue's key answers it: a waiter's own key does not.
    expect(
      await run(
        { type: 'songs.reply_report', alertId, state: 'closed', reply: 'Sorted.' },
        person(managerId),
      ),
    ).toMatchObject({ status: 'refused', code: 'permission_denied' })
    expect((await alertsOf(id))[0]?.done_at).toBeNull()

    // Looking at it is not closing it, and says so in the Log.
    await accepted({ type: 'songs.reply_report', alertId, state: 'reviewing' }, person(djId))
    expect((await alertsOf(id))[0]).toMatchObject({ done_at: null })
    expect((await alertsOf(id))[0]?.details).toMatchObject({ state: 'reviewing' })

    // A reply closes it: the alert is done by the person, and the reply is kept with it.
    await accepted(
      {
        type: 'songs.reply_report',
        alertId,
        state: 'closed',
        reply: 'The DJ’s list shows it played at 01:10. Ask the bar for a receipt.',
      },
      person(ownerId),
    )
    const [closed] = await alertsOf(id)
    expect(closed?.done_at).not.toBeNull()
    expect(closed?.done_by).toBe(`user:${ownerId}`)
    expect(closed?.details).toMatchObject({
      state: 'closed',
      reply: 'The DJ’s list shows it played at 01:10. Ask the bar for a receipt.',
    })
    // Closed stays closed.
    expect(
      await run(
        { type: 'songs.reply_report', alertId, state: 'closed', reply: 'Again.' },
        person(ownerId),
      ),
    ).toMatchObject({ status: 'refused', code: 'report_closed' })

    // The Log carries the steps, never the reply's words.
    const lines = await rows(
      `select to_state, from_state, details from restro.log_entries
        where song_request_id = $1 and kind = 'song_request.report' order by seq`,
      [id],
    )
    expect(lines.map((line) => line.to_state)).toEqual(['open', 'reviewing', 'closed'])
    expect(JSON.stringify(lines)).not.toContain('receipt')
  })

  it('is left open by the day’s close, and no field of it can state a time', async () => {
    const id = await ask('late')
    await report('late', id, 'other')
    const [alert] = await alertsOf(id)
    expect(alert?.details).not.toHaveProperty('respondBy')
    expect(Object.keys(alert?.details as object).sort()).toEqual([
      'actionId',
      'reason',
      'songRequestId',
      'state',
    ])
    // The rule says so: it closes by an answer only, which is what the day's close leaves alone.
    const { ruleOf } = await import('../alert-rules')
    expect(ruleOf('song_report', 'venue')).toMatchObject({ closesByAnswer: true })
  })

  it('reads back on the asker’s own row only, and never on a guest’s (#530 round two)', async () => {
    const id = await ask('asker')
    // Another guest asked for the same request too (#528), so it is in their own list too.
    await accepted(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf('backer'),
        songRequestId: id,
        handleHash: handleOf('backer'),
      },
      guest(),
    )
    const rowOf = async (who: string) => {
      const read = await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf(who),
      })
      if (read === null) throw new Error('no venue')
      const row = read.mine.find((one) => one.id === id)
      if (row === undefined) throw new Error(`${who} does not have it`)
      // The session hash is compared in the database and never selected, so it cannot ship.
      expect(JSON.stringify(read)).not.toContain(sessionOf(who))
      return row
    }

    // Before any report: their own row offers one, and the row of the guest who only added an ask
    // offers none, because only the guest who asked may report a request.
    expect(await rowOf('asker')).toMatchObject({ report: null, canReport: true })
    expect(await rowOf('backer')).toMatchObject({ report: null, canReport: false })

    // Filed: his own row reads it back, with his reason and no reply yet.
    expect(await report('asker', id, 'song')).toMatchObject({ status: 'accepted' })
    expect(await rowOf('asker')).toMatchObject({
      report: { state: 'open', reason: 'song', reply: null },
      canReport: false,
    })
    // The guest's row says nothing of it: not the state, not the reason.
    expect(await rowOf('backer')).toMatchObject({ report: null, canReport: false })

    // Being looked at.
    const [alert] = await alertsOf(id)
    const alertId = alert?.id as string
    await accepted({ type: 'songs.reply_report', alertId, state: 'reviewing' }, person(djId))
    expect(await rowOf('asker')).toMatchObject({
      report: { state: 'reviewing', reason: 'song', reply: null },
    })

    // Closed with a written reply: their row carries it, and the guest's never does.
    const reply = 'The DJ’s list shows it played at 01:10.'
    await accepted({ type: 'songs.reply_report', alertId, state: 'closed', reply }, person(ownerId))
    expect(await rowOf('asker')).toMatchObject({
      report: { state: 'closed', reason: 'song', reply },
      canReport: false,
    })
    const backer = await rowOf('backer')
    expect(backer.report).toBeNull()
    expect(JSON.stringify(backer)).not.toContain('01:10')
  })

  it('reads a stray alert row cautiously rather than blanking his screen', async () => {
    const id = await ask('stray')
    expect(await report('stray', id, 'money')).toMatchObject({ status: 'accepted' })
    const [alert] = await alertsOf(id)
    const rowOf = async () => {
      const read = await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf('stray'),
      })
      const row = read?.mine.find((one) => one.id === id)
      if (row === undefined) throw new Error('not his')
      return row
    }

    // A state and a reason no version of the command writes, and a reply while it is not closed:
    // the state reads as `open`, the reason as the catch-all, and the reply is left out.
    await world.owner.query(
      `update restro.alerts
          set details = details || '{"state":"answered","reason":"the money","reply":"not yet"}'::jsonb
        where id = $1`,
      [alert?.id],
    )
    expect(await rowOf()).toMatchObject({
      report: { state: 'open', reason: 'other', reply: null },
      canReport: false,
    })
  })

  it('moves nothing the published queue file carries', async () => {
    const id = await ask('queue')
    const snapshot = async () =>
      JSON.stringify([
        await rows(
          `select id, status, supporters, updated_at, settled_at, greeting_state, reason
             from restro.song_requests where venue_id = $1 order by id`,
          [world.venueId],
        ),
        await rows(
          `select * from restro.song_supports where venue_id = $1 order by song_request_id, guest_session_hash`,
          [world.venueId],
        ),
        await rows(`select * from restro.song_awaiting where venue_id = $1`, [world.venueId]),
      ])
    const before = await snapshot()
    expect(await report('queue', id, 'song')).toMatchObject({ status: 'accepted' })
    expect(await snapshot()).toBe(before)
    // And no job was owed: the jobs an accepted answer queues in its own transaction (the payment
    // steps and, through them, the queue file) are none for a report.
    const owed: { guestEmails: unknown[]; paymentSteps: unknown[] }[] = []
    const second = await applyService(
      world.app,
      {
        type: 'song_request.report',
        actionId: randomUUID(),
        sessionHash: sessionOf('queue-two'),
        songRequestId: await ask('queue-two'),
        reason: 'other',
      },
      guest(),
      {
        queueJobs: (_result, _queue, jobs) => {
          owed.push({ guestEmails: [...jobs.guestEmails], paymentSteps: [...jobs.paymentSteps] })
          return Promise.resolve()
        },
      },
    )
    expect(second.result.status).toBe('accepted')
    expect(owed).toEqual([{ guestEmails: [], paymentSteps: [] }])
  })
})
