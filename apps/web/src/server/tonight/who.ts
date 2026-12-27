// Who did a step, as the screens carry it: the words are the screens' own (`useWho`, `whoText`).
import type { Who } from '@restro/core/service'

/** Who did a step: a name, Restro, or a guest's phone; `telegram` when it came from Telegram. */
export interface WhoView {
  readonly who: Who
  readonly telegram: boolean
}

export const whoView = (who: Who, via: string | null): WhoView => ({
  who,
  telegram: via === 'telegram',
})
