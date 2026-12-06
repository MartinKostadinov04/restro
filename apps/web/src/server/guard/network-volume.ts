// A block-only limiter for the high-volume guest actions of one network (#962, D193's "Not decided
// here"). One rung: the network is refused for a while. Nothing here challenges a guest.
//
// **Why it is not `BadCodeLimiter`** (D122 §9, `bad-codes.ts`). That limiter keeps one timestamp per
// counted action (`wrong: number[]`, "at most `blockAfter`") and rebuilds the array on nearly every
// request. At 50 wrong codes that is nothing; at a budget of tens of thousands it is an array of
// tens of thousands of numbers per network, copied per request. So the budgets a room needs cannot
// be carried by that structure, and raising its constants is not open to us in any case: D122's
// numbers, its Turnstile rung and its tests stay exactly as they are (D67, guardrails only
// tighten). This file therefore keeps its own block and LRU bookkeeping rather than sharing a base
// with it — duplication bought on purpose, because the strongest guarantee that the bad-code
// behaviour has not shifted is that none of it was touched.
//
// **It counts instead of remembering.** Each network holds four numbers: which window it is in, how
// many actions fell in that window, how many fell in the one before, and until when it is blocked.
// What counts against the budget is this window's count plus the previous window's, weighted by how
// much of the current window is still to run — the two-bucket sliding window Cloudflare's own rate
// limiting describes. Both the count and the ageing-out are O(1) in time, and the state is the same
// size at a budget of 40,000 as at one of 50.
//   - Traffic spread evenly is counted exactly: R actions a window read as R.
//   - Traffic bunched across a window's edge reads high, at worst twice the rate (all of the
//     previous window's actions in its last seconds, all of this one's in its first). The budgets
//     carry double the design ceiling, which is what pays for that.
//
// **No Turnstile rung.** A guest's only answer to a song action over the budget is a refusal, as it
// is today. A challenge in front of a guest would be a new guest-facing state, which is the design
// area's (D105), not this file's to open.
//
// The network is `clientNetwork` from `bad-codes.ts`, unchanged — the one reading of the client's
// address. The address itself is never logged. State lives in this process, bounded to the networks
// seen last, as `bad-codes.ts`'s is: a caller with more networks than the bound only resets the
// oldest counts.

/** What a block-only limiter counts by. */
export interface VolumeLimits {
  /** The sliding window actions are counted over. */
  readonly windowMs: number
  /** At this many counted actions in the window, the network is blocked. */
  readonly blockAfter: number
  /** How long a block lasts. */
  readonly blockMs: number
  /** How many networks are remembered (the least recently seen are forgotten first). */
  readonly maxNetworks: number
}

/** The window, the block and the memory bound a guest budget is set in; only `blockAfter` differs. */
export const VOLUME_WINDOW = {
  windowMs: 10 * 60_000,
  blockMs: 15 * 60_000,
  maxNetworks: 10_000,
} as const

/** What a network may do now. */
export type VolumeVerdict =
  | { readonly kind: 'ok' }
  | { readonly kind: 'blocked'; readonly retryAfterSeconds: number }

/** A network's whole state: four numbers, whatever the budget (see the top of this file). */
export interface NetworkVolume {
  /** Which window `count` counts: whole windows since the epoch. */
  window: number
  /** Actions counted in that window. */
  count: number
  /** Actions counted in the window before it. */
  before: number
  /** Until when the network is blocked, or 0. */
  blockedUntil: number
}

const OK: VolumeVerdict = { kind: 'ok' }

export class VolumeLimiter {
  private readonly networks = new Map<string, NetworkVolume>()

  constructor(
    private readonly limits: VolumeLimits,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Counts one action and says whether it may go on. `blockedNow` is true only for the action that
   * crossed the budget, so the caller logs once a block. An action that arrives while the network
   * is blocked is refused and not counted, so a blocked network cannot lengthen its own block.
   */
  record(network: string): { readonly verdict: VolumeVerdict; readonly blockedNow: boolean } {
    const at = this.now()
    const state = this.touch(network)
    if (state.blockedUntil > at) return { verdict: this.blocked(state, at), blockedNow: false }
    this.roll(state, at)
    state.count += 1
    if (this.counted(state, at) < this.limits.blockAfter) return { verdict: OK, blockedNow: false }
    state.blockedUntil = at + this.limits.blockMs
    state.count = 0
    state.before = 0
    return { verdict: this.blocked(state, at), blockedNow: true }
  }

  /** How many networks are remembered (tests). */
  get size(): number {
    return this.networks.size
  }

  /** What is kept for one network, to show it does not grow with the budget (tests). */
  stateOf(network: string): Readonly<NetworkVolume> | undefined {
    return this.networks.get(network)
  }

  private blocked(state: NetworkVolume, at: number): VolumeVerdict {
    return { kind: 'blocked', retryAfterSeconds: Math.ceil((state.blockedUntil - at) / 1000) }
  }

  /** Moves the state on to the window `at` falls in; the window before it keeps its count. */
  private roll(state: NetworkVolume, at: number): void {
    const window = Math.floor(at / this.limits.windowMs)
    if (window === state.window) return
    state.before = window === state.window + 1 ? state.count : 0
    state.count = 0
    state.window = window
  }

  /** What stands against the budget now: this window's count, plus what is left of the last one's. */
  private counted(state: NetworkVolume, at: number): number {
    const into = at - state.window * this.limits.windowMs
    return state.before * (1 - into / this.limits.windowMs) + state.count
  }

  /** The network's state, moved to the newest end; the oldest network goes when the map is full. */
  private touch(network: string): NetworkVolume {
    const state = this.networks.get(network) ?? { window: -1, count: 0, before: 0, blockedUntil: 0 }
    this.networks.delete(network)
    this.networks.set(network, state)
    if (this.networks.size > this.limits.maxNetworks) {
      const oldest = this.networks.keys().next().value
      if (oldest !== undefined) this.networks.delete(oldest)
    }
    return state
  }
}
