// What the Table manager and the print sheet are drawn from (briefs S3-07 and S5; D194), and what
// its actions answer. Plain data, no I/O, so the client components can import the types.
//
// Nothing here carries a till id (rule 3): a table is its `tb_` id, its number as the till or
// the owner gave it ("12", "VIP"), its area, and its QR token (the admin may read its own tokens).
import type { VenueKey } from '@restro/core'

import type { LookView, PayingFlagView } from '../paying-flag'

/** Where the menu a table or an area shows comes from (D95): its own entry, the area's, the venue's. */
export type MenuLevel = 'table' | 'area' | 'venue'

/** The menu a code opens, as the guest gets it, and which level chose it. */
export interface MenuShown<Level extends MenuLevel = MenuLevel> {
  /** `nd_…`: the menu's id. */
  readonly id: string
  /** The name the admin lists it by (its header name, else the venue's name). */
  readonly name: string
  readonly level: Level
}

/** Which level's setting decides whether pay first applies (D122 §5), as `MenuShown.level` does for menus. */
export type PayFirstLevel = 'table' | 'bar' | 'area' | 'venue'

/**
 * Pay first at one area or table (#217). `own` is the row's own choice (null: it follows the level
 * above); `applies` and `level` are what holds there now; `inherited` is what would hold without the
 * row's own choice, for the "Same as …" option. A bar's stored choice is honoured and reads as
 * level `bar` though no screen sets one.
 */
export interface PayFirstShown {
  readonly own: boolean | null
  readonly applies: boolean
  readonly level: PayFirstLevel
  readonly inherited: { readonly applies: boolean; readonly level: Exclude<PayFirstLevel, 'table'> }
}

/** One of the venue's menus a route can name (the ones in the bin are not offered). */
export interface MenuChoice {
  readonly id: string
  readonly name: string
  /** True for the venue's live menu: the default of every area and table. */
  readonly live: boolean
}

/** The tag of a POS venue's table (D194 §2); a hand-made venue's tables are all `guest`. */
export type TableTagView = 'not_assigned' | 'guest' | 'payment'

/** One table of the venue as the tab shows it. */
export interface TableRowView {
  /** `tb_…`: the id the actions take. */
  readonly id: string
  /** The number the till (or the owner) gives the table, or null. */
  readonly number: string | null
  /** The name the manager gave it, or null. */
  readonly label: string | null
  /** What the guest page calls it: the manager's name, else the number; null = nothing. */
  readonly shownAs: string | null
  /** False for a hidden table (D95): no code that leads anywhere, no guest page. */
  readonly isPublic: boolean
  /** True when the table has a code (stored as its hash and a sealed copy, #70). */
  readonly hasCode: boolean
  /**
   * Names the code the card draws, for the reveal: it changes whenever the code does, and is not
   * the code or its hash. Null when there is nothing to reveal: no code, the table or its area is
   * hidden, the installation has no address, or the person may not see codes.
   */
  readonly codeKey: string | null
  /**
   * The address the code carries, or null: no code, the installation has no address yet, or the
   * code was not revealed (only for `codes.see`, through the worker).
   */
  readonly address: string | null
  /** The code as SVG markup (dark on light, always), or null when there is no address or the table is hidden. */
  readonly qrSvg: string | null
  /** The menu a guest who scans the code gets, or null when the venue has nothing published. */
  readonly menu: MenuShown | null
  /** The menu the table's own entry names, or null (it takes its area's). */
  readonly routeMenuId: string | null
  /** A payment table of its bar (D122 §8): only Restro uses it, hidden and without a code. */
  readonly isPaymentTable: boolean
  /** Its tag (D194 §2). A table gone from the POS is never a row (D195). */
  readonly tag: TableTagView
  /** The New badge (D194 §3): read from the POS for the first time, no button on its row pressed yet. */
  readonly isNew: boolean
  /** The bar the POS gives the table (D124), or null when it names none. */
  readonly bar: { readonly id: string; readonly name: string } | null
  /** Pay first at the table; null where it can't take effect (#217) or at a payment table. */
  readonly payFirst: PayFirstShown | null
  /** What a card payment of the table needs a look for (#1290); absent for none. */
  readonly looks?: readonly LookView[]
}

/** The tables of one area (D95), in the area's order. */
export interface HallView {
  /** `ar_…`: the area's id. */
  readonly id: string
  readonly name: string
  /** False for a hidden area (D95): its tables have no codes and no guest page. */
  readonly isPublic: boolean
  /** The menu the area's tables show unless they choose their own, or null (nothing published). */
  readonly menu: MenuShown<'area' | 'venue'> | null
  /** The menu the area's own entry names, or null (it takes the venue's live menu). */
  readonly routeMenuId: string | null
  /** Pay first for the area's tables; null unless any of them can take it (#217). */
  readonly payFirst: PayFirstShown | null
  readonly tables: readonly TableRowView[]
}

/** What the tab draws something for: each control asks for its own (D212). */
export const TABLES_KEYS = [
  'tables.area_edit',
  'tables.area_delete',
  'tables.table_edit',
  'tables.table_delete',
  'tables.payment_table',
  'tables.pos_tables',
  'tables.pay_first',
  'codes.see',
  'codes.create',
  'codes.replace',
  'menu.menu_route',
  'account.connect',
] as const satisfies readonly VenueKey[]

/** One of them. */
export type TablesKey = (typeof TABLES_KEYS)[number]

/** What paying adds to the tab; null where the venue's connector can't take payments (D122 §3). */
export interface PaymentTablesView {
  /** The signed-in person's email, for the password again. */
  readonly email: string
  /**
   * The queues with guest tables but no payment table, bars by name and the tables with no bar
   * last (`name` null). Empty once every queue has one.
   */
  readonly missing: readonly { readonly name: string | null }[]
}

/** What pay first adds to the tab; null where it can't take effect: card payments off, or no POS opens a bill (#217). */
export interface PayFirstTabView {
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/** What the tags add to the tab at a venue a POS serves (D194, D195). */
export interface TagsView {
  /** The signed-in person's email, for the password again. */
  readonly email: string
  /**
   * The live tables the POS no longer lists (D195): counted, never listed. Remove now sends
   * exactly these, so it never reaches a table the owner was not shown.
   */
  readonly goneIds: readonly string[]
}

/** The whole tab. */
export interface TablesView {
  readonly venueId: string
  readonly venueName: string
  /** What the signed-in person holds at the venue, whatever their sign-in's age (`canOf`). */
  readonly held: readonly TablesKey[]
  /** True when a till serves the venue: its areas and tables are the till's (D95). */
  readonly fromTill: boolean
  /** The till's name for `{source}`; '' when the venue is made by hand. */
  readonly sourceLabel: string
  /**
   * The address of this installation, without a trailing slash: the codes lead to
   * `<baseUrl>/t/<token>` (D94). Null when the installation has no usable address configured.
   */
  readonly baseUrl: string | null
  /** The venue's menus a route can name, in the venue's order. */
  readonly menus: readonly MenuChoice[]
  /** Payment tables: null where no connector takes payments, and always at a venue made by hand. */
  readonly paying: PaymentTablesView | null
  /** Pay first rows: null where pay first can't take effect (#217). */
  readonly payFirst: PayFirstTabView | null
  /**
   * The tags, where a POS serves the venue (D194): null at a venue made by hand, which has none.
   * Gone tables (D195) are in no row; only their ids are here, for Remove now.
   */
  readonly tags: TagsView | null
  readonly halls: readonly HallView[]
  readonly total: number
  /** The tables guests can sit at: the Guest ones; the summary line says this count. */
  readonly guestTotal: number
  /** Tables with a code that leads somewhere (a hidden table's paused code is not counted). */
  readonly coded: number
  /**
   * The first table with a code that was revealed (by area and number), for the test link: its
   * code and what the table is called. Null when no table has one.
   */
  readonly sample: { readonly token: string; readonly shownAs: string | null } | null
  /** Card payments are stopped (#1290): the flag at the top of the tab; absent for none. */
  readonly flag?: PayingFlagView
}

/** A code the worker revealed for the tab (#70): what its card draws. */
export interface RevealedCode {
  /** `tb_…`: the table. */
  readonly id: string
  /** The row's `codeKey` when it was revealed: a card with another key waits for its own. */
  readonly codeKey: string
  readonly token: string
  readonly address: string
  readonly qrSvg: string
}

/** What the reveal answers: the codes it could open (a table left out draws none). */
export type RevealCodesResult =
  | { readonly ok: true; readonly codes: readonly RevealedCode[] }
  | { readonly ok: false; readonly error: TablesErrorCode }

/**
 * The tab with the revealed codes drawn in: each card whose `codeKey` has a code gets its address
 * and picture, and the test link takes the first such table in the order the tab shows them.
 */
export function withRevealed(
  view: TablesView,
  revealed: ReadonlyMap<string, RevealedCode>,
): TablesView {
  let sample: TablesView['sample'] = null
  const halls = view.halls.map((hall) => ({
    ...hall,
    tables: hall.tables.map((row) => {
      const code = row.codeKey === null ? undefined : revealed.get(row.codeKey)
      if (code === undefined || code.id !== row.id) return row
      sample ??= { token: code.token, shownAs: row.shownAs }
      return { ...row, address: code.address, qrSvg: code.qrSvg }
    }),
  }))
  return { ...view, halls, sample: sample ?? view.sample }
}

/** Why an action did not do what was asked. */
export type TablesErrorCode =
  /** The input is not what the action takes. */
  | 'invalid'
  /** The person's role does not include this. */
  | 'forbidden'
  /** The table, area or venue is not there (any more). */
  | 'not_found'
  /** The table has neither a number nor a name of its own. */
  | 'no_label'
  /** The table or its area is hidden: it gets no code (D95). */
  | 'hidden'
  /** The venue's areas and tables come from its till: not created, deleted or renumbered here. */
  | 'from_till'
  /** A payment table gets no code and no guest page (D122 §7): it stays hidden. */
  | 'payment_table'
  /** The menu is not one of the venue's, or it is in the bin. */
  | 'unknown_menu'
  /** A code change after 15 minutes: the password again (D122 §7); the tab asks for it. */
  | 'sign_in_again'
  | 'failed'

/** What an action answers. */
export type TablesActionResult =
  | {
      readonly ok: true
      /**
       * False when the change is saved but the job that updates the public code files could not
       * be queued: the page for a new code does not work yet.
       */
      readonly queued: boolean
      /** `create-all`: how many tables got a code, and how many could not (no name or number). */
      readonly issued?: number
      readonly skippedNoLabel?: number
    }
  | {
      readonly ok: false
      readonly error: TablesErrorCode
    }

/** What the tag, link and Remove now actions answer. */
export type TagActionResult =
  | {
      readonly ok: true
      /**
       * False when the change is saved but the job that updates the public code files could not
       * be queued: a retired code's page is still up for a while.
       */
      readonly queued: boolean
      /** Remove now: how many tables it archived, and how many it left out until they are free. */
      readonly archived?: number
      readonly left?: number
    }
  | {
      readonly ok: false
      /** A refusal code of the service write path, or `invalid`, `not_found`, `forbidden`, `failed`. */
      readonly error: string
    }
