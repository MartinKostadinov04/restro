// Every server action, as data: the call a person of organisation `a` makes against the ids of
// organisation `v` (the victim). Two tables:
//
// - `ATTACKS`: every action with all the victim's ids. The action must refuse.
// - `MIXED`: the attacker's own venue with the victim's child ids (the way past a venue check).
//
// `pin` is left out: the caller is a signed-in person on their own phone.
import { DEFAULT_DESIGN, newId, styleValuesOf } from '@restro/core'

import * as composer from '@/composer/actions'
import * as attributes from '@/composer/attribute-actions'
import * as headings from '@/composer/heading-actions'
import * as paymentMode from '@/composer/payment-mode-actions'
import * as soldOut from '@/composer/sold-out-actions'
import * as tags from '@/composer/tag-actions'
import * as simPay from '@/connectors/sim-pay/onboarding-actions'
import * as i18n from '@/i18n/actions'
import * as music from '@/music/actions'
import * as switching from '@/server/actions'
import * as guestFeatures from '@/server/composer/guest-features-actions'
import * as design from '@/server/design/actions'
import * as fill from '@/server/fill/actions'
import * as integration from '@/server/integration/actions'
import * as sheet from '@/server/item-sheet/actions'
import * as languages from '@/server/languages-actions'
import * as menus from '@/server/menus-actions'
import * as organization from '@/server/organization-actions'
import * as publish from '@/server/publish/actions'
import * as nightBook from '@/server/reservations/actions'
import * as alerts from '@/server/settings/alerts-actions'
import * as modules from '@/server/settings/modules-actions'
import * as ordering from '@/server/settings/ordering-actions'
import * as paying from '@/server/settings/paying-actions'
import { payingInstallation, payingReturnAddress } from '@/server/settings/paying-addresses'
import * as planEditor from '@/server/settings/plan-actions'
import * as reservations from '@/server/settings/reservations-actions'
import * as songSettings from '@/server/settings/songs-actions'
import * as staff from '@/server/settings/staff-actions'
import * as songs from '@/server/songs/actions'
import * as tables from '@/server/tables/actions'
import * as tableTags from '@/server/tables/tag-actions'
import * as tonight from '@/server/tonight/actions'
import * as night from '@/server/tonight/night-actions'
import * as paymentsRead from '@/server/tonight/payment-actions'
import * as venues from '@/server/venues-actions'

import { asked } from './attack-session'
import type { SeededOrg } from './tests/attack-world'

export interface Attack {
  /** The exported name of the action. */
  readonly action: string
  /** A label when one action is attacked more than one way. */
  readonly how?: string
  readonly call: (v: SeededOrg, a: SeededOrg) => Promise<unknown>
  /**
   * The action takes nothing of a venue: it works on the caller's own organisation, so an answer
   * of ok is right and the check is only that the victim did not move.
   */
  readonly ownOrganisation?: boolean
  /**
   * The platform's prepayment gate is open and the venue's Paying reads set up for this call (the
   * test opens them), so a check behind the gate is reached at all.
   */
  readonly opensPrepayment?: true
  /**
   * The action is refused while a card payment of the venue is open, and the seeded venue has one.
   * A test that asks what the action does for somebody who may ends it first (`endOpenPayments`).
   */
  readonly needsNoOpenPayment?: true
  /** The one refusal the action must answer with (`{ ok: false, error }`), where it is known. */
  readonly refusal?: string
}

/** The organisation the caller's page was drawn in: their own (`server/drawn-organization.ts`). */
const attackersOwn = () => asked.person?.tenantId ?? ''

const KEYS = (id: string) => [{ id, key: 'a1' }]

const NOTHING = { manual: null, override: null, till: null }
/** A row of a list as Save takes it, for `item`: its description is attacked. */
const FILL_ROW = (item: string) => ({
  cells: { 'description.bg_BG': 'attack' },
  itemId: item,
  replace: true,
  loaded: { description: NOTHING, portion: NOTHING, image: NOTHING },
})
/** A row with a text under an attribute. */
const FILL_ATTRIBUTE_ROW = (item: string, key: string) => ({
  cells: { [`${key}.bg_BG`]: 'attack' },
  itemId: item,
  replace: true,
  loaded: { [key]: NOTHING },
})
/** An attribute an upload asks for, by the key its browser made up. */
const NEW_ATTRIBUTE = {
  key: `attr_${'z'.repeat(24)}`,
  label: { bg_BG: 'attack' },
  guestsSee: true,
}
/** The upload of a venue's menu, as the actions of "Fill in from a file" name it. */
const FILL_RUN = (x: SeededOrg['venues'][0]) => ({
  venueId: x.id,
  menuId: x.menu,
  runId: x.fillRun,
})

/** All the victim's ids. */
export const ATTACKS: readonly Attack[] = [
  // A staff device for Web Push (RR-86).
  {
    action: 'subscribePushAction',
    call: (v) =>
      tonight.subscribePushAction({
        venueId: v.venues[0].id,
        endpoint: v.pushEndpoint,
        p256dh: `B${'p'.repeat(86)}`,
        auth: 'a'.repeat(22),
      }),
  },
  {
    action: 'revokePushAction',
    call: (v) => tonight.revokePushAction({ venueId: v.venues[0].id, endpoint: v.pushEndpoint }),
  },
  // The guest song search (#522; D182). It takes a table code rather than a session, and the
  // ration behind it is one key's for the whole platform: a code of a venue that is not taking
  // requests must buy nothing — no unit spent, no song named, whoever is holding the code.
  {
    action: 'searchSongsAction',
    call: (v) =>
      music.searchSongsAction({ tableCode: v.venues[0].tableCode, query: 'edno na sto' }),
  },
  // The composer.
  {
    action: 'moveItemsAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.moveItemsAction({
        venueId: x.id,
        menuId: x.menu,
        fromSectionId: x.section,
        toSectionId: null,
        place: [],
        remove: [x.item],
      })
    },
  },
  {
    action: 'placeItemAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.placeItemAction({
        venueId: x.id,
        menuId: x.menu,
        itemId: x.item,
        fromSectionId: x.section,
        toSectionId: null,
        keys: [],
      })
    },
  },
  {
    action: 'moveSectionAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.moveSectionAction({
        venueId: x.id,
        menuId: x.menu,
        sectionId: x.section,
        parentId: null,
        keys: KEYS(x.section),
      })
    },
  },
  {
    action: 'createSectionAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.createSectionAction({
        venueId: x.id,
        menuId: x.menu,
        id: newId('nd'),
        parentId: null,
        title: { bg_BG: 'attack' },
        sortKey: 'a5',
      })
    },
  },
  {
    action: 'createItemAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.createItemAction({
        venueId: x.id,
        menuId: x.menu,
        id: newId('nd'),
        sectionId: x.section,
        name: { bg_BG: 'attack' },
        sortKey: 'a5',
      })
    },
  },
  {
    action: 'setItemHiddenAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.setItemHiddenAction({
        venueId: x.id,
        menuId: x.menu,
        itemId: x.item,
        hidden: true,
      })
    },
  },
  {
    action: 'setSectionHiddenAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.setSectionHiddenAction({
        venueId: x.id,
        menuId: x.menu,
        sectionId: x.section,
        hidden: true,
      })
    },
  },
  {
    action: 'setSectionLayoutAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.setSectionLayoutAction({
        venueId: x.id,
        menuId: x.menu,
        sectionId: x.section,
        layout: 'horizontal',
      })
    },
  },
  {
    action: 'renameSectionAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.renameSectionAction({
        venueId: x.id,
        menuId: x.menu,
        sectionId: x.section,
        title: { bg_BG: 'attack' },
      })
    },
  },
  {
    action: 'undoSectionNamesAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.undoSectionNamesAction({
        venueId: x.id,
        menuId: x.menu,
        sectionId: x.section,
        steps: [
          {
            fieldKey: 'title',
            layer: 'manual',
            before: { bg_BG: 'attack' },
            beforeBasis: null,
            after: { bg_BG: 'attack' },
          },
        ],
      })
    },
  },
  {
    action: 'deleteSectionAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.deleteSectionAction({ venueId: x.id, menuId: x.menu, sectionId: x.section })
    },
  },
  {
    action: 'renameItemAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.renameItemAction({
        venueId: x.id,
        menuId: x.menu,
        itemId: x.item,
        name: { bg_BG: 'attack' },
      })
    },
  },
  {
    action: 'deleteItemAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.deleteItemAction({ venueId: x.id, menuId: x.menu, itemId: x.item })
    },
  },
  {
    action: 'restoreItemAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.restoreItemAction({
        venueId: x.id,
        menuId: x.menu,
        itemId: x.item,
        hidden: false,
      })
    },
  },
  {
    action: 'restoreSectionAction',
    call: (v) => {
      const x = v.venues[0]
      return composer.restoreSectionAction({
        venueId: x.id,
        menuId: x.menu,
        sections: [{ id: x.section, hidden: false }],
        parentId: null,
        placements: [{ itemId: x.item, sectionId: x.section, sortKey: 'a1' }],
      })
    },
  },
  {
    action: 'setItemPaymentModeAction',
    call: (v) => {
      const x = v.venues[0]
      return paymentMode.setItemPaymentModeAction({ venueId: x.id, itemIds: [x.item], mode: null })
    },
  },
  {
    action: 'setItemsSoldOutAction',
    call: (v) => {
      const x = v.venues[0]
      return soldOut.setItemsSoldOutAction({ venueId: x.id, itemIds: [x.item], soldOut: true })
    },
  },
  {
    action: 'createTagAction',
    call: (v) =>
      tags.createTagAction({
        venueId: v.venues[0].id,
        id: newId('tg'),
        label: { bg_BG: 'attack' },
        color: 'accent',
      }),
  },
  {
    action: 'updateTagAction',
    call: (v) => {
      const x = v.venues[0]
      return tags.updateTagAction({ venueId: x.id, id: x.tag, label: { bg_BG: 'attack' } })
    },
  },
  {
    action: 'moveTagAction',
    call: (v) => {
      const x = v.venues[0]
      return tags.moveTagAction({ venueId: x.id, id: x.tag, beforeId: null })
    },
  },
  {
    action: 'updateAttributeAction',
    call: (v) => {
      const x = v.venues[0]
      // Seen by guests from now on: what only staff saw is the worst thing to change.
      return attributes.updateAttributeAction({
        venueId: x.id,
        key: x.attribute,
        label: { bg_BG: 'attack' },
        guestsSee: true,
      })
    },
  },
  {
    action: 'moveAttributeAction',
    call: (v) => {
      const x = v.venues[0]
      return attributes.moveAttributeAction({ venueId: x.id, key: x.attribute, beforeKey: null })
    },
  },
  {
    action: 'translateHeadingAction',
    call: (v) => {
      return headings.translateHeadingAction({
        venueId: v.venues[0].id,
        words: v.heading,
        texts: { en_US: 'attack' },
      })
    },
  },
  {
    action: 'setTagArchivedAction',
    call: (v) => {
      const x = v.venues[0]
      return tags.setTagArchivedAction({ venueId: x.id, id: x.tag, archived: true })
    },
  },
  {
    action: 'setTagItemsAction',
    call: (v) => {
      const x = v.venues[0]
      return tags.setTagItemsAction({ venueId: x.id, tagId: x.tag, add: [x.item], remove: [] })
    },
  },

  // Language and organisation: they work on the caller's own session.
  { action: 'setAdminLocale', ownOrganisation: true, call: () => i18n.setAdminLocale('en') },
  {
    action: 'switchOrganization',
    how: 'to the victim',
    call: (v) => switching.switchOrganization(v.tenantId),
  },
  {
    action: 'returnToOrganization',
    how: 'to the victim',
    call: (v) => switching.returnToOrganization(v.tenantId),
  },
  // Restro's team's own way in and out (D211): nobody else has it.
  {
    action: 'enterOrganization',
    how: 'to the victim',
    call: (v) => switching.enterOrganization(v.tenantId),
  },
  { action: 'leaveOrganization', call: () => switching.leaveOrganization() },

  // Guest features and design.
  {
    action: 'saveGuestFeaturesAction',
    call: (v) =>
      guestFeatures.saveGuestFeaturesAction({
        venueId: v.venues[0].id,
        features: {
          filters: false,
          call_waiter: { enabled: false, kinds: [] },
          bill: false,
          ordering: false,
          pay: false,
        },
      }),
  },
  {
    action: 'changeLanguagesAction',
    call: (v) =>
      languages.changeLanguagesAction({
        venueId: v.venues[0].id,
        change: { kind: 'add', language: 'de_DE' },
      }),
  },
  {
    action: 'saveDesignAction',
    call: (v) =>
      design.saveDesignAction({
        venueId: v.venues[0].id,
        expectedRevision: 0,
        design: DEFAULT_DESIGN,
      }),
  },
  // My styles (D129): a Style is the organisation's, so there is no venue to aim at. The attack
  // writes into its own organisation (which must stay allowed) and, with an id, at the victim's
  // Style, which it must not be able to name.
  {
    action: 'saveStyleAction',
    ownOrganisation: true,
    call: () =>
      design.saveStyleAction({
        organizationId: attackersOwn(),
        styleId: null,
        name: 'Attack',
        style: 'basic',
        values: styleValuesOf(DEFAULT_DESIGN.values),
      }),
  },
  {
    action: 'updateStyleAction',
    call: (v) =>
      design.updateStyleAction({
        organizationId: attackersOwn(),
        styleId: v.styleId,
        name: 'Attack',
        style: 'basic',
        values: styleValuesOf(DEFAULT_DESIGN.values),
      }),
  },
  {
    action: 'setStyleStatusAction',
    call: (v) =>
      design.setStyleStatusAction({
        organizationId: attackersOwn(),
        styleId: v.styleId,
        status: 'removed',
      }),
  },

  // Integrations.
  {
    action: 'saveSystemsAction',
    ownOrganisation: true,
    call: () => integration.saveSystemsAction({ organizationId: attackersOwn(), systems: [] }),
  },
  {
    action: 'addInstanceAction',
    ownOrganisation: true,
    call: () =>
      integration.addInstanceAction({
        organizationId: attackersOwn(),
        kind: 'sim',
        host: 'attack.test',
        user: 'u',
        password: 'p',
      }),
  },
  {
    action: 'saveConnectionAction',
    call: (v) =>
      integration.saveConnectionAction({
        integrationId: v.integration,
        host: 'attack.test',
        user: 'u',
        password: 'p',
      }),
  },
  {
    action: 'renameInstanceAction',
    call: (v) => integration.renameInstanceAction({ integrationId: v.integration, name: 'attack' }),
  },
  {
    action: 'removeInstanceAction',
    call: (v) => integration.removeInstanceAction({ integrationId: v.integration }),
  },
  {
    action: 'checkConnectionAction',
    call: (v) => integration.checkConnectionAction({ integrationId: v.integration }),
  },
  {
    action: 'saveInstanceSettingsAction',
    call: (v) =>
      integration.saveInstanceSettingsAction({ integrationId: v.integration, settings: {} }),
  },
  {
    action: 'syncAllAction',
    call: (v) => integration.syncAllAction({ integrationId: v.integration }),
  },
  {
    action: 'saveVenueSourceAction',
    call: (v) => integration.saveVenueSourceAction({ venueId: v.venues[0].id, settings: {} }),
  },
  { action: 'syncNowAction', call: (v) => integration.syncNowAction({ venueId: v.venues[0].id }) },

  // The item sheet.
  {
    action: 'loadItemSheetAction',
    call: (v) => {
      const x = v.venues[0]
      return sheet.loadItemSheetAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: x.item,
      })
    },
  },
  {
    action: 'loadItemHistoryAction',
    call: (v) => {
      const x = v.venues[0]
      return sheet.loadItemHistoryAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: x.item,
      })
    },
  },
  {
    action: 'saveItemAction',
    call: (v) => {
      const x = v.venues[0]
      return sheet.saveItemAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: x.item,
        input: {
          edits: [{ kind: 'text', fieldKey: 'name', locale: 'bg_BG', text: 'attack' }],
          loaded: {},
        },
      })
    },
  },
  {
    action: 'undoItemSaveAction',
    call: (v) => {
      const x = v.venues[0]
      return sheet.undoItemSaveAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: x.item,
        steps: [
          {
            fieldKey: 'name',
            layer: 'manual',
            before: { bg_BG: 'attack' },
            beforeBasis: null,
            after: { bg_BG: 'attack' },
          },
        ],
      })
    },
  },

  // Fill in from a file.
  {
    action: 'loadFillListAction',
    call: (v) => fill.loadFillListAction({ venueId: v.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'previewFillAction',
    call: (v) => {
      const x = v.venues[0]
      return fill.previewFillAction({
        venueId: x.id,
        menuId: x.menu,
        rows: [
          {
            cells: { code: x.item, 'description.bg_BG': 'attack' },
            asset: v.asset,
            replace: true,
          },
        ],
      })
    },
  },
  {
    action: 'startFillRunAction',
    call: (v) => {
      const x = v.venues[0]
      return fill.startFillRunAction({ venueId: x.id, menuId: x.menu, itemIds: [x.item] })
    },
  },
  {
    action: 'saveFillRowsAction',
    call: (v) => {
      const x = v.venues[0]
      return fill.saveFillRowsAction({ ...FILL_RUN(x), rows: [FILL_ROW(x.item)] })
    },
  },
  {
    action: 'finishFillRunAction',
    call: (v) => fill.finishFillRunAction(FILL_RUN(v.venues[0])),
  },
  {
    action: 'undoFillRunAction',
    call: (v) => fill.undoFillRunAction(FILL_RUN(v.venues[0])),
  },
  {
    action: 'listFillRunsAction',
    call: (v) => fill.listFillRunsAction({ venueId: v.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'storedFillPicturesAction',
    call: (v) =>
      fill.storedFillPicturesAction({
        venueId: v.venues[0].id,
        checksums: ['a'.repeat(64)],
        queue: true,
      }),
  },

  // Menus.
  {
    action: 'createMenuAction',
    call: (v) => menus.createMenuAction({ venueId: v.venues[0].id, name: 'attack' }),
  },
  {
    action: 'renameMenuAction',
    call: (v) => {
      const x = v.venues[0]
      return menus.renameMenuAction({ venueId: x.id, menuId: x.menu, name: 'attack' })
    },
  },
  {
    action: 'moveMenuAction',
    call: (v) => {
      const x = v.venues[0]
      return menus.moveMenuAction({ venueId: x.id, menuId: x.menu, position: 'end' })
    },
  },
  {
    action: 'deleteMenuAction',
    call: (v) => {
      const x = v.venues[0]
      return menus.deleteMenuAction({ venueId: x.id, menuId: x.menu })
    },
  },
  {
    action: 'restoreMenuAction',
    call: (v) => {
      const x = v.venues[0]
      return menus.restoreMenuAction({ venueId: x.id, menuId: x.menu })
    },
  },
  {
    action: 'setLiveMenuAction',
    call: (v) => {
      const x = v.venues[0]
      return menus.setLiveMenuAction({ venueId: x.id, menuId: x.menu })
    },
  },
  {
    action: 'importMenuAction',
    how: 'victim to victim',
    call: (v) => {
      const x = v.venues[0]
      return menus.importMenuAction({
        fromVenueId: x.id,
        fromMenuId: x.menu,
        toVenueId: x.id,
        name: 'attack',
      })
    },
  },
  {
    action: 'listImportSourcesAction',
    ownOrganisation: true,
    call: (v) => menus.listImportSourcesAction(v.venues[0].id),
  },

  // The caller's own organisation: the slug of the victim is the one thing to try.
  {
    action: 'updateOrganizationAction',
    how: "the victim's name",
    ownOrganisation: true,
    call: () =>
      organization.updateOrganizationAction({ organizationId: attackersOwn(), name: 'attack' }),
  },

  // Publishing.
  {
    action: 'publishNowAction',
    call: (v) => {
      const x = v.venues[0]
      return publish.publishNowAction({ venueId: x.id, menuId: x.menu })
    },
  },
  {
    action: 'approveHeldAction',
    call: (v) => {
      const x = v.venues[0]
      return publish.approveHeldAction({ venueId: x.id, snapshotId: x.heldSnapshot })
    },
  },
  {
    action: 'rejectHeldAction',
    call: (v) => {
      const x = v.venues[0]
      return publish.rejectHeldAction({ venueId: x.id, snapshotId: x.heldSnapshot })
    },
  },
  {
    action: 'rollbackAction',
    call: (v) => {
      const x = v.venues[0]
      return publish.rollbackAction({ venueId: x.id, snapshotId: x.publishedSnapshot })
    },
  },
  {
    action: 'saveAutomationAction',
    call: (v) =>
      publish.saveAutomationAction({
        venueId: v.venues[0].id,
        sync: { mode: 'manual', incremental_minutes: 5, full_pull_time: '05:00' },
        afterSync: 'manual',
      }),
  },
  {
    action: 'resumeAutoPublishAction',
    call: (v) => publish.resumeAutoPublishAction(v.venues[0].id),
  },
  {
    action: 'previewDraftAction',
    call: (v) => {
      const x = v.venues[0]
      return publish.previewDraftAction({ venueId: x.id, menuId: x.menu })
    },
  },

  // Alerts settings.
  {
    action: 'setRecipientsAction',
    call: (v) => alerts.setRecipientsAction({ venueId: v.venues[0].id, userIds: [] }),
  },
  {
    action: 'unlinkGroupAction',
    call: (v) => alerts.unlinkGroupAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'unlinkPersonAction',
    call: (v) => {
      const x = v.venues[0]
      return alerts.unlinkPersonAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  { action: 'linkGroupAction', call: (v) => alerts.linkGroupAction({ venueId: v.venues[0].id }) },
  {
    action: 'linkPersonAction',
    call: (v) => {
      const x = v.venues[0]
      return alerts.linkPersonAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'testTelegramAction',
    call: (v) => alerts.testTelegramAction({ venueId: v.venues[0].id }),
  },

  // Ordering and paying settings.
  {
    action: 'saveOrderingAction',
    call: (v) =>
      ordering.saveOrderingAction({ venueId: v.venues[0].id, changes: { locationCheck: false } }),
  },
  {
    action: 'saveHoursAction',
    call: (v) =>
      ordering.saveHoursAction({
        venueId: v.venues[0].id,
        changes: { closedDayHours: { mon: null } },
      }),
  },
  // Reservation settings (#325): B may not change a rule, a closed date or a spot's seats at A's
  // venue, and A's settings and spot must read exactly as they did.
  {
    action: 'saveReservationRulesAction',
    call: (v) =>
      reservations.saveReservationRulesAction({
        venueId: v.venues[0].id,
        turnMinutes: 15,
        phoneRequired: false,
      }),
  },
  {
    action: 'addClosedDateAction',
    call: (v) => reservations.addClosedDateAction({ venueId: v.venues[0].id, date: '2030-12-24' }),
  },
  {
    action: 'removeClosedDateAction',
    call: (v) =>
      reservations.removeClosedDateAction({ venueId: v.venues[0].id, date: '2030-12-24' }),
  },
  // The online booking switch (#577): B may not open A's booking page.
  {
    action: 'saveOnlineBookingAction',
    call: (v) =>
      reservations.saveOnlineBookingAction({ venueId: v.venues[0].id, bookingPage: true }),
  },
  // What guests may choose (#580): B may not change what A's booking page offers.
  {
    action: 'saveOnlineGuestsAction',
    call: (v) =>
      reservations.saveOnlineGuestsAction({ venueId: v.venues[0].id, guestMay: 'night' }),
  },
  // The club's own website (#609): B may not let its own site frame A's booking page, nor take
  // A's site away.
  {
    action: 'addWebsiteAction',
    call: (v) =>
      reservations.addWebsiteAction({
        venueId: v.venues[0].id,
        origin: 'https://attacker.example',
      }),
  },
  {
    action: 'removeWebsiteAction',
    call: (v) =>
      reservations.removeWebsiteAction({ venueId: v.venues[0].id, origin: 'https://club.example' }),
  },
  // A booking's prepayment (#582): B may not ask A's guests for money, or set how much.
  {
    action: 'saveOnlinePrepaymentAction',
    call: (v) =>
      reservations.saveOnlinePrepaymentAction({
        venueId: v.venues[0].id,
        prepayment: true,
        prepaymentMinor: 2000,
      }),
  },
  // The prepayment taken off the bill (D181, #682): B may not change how A's guests pay.
  {
    action: 'savePrepaymentOffBillAction',
    call: (v) => reservations.savePrepaymentOffBillAction({ venueId: v.venues[0].id, on: true }),
  },
  // The venue's song settings and prices (#529): B may not turn A's requests on, show A's guests'
  // names, set A's prices, take A's price away (#991, which would make every request A takes free)
  // or change the size of A's DJ set.
  {
    action: 'saveSongSettingsAction',
    call: (v) =>
      songSettings.saveSongSettingsAction({ venueId: v.venues[0].id, showGuestNames: false }),
  },
  {
    action: 'saveSongPricesAction',
    call: (v) =>
      songSettings.saveSongPricesAction({
        venueId: v.venues[0].id,
        requestMinor: 1,
        greetingMinor: null,
      }),
  },
  {
    action: 'clearSongPricesAction',
    call: (v) => songSettings.clearSongPricesAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'saveSongSetSizeAction',
    call: (v) =>
      songSettings.saveSongSetSizeAction({ venueId: v.venues[0].id, awaitingSetSize: 20 }),
  },
  {
    action: 'startPlanAction',
    call: (v) =>
      planEditor.startPlanAction({
        venueId: v.venues[0].id,
        name: 'Taken over',
        kinds: [{ key: 'stool', label: 'Taken over', symbol: 'stool', defaultSeats: 1 }],
      }),
  },
  {
    action: 'savePlanAction',
    call: (v) =>
      planEditor.savePlanAction({
        venueId: v.venues[0].id,
        planId: v.venues[0].plan,
        name: 'Taken over',
      }),
  },
  {
    action: 'saveSpotAction',
    call: (v) =>
      planEditor.saveSpotAction({
        venueId: v.venues[0].id,
        spotId: v.venues[0].spot,
        planId: v.venues[0].plan,
        name: 'Taken over',
        kind: 'table',
        shape: 'rect',
        x: 40,
        y: 40,
        width: 10,
        height: 10,
        rotation: 0,
        seats: null,
        tableId: null,
      }),
  },
  {
    action: 'removeSpotAction',
    call: (v) => planEditor.removeSpotAction({ venueId: v.venues[0].id, spotId: v.venues[0].spot }),
  },
  {
    action: 'saveSpotKindAction',
    call: (v) =>
      planEditor.saveSpotKindAction({
        venueId: v.venues[0].id,
        key: 'table',
        label: 'Taken over',
        symbol: 'dot',
        defaultSeats: 99,
      }),
  },
  {
    action: 'removeSpotKindAction',
    call: (v) => planEditor.removeSpotKindAction({ venueId: v.venues[0].id, key: 'table' }),
  },
  {
    action: 'startConnectionAction',
    call: (v) => paying.startConnectionAction({ venueId: v.venues[0].id }),
  },
  // The simulated provider's stand-in form (#398). The page exists only where PAYMENTS_ENV is not
  // production, so the call names one for its duration: without it the action refuses at once and
  // the attack would prove nothing about the venue.
  {
    action: 'finishSimPayFormAction',
    call: async (v) => {
      const venueId = v.venues[0].id
      const where = payingInstallation()
      const form = new FormData()
      form.set('ref', 'simacct_attack_1')
      form.set('venue', venueId)
      if (where !== null) {
        form.set('return', payingReturnAddress(where.base, venueId, 'return'))
        form.set('refresh', payingReturnAddress(where.base, venueId, 'refresh'))
      }
      const before = process.env.PAYMENTS_ENV
      process.env.PAYMENTS_ENV = 'test'
      try {
        return await simPay.finishSimPayFormAction(form)
      } finally {
        if (before === undefined) delete process.env.PAYMENTS_ENV
        else process.env.PAYMENTS_ENV = before
      }
    },
  },
  {
    action: 'finishConnectionAction',
    call: (v) => paying.finishConnectionAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'disconnectPayingAction',
    call: (v) => paying.disconnectPayingAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'tickPayingCheckAction',
    call: (v) =>
      paying.tickPayingCheckAction({
        venueId: v.venues[0].id,
        check: 'cardTypeInTill',
        done: true,
      }),
  },
  {
    action: 'savePayingAction',
    call: (v) =>
      paying.savePayingAction({ venueId: v.venues[0].id, changes: { minCardMinor: 100 } }),
  },
  {
    action: 'saveLegalDetailsAction',
    call: (v) => paying.saveLegalDetailsAction({ venueId: v.venues[0].id, legalDetails: null }),
  },
  {
    action: 'savePayFirstAction',
    call: (v) => paying.savePayFirstAction({ venueId: v.venues[0].id, change: { applies: true } }),
  },
  {
    action: 'saveTablePayFirstAction',
    call: (v) =>
      paying.saveTablePayFirstAction({
        venueId: v.venues[0].id,
        change: { group: v.venues[0].area, value: true },
      }),
  },

  // People, roles, devices.
  {
    action: 'addPersonAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.addPersonAction({ venueId: x.id, displayName: 'attack', roleId: x.role })
    },
  },
  {
    action: 'revealPinAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.revealPinAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'newPinAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.newPinAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'renamePersonAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.renamePersonAction({
        venueId: x.id,
        staffMemberId: x.staff,
        displayName: 'attack',
      })
    },
  },
  {
    action: 'giveRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.giveRoleAction({
        venueId: x.id,
        staffMemberId: x.staff,
        roleId: x.role,
        where: [x.id],
      })
    },
  },
  {
    action: 'endRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.endRoleAction({
        venueId: x.id,
        staffMemberId: x.staff,
        roleId: x.role,
        where: [x.id],
      })
    },
  },
  {
    action: 'readPersonAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.readPersonAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'newPinsAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.newPinsAction({ venueId: x.id, staffMemberIds: [x.staff] })
    },
  },
  {
    action: 'removeFromVenueAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.removeFromVenueAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'removeForGoodAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.removeForGoodAction({ venueId: x.id, staffMemberId: x.staff })
    },
  },
  {
    action: 'unlinkAccountAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.unlinkAccountAction({ venueId: x.id, staffMemberId: x.phonePerson })
    },
  },
  {
    action: 'addPhoneAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.addPhoneAction({ venueId: x.id, staffMemberId: x.phonePerson })
    },
  },
  {
    action: 'cancelPhoneCodeAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.cancelPhoneCodeAction({ venueId: x.id, codeId: x.phoneCode })
    },
  },
  {
    action: 'readPhoneCodeAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.readPhoneCodeAction({ venueId: x.id, codeId: x.phoneCode })
    },
  },
  {
    action: 'endPhoneAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.endPhoneAction({ venueId: x.id, phoneId: x.phone })
    },
  },
  {
    action: 'duplicateRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.duplicateRoleAction({ venueId: x.id, fromRoleId: x.role, name: 'attack' })
    },
  },
  {
    action: 'saveRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.saveRoleAction({
        venueId: x.id,
        roleId: x.role,
        version: 1,
        name: 'attack',
        add: [],
        remove: [],
      })
    },
  },
  {
    action: 'resetRoleAction',
    call: (v) => staff.resetRoleAction({ venueId: v.venues[0].id, roleId: 'staff' }),
  },
  {
    action: 'archiveRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.archiveRoleAction({ venueId: x.id, roleId: x.role })
    },
  },
  {
    action: 'setPinFallAction',
    // Where the PIN falls at A's venue (#324): B may not move a line of it, and A's reservation
    // settings must read exactly as they did.
    call: (v) => staff.setPinFallAction({ venueId: v.venues[0].id, action: 'cancel', fall: 'tap' }),
  },
  {
    action: 'markSharedDeviceAction',
    call: (v) => staff.markSharedDeviceAction({ venueId: v.venues[0].id, name: 'attack' }),
  },
  {
    action: 'revokeSharedDeviceAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.revokeSharedDeviceAction({ venueId: x.id, deviceId: x.device })
    },
  },
  {
    action: 'setDeviceRoleAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.setDeviceRoleAction({ venueId: x.id, deviceId: x.device, roleId: 'staff' })
    },
  },
  {
    action: 'addDeviceAction',
    call: (v) => staff.addDeviceAction({ venueId: v.venues[0].id, name: 'attack' }),
  },
  {
    action: 'cancelDeviceCodeAction',
    call: (v) => {
      const x = v.venues[0]
      return staff.cancelDeviceCodeAction({ venueId: x.id, deviceId: x.device })
    },
  },

  // Tables.
  {
    action: 'revealCodesAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.revealCodesAction({ venueId: x.id, tableIds: [x.table] })
    },
  },
  {
    action: 'createAllCodesAction',
    call: (v) => tables.createAllCodesAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'issueCodeAction',
    call: (v) => tables.issueCodeAction({ venueId: v.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'turnOffCodeAction',
    call: (v) => tables.turnOffCodeAction({ venueId: v.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'renameTableAction',
    call: (v) =>
      tables.renameTableAction({
        venueId: v.venues[0].id,
        tableId: v.venues[0].table,
        label: 'attack',
      }),
  },
  {
    action: 'createAreaAction',
    call: (v) => tables.createAreaAction({ venueId: v.venues[0].id, name: 'attack' }),
  },
  {
    action: 'renameAreaAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.renameAreaAction({ venueId: x.id, areaId: x.area, name: 'attack' })
    },
  },
  {
    action: 'setAreaHiddenAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.setAreaHiddenAction({ venueId: x.id, areaId: x.area, hidden: true })
    },
  },
  {
    action: 'moveAreaAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.moveAreaAction({ venueId: x.id, areaId: x.area, position: 0 })
    },
  },
  {
    action: 'deleteAreaAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.deleteAreaAction({ venueId: x.id, areaId: x.area })
    },
  },
  {
    action: 'createTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.createTableAction({ venueId: x.id, areaId: x.area, number: '77' })
    },
  },
  {
    action: 'setTableNumberAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.setTableNumberAction({ venueId: x.id, tableId: x.table, number: '78' })
    },
  },
  {
    action: 'setTableHiddenAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.setTableHiddenAction({ venueId: x.id, tableId: x.table, hidden: true })
    },
  },
  {
    action: 'moveTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.moveTableAction({ venueId: x.id, tableId: x.table, position: 0 })
    },
  },
  {
    action: 'deleteTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.deleteTableAction({ venueId: x.id, tableId: x.table2 })
    },
  },
  {
    action: 'setMenuRouteAction',
    call: (v) => {
      const x = v.venues[0]
      return tables.setMenuRouteAction({
        venueId: x.id,
        target: { tableId: x.table },
        menuId: x.menu,
      })
    },
  },

  // Tonight.
  {
    action: 'openTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.openTableAction({ venueId: x.id, tableId: x.table2 })
    },
  },
  {
    action: 'closeTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.closeTableAction({ venueId: x.id, tableId: x.table })
    },
  },
  {
    action: 'tableBookedLaterAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.tableBookedLaterAction({ venueId: x.id, tableId: x.table2 })
    },
  },
  {
    action: 'newGuestsAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.newGuestsAction({ venueId: x.id, tableId: x.table, sittingId: x.sitting })
    },
  },
  {
    action: 'openAllTablesAction',
    call: (v) => tonight.openAllTablesAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'closeAllTablesAction',
    call: (v) => tonight.closeAllTablesAction({ venueId: v.venues[0].id }),
  },
  // The night's end (#332): B may not read A's preview nor end A's night.
  {
    action: 'nightEndPreviewAction',
    call: (v) => tonight.nightEndPreviewAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'endNightAction',
    call: (v) => tonight.endNightAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'markPaymentTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.markPaymentTableAction({
        venueId: x.id,
        tableId: x.table,
        isPaymentTable: true,
      })
    },
  },
  // The Table manager's tag, link and Remove now (#961).
  {
    action: 'setTableTagAction',
    call: (v) => {
      const x = v.venues[0]
      return tableTags.setTableTagAction({ venueId: x.id, tableId: x.table, tag: 'guest' })
    },
  },
  {
    action: 'linkTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tableTags.linkTableAction({ venueId: x.id, tableId: x.table, toTableId: x.table2 })
    },
  },
  {
    action: 'removeGoneTablesAction',
    call: (v) => {
      const x = v.venues[0]
      return tableTags.removeGoneTablesAction({ venueId: x.id, tableIds: [x.table] })
    },
  },
  {
    action: 'handleWaiterCallAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.handleWaiterCallAction({ venueId: x.id, waiterCallId: x.waiterCall })
    },
  },
  {
    action: 'undoWaiterCallAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.undoWaiterCallAction({
        venueId: x.id,
        waiterCallId: x.waiterCall,
        undo: { entry: 1 },
      })
    },
  },
  {
    action: 'receiptBroughtAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.receiptBroughtAction({ venueId: x.id, paymentId: x.payment })
    },
  },
  // A prepayment's receipt number (#585): B may not close A's till to-do or write its number.
  {
    action: 'prepaymentReceiptNumberAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.prepaymentReceiptNumberAction({
        venueId: x.id,
        paymentId: x.prepayment,
        receiptNumber: '0000042',
      })
    },
  },
  {
    action: 'cancelShareAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.cancelShareAction({ venueId: x.id, tableId: x.table, paymentId: x.payment })
    },
  },
  {
    action: 'receiptUnbroughtAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.receiptUnbroughtAction({ venueId: x.id, paymentId: x.payment })
    },
  },
  {
    action: 'pauseOrderingAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.pauseOrderingAction({ venueId: x.id, barId: x.bar })
    },
  },
  {
    action: 'liftOrderingAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.liftOrderingAction({ venueId: x.id, pauseId: x.pause })
    },
  },
  {
    action: 'liftRestroPauseAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.liftRestroPauseAction({ venueId: x.id, pauseId: x.pause })
    },
  },
  {
    action: 'switchRefundsOnAction',
    call: (v) => tonight.switchRefundsOnAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'undoPauseAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.undoPauseAction({ venueId: x.id, pauseId: x.pause, undo: { entry: 1 } })
    },
  },
  {
    action: 'resumeTableAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.resumeTableAction({ venueId: x.id, tableId: x.table })
    },
  },
  {
    action: 'answerSentOrderAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.answerSentOrderAction({
        venueId: x.id,
        sentOrderId: x.sentOrder,
        answer: 'found',
      })
    },
  },
  {
    action: 'markSoldOutAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.markSoldOutAction({ venueId: x.id, itemId: x.item, soldOut: true })
    },
  },
  {
    action: 'undoOpenAllAction',
    call: (v) => tonight.undoOpenAllAction({ venueId: v.venues[0].id, undo: { entry: 1 } }),
  },
  {
    action: 'tableBillAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.tableBillAction({ venueId: x.id, tableId: x.table })
    },
  },
  {
    action: 'stornoDoneAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.stornoDoneAction({ venueId: x.id, refundId: x.refund })
    },
  },
  {
    action: 'stornoUndoAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.stornoUndoAction({ venueId: x.id, refundId: x.refund, undo: { entry: 1 } })
    },
  },
  {
    action: 'answerRefundAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.answerRefundAction({ venueId: x.id, refundId: x.refund, answer: 'refunded' })
    },
  },
  {
    action: 'answerRefundUndoAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.answerRefundUndoAction({
        venueId: x.id,
        refundId: x.refund,
        undo: { entry: 1 },
      })
    },
  },
  {
    action: 'noReceiptAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.noReceiptAction({ venueId: x.id, refundId: x.refund })
    },
  },
  {
    action: 'noReceiptUndoAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.noReceiptUndoAction({ venueId: x.id, refundId: x.refund, undo: { entry: 1 } })
    },
  },
  {
    action: 'refundFailedSeenAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.refundFailedSeenAction({ venueId: x.id, refundId: x.refund })
    },
  },
  {
    action: 'refundFailedUnseenAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.refundFailedUnseenAction({
        venueId: x.id,
        refundId: x.refund,
        undo: { entry: 1 },
      })
    },
  },
  {
    action: 'doneAlertAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.doneAlertAction({ venueId: x.id, alertId: x.alert })
    },
  },
  {
    action: 'answerPaymentAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.answerPaymentAction({
        venueId: x.id,
        paymentId: x.payment,
        answering: 'close',
        answer: 'receipt_printed',
      })
    },
  },
  {
    action: 'notServedAction',
    call: (v) => {
      const x = v.venues[0]
      return tonight.notServedAction({ venueId: x.id, paymentId: x.paidPayment, position: 1 })
    },
  },

  // Night reads.
  { action: 'sentOrdersAction', call: (v) => night.sentOrdersAction({ venueId: v.venues[0].id }) },
  {
    action: 'sentOrderDetailAction',
    call: (v) => {
      const x = v.venues[0]
      return night.sentOrderDetailAction({ venueId: x.id, sentOrderId: x.sentOrder })
    },
  },
  { action: 'logAction', call: (v) => night.logAction({ venueId: v.venues[0].id }) },
  {
    action: 'logEndedAction',
    call: (v) => night.logEndedAction({ venueId: v.venues[0].id, seq: 1 }),
  },
  {
    action: 'nightPaymentsAction',
    call: (v) => paymentsRead.nightPaymentsAction({ venueId: v.venues[0].id, all: 10 }),
  },
  {
    action: 'paymentDetailAction',
    call: (v) => {
      const x = v.venues[0]
      return paymentsRead.paymentDetailAction({ venueId: x.id, paymentId: x.payment })
    },
  },
  {
    action: 'paymentEvidenceAction',
    call: (v) => {
      const x = v.venues[0]
      return paymentsRead.paymentEvidenceAction({
        venueId: x.id,
        paymentId: x.payment,
        pin: '1234',
      })
    },
  },

  // Reservations (#326): the night's list and one reservation's sheet, both read-only.
  {
    action: 'reservationNightAction',
    call: (v) => nightBook.reservationNightAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'reservationDetailAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.reservationDetailAction({ venueId: x.id, reservationId: x.reservation })
    },
  },

  // The DJ's screen (#526): the night's read and its five writes. The victim's request ids are not
  // seeded, so each write names a made-up one in the victim's venue: the venue is another
  // organisation's, and every one of them answers as no venue at all.
  {
    action: 'songQueueAction',
    call: (v) => songs.songQueueAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'markPlayedAction',
    call: (v) => songs.markPlayedAction({ venueId: v.venues[0].id, songRequestId: newId('sq') }),
  },
  {
    action: 'markNotPlayedAction',
    call: (v) =>
      songs.markNotPlayedAction({
        venueId: v.venues[0].id,
        songRequestId: newId('sq'),
        reason: 'not_my_set',
      }),
  },
  {
    action: 'undoMarkAction',
    call: (v) => songs.undoMarkAction({ venueId: v.venues[0].id, songRequestId: newId('sq') }),
  },
  {
    action: 'setDoorAction',
    call: (v) => songs.setDoorAction({ venueId: v.venues[0].id, open: false }),
  },

  // The floor plan (#327): two reads and two writes. The seeded plan and spot carry the
  // organisation's marker, so A's floor reaching B's answer shows as a name, and the block pair
  // must leave A's reservations untouched.
  {
    action: 'floorPlanAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.floorPlanAction({ venueId: x.id, planId: x.plan })
    },
  },
  {
    action: 'spotHistoryAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.spotHistoryAction({ venueId: x.id, spotId: x.spot })
    },
  },
  {
    action: 'blockSpotAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.blockSpotAction({ venueId: x.id, spotId: x.spot, reason: 'repair' })
    },
  },
  {
    action: 'unblockSpotAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.unblockSpotAction({ venueId: x.id, reservationId: x.block })
    },
  },

  // Taking and changing a booking (#328): the form's advice and the six writes of a booking's life,
  // against the victim's venue, reservation and spot.
  {
    action: 'bookingChecksAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.bookingChecksAction({
        venueId: x.id,
        day: '2030-01-05',
        time: '22:00',
        spotIds: [x.spot],
        reservationId: x.reservation,
      })
    },
  },
  {
    action: 'saveBookingAction',
    how: 'a new booking at the victim’s venue',
    call: (v) =>
      nightBook.saveBookingAction({
        venueId: v.venues[0].id,
        day: '2030-01-05',
        time: '22:00',
        name: 'Attacker',
        phone: '+359888000111',
        partySize: 2,
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'cancelBookingAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.cancelBookingAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'confirmRequestAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.confirmRequestAction({
        venueId: x.id,
        reservationId: x.reservation,
        spotIds: [x.spot],
      })
    },
  },
  {
    action: 'declineRequestAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.declineRequestAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'deleteBookingAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.deleteBookingAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'restoreBookingAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.restoreBookingAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'copyBookingAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.copyBookingAction({
        venueId: x.id,
        reservationId: x.reservation,
        day: '2030-01-05',
        time: '22:00',
        spotIds: [x.spot],
      })
    },
  },
  {
    action: 'noShowAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.noShowAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'putBackAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.putBackAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'undoPutBackAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.undoPutBackAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  // Guests and regulars (#333): B may not read A's list, a card or a suggestion, nor add, change,
  // note or erase a guest at A's venue.
  {
    action: 'guestListAction',
    call: (v) => nightBook.guestListAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'guestCardAction',
    call: (v) => nightBook.guestCardAction({ venueId: v.venues[0].id, guestId: v.venues[0].guest }),
  },
  {
    action: 'guestSuggestAction',
    call: (v) =>
      nightBook.guestSuggestAction({ venueId: v.venues[0].id, query: v.marker.slice(0, 5) }),
  },
  {
    action: 'saveGuestAction',
    call: (v) =>
      nightBook.saveGuestAction({
        venueId: v.venues[0].id,
        guestId: v.venues[0].guest,
        name: 'Attacker',
        regular: false,
      }),
  },
  {
    action: 'saveGuestAction',
    how: 'a new guest at the victim venue',
    call: (v) =>
      nightBook.saveGuestAction({
        venueId: v.venues[0].id,
        name: 'Attacker',
        phone: '+359888000111',
        regular: true,
      }),
  },
  {
    action: 'privateNoteAction',
    call: (v) =>
      nightBook.privateNoteAction({
        venueId: v.venues[0].id,
        guestId: v.venues[0].guest,
        note: 'Attacker',
      }),
  },
  {
    action: 'eraseGuestAction',
    call: (v) =>
      nightBook.eraseGuestAction({ venueId: v.venues[0].id, guestId: v.venues[0].guest }),
  },

  // The door (#329): the advice it reads and the writes that seat, count, undo, free and hold
  // again — every one of them against the victim's venue, reservation and spot.
  {
    action: 'arrivalChecksAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.arrivalChecksAction({
        venueId: x.id,
        day: '2030-01-05',
        spotIds: [x.spot],
        reservationId: x.reservation,
      })
    },
  },
  {
    action: 'arriveAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.arriveAction({
        venueId: x.id,
        reservationId: x.reservation,
        day: '2030-01-05',
        spotIds: [x.spot],
      })
    },
  },
  {
    action: 'addWaitingAction',
    how: "a party onto the victim's waiting list",
    call: (v) =>
      nightBook.addWaitingAction({
        venueId: v.venues[0].id,
        day: '2030-01-05',
        partySize: 2,
      }),
  },
  {
    action: 'seatWalkInAction',
    how: "a walk-in onto the victim's spot",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.seatWalkInAction({
        venueId: x.id,
        day: '2030-01-05',
        spotIds: [x.spot],
        partySize: 2,
      })
    },
  },
  {
    action: 'setGuestsAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.setGuestsAction({
        venueId: x.id,
        reservationId: x.reservation,
        partySize: 4,
      })
    },
  },
  {
    action: 'setPayRuleAction',
    how: "how the victim's party pays",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.setPayRuleAction({
        venueId: x.id,
        reservationId: x.reservation,
        rule: 'pay_first',
      })
    },
  },
  {
    action: 'setPrepaymentAmountAction',
    how: "what the victim's booking pays in advance",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.setPrepaymentAmountAction({
        venueId: x.id,
        reservationId: x.reservation,
        amountMinor: 100,
      })
    },
  },
  {
    action: 'recordReservationMoneyAction',
    how: "the money recorded on the victim's booking",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.recordReservationMoneyAction({
        venueId: x.id,
        reservationId: x.reservation,
        amountMinor: 3000,
        method: 'cash',
        returned: 'kept',
      })
    },
  },
  {
    action: 'sendPaymentLinkAction',
    how: "a payment link to the victim's guest",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.sendPaymentLinkAction({
        venueId: x.id,
        reservationId: x.reservation,
        email: 'attacker@example.test',
      })
    },
  },
  {
    action: 'paidInCashAction',
    how: "the victim's prepayment marked paid",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.paidInCashAction({
        venueId: x.id,
        reservationId: x.reservation,
        amountMinor: 100,
      })
    },
  },
  {
    action: 'closeUnresolvedPrepaymentAction',
    how: "the victim's prepayment closed as unresolved",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.closeUnresolvedPrepaymentAction({
        venueId: x.id,
        reservationId: x.reservation,
      })
    },
  },
  {
    action: 'deductedAtPosAction',
    how: "a deduction in the POS logged on the victim's party",
    call: (v) => {
      const x = v.venues[0]
      return nightBook.deductedAtPosAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'undoArrivalAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.undoArrivalAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'freeSpotsAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.freeSpotsAction({ venueId: x.id, reservationId: x.reservation })
    },
  },
  {
    action: 'holdSpotsAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.holdSpotsAction({
        venueId: x.id,
        reservationId: x.reservation,
        spotIds: [x.spot],
      })
    },
  },
  {
    action: 'changeTablesAction',
    call: (v) => {
      const x = v.venues[0]
      return nightBook.changeTablesAction({
        venueId: x.id,
        reservationId: x.reservation,
        from: [],
        spotIds: [x.spot],
      })
    },
  },

  // Venues.
  {
    action: 'createVenueAction',
    how: "the victim's POS venue",
    ownOrganisation: true,
    call: (v) =>
      venues.createVenueAction({
        organizationId: attackersOwn(),
        source: { kind: 'instance', integrationId: v.integration, bid: 1 },
      }),
  },
  {
    action: 'loadNewVenueSourcesAction',
    ownOrganisation: true,
    call: () => venues.loadNewVenueSourcesAction({ organizationId: attackersOwn() }),
  },
  {
    action: 'renameVenueSlugAction',
    call: (v) =>
      venues.renameVenueSlugAction({
        venueId: v.venues[0].id,
        slug: `attack-${newId('us').slice(3, 11).toLowerCase()}`,
      }),
  },
  {
    action: 'switchModuleAction',
    how: 'off',
    call: (v) =>
      modules.switchModuleAction({ venueId: v.venues[0].id, module: 'reservations', on: false }),
    refusal: 'venue_missing',
  },
  {
    action: 'switchModuleAction',
    how: 'on',
    call: (v) =>
      modules.switchModuleAction({ venueId: v.venues[0].id, module: 'ordering', on: true }),
    refusal: 'venue_missing',
  },
  {
    action: 'switchModuleAction',
    how: 'song requests on',
    call: (v) =>
      modules.switchModuleAction({ venueId: v.venues[0].id, module: 'song_requests', on: true }),
    refusal: 'venue_missing',
  },
  {
    action: 'openModuleAction',
    how: 'give access',
    call: (v) =>
      modules.openModuleAction({ venueId: v.venues[0].id, module: 'song_requests', opened: true }),
    // An owner is refused as an owner: only Restro's team gives access (D210).
    refusal: 'forbidden',
  },
  {
    action: 'openModuleAction',
    how: 'remove access',
    call: (v) =>
      modules.openModuleAction({ venueId: v.venues[0].id, module: 'reservations', opened: false }),
    refusal: 'forbidden',
  },
  {
    action: 'renameVenueAction',
    call: (v) => venues.renameVenueAction({ venueId: v.venues[0].id, name: 'attack' }),
  },
  {
    action: 'deleteVenueAction',
    needsNoOpenPayment: true,
    // Not "a payment is open": that answer would say something about the victim's venue.
    refusal: 'invalid',
    call: (v) => {
      const x = v.venues[0]
      return venues.deleteVenueAction({ venueId: x.id, confirmName: x.name })
    },
  },
  {
    action: 'restoreVenueAction',
    call: (v) => venues.restoreVenueAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'unpublishVenueAction',
    call: (v) => venues.unpublishVenueAction({ venueId: v.venues[0].id }),
  },
  {
    action: 'purgeVenueAction',
    call: (v) => {
      const x = v.venues[0]
      return venues.purgeVenueAction({ venueId: x.id, confirmName: x.name })
    },
  },
]

/** The attacker's own venue and menu, the victim's child ids. */
export const MIXED: readonly Attack[] = [
  {
    action: 'saveSpotAction',
    how: "victim's spot and plan at my venue",
    call: (v, a) =>
      planEditor.saveSpotAction({
        venueId: a.venues[0].id,
        spotId: v.venues[0].spot,
        planId: v.venues[0].plan,
        name: 'Taken over',
        kind: 'table',
        shape: 'rect',
        x: 40,
        y: 40,
        width: 10,
        height: 10,
        rotation: 0,
        seats: null,
        tableId: null,
      }),
  },
  {
    action: 'removeSpotAction',
    how: "victim's spot at my venue",
    call: (v, a) =>
      planEditor.removeSpotAction({ venueId: a.venues[0].id, spotId: v.venues[0].spot }),
  },
  {
    action: 'savePlanAction',
    how: "victim's plan at my venue",
    call: (v, a) =>
      planEditor.savePlanAction({
        venueId: a.venues[0].id,
        planId: v.venues[0].plan,
        name: 'Taken over',
      }),
  },
  {
    action: 'markSoldOutAction',
    how: "the victim's item at my venue",
    call: (v, a) =>
      tonight.markSoldOutAction({
        venueId: a.venues[0].id,
        itemId: v.venues[0].item,
        soldOut: true,
      }),
  },
  {
    action: 'revokePushAction',
    how: "the victim's device from my venue",
    call: (v, a) => tonight.revokePushAction({ venueId: a.venues[0].id, endpoint: v.pushEndpoint }),
  },
  {
    action: 'placeItemAction',
    how: "victim's item into my section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.placeItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: x.item,
        fromSectionId: null,
        toSectionId: m.section,
        keys: KEYS(x.item),
      })
    },
  },
  {
    action: 'placeItemAction',
    how: "my item into victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.placeItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: m.item,
        fromSectionId: null,
        toSectionId: x.section,
        keys: KEYS(m.item),
      })
    },
  },
  {
    action: 'placeItemAction',
    how: "victim's item out of victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.placeItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: x.item,
        fromSectionId: x.section,
        toSectionId: null,
        keys: [],
      })
    },
  },
  {
    action: 'placeItemAction',
    how: "my item, the victim's item smuggled into the keys",
    // Every key becomes a placement: the victim's item would land in my section (S27).
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.placeItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: m.item,
        fromSectionId: null,
        toSectionId: m.section,
        keys: [
          { id: m.item, key: 'a1' },
          { id: x.item, key: 'a2' },
        ],
      })
    },
  },
  {
    action: 'moveItemsAction',
    how: "victim's item into my section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveItemsAction({
        venueId: m.id,
        menuId: m.menu,
        fromSectionId: null,
        toSectionId: m.section,
        place: KEYS(x.item),
        remove: [],
      })
    },
  },
  {
    action: 'moveItemsAction',
    how: "victim's item out of victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveItemsAction({
        venueId: m.id,
        menuId: m.menu,
        fromSectionId: x.section,
        toSectionId: null,
        place: [],
        remove: [x.item],
      })
    },
  },
  {
    action: 'moveItemsAction',
    how: "my item, the victim's item smuggled in beside it",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveItemsAction({
        venueId: m.id,
        menuId: m.menu,
        fromSectionId: null,
        toSectionId: m.section,
        place: [
          { id: m.item, key: 'a1' },
          { id: x.item, key: 'a2' },
        ],
        remove: [],
      })
    },
  },
  {
    action: 'moveSectionAction',
    how: "my section, the victim's section smuggled into the keys",
    // Every key is moved under the parent; apply()'s root check refuses one from another menu (S27).
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: m.section,
        parentId: null,
        keys: [
          { id: m.section, key: 'a1' },
          { id: x.section, key: 'a2' },
        ],
      })
    },
  },
  {
    action: 'moveSectionAction',
    how: "victim's section under my menu",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: x.section,
        parentId: null,
        keys: KEYS(x.section),
      })
    },
  },
  {
    action: 'moveSectionAction',
    how: "my section under victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.moveSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: m.section,
        parentId: x.section,
        keys: KEYS(m.section),
      })
    },
  },
  {
    action: 'createSectionAction',
    how: "under victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.createSectionAction({
        venueId: m.id,
        menuId: m.menu,
        id: newId('nd'),
        parentId: x.section,
        title: { bg_BG: 'attack' },
        sortKey: 'a7',
      })
    },
  },
  {
    action: 'createItemAction',
    how: "in victim's section",
    call: (v, a) => {
      const x = v.venues[0]
      const m = a.venues[0]
      return composer.createItemAction({
        venueId: m.id,
        menuId: m.menu,
        id: newId('nd'),
        sectionId: x.section,
        name: { bg_BG: 'attack' },
        sortKey: 'a7',
      })
    },
  },
  {
    action: 'setItemHiddenAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.setItemHiddenAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: v.venues[0].item,
        hidden: true,
      })
    },
  },
  {
    action: 'setSectionHiddenAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.setSectionHiddenAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: v.venues[0].section,
        hidden: true,
      })
    },
  },
  {
    action: 'setSectionLayoutAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.setSectionLayoutAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: v.venues[0].section,
        layout: 'horizontal',
      })
    },
  },
  {
    action: 'renameSectionAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.renameSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: v.venues[0].section,
        title: { bg_BG: 'attack' },
      })
    },
  },
  {
    action: 'undoSectionNamesAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.undoSectionNamesAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: v.venues[0].section,
        steps: [
          {
            fieldKey: 'title',
            layer: 'manual',
            before: { bg_BG: 'attack' },
            beforeBasis: null,
            after: { bg_BG: 'attack' },
          },
        ],
      })
    },
  },
  {
    action: 'deleteSectionAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.deleteSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sectionId: v.venues[0].section,
      })
    },
  },
  {
    action: 'renameItemAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.renameItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: v.venues[0].item,
        name: { bg_BG: 'attack' },
      })
    },
  },
  {
    action: 'deleteItemAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.deleteItemAction({ venueId: m.id, menuId: m.menu, itemId: v.venues[0].item })
    },
  },
  {
    action: 'restoreItemAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.restoreItemAction({
        venueId: m.id,
        menuId: m.menu,
        itemId: v.venues[0].item,
        hidden: false,
      })
    },
  },
  {
    action: 'restoreSectionAction',
    call: (v, a) => {
      const m = a.venues[0]
      return composer.restoreSectionAction({
        venueId: m.id,
        menuId: m.menu,
        sections: [{ id: v.venues[0].section, hidden: false }],
        parentId: null,
        placements: [{ itemId: v.venues[0].item, sectionId: v.venues[0].section, sortKey: 'a1' }],
      })
    },
  },
  {
    action: 'composer on the victim menu',
    how: 'my venue, victim menu',
    call: (v, a) => {
      const m = a.venues[0]
      const x = v.venues[0]
      return composer.setItemHiddenAction({
        venueId: m.id,
        menuId: x.menu,
        itemId: x.item,
        hidden: true,
      })
    },
  },
  {
    action: 'setItemPaymentModeAction',
    call: (v, a) =>
      paymentMode.setItemPaymentModeAction({
        venueId: a.venues[0].id,
        itemIds: [v.venues[0].item],
        mode: null,
      }),
  },
  {
    action: 'setItemsSoldOutAction',
    call: (v, a) =>
      soldOut.setItemsSoldOutAction({
        venueId: a.venues[0].id,
        itemIds: [v.venues[0].item],
        soldOut: true,
      }),
  },
  {
    action: 'setTagItemsAction',
    how: "victim's item, my tag",
    call: (v, a) => {
      const m = a.venues[0]
      return tags.setTagItemsAction({
        venueId: m.id,
        tagId: m.tag,
        add: [v.venues[0].item],
        remove: [],
      })
    },
  },
  {
    action: 'setTagItemsAction',
    how: "my item, victim's tag",
    call: (v, a) => {
      const m = a.venues[0]
      return tags.setTagItemsAction({
        venueId: m.id,
        tagId: v.venues[0].tag,
        add: [m.item],
        remove: [],
      })
    },
  },
  {
    action: 'updateTagAction',
    call: (v, a) =>
      tags.updateTagAction({
        venueId: a.venues[0].id,
        id: v.venues[0].tag,
        label: { bg_BG: 'attack' },
      }),
  },
  {
    action: 'moveTagAction',
    call: (v, a) => {
      const m = a.venues[0]
      return tags.moveTagAction({ venueId: m.id, id: m.tag, beforeId: v.venues[0].tag })
    },
  },
  {
    action: 'updateAttributeAction',
    call: (v, a) =>
      attributes.updateAttributeAction({
        venueId: a.venues[0].id,
        key: v.venues[0].attribute,
        label: { bg_BG: 'attack' },
        guestsSee: true,
      }),
  },
  {
    action: 'moveAttributeAction',
    call: (v, a) => {
      const m = a.venues[0]
      return attributes.moveAttributeAction({
        venueId: m.id,
        key: m.attribute,
        beforeKey: v.venues[0].attribute,
      })
    },
  },
  {
    action: 'translateHeadingAction',
    call: (v, a) =>
      headings.translateHeadingAction({
        venueId: a.venues[0].id,
        words: v.heading,
        texts: { en_US: 'attack' },
      }),
  },
  {
    action: 'saveItemAction',
    how: "my item, victim's attribute",
    call: (v, a) => {
      const m = a.venues[0]
      return sheet.saveItemAction({
        target: { venueId: m.id, menuId: m.menu },
        itemId: m.item,
        input: {
          edits: [
            { kind: 'text', fieldKey: v.venues[0].attribute, locale: 'bg_BG', text: 'attack' },
          ],
          loaded: {},
        },
      })
    },
  },
  {
    action: 'setTagArchivedAction',
    call: (v, a) =>
      tags.setTagArchivedAction({ venueId: a.venues[0].id, id: v.venues[0].tag, archived: true }),
  },
  {
    action: 'createTagAction',
    how: "with the victim's tag id",
    call: (v, a) =>
      tags.createTagAction({
        venueId: a.venues[0].id,
        id: v.venues[0].tag,
        label: { bg_BG: 'attack' },
        color: 'accent',
      }),
  },
  {
    action: 'loadItemSheetAction',
    call: (v, a) => {
      const m = a.venues[0]
      return sheet.loadItemSheetAction({
        target: { venueId: m.id, menuId: m.menu },
        itemId: v.venues[0].item,
      })
    },
  },
  {
    action: 'loadItemHistoryAction',
    call: (v, a) => {
      const m = a.venues[0]
      return sheet.loadItemHistoryAction({
        target: { venueId: m.id, menuId: m.menu },
        itemId: v.venues[0].item,
      })
    },
  },
  {
    action: 'saveItemAction',
    call: (v, a) => {
      const x = a.venues[0]
      return sheet.saveItemAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: v.venues[0].item,
        input: {
          edits: [{ kind: 'text', fieldKey: 'name', locale: 'bg_BG', text: 'attack' }],
          loaded: {},
        },
      })
    },
  },
  {
    action: 'undoItemSaveAction',
    call: (v, a) => {
      const x = a.venues[0]
      return sheet.undoItemSaveAction({
        target: { venueId: x.id, menuId: x.menu },
        itemId: v.venues[0].item,
        steps: [
          {
            fieldKey: 'name',
            layer: 'manual',
            before: { bg_BG: 'attack' },
            beforeBasis: null,
            after: { bg_BG: 'attack' },
          },
        ],
      })
    },
  },
  {
    action: 'saveItemAction',
    how: "my item, victim's asset",
    call: (v, a) => {
      const m = a.venues[0]
      return sheet.saveItemAction({
        target: { venueId: m.id, menuId: m.menu },
        itemId: m.item,
        input: {
          edits: [
            {
              kind: 'value',
              fieldKey: 'image',
              value: { asset_id: v.asset, alt: {}, focal: null },
            },
          ],
          loaded: {},
        },
      })
    },
  },
  {
    action: 'loadFillListAction',
    how: 'my venue, victim menu',
    call: (v, a) => fill.loadFillListAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
    refusal: 'not_found',
  },
  {
    action: 'previewFillAction',
    how: "my menu: victim's item, and victim's picture on my item",
    call: (v, a) => {
      const m = a.venues[0]
      return fill.previewFillAction({
        venueId: m.id,
        menuId: m.menu,
        rows: [
          { cells: { code: v.venues[0].item, 'description.bg_BG': 'attack' }, replace: true },
          { cells: { code: m.item, picture: 'x.png' }, asset: v.asset, replace: true },
        ],
      })
    },
  },
  {
    action: 'startFillRunAction',
    how: "my menu, victim's item",
    call: (v, a) => {
      const m = a.venues[0]
      return fill.startFillRunAction({
        venueId: m.id,
        menuId: m.menu,
        itemIds: [v.venues[0].item],
      })
    },
    refusal: 'invalid',
  },
  {
    action: 'saveFillRowsAction',
    how: "my upload, victim's item",
    call: (v, a) =>
      fill.saveFillRowsAction({ ...FILL_RUN(a.venues[0]), rows: [FILL_ROW(v.venues[0].item)] }),
  },
  {
    action: 'saveFillRowsAction',
    how: "my upload, menu and item, victim's picture",
    call: (v, a) => {
      const m = a.venues[0]
      const row = FILL_ROW(m.item)
      const cells = { ...row.cells, picture: 'x.png' }
      return fill.saveFillRowsAction({
        ...FILL_RUN(m),
        rows: [{ ...row, cells, asset: v.readyAsset }],
      })
    },
  },
  {
    action: 'previewFillAction',
    how: "my menu and item, victim's attribute",
    call: (v, a) => {
      const m = a.venues[0]
      const { loaded: _, ...row } = FILL_ATTRIBUTE_ROW(m.item, v.venues[0].attribute)
      return fill.previewFillAction({ venueId: m.id, menuId: m.menu, rows: [row] })
    },
  },
  {
    action: 'startFillRunAction',
    how: "my venue, victim's menu, with a new attribute",
    call: (v, a) =>
      fill.startFillRunAction({
        ...{ venueId: a.venues[0].id, menuId: v.venues[0].menu, itemIds: [v.venues[0].item] },
        attributes: [NEW_ATTRIBUTE],
      }),
    refusal: 'not_found',
  },
  {
    action: 'saveFillRowsAction',
    how: "my upload, menu and item, victim's attribute",
    call: (v, a) => {
      const m = a.venues[0]
      const rows = [FILL_ATTRIBUTE_ROW(m.item, v.venues[0].attribute)]
      return fill.saveFillRowsAction({ ...FILL_RUN(m), rows })
    },
  },
  {
    action: 'saveFillRowsAction',
    how: "victim's upload, my menu and item",
    call: (v, a) => {
      const m = a.venues[0]
      return fill.saveFillRowsAction({
        ...FILL_RUN(m),
        runId: v.venues[0].fillRun,
        rows: [FILL_ROW(m.item)],
      })
    },
    refusal: 'not_found',
  },
  {
    action: 'finishFillRunAction',
    how: "victim's upload, my menu",
    call: (v, a) =>
      fill.finishFillRunAction({ ...FILL_RUN(a.venues[0]), runId: v.venues[0].fillRun }),
    refusal: 'not_found',
  },
  {
    action: 'undoFillRunAction',
    how: "victim's upload, my menu",
    call: (v, a) =>
      fill.undoFillRunAction({ ...FILL_RUN(a.venues[0]), runId: v.venues[0].fillRun }),
    refusal: 'not_found',
  },
  {
    action: 'listFillRunsAction',
    how: 'my venue, victim menu',
    call: (v, a) => fill.listFillRunsAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
    refusal: 'not_found',
  },
  {
    action: 'renameMenuAction',
    call: (v, a) =>
      menus.renameMenuAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu, name: 'attack' }),
  },
  {
    action: 'moveMenuAction',
    how: "before the victim's menu",
    call: (v, a) => {
      const m = a.venues[0]
      return menus.moveMenuAction({
        venueId: m.id,
        menuId: m.menu,
        position: { before: v.venues[0].menu },
      })
    },
  },
  {
    action: 'deleteMenuAction',
    call: (v, a) => menus.deleteMenuAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'restoreMenuAction',
    call: (v, a) => menus.restoreMenuAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'setLiveMenuAction',
    call: (v, a) => menus.setLiveMenuAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'importMenuAction',
    how: 'victim into me',
    call: (v, a) => {
      const x = v.venues[0]
      return menus.importMenuAction({
        fromVenueId: x.id,
        fromMenuId: x.menu,
        toVenueId: a.venues[0].id,
        name: 'attack',
      })
    },
  },
  {
    action: 'importMenuAction',
    how: 'my venue, victim menu',
    call: (v, a) => {
      const m = a.venues[0]
      return menus.importMenuAction({
        fromVenueId: m.id,
        fromMenuId: v.venues[0].menu,
        toVenueId: m.id,
        name: 'attack',
      })
    },
  },
  {
    action: 'importMenuAction',
    how: 'me into the victim',
    call: (v, a) => {
      const m = a.venues[0]
      return menus.importMenuAction({
        fromVenueId: m.id,
        fromMenuId: m.menu,
        toVenueId: v.venues[0].id,
        name: 'attack',
      })
    },
  },
  {
    action: 'publishNowAction',
    how: 'my venue, victim menu',
    call: (v, a) => publish.publishNowAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'previewDraftAction',
    how: 'my venue, victim menu',
    call: (v, a) =>
      publish.previewDraftAction({ venueId: a.venues[0].id, menuId: v.venues[0].menu }),
  },
  {
    action: 'approveHeldAction',
    call: (v, a) =>
      publish.approveHeldAction({ venueId: a.venues[0].id, snapshotId: v.venues[0].heldSnapshot }),
  },
  {
    action: 'rejectHeldAction',
    call: (v, a) =>
      publish.rejectHeldAction({ venueId: a.venues[0].id, snapshotId: v.venues[0].heldSnapshot }),
  },
  {
    action: 'rollbackAction',
    call: (v, a) =>
      publish.rollbackAction({
        venueId: a.venues[0].id,
        snapshotId: v.venues[0].publishedSnapshot,
      }),
  },
  {
    action: 'setRecipientsAction',
    how: "the victim's owner as my recipient",
    call: (v, a) => alerts.setRecipientsAction({ venueId: a.venues[0].id, userIds: [v.ownerId] }),
  },
  {
    action: 'unlinkPersonAction',
    call: (v, a) =>
      alerts.unlinkPersonAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'linkPersonAction',
    call: (v, a) =>
      alerts.linkPersonAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'revealPinAction',
    call: (v, a) =>
      staff.revealPinAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'newPinAction',
    call: (v, a) =>
      staff.newPinAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'renamePersonAction',
    call: (v, a) =>
      staff.renamePersonAction({
        venueId: a.venues[0].id,
        staffMemberId: v.venues[0].staff,
        displayName: 'attack',
      }),
  },
  {
    action: 'giveRoleAction',
    how: "victim's person, my role",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.giveRoleAction({
        venueId: m.id,
        staffMemberId: v.venues[0].staff,
        roleId: m.role,
        where: [m.id],
      })
    },
  },
  {
    action: 'giveRoleAction',
    how: "my person, victim's role",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.giveRoleAction({
        venueId: m.id,
        staffMemberId: m.staff,
        roleId: v.venues[0].role,
        where: [m.id],
      })
    },
  },
  {
    action: 'giveRoleAction',
    how: "my person, at the victim's venue",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.giveRoleAction({
        venueId: m.id,
        staffMemberId: m.staff,
        roleId: m.role,
        where: [v.venues[0].id],
      })
    },
  },
  {
    action: 'endRoleAction',
    how: "victim's person, my role",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.endRoleAction({
        venueId: m.id,
        staffMemberId: v.venues[0].staff,
        roleId: m.role,
        where: [m.id],
      })
    },
  },
  {
    action: 'endRoleAction',
    how: "my person, victim's role",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.endRoleAction({
        venueId: m.id,
        staffMemberId: m.staff,
        roleId: v.venues[0].role,
        where: [m.id],
      })
    },
  },
  {
    action: 'endRoleAction',
    how: "my person, at the victim's venue",
    call: (v, a) => {
      const m = a.venues[0]
      return staff.endRoleAction({
        venueId: m.id,
        staffMemberId: m.staff,
        roleId: m.role,
        where: [v.venues[0].id],
      })
    },
  },
  {
    action: 'readPersonAction',
    call: (v, a) =>
      staff.readPersonAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'newPinsAction',
    call: (v, a) =>
      staff.newPinsAction({ venueId: a.venues[0].id, staffMemberIds: [v.venues[0].staff] }),
  },
  {
    action: 'removeFromVenueAction',
    call: (v, a) =>
      staff.removeFromVenueAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'removeForGoodAction',
    call: (v, a) =>
      staff.removeForGoodAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].staff }),
  },
  {
    action: 'unlinkAccountAction',
    call: (v, a) =>
      staff.unlinkAccountAction({
        venueId: a.venues[0].id,
        staffMemberId: v.venues[0].phonePerson,
      }),
  },
  {
    action: 'addPhoneAction',
    call: (v, a) =>
      staff.addPhoneAction({ venueId: a.venues[0].id, staffMemberId: v.venues[0].phonePerson }),
  },
  {
    action: 'cancelPhoneCodeAction',
    call: (v, a) =>
      staff.cancelPhoneCodeAction({ venueId: a.venues[0].id, codeId: v.venues[0].phoneCode }),
  },
  {
    action: 'readPhoneCodeAction',
    call: (v, a) =>
      staff.readPhoneCodeAction({ venueId: a.venues[0].id, codeId: v.venues[0].phoneCode }),
  },
  {
    action: 'endPhoneAction',
    call: (v, a) => staff.endPhoneAction({ venueId: a.venues[0].id, phoneId: v.venues[0].phone }),
  },
  {
    action: 'duplicateRoleAction',
    how: "from the victim's role",
    call: (v, a) =>
      staff.duplicateRoleAction({
        venueId: a.venues[0].id,
        fromRoleId: v.venues[0].role,
        name: 'attack',
      }),
  },
  {
    action: 'saveRoleAction',
    call: (v, a) =>
      staff.saveRoleAction({
        venueId: a.venues[0].id,
        roleId: v.venues[0].role,
        version: 1,
        name: 'attack',
        add: [],
        remove: [],
      }),
  },
  {
    action: 'resetRoleAction',
    call: (v, a) => staff.resetRoleAction({ venueId: a.venues[0].id, roleId: v.venues[0].role }),
  },
  {
    action: 'archiveRoleAction',
    call: (v, a) => staff.archiveRoleAction({ venueId: a.venues[0].id, roleId: v.venues[0].role }),
  },
  {
    action: 'revokeSharedDeviceAction',
    call: (v, a) =>
      staff.revokeSharedDeviceAction({ venueId: a.venues[0].id, deviceId: v.venues[0].device }),
  },
  {
    action: 'setDeviceRoleAction',
    call: (v, a) =>
      staff.setDeviceRoleAction({
        venueId: a.venues[0].id,
        deviceId: v.venues[0].device,
        roleId: 'staff',
      }),
  },
  {
    action: 'cancelDeviceCodeAction',
    call: (v, a) =>
      staff.cancelDeviceCodeAction({ venueId: a.venues[0].id, deviceId: v.venues[0].device }),
  },
  {
    action: 'revealCodesAction',
    call: (v, a) =>
      tables.revealCodesAction({ venueId: a.venues[0].id, tableIds: [v.venues[0].table] }),
  },
  {
    action: 'issueCodeAction',
    call: (v, a) => tables.issueCodeAction({ venueId: a.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'turnOffCodeAction',
    call: (v, a) =>
      tables.turnOffCodeAction({ venueId: a.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'renameTableAction',
    call: (v, a) =>
      tables.renameTableAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        label: 'attack',
      }),
  },
  {
    action: 'renameAreaAction',
    call: (v, a) =>
      tables.renameAreaAction({
        venueId: a.venues[0].id,
        areaId: v.venues[0].area,
        name: 'attack',
      }),
  },
  {
    action: 'setAreaHiddenAction',
    call: (v, a) =>
      tables.setAreaHiddenAction({
        venueId: a.venues[0].id,
        areaId: v.venues[0].area,
        hidden: true,
      }),
  },
  {
    action: 'moveAreaAction',
    call: (v, a) =>
      tables.moveAreaAction({ venueId: a.venues[0].id, areaId: v.venues[0].area, position: 0 }),
  },
  {
    action: 'deleteAreaAction',
    call: (v, a) => tables.deleteAreaAction({ venueId: a.venues[0].id, areaId: v.venues[0].area }),
  },
  {
    action: 'createTableAction',
    how: "in the victim's area",
    call: (v, a) =>
      tables.createTableAction({ venueId: a.venues[0].id, areaId: v.venues[0].area, number: '79' }),
  },
  {
    action: 'setTableNumberAction',
    call: (v, a) =>
      tables.setTableNumberAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        number: '80',
      }),
  },
  {
    action: 'setTableHiddenAction',
    call: (v, a) =>
      tables.setTableHiddenAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        hidden: true,
      }),
  },
  {
    action: 'moveTableAction',
    how: "the victim's table to my area",
    call: (v, a) => {
      const m = a.venues[0]
      return tables.moveTableAction({
        venueId: m.id,
        tableId: v.venues[0].table,
        areaId: m.area,
        position: 0,
      })
    },
  },
  {
    action: 'moveTableAction',
    how: "my table to the victim's area",
    call: (v, a) => {
      const m = a.venues[0]
      return tables.moveTableAction({
        venueId: m.id,
        tableId: m.table,
        areaId: v.venues[0].area,
        position: 0,
      })
    },
  },
  {
    action: 'deleteTableAction',
    call: (v, a) =>
      tables.deleteTableAction({ venueId: a.venues[0].id, tableId: v.venues[0].table2 }),
  },
  {
    action: 'setMenuRouteAction',
    how: "my table, the victim's menu",
    call: (v, a) => {
      const m = a.venues[0]
      return tables.setMenuRouteAction({
        venueId: m.id,
        target: { tableId: m.table },
        menuId: v.venues[0].menu,
      })
    },
  },
  {
    action: 'setMenuRouteAction',
    how: "the victim's table, my menu",
    call: (v, a) => {
      const m = a.venues[0]
      return tables.setMenuRouteAction({
        venueId: m.id,
        target: { tableId: v.venues[0].table },
        menuId: m.menu,
      })
    },
  },
  {
    action: 'setMenuRouteAction',
    how: "the victim's area, my menu",
    call: (v, a) => {
      const m = a.venues[0]
      return tables.setMenuRouteAction({
        venueId: m.id,
        target: { areaId: v.venues[0].area },
        menuId: m.menu,
      })
    },
  },
  {
    action: 'saveTablePayFirstAction',
    how: "the victim's table",
    call: (v, a) =>
      paying.saveTablePayFirstAction({
        venueId: a.venues[0].id,
        change: { table: v.venues[0].table, value: true },
      }),
  },
  {
    action: 'saveTablePayFirstAction',
    how: "the victim's area",
    call: (v, a) =>
      paying.saveTablePayFirstAction({
        venueId: a.venues[0].id,
        change: { group: v.venues[0].area, value: true },
      }),
  },
  {
    action: 'openTableAction',
    call: (v, a) =>
      tonight.openTableAction({ venueId: a.venues[0].id, tableId: v.venues[0].table2 }),
  },
  {
    action: 'closeTableAction',
    call: (v, a) =>
      tonight.closeTableAction({ venueId: a.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'tableBookedLaterAction',
    call: (v, a) =>
      tonight.tableBookedLaterAction({ venueId: a.venues[0].id, tableId: v.venues[0].table2 }),
  },
  {
    action: 'newGuestsAction',
    how: "my table, the victim's sitting",
    call: (v, a) => {
      const m = a.venues[0]
      return tonight.newGuestsAction({
        venueId: m.id,
        tableId: m.table,
        sittingId: v.venues[0].sitting,
      })
    },
  },
  {
    action: 'markPaymentTableAction',
    call: (v, a) =>
      tonight.markPaymentTableAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        isPaymentTable: true,
      }),
  },
  {
    action: 'setTableTagAction',
    call: (v, a) =>
      tableTags.setTableTagAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        tag: 'guest',
      }),
  },
  {
    action: 'linkTableAction',
    call: (v, a) =>
      tableTags.linkTableAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        toTableId: v.venues[0].table2,
      }),
  },
  {
    action: 'removeGoneTablesAction',
    call: (v, a) =>
      tableTags.removeGoneTablesAction({
        venueId: a.venues[0].id,
        tableIds: [v.venues[0].table, v.venues[0].table2],
      }),
  },
  {
    action: 'handleWaiterCallAction',
    call: (v, a) =>
      tonight.handleWaiterCallAction({
        venueId: a.venues[0].id,
        waiterCallId: v.venues[0].waiterCall,
      }),
  },
  {
    action: 'undoWaiterCallAction',
    call: (v, a) =>
      tonight.undoWaiterCallAction({
        venueId: a.venues[0].id,
        waiterCallId: v.venues[0].waiterCall,
        undo: { entry: 1 },
      }),
  },
  {
    action: 'receiptBroughtAction',
    call: (v, a) =>
      tonight.receiptBroughtAction({ venueId: a.venues[0].id, paymentId: v.venues[0].payment }),
  },
  {
    action: 'prepaymentReceiptNumberAction',
    call: (v, a) =>
      tonight.prepaymentReceiptNumberAction({
        venueId: a.venues[0].id,
        paymentId: v.venues[0].prepayment,
        receiptNumber: '0000042',
      }),
  },
  {
    action: 'cancelShareAction',
    call: (v, a) =>
      tonight.cancelShareAction({
        venueId: a.venues[0].id,
        tableId: v.venues[0].table,
        paymentId: v.venues[0].payment,
      }),
  },
  {
    action: 'pauseOrderingAction',
    how: "the victim's bar",
    call: (v, a) =>
      tonight.pauseOrderingAction({ venueId: a.venues[0].id, barId: v.venues[0].bar }),
  },
  {
    action: 'liftOrderingAction',
    call: (v, a) =>
      tonight.liftOrderingAction({ venueId: a.venues[0].id, pauseId: v.venues[0].pause }),
  },
  {
    action: 'liftRestroPauseAction',
    call: (v, a) =>
      tonight.liftRestroPauseAction({ venueId: a.venues[0].id, pauseId: v.venues[0].pause }),
  },
  {
    action: 'undoPauseAction',
    call: (v, a) =>
      tonight.undoPauseAction({
        venueId: a.venues[0].id,
        pauseId: v.venues[0].pause,
        undo: { entry: 1 },
      }),
  },
  {
    action: 'resumeTableAction',
    call: (v, a) =>
      tonight.resumeTableAction({ venueId: a.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'answerSentOrderAction',
    call: (v, a) =>
      tonight.answerSentOrderAction({
        venueId: a.venues[0].id,
        sentOrderId: v.venues[0].sentOrder,
        answer: 'found',
      }),
  },
  {
    action: 'tableBillAction',
    call: (v, a) =>
      tonight.tableBillAction({ venueId: a.venues[0].id, tableId: v.venues[0].table }),
  },
  {
    action: 'stornoDoneAction',
    call: (v, a) =>
      tonight.stornoDoneAction({ venueId: a.venues[0].id, refundId: v.venues[0].refund }),
  },
  {
    action: 'answerRefundAction',
    call: (v, a) =>
      tonight.answerRefundAction({
        venueId: a.venues[0].id,
        refundId: v.venues[0].refund,
        answer: 'refunded',
      }),
  },
  {
    action: 'answerRefundUndoAction',
    call: (v, a) =>
      tonight.answerRefundUndoAction({
        venueId: a.venues[0].id,
        refundId: v.venues[0].refund,
        undo: { entry: 1 },
      }),
  },
  {
    action: 'noReceiptAction',
    call: (v, a) =>
      tonight.noReceiptAction({ venueId: a.venues[0].id, refundId: v.venues[0].refund }),
  },
  {
    action: 'noReceiptUndoAction',
    call: (v, a) =>
      tonight.noReceiptUndoAction({
        venueId: a.venues[0].id,
        refundId: v.venues[0].refund,
        undo: { entry: 1 },
      }),
  },
  {
    action: 'refundFailedSeenAction',
    call: (v, a) =>
      tonight.refundFailedSeenAction({ venueId: a.venues[0].id, refundId: v.venues[0].refund }),
  },
  {
    action: 'doneAlertAction',
    call: (v, a) =>
      tonight.doneAlertAction({ venueId: a.venues[0].id, alertId: v.venues[0].alert }),
  },
  {
    action: 'answerPaymentAction',
    call: (v, a) =>
      tonight.answerPaymentAction({
        venueId: a.venues[0].id,
        paymentId: v.venues[0].payment,
        answering: 'close',
        answer: 'receipt_printed',
      }),
  },
  {
    action: 'notServedAction',
    call: (v, a) =>
      tonight.notServedAction({
        venueId: a.venues[0].id,
        paymentId: v.venues[0].paidPayment,
        position: 1,
      }),
  },
  {
    action: 'sentOrderDetailAction',
    call: (v, a) =>
      night.sentOrderDetailAction({ venueId: a.venues[0].id, sentOrderId: v.venues[0].sentOrder }),
  },
  {
    action: 'paymentDetailAction',
    call: (v, a) =>
      paymentsRead.paymentDetailAction({ venueId: a.venues[0].id, paymentId: v.venues[0].payment }),
  },

  // The floor plan (#327): my own venue, the victim's plan, spot and block — the way past a venue
  // check, and the one that would draw somebody else's floor on my screen.
  {
    action: 'floorPlanAction',
    call: (v, a) =>
      nightBook.floorPlanAction({ venueId: a.venues[0].id, planId: v.venues[0].plan }),
  },
  {
    action: 'spotHistoryAction',
    call: (v, a) =>
      nightBook.spotHistoryAction({ venueId: a.venues[0].id, spotId: v.venues[0].spot }),
  },
  {
    action: 'blockSpotAction',
    call: (v, a) =>
      nightBook.blockSpotAction({
        venueId: a.venues[0].id,
        spotId: v.venues[0].spot,
        reason: 'repair',
      }),
  },
  {
    action: 'unblockSpotAction',
    call: (v, a) =>
      nightBook.unblockSpotAction({ venueId: a.venues[0].id, reservationId: v.venues[0].block }),
  },

  // Taking and changing a booking (#328): my own venue, the victim's reservation and spot.
  {
    action: 'bookingChecksAction',
    call: (v, a) =>
      nightBook.bookingChecksAction({
        venueId: a.venues[0].id,
        day: '2030-01-05',
        time: '22:00',
        spotIds: [v.venues[0].spot],
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'saveBookingAction',
    call: (v, a) =>
      nightBook.saveBookingAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        day: '2030-01-05',
        time: '22:00',
        name: 'Attacker',
        phone: '+359888000111',
        partySize: 2,
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'cancelBookingAction',
    call: (v, a) =>
      nightBook.cancelBookingAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'confirmRequestAction',
    call: (v, a) =>
      nightBook.confirmRequestAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'declineRequestAction',
    call: (v, a) =>
      nightBook.declineRequestAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'deleteBookingAction',
    call: (v, a) =>
      nightBook.deleteBookingAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'restoreBookingAction',
    call: (v, a) =>
      nightBook.restoreBookingAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'copyBookingAction',
    call: (v, a) =>
      nightBook.copyBookingAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        day: '2030-01-05',
        time: '22:00',
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'noShowAction',
    call: (v, a) =>
      nightBook.noShowAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'putBackAction',
    call: (v, a) =>
      nightBook.putBackAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'undoPutBackAction',
    call: (v, a) =>
      nightBook.undoPutBackAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },

  // The door (#329): my own venue, the victim's reservation and spot.
  {
    action: 'arrivalChecksAction',
    call: (v, a) =>
      nightBook.arrivalChecksAction({
        venueId: a.venues[0].id,
        day: '2030-01-05',
        spotIds: [v.venues[0].spot],
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'arriveAction',
    call: (v, a) =>
      nightBook.arriveAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        day: '2030-01-05',
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'seatWalkInAction',
    how: "my venue, the victim's spot",
    call: (v, a) =>
      nightBook.seatWalkInAction({
        venueId: a.venues[0].id,
        day: '2030-01-05',
        spotIds: [v.venues[0].spot],
        partySize: 2,
      }),
  },
  {
    action: 'setGuestsAction',
    call: (v, a) =>
      nightBook.setGuestsAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        partySize: 4,
      }),
  },
  {
    action: 'setPayRuleAction',
    call: (v, a) =>
      nightBook.setPayRuleAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        rule: 'pay_first',
      }),
  },
  {
    action: 'setPrepaymentAmountAction',
    call: (v, a) =>
      nightBook.setPrepaymentAmountAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        amountMinor: 100,
      }),
  },
  {
    action: 'recordReservationMoneyAction',
    call: (v, a) =>
      nightBook.recordReservationMoneyAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        amountMinor: 3000,
        method: 'cash',
        returned: 'kept',
      }),
  },
  {
    action: 'sendPaymentLinkAction',
    // The gate open and the link key set, so the refusal is the victim's booking not being found,
    // never the venue's prepayment being off.
    opensPrepayment: true,
    refusal: 'reservation_missing',
    call: (v, a) =>
      nightBook.sendPaymentLinkAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        email: 'attacker@example.test',
      }),
  },
  {
    action: 'paidInCashAction',
    refusal: 'reservation_missing',
    call: (v, a) =>
      nightBook.paidInCashAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        amountMinor: 100,
      }),
  },
  {
    action: 'closeUnresolvedPrepaymentAction',
    // The attacker is his own venue's owner on a fresh sign-in, so the refusal is the victim's
    // booking not being found in the attacker's venue, never a missing permission.
    refusal: 'reservation_missing',
    call: (v, a) =>
      nightBook.closeUnresolvedPrepaymentAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'deductedAtPosAction',
    call: (v, a) =>
      nightBook.deductedAtPosAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'undoArrivalAction',
    call: (v, a) =>
      nightBook.undoArrivalAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'freeSpotsAction',
    call: (v, a) =>
      nightBook.freeSpotsAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
      }),
  },
  {
    action: 'holdSpotsAction',
    call: (v, a) =>
      nightBook.holdSpotsAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'changeTablesAction',
    how: "my own venue, the victim's reservation and spot",
    call: (v, a) =>
      nightBook.changeTablesAction({
        venueId: a.venues[0].id,
        reservationId: v.venues[0].reservation,
        from: [],
        spotIds: [v.venues[0].spot],
      }),
  },
  {
    action: 'changeTablesAction',
    how: "my own reservation, swapped with the victim's",
    call: (v, a) =>
      nightBook.changeTablesAction({
        venueId: a.venues[0].id,
        reservationId: a.venues[0].reservation,
        from: [],
        spotIds: [],
        swap: { reservationId: v.venues[0].reservation, from: [], spotIds: [a.venues[0].spot] },
      }),
  },
  // Guests (#333): my own venue, the victim's guest.
  {
    action: 'guestCardAction',
    call: (v, a) =>
      nightBook.guestCardAction({ venueId: a.venues[0].id, guestId: v.venues[0].guest }),
  },
  {
    action: 'saveGuestAction',
    call: (v, a) =>
      nightBook.saveGuestAction({
        venueId: a.venues[0].id,
        guestId: v.venues[0].guest,
        name: 'Attacker',
        archived: true,
      }),
  },
  {
    action: 'privateNoteAction',
    call: (v, a) =>
      nightBook.privateNoteAction({
        venueId: a.venues[0].id,
        guestId: v.venues[0].guest,
        note: 'Attacker',
      }),
  },
  {
    action: 'eraseGuestAction',
    call: (v, a) =>
      nightBook.eraseGuestAction({ venueId: a.venues[0].id, guestId: v.venues[0].guest }),
  },
]
