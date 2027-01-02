// The permissions to see: the ones that only open a screen or a list and change nothing. A group's
// "View only" on the roles page is these of the group and none of its others. A new permission is
// put here or left out as it is added (`view.test.ts` holds every `see` key here). Pure: no I/O.

import type { PermissionKey } from './list'

export const VIEW_PERMISSIONS: readonly PermissionKey[] = [
  'menu.see',
  'design.see',
  'publish.see',
  'tables.see',
  'codes.see',
  'tonight.see',
  'tonight.bill_see',
  'tonight.orders_see',
  'calls.see',
  'payments.todo_see',
  'payments.see',
  'records.log',
  'records.night',
  'records.past',
  'records.tips',
  'records.money',
  'bookings.see',
  'guests.see',
  'guests.notes_see',
  'booking_settings.see',
  'songs.see',
  'people.see',
  'roles.see',
  'devices.see',
  'venue.see',
  'account.see',
  'venue_pos.see',
  'org_people.see',
]
