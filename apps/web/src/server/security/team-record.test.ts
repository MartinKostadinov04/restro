// Every server action, made by an account of Restro's team, leaves a record that says so (D211,
// #1226). The calls are the tenancy attack's own (`ATTACKS`), on the caller's own ids, by an owner
// who also holds an `operators` row: the only way the team reaches an organisation before it can
// enter one. `tenancy-actions.test.ts` fails when an exported action has no entry there, so a new
// action cannot stay out of this test either: whatever it writes has to name `operator:<id>`, or
// it is put on one of the lists below by hand, which are checked both ways. `OWN_ACCOUNT` and some of
// `REFUSED_COMMANDS` still name the person: those lists say which and until when. That what is
// written also reads back is team-read-back.test.ts's.
//
// What this cannot see: route handlers and pages (no entry in the table), what the worker writes
// later from a job (the job's own actor is checked, its writes are not), a branch of an action the
// entry does not take, and an action that changed nothing here (`CHANGED_NOTHING`).
import { generateKeyPairSync, randomBytes } from 'node:crypto'

import { DEFAULT_DESIGN, newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import * as composer from '@/composer/actions'
import * as design from '@/server/design/actions'
import * as menus from '@/server/menus-actions'
import * as modules from '@/server/settings/modules-actions'
import * as tables from '@/server/tables/actions'
import * as venues from '@/server/venues-actions'

import { getPool } from '../db'
import { personRecord } from '../restro-record'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { type AskedPerson, asked, refusingFetch, seen } from './attack-session'
import { ATTACKS, type Attack } from './attack-table'
import {
  changedTables,
  fingerprint,
  fingerprintMentioning,
  removeOrgs,
  rowsMentioning,
  type SeededOrg,
  seedOrg,
} from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
// The jobs that ride in the change's own transaction are kept with the others: without them the
// actions that owe one fail before they write.
vi.mock('@/server/jobs', async () => {
  const { jobsModule } = await import('./attack-session')
  return {
    ...jobsModule,
    enqueueJobIn: (_db: unknown, name: string, data: unknown) => jobsModule.enqueueJob(name, data),
    enqueuePaymentStepsIn: async (
      _db: unknown,
      owed: { readonly paymentSteps: readonly unknown[] },
    ) => {
      for (const step of owed.paymentSteps) await jobsModule.enqueueJob('payment-prepare', step)
    },
  }
})
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

/**
 * What still names the person today, `user:<id>`, although they are on Restro's team: a person's own
 * device, and the service commands of Tonight, the bookings, the song requests, a table's new code
 * and sold out in the Studio, which hand `applyService` the account. The owner's settings already
 * name the team there. Here it would take rights away: `operator` holds four permissions
 * (`OPERATOR_PERMISSIONS`), and a team account runs these only as a member of the organisation. The
 * next pull request of #1226, which lets the team in, names the team and widens the permissions
 * together, and takes these off this list.
 */
const OWN_ACCOUNT = new Set<string>([
  'subscribePushAction',
  'revokePushAction',
  'addDeviceAction',
  'issueCodeAction',
  'openTableAction',
  'closeTableAction',
  'newGuestsAction',
  'openAllTablesAction',
  'closeAllTablesAction',
  'endNightAction',
  'handleWaiterCallAction',
  'prepaymentReceiptNumberAction',
  'pauseOrderingAction',
  'resumeTableAction',
  'stornoDoneAction',
  'doneAlertAction',
  'notServedAction',
  'blockSpotAction',
  'unblockSpotAction',
  'saveBookingAction (a new booking at the victim’s venue)',
  'cancelBookingAction',
  'deleteBookingAction',
  'copyBookingAction',
  'noShowAction',
  'saveGuestAction',
  'saveGuestAction (a new guest at the victim venue)',
  'eraseGuestAction',
  'arriveAction',
  "addWaitingAction (a party onto the victim's waiting list)",
  'setGuestsAction',
  "setPayRuleAction (how the victim's party pays)",
  "recordReservationMoneyAction (the money recorded on the victim's booking)",
  'freeSpotsAction',
  'holdSpotsAction',
  'changeTablesAction',
])

/** Reads, and calls whose only effect is outside the organisation's rows (a job, a cookie, the worker). */
const WRITES_NOTHING = [
  'loadFillListAction',
  'listFillRunsAction',
  'previewFillAction',
  'storedFillPicturesAction',
  'searchSongsAction',
  'setAdminLocale',
  'switchOrganization (to the victim)',
  'returnToOrganization (to the victim)',
  'checkConnectionAction',
  'syncAllAction',
  'syncNowAction',
  'loadItemSheetAction',
  'loadItemHistoryAction',
  'listImportSourcesAction',
  'previewDraftAction',
  'linkGroupAction',
  'linkPersonAction',
  'testTelegramAction',
  'revealPinAction',
  'revealCodesAction',
  'tableBookedLaterAction',
  'nightEndPreviewAction',
  'tableBillAction',
  'sentOrdersAction',
  'sentOrderDetailAction',
  'logAction',
  'nightPaymentsAction',
  'paymentDetailAction',
  'paymentEvidenceAction',
  'reservationNightAction',
  'reservationDetailAction',
  'songQueueAction',
  'floorPlanAction',
  'spotHistoryAction',
  'bookingChecksAction',
  'guestListAction',
  'guestCardAction',
  'guestSuggestAction',
  'arrivalChecksAction',
  'loadNewVenueSourcesAction',
]

/**
 * Service commands the seeded organisation refuses, for their state or for the team's four
 * permissions, so this test sees no record of them. `applyService` writes no row without an actor,
 * but which one depends on the screen: the owner's settings and the POS tables' tags hand it
 * `operator:<id>`, while those of Tonight, the bookings and the song requests hand it `user:<id>`
 * and would name the person, like `OWN_ACCOUNT` above. The next pull request of #1226 changes the
 * second kind.
 */
const REFUSED_COMMANDS = [
  'setRecipientsAction',
  'unlinkGroupAction',
  'unlinkPersonAction',
  'saveOrderingAction',
  'saveReservationRulesAction',
  'addClosedDateAction',
  'removeClosedDateAction',
  'saveOnlineBookingAction',
  'saveOnlineGuestsAction',
  'addWebsiteAction',
  'removeWebsiteAction',
  'saveOnlinePrepaymentAction',
  'savePrepaymentOffBillAction',
  'saveSongSettingsAction',
  'saveSongPricesAction',
  'clearSongPricesAction',
  'saveSongSetSizeAction',
  'startPlanAction',
  'savePlanAction',
  'saveSpotAction',
  'removeSpotAction',
  'saveSpotKindAction',
  'removeSpotKindAction',
  'startConnectionAction',
  'finishSimPayFormAction',
  'finishConnectionAction',
  'assignRoleAction',
  'archiveRoleAction',
  'setPinFallAction',
  'markSharedDeviceAction',
  'cancelDeviceCodeAction',
  'markPaymentTableAction',
  'setTableTagAction',
  'linkTableAction',
  'removeGoneTablesAction',
  'undoWaiterCallAction',
  'receiptBroughtAction',
  'cancelShareAction',
  'receiptUnbroughtAction',
  'liftOrderingAction',
  'switchRefundsOnAction',
  'undoPauseAction',
  'answerSentOrderAction',
  'undoOpenAllAction',
  'stornoUndoAction',
  'refundFailedSeenAction',
  'refundFailedUnseenAction',
  'answerPaymentAction',
  'markPlayedAction',
  'markNotPlayedAction',
  'undoMarkAction',
  'setDoorAction',
  'confirmRequestAction',
  'declineRequestAction',
  'restoreBookingAction',
  'putBackAction',
  'undoPutBackAction',
  'privateNoteAction',
  "seatWalkInAction (a walk-in onto the victim's spot)",
  "setPrepaymentAmountAction (what the victim's booking pays in advance)",
  "sendPaymentLinkAction (a payment link to the victim's guest)",
  "paidInCashAction (the victim's prepayment marked paid)",
  "closeUnresolvedPrepaymentAction (the victim's prepayment closed as unresolved)",
  "deductedAtPosAction (a deduction in the POS logged on the victim's party)",
  'undoArrivalAction',
]

/** Changes the seeded organisation refuses or already has: made for real at the end of this file. */
const MADE_BELOW = [
  'saveDesignAction',
  'deleteMenuAction',
  'restoreMenuAction',
  'setLiveMenuAction',
  'importMenuAction (victim to victim)',
  'switchModuleAction (off)',
  'restoreVenueAction',
  // Erases the venue's Log too, so its record is a line of the server's own log.
  'purgeVenueAction',
]

/** Made for real where their own set-up is: the POS's web folder, and the organisation's own test. */
const MADE_ELSEWHERE = [
  // apps/web/src/connectors/barsy/team-record.test.ts
  'setItemPaymentModeAction',
  'saveSystemsAction',
  'addInstanceAction',
  'saveConnectionAction',
  'saveInstanceSettingsAction',
  'saveVenueSourceAction',
  'saveAutomationAction',
  "createVenueAction (the victim's POS venue)",
  // apps/web/src/server/organization-actions.test.ts
  "updateOrganizationAction (the victim's name)",
]

/**
 * The upload's own row in `job_runs`, which holds ids and counts and stores nobody (D208): who made
 * the upload is in the events of what it wrote. An Undo with something to put back is
 * team-read-back.test.ts's.
 */
const UPLOAD_ROW_ONLY = new Set(['startFillRunAction', 'finishFillRunAction', 'undoFillRunAction'])

/** Refused here, and written by the very code of an action that is recorded (its `perform`, scope or `commit`). */
const SAME_WRITER = [
  'restoreItemAction',
  'restoreSectionAction',
  'revertItemFieldAction',
  'keepItemOverrideAction',
  'setItemImageAction',
  'removeItemImageAction',
  'rollbackAction',
]

const CHANGED_NOTHING = new Set<string>([
  ...WRITES_NOTHING,
  ...REFUSED_COMMANDS,
  ...MADE_BELOW,
  ...MADE_ELSEWHERE,
  ...SAME_WRITER,
])

const labelOf = (entry: Attack) =>
  `${entry.action}${entry.how === undefined ? '' : ` (${entry.how})`}`

/** The organisation's owner, who holds a grant of the team as well. */
const personOf = (org: SeededOrg): AskedPerson => ({
  userId: org.ownerId,
  tenantId: org.tenantId,
  role: 'owner',
  sessionId: `s-${org.ownerId}`,
})

describe.skipIf(!hasDatabase)('what a person of Restro’s team changes', () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []
  let org: SeededOrg

  const seed = async () => {
    org = await seedOrg(app, owner, 'TEAM')
    orgs.push(org)
    // After the seed, which acts as the owner: nothing stored names the team yet.
    await owner.query('insert into restro.operators (user_id, granted_by) values ($1, $2)', [
      org.ownerId,
      'test',
    ])
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    process.env.WORKER_REVEAL_URL = 'http://localhost:9/attack-no-worker'
    process.env.REVEAL_SERVICE_TOKEN = 'attack-test-token-attack-test-token-000'
    process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url')
    process.env.STAFF_PIN_PEPPER = randomBytes(32).toString('base64url')
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    await seed()
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await owner?.query('delete from restro.operators where user_id = any($1)', [
      orgs.map((one) => one.ownerId),
    ])
    await removeOrgs(owner, orgs)
    await owner?.end()
  }, 120_000)

  for (const entry of ATTACKS) {
    const label = labelOf(entry)
    it(label, async () => {
      asked.person = personOf(org)
      seen.reset()
      const team = `operator:${org.ownerId}`
      const account = `user:${org.ownerId}`
      const before = await fingerprint(owner, org.tenantId)
      const accountBefore = await fingerprintMentioning(owner, org.tenantId, [account])
      let answer: unknown
      try {
        answer = await entry.call(org, org)
      } catch (error) {
        answer = { thrown: error instanceof Error ? error.message : String(error) }
      }
      const moved = changedTables(before, await fingerprint(owner, org.tenantId))
      const ownMoved = changedTables(
        accountBefore,
        await fingerprintMentioning(owner, org.tenantId, [account]),
      )
      const namesTeam = (await rowsMentioning(owner, org.tenantId, [team])).length > 0
      const jobs = JSON.stringify(seen.jobs)
      if (moved.length > 0) await seed()

      const said = `moved ${moved.join(', ') || 'nothing'}; answered ${JSON.stringify(answer)?.slice(0, 200)}`
      // A job that carries who asked for it carries the team.
      expect(jobs, said).not.toContain(account)
      if (CHANGED_NOTHING.has(label)) {
        expect(moved, `it writes now: take it off the list. ${said}`).toEqual([])
      } else if (UPLOAD_ROW_ONLY.has(label)) {
        expect(moved, `it writes more now: take it off the list. ${said}`).toEqual(['job_runs'])
      } else if (OWN_ACCOUNT.has(label)) {
        expect(ownMoved, `the account is not recorded. ${said}`).not.toEqual([])
        expect(namesTeam, `it names the team now: take it off the list. ${said}`).toBe(false)
      } else {
        expect(namesTeam || jobs.includes(team), `no record of the team. ${said}`).toBe(true)
      }
    }, 30_000)
  }

  it('lists only actions of the table', () => {
    const labels = new Set(ATTACKS.map(labelOf))
    const listed = [...OWN_ACCOUNT, ...UPLOAD_ROW_ONLY, ...CHANGED_NOTHING]
    expect(listed.filter((label) => !labels.has(label))).toEqual([])
  })

  describe('the changes the calls above do not reach', () => {
    beforeAll(seed, 30_000)

    const asTeam = () => {
      asked.person = personOf(org)
      seen.reset()
    }
    /** The parts the Log says the team changed, oldest first, at one venue. */
    const logged = async (venueId: string) =>
      (
        await owner.query<{ line: string }>(
          `select concat_ws(':', kind, reason) as line from restro.log_entries
            where venue_id = $1 and actor = $2 and kind like 'restro.%' order by seq`,
          [venueId, `operator:${org.ownerId}`],
        )
      ).rows.map((row) => row.line)

    it('making another menu live, deleting one and bringing it back, importing one', async () => {
      asTeam()
      const [one, two] = org.venues
      const made = await menus.createMenuAction({ venueId: one.id, name: 'Second' })
      if (!made.ok) throw new Error(made.error)
      expect(
        await menus.setLiveMenuAction({ venueId: one.id, menuId: made.menu.id }),
      ).toMatchObject({ ok: true })
      expect(await menus.deleteMenuAction({ venueId: one.id, menuId: one.menu })).toMatchObject({
        ok: true,
      })
      expect(await menus.restoreMenuAction({ venueId: one.id, menuId: one.menu })).toMatchObject({
        ok: true,
      })
      expect(await logged(one.id)).toEqual(Array(4).fill('restro.changed:menus'))
      // The publish that follows "Set live" is the team's too.
      expect(seen.jobs.map((job) => (job.data as { actor?: string }).actor)).toEqual([
        `operator:${org.ownerId}`,
      ])

      expect(
        await menus.importMenuAction({
          fromVenueId: one.id,
          fromMenuId: one.menu,
          toVenueId: two.id,
        }),
      ).toMatchObject({ ok: true })
      expect(await logged(two.id)).toEqual(['restro.changed:menus'])
    })

    it('switching a module off', async () => {
      asTeam()
      const [, two] = org.venues
      await owner.query('delete from restro.reservation_spots where tenant_id = $1', [org.tenantId])
      await owner.query(
        "update restro.reservations set status = 'cancelled' where venue_id = $1 and kind = 'booking'",
        [two.id],
      )
      expect(
        await modules.switchModuleAction({ venueId: two.id, module: 'reservations', on: false }),
      ).toMatchObject({ ok: true })
      expect((await logged(two.id)).at(-1)).toBe('restro.changed:modules')
    })

    it('a new design', async () => {
      asTeam()
      const [one] = org.venues
      const saved = await design.saveDesignAction({
        venueId: one.id,
        expectedRevision: 0,
        design: { ...DEFAULT_DESIGN, style: 'club' },
      })
      expect(saved).toMatchObject({ ok: true })
      const { rows } = await owner.query<{ actor: string }>(
        "select distinct actor from restro.events where tenant_id = $1 and op = 'setDesign'",
        [org.tenantId],
      )
      expect(rows).toEqual([{ actor: `operator:${org.ownerId}` }])
    })

    it('a venue made by hand, deleted and brought back', async () => {
      asTeam()
      const made = await venues.createVenueAction({
        source: { kind: 'hand' },
        name: 'Made by the team',
        slug: `team-${randomBytes(5).toString('hex')}`,
        languages: { main: 'bg_BG', enabled: ['bg_BG'] },
      })
      if (!made.ok) throw new Error(made.error)
      expect(
        await venues.deleteVenueAction({ venueId: made.venueId, confirmName: 'Made by the team' }),
      ).toMatchObject({ ok: true })
      expect(await venues.restoreVenueAction({ venueId: made.venueId })).toMatchObject({ ok: true })
      expect(await logged(made.venueId)).toEqual([
        'restro.venue_created',
        'restro.venue_deleted',
        'restro.venue_restored',
      ])
    })
  })

  describe('erasing a venue for good', () => {
    beforeAll(seed, 30_000)

    /** Deletes the venue and asks for its purge; what the server's log kept of the second. */
    const purge = async (venue: { readonly id: string; readonly name: string }) => {
      const input = { venueId: venue.id, confirmName: venue.name }
      expect(await venues.deleteVenueAction(input)).toMatchObject({ ok: true })
      seen.reset()
      expect(await venues.purgeVenueAction(input)).toMatchObject({ ok: true, queued: true })
      return seen.infos
    }

    it('is a line of the server’s log with ids only, for the team and nobody else', async () => {
      const [one, two] = org.venues
      asked.person = personOf(org)
      expect(await purge(one)).toEqual([
        {
          event: 'venue_purge_by_restro_team',
          actor: `operator:${org.ownerId}`,
          tenantId: org.tenantId,
          venueId: one.id,
        },
      ])
      await owner.query('delete from restro.operators where user_id = $1', [org.ownerId])
      expect(await purge(two)).toEqual([])
    })
  })

  describe('who is not the team', () => {
    beforeAll(seed, 30_000)

    const change = async () => {
      const [one] = org.venues
      expect(
        await tables.createAreaAction({
          venueId: one.id,
          name: `Bar ${randomBytes(3).toString('hex')}`,
        }),
      ).toMatchObject({ ok: true })
      expect(
        await composer.createSectionAction({
          venueId: one.id,
          menuId: one.menu,
          id: newId('nd'),
          parentId: null,
          title: { bg_BG: 'Section' },
          sortKey: 'a5',
        }),
      ).toEqual({ ok: true })
    }
    const teamRows = () => rowsMentioning(owner, org.tenantId, [`operator:${org.ownerId}`])

    it('an owner’s own change leaves no line and stays the owner’s', async () => {
      await owner.query('delete from restro.operators where user_id = $1', [org.ownerId])
      asked.person = personOf(org)
      await change()
      expect(await teamRows()).toEqual([])
      const { rows } = await owner.query(
        "select 1 from restro.log_entries where tenant_id = $1 and kind like 'restro.%'",
        [org.tenantId],
      )
      expect(rows).toEqual([])
    })

    it('neither is an account whose grant ended', async () => {
      await owner.query(
        'insert into restro.operators (user_id, granted_by, revoked_at) values ($1, $2, now())',
        [org.ownerId, 'test'],
      )
      asked.person = personOf(org)
      await change()
      expect(await teamRows()).toEqual([])
    })

    it('nor a shared device, whoever’s account it was paired with', async () => {
      await owner.query('update restro.operators set revoked_at = null where user_id = $1', [
        org.ownerId,
      ])
      const input = { tenantId: org.tenantId, userId: org.ownerId }
      expect(await personRecord({ ...input, sessionId: org.venues[0].deviceSession })).toEqual({
        actor: `user:${org.ownerId}`,
        trace: undefined,
      })
      const own = await personRecord({ ...input, sessionId: 'their-own' })
      expect(own.actor).toBe(`operator:${org.ownerId}`)
      expect(own.trace).toBeTypeOf('function')
    })
  })
})
