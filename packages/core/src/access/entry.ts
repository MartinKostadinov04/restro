// What one permission carries (the permissions plan, §3): every field is required, so nobody adds a
// permission without deciding where it counts, how a person must have signed in, what it needs and
// which shipped roles have it. The permissions themselves are in `list.ts`. Pure data: no I/O.

import type { VenueModule } from '../modules'

/**
 * Where a permission counts: at one venue, for the whole organisation (only from a role held for
 * the whole organisation), or for Restro's own team at a venue (never shown to a club).
 */
export type PermissionPlace = 'venue' | 'org' | 'restro'

/** A name in the languages of the role editor. */
export interface PermissionLabel {
  readonly en: string
  readonly bg: string
}

/** How a person has to have signed in, weakest first. */
export const SIGN_IN_LEVELS = [
  /** The shared tablet, with nobody named. */
  'tap',
  /** A PIN on the shared tablet. */
  'pin',
  /** The person's own sign-in on their own phone or computer. */
  'own',
  /** Their own sign-in, confirmed in the last 15 minutes. */
  'fresh',
] as const

export type SignInLevel = (typeof SIGN_IN_LEVELS)[number]

/** True when a sign-in at `given` is at least as strong as `asked`. */
export function signInReaches(given: SignInLevel, asked: SignInLevel): boolean {
  return SIGN_IN_LEVELS.indexOf(given) >= SIGN_IN_LEVELS.indexOf(asked)
}

/** The areas of the role editor, in its order. An area has one place for all it holds. */
export const PERMISSION_AREAS = {
  menu: { place: 'venue', label: { en: 'Menu', bg: 'Меню' } },
  tables: { place: 'venue', label: { en: 'Tables and codes', bg: 'Маси и кодове' } },
  tonight: { place: 'venue', label: { en: 'Tonight', bg: 'Тази вечер' } },
  money: { place: 'venue', label: { en: 'Money and records', bg: 'Пари и отчети' } },
  reservations: { place: 'venue', label: { en: 'Reservations', bg: 'Резервации' } },
  songs: { place: 'venue', label: { en: 'Song requests', bg: 'Песни' } },
  team: { place: 'venue', label: { en: 'Team', bg: 'Екип' } },
  venue: { place: 'venue', label: { en: 'Venue settings', bg: 'Настройки на заведението' } },
  organisation: { place: 'org', label: { en: 'Organisation', bg: 'Организация' } },
  owner: { place: 'org', label: { en: 'Owner only', bg: 'Само за собственика' } },
  restro: { place: 'restro', label: { en: 'Restro', bg: 'Restro' } },
} as const satisfies Record<string, { place: PermissionPlace; label: PermissionLabel }>

export type PermissionArea = keyof typeof PERMISSION_AREAS

/** The groups inside the areas, in the editor's order. */
export const PERMISSION_GROUPS = {
  items: { area: 'menu', label: { en: 'Items', bg: 'Артикули' } },
  sections: { area: 'menu', label: { en: 'Sections', bg: 'Раздели' } },
  menus: { area: 'menu', label: { en: 'Menus and tags', bg: 'Менюта и тагове' } },
  design: { area: 'menu', label: { en: 'Design', bg: 'Дизайн' } },
  publishing: { area: 'menu', label: { en: 'Publishing', bg: 'Публикуване' } },
  tables: { area: 'tables', label: { en: 'Tables and areas', bg: 'Маси и зони' } },
  codes: { area: 'tables', label: { en: 'QR codes', bg: 'QR кодове' } },
  orders: { area: 'tonight', label: { en: 'Tables and orders', bg: 'Маси и поръчки' } },
  calls: { area: 'tonight', label: { en: 'Calls and alerts', bg: 'Повиквания и известия' } },
  payments: { area: 'money', label: { en: 'Payments and refunds', bg: 'Плащания и връщане' } },
  records: { area: 'money', label: { en: 'Log and night', bg: 'Дневник и нощ' } },
  bookings: { area: 'reservations', label: { en: 'Bookings', bg: 'Резервации' } },
  booking_money: {
    area: 'reservations',
    label: { en: 'Money on bookings', bg: 'Пари по резервации' },
  },
  guests: { area: 'reservations', label: { en: 'Guests', bg: 'Гости' } },
  booking_settings: {
    area: 'reservations',
    label: { en: 'Reservation settings', bg: 'Настройки за резервации' },
  },
  songs: { area: 'songs', label: { en: 'Song requests', bg: 'Заявки за песни' } },
  people: { area: 'team', label: { en: 'People', bg: 'Хора' } },
  roles: { area: 'team', label: { en: 'Roles', bg: 'Роли' } },
  devices: { area: 'team', label: { en: 'Tablets', bg: 'Таблети' } },
  venue: { area: 'venue', label: { en: 'Venue', bg: 'Заведение' } },
  account: { area: 'venue', label: { en: 'Payment account', bg: 'Разплащателен акаунт' } },
  venue_pos: { area: 'venue', label: { en: 'The venue’s POS', bg: 'Каса на заведението' } },
  org_people: {
    area: 'organisation',
    label: { en: 'People across all venues', bg: 'Хора в цялата организация' },
  },
  styles: { area: 'organisation', label: { en: 'Styles', bg: 'Стилове' } },
  pos: { area: 'organisation', label: { en: 'POS connections', bg: 'Връзки с каса' } },
  venues: { area: 'organisation', label: { en: 'Venues', bg: 'Заведения' } },
  owner: { area: 'owner', label: { en: 'Owner only', bg: 'Само за собственика' } },
  restro: { area: 'restro', label: { en: 'Restro only', bg: 'Само Restro' } },
} as const satisfies Record<string, { area: PermissionArea; label: PermissionLabel }>

export type PermissionGroup = keyof typeof PERMISSION_GROUPS

/** The roles Restro ships for people, and the one it ships for a shared tablet. A role a club makes has no kind. */
export const SHIPPED_ROLES = [
  'owner',
  'admin',
  'venue_owner',
  'manager',
  'staff',
  'shared_tablet',
] as const

export type ShippedRole = (typeof SHIPPED_ROLES)[number]

/** The shipped roles a person can have. What the shared tablet's holds is `TABLET_PERMISSIONS`. */
export type ShippedPersonRole = Exclude<ShippedRole, 'shared_tablet'>

/**
 * A permission of the list before this one, still what `service/permissions.ts` checks.
 * `service/access/today.test.ts` holds the two spellings together. Goes with `today`.
 */
export type OldPermission =
  | 'tables.open_close'
  | 'tables.resume'
  | 'ordering.pause'
  | 'ordering.lift'
  | 'alerts.answer'
  | 'sold_out'
  | 'log.view'
  | 'night.view'
  | 'night.view_full'
  | 'money.follow_up'
  | 'reservations.tonight'
  | 'reservations.manage'
  | 'reservations.pay_rule'
  | 'reservations.block'
  | 'reservations.edit_past'
  | 'reservations.end_night'
  | 'settings.guards'
  | 'settings.codes'
  | 'settings.payment_tables'
  | 'settings.alerts'
  | 'settings.connect_payments'
  | 'settings.roles'
  | 'settings.reservations'
  | 'settings.guests'
  | 'songs.queue'
  | 'settings.songs'

/**
 * Who has it today, before anything asks this list: what each person is converted by. It ends when
 * nothing reads the old permissions any more.
 */
export type TodayRule =
  /** The organisation's owner or admin. */
  | 'owner_or_admin'
  | 'owner_only'
  /** The organisation's owner or admin, or a venue's Owner: by the role's kind, never by its ticks. */
  | 'any_owner'
  /** Whoever holds something the shipped Staff role doesn't. */
  | 'beyond_staff'
  /** Whoever holds something, except a role that has the song queue and nothing past a DJ's rights. */
  | 'not_only_dj'
  /** Nobody can do it in the app yet. */
  | 'nobody'
  /** Restro's team. */
  | 'restro'
  | { readonly anyOf: readonly OldPermission[] }
  | { readonly allOf: readonly OldPermission[] }

/** A group with the area it is in and that area's place: a wrong pairing does not compile. */
type Shelf = {
  readonly [G in PermissionGroup]: {
    readonly group: G
    readonly area: (typeof PERMISSION_GROUPS)[G]['area']
    readonly place: (typeof PERMISSION_AREAS)[(typeof PERMISSION_GROUPS)[G]['area']]['place']
  }
}[PermissionGroup]

/** One permission. */
export type PermissionEntry = Shelf & {
  /** The module that has to be on, or null when some action of it answers with every module off. */
  readonly module: VenueModule | null
  readonly signIn: SignInLevel
  /**
   * What the role editor ticks along with it, because the screen it is on needs it. The check does
   * not ask for these. `list.test.ts` holds each to a key of the same place.
   */
  readonly needs: readonly string[]
  /** The shipped roles for people that have it. */
  readonly roles: readonly ShippedPersonRole[]
  /** The version of the list it came with (`PERMISSION_LIST_VERSION`). */
  readonly since: number
  readonly label: PermissionLabel
  readonly today: TodayRule
}

/** What stays of a permission that ended: its name, so old Log entries can be read. */
export interface RetiredPermission {
  readonly label: PermissionLabel
  readonly since: number
  /** The version of the list it ended with. */
  readonly until: number
}

/** The shape of the list: any keys but the retired ones, which can never be used again. */
export type PermissionListWithout<Retired> = Readonly<Record<string, PermissionEntry>> & {
  readonly [K in keyof Retired]?: never
}
