// What a screen test says its person holds: the groups a venue usually gives together, turned
// into the one-permission flags the screens read (D212).
import type { RvCan } from '@/server/reservations/view'

export interface HeldGroups {
  /** The night's work: take, change, seat, waiting, guests. */
  readonly tonight?: boolean
  /** Delete another's booking, put back, send a link, take cash. */
  readonly manage?: boolean
  readonly payRule?: boolean
  readonly block?: boolean
  readonly pastNight?: boolean
  readonly endNight?: boolean
  readonly erase?: boolean
  readonly plan?: boolean
}

export function canOf(held: HeldGroups): RvCan {
  const {
    tonight = false,
    manage = false,
    payRule = false,
    block = false,
    pastNight = false,
    endNight = false,
    erase = false,
    plan = false,
  } = held
  return {
    take: tonight,
    edit: tonight || manage,
    cancel: tonight || manage,
    online: tonight,
    arrive: tonight,
    noShow: tonight,
    tables: tonight,
    waiting: tonight,
    bookingsSee: tonight,
    guestsSee: tonight,
    guestsEdit: tonight,
    notesEdit: true,
    deleteAny: manage,
    putBack: manage,
    link: manage,
    cash: manage,
    payRule,
    record: payRule,
    block,
    pastNight,
    endNight,
    erase,
    plan,
  }
}
