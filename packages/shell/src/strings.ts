// The few words the shell itself puts on a menu: allergen and dietary names, "from …", "Ask your
// waiter", sold out, "from 18:00", yes/no and measurement units. Menu text never comes from here
// (it comes from the snapshot's localized texts). The shell is pure and has no next-intl, so the
// tables for the two pilot languages (BG, EN) live here; every other locale reads the English one.

// `SongReportReason` comes from core and not from `song-report.ts`, which reads this file's words:
// one direction only, so the words never depend on the module that picks from them.
import type {
  Allergen,
  DietaryLabel,
  Locale,
  MeasurementUnit,
  SongReportReason,
} from '@restro/core'

import type { ServiceKind } from './features'
import type { GuestSongRefusal } from './guest-song-refusals'
import type { BillLineStatus, GuestRefusalCode, PayEnd, RequestStatus } from './service-vocabulary'

/**
 * The words of a guest page that are not menu text (S3-03: the phone face and its loader). Menu
 * text never comes from here; these are the controls and the messages around it.
 */
export interface GuestStrings {
  /** The banner for a known table: "Table 12". A label that is not a plain number is shown as it is. */
  readonly table: (label: string) => string
  /** The page's heading for a screen reader when the menu has no title of its own. */
  readonly menu: string
  readonly language: string
  readonly sections: string
  readonly filters: string
  /** The line under the title of the filter sheet. */
  readonly filterIntro: string
  readonly filterAll: string
  readonly filterDiet: string
  readonly filterTags: string
  readonly noMatches: string
  readonly clearFilters: string
  readonly more: string
  readonly less: string
  readonly allergens: string
  readonly allergensTitle: string
  readonly allergensHint: string
  readonly footerTitle: string
  readonly footerText: string
  /** The two lines above for a design that shows allergens by name (the Labels page), not by number. */
  readonly allergensHintNames: string
  readonly footerTextNames: string
  readonly close: string
  /** The close control of a dish page: it goes back to the menu. */
  readonly back: string
  /** The name of the control that switches how the menu is laid out. */
  readonly layout: string
  readonly layoutList: string
  readonly layoutOne: string
  readonly layoutTwo: string
  readonly loading: string
  /** "Menu from 18:00": the whole menu is outside its schedule. */
  readonly menuSchedule: (when: string) => string
  readonly notFoundTitle: string
  readonly notFoundText: string
  readonly notPublishedTitle: string
  readonly notPublishedText: string
  readonly loadFailedTitle: string
  readonly loadFailedText: string
  readonly retry: string
}

/**
 * The words of the service screens (D71): the bag, the table bill, calling a waiter, paying and
 * the receipt. Like the guest strings, they are interface words; menu text never comes from here.
 */
export interface ServiceStrings {
  /** The small label on every service sheet in the admin's preview with demo data. */
  readonly preview: string
  /** "approx.": a total the face added up itself, until the host's quote exists. */
  readonly approx: string
  /** The word on an item's Add control (the Order page's Add control, D130). */
  readonly add: string
  readonly addNamed: (name: string) => string
  readonly increase: string
  readonly decrease: string
  readonly quantity: string
  // The dish page.
  readonly required: string
  /** Under a required choice the guest left empty and tried to add: said, not only coloured (T88). */
  readonly choiceMissing: string
  readonly optional: string
  readonly pickOne: string
  readonly pickUpTo: (max: number) => string
  readonly pickAtLeast: (min: number) => string
  readonly note: string
  readonly notePlaceholder: string
  readonly addToBag: string
  // The bag.
  readonly bag: string
  readonly viewBag: string
  readonly emptyBag: string
  readonly remove: string
  readonly edit: string
  readonly sendToKitchen: string
  readonly estimateTotal: string
  /** The host accepted the order (shown when the venue shows no bill to open instead). */
  readonly sent: string
  readonly sentHint: string
  readonly sending: string
  /** The host has the order but has not said yes or no yet. */
  readonly sendReceived: string
  /** The answer did not arrive (an error or a timeout): the order may or may not have gone. */
  readonly sendFailedTitle: string
  readonly sendFailedHint: string
  /** The host said no and gave no reason. */
  readonly sendRejectedTitle: string
  readonly sendRejectedHint: string
  readonly unavailableLine: string
  readonly unavailableHint: string
  readonly reference: (ref: string) => string
  readonly retry: string
  // The table bill.
  readonly bill: string
  readonly tab: string
  readonly tabIntro: string
  readonly emptyTab: string
  readonly sentOrder: string
  readonly fromApp: string
  readonly fromWaiter: string
  readonly lineStatus: { readonly [S in BillLineStatus]: string }
  readonly tableTotal: string
  readonly pay: string
  // Calling a waiter.
  readonly callServer: string
  /** The question over the options of Call a waiter. */
  readonly callPrompt: string
  /** The label of the waiter button before the bag has anything in it. */
  readonly bell: string
  readonly kinds: { readonly [K in ServiceKind]: string }
  /**
   * The tile of the plain `waiter` kind in Call a waiter's options: "Something else", so it does
   * not repeat the sheet's title (lane 3 S6). `kinds.waiter` still names the call once sent.
   */
  readonly kindWaiterTile: string
  readonly otherPlaceholder: string
  readonly send: string
  readonly requesting: string
  readonly requestFailed: string
  readonly requestStates: {
    readonly [S in RequestStatus]: { readonly title: string; readonly hint: string }
  }
  readonly cancelRequest: string
  readonly newRequest: string
  // Paying.
  readonly payTitle: string
  readonly tip: string
  readonly total: string
  /** The Pay sheet on a bill with nothing to pay (lane 3 S1), above the `done` button. */
  readonly nothingToPay: string
  /** Closes a sheet back to the menu: "Back to the menu". */
  readonly done: string
  readonly table: string
  // The table's shared order (#75).
  readonly tableOrder: string
  readonly emptyOrder: string
  /** In place of `emptyOrder` while a sent order's card shows under it (lane 3 S18). */
  readonly addMore: string
  /** A line drawn before the server answered. */
  readonly saving: string
  /** "Burger removed", with its Undo. */
  readonly removedNamed: (name: string) => string
  readonly undo: string
  /** The order set aside when nobody touched it for a while. */
  readonly earlierOrder: string
  readonly restore: string
  /** A pay-first item where the phone can't pay for it (`ordering.payFirst` not `on`): ordered from the waiter. */
  readonly orderFromWaiter: string
  /** A pay-first line the phone pays for at Send (#258, D113): "Not ordered until paid". */
  readonly notUntilPaid: string
  /** The Send with pay-first lines (#258): "Send and pay 24 EUR", the amount as text. */
  readonly sendAndPay: (amount: string) => string
  /** A bill line with no item of ours. */
  readonly otherItem: string
  /** A line held by a payment. */
  readonly heldLine: string
  /** Ordering is paused (staff, Restro, the connection, the table; #79): the order is kept. */
  readonly orderingPaused: string
  /** The table is not open for phones: the menu shows read-only under this line (lane 3 S17). */
  readonly orderingClosed: string
  /** The last-orders notice, shown 10 minutes before them (#82): "Last orders at 04:30". */
  readonly lastOrdersAt: (time: string) => string
  /** After last orders (#82). A night that never opened says `refusals.ordering_closed` (#1338). */
  readonly orderingClosedTonight: string
  /** The party was moved to another table by staff: the bill stayed at `table` (P22). No amount. */
  readonly billStayed: (table: string) => string
  /** Before the venue opens for phones (#82). */
  readonly orderingOpensAt: (time: string) => string
  /** The phone has not reached the server for a while (a weak signal): nothing new was sent. */
  readonly offline: string
  // The location check (#76, D119, D122 §4). The consent words are versioned by core's
  // `LOCATION_CONSENT_VERSION`: changing them means raising it, so phones are asked again.
  /** The consent screen's text, naming the venue. */
  readonly locationConsent: (venue: string) => string
  readonly locationAllow: string
  readonly locationNotNow: string
  readonly locationChecking: string
  /**
   * The failed check's heading; it offers `locationCallWaiter` (where the venue takes calls) or
   * the still card `locationOrderFromWaiter` (where it does not), and `locationCancel`.
   */
  readonly locationFailed: string
  /** The failed check's small print: why, and how to allow location next time. */
  readonly locationWhy: string
  readonly locationCallWaiter: string
  /** The still card where the venue takes no waiter calls (D122 §4): never a button. */
  readonly locationOrderFromWaiter: string
  readonly locationCancel: string
  /** Where the venue checks and the phone isn't located yet: why the order and bill are hidden. */
  readonly locationNeeded: string
  /** The guest's own tap that reopens the consent screen after "Not now". */
  readonly locationAllowAgain: string
  /**
   * "Stop location check" (D119): drawn on the bill and in the failed check where the host gives
   * `location.stop`. After it the phone is as after "Not now".
   */
  readonly locationStop: string
  /**
   * After a Send whose answer was lost (D120): the order may already be in the POS, so it says to
   * call a waiter, with the reference when the host has one (`reference`), and never "Try again".
   */
  readonly sendLost: string
  /**
   * After a call (Call a waiter, Pay cash) whose answer was lost (D120): the team may already have
   * it, so it never says "Try again" in words and never claims it was sent; it sends the guest to
   * a waiter in person.
   */
  readonly callLost: string
  /**
   * A call (Call a waiter) refused because the table is not open for phones (`table_not_open` on
   * `service.request`): it speaks of the table, not of orders (lane 3 S19).
   */
  readonly callTableNotOpen: string
  // Send and its states (#77, D116, D122 §5).
  /** The Send button: "Send 3 items". */
  readonly sendItems: (count: number) => string
  /** A Send on its way, on the sending phone only. */
  readonly sendingNow: string
  /** A sent order in flight, on the other phones. */
  readonly beingSent: string
  readonly sentAdded: string
  /** A pay-first sent order on the POS whose card was not charged ("No receipt", Martin 10-29). */
  readonly sentUnpaid: string
  /** Only where the POS approves orders at the bar. */
  readonly sentAwaitingApproval: string
  readonly sentNotSent: string
  /** Not sent because ordering paused (an order behind an Unconfirmed one, or a pause). */
  readonly sentNotSentPaused: string
  /** Not sent because only a waiter opens the table's POS bill (`needs_first_item`, D115). */
  readonly sentNotSentFirstItem: string
  /** "Not confirmed: show K7Q to your waiter", for 15 minutes on every phone. */
  readonly sentUnconfirmed: (ref: string) => string
  /** Opens the panel any phone can show a waiter: the items, the time and the reference. */
  readonly showWaiter: string
  readonly showWaiterClose: string
  /** A Send refused for one item: names it. */
  readonly itemUnavailableNamed: (name: string) => string
  // Send's guards (#78, D117, D122 §4).
  /** The duplicate check: "Same as 4 minutes ago. Send another?" (closes after 60 s). */
  readonly duplicateAsk: (minutes: number) => string
  /** Sends the same sent order again, as a new action. */
  readonly sendAnother: string
  /** Closes the duplicate check: back to the order. */
  readonly duplicateCancel: string
  /** A line the menu shows sold out: it stays on the order, greyed, and is not sent. */
  readonly lineSoldOut: string
  /** The Send button when sold-out lines stay behind: "Send the other 4". */
  readonly sendOthers: (count: number) => string
  /** Where the POS doesn't take notes and options: the fixed line instead of a note field. */
  readonly notesAtStaff: string
  /** Not sent because the POS said items ran out (#80): nothing was sent, the rest can go. */
  readonly sentNotSentOutOfStock: string
  // A changed price (D222): every changed item at once, before anything is sent.
  /** The heading: one changed item, or several. */
  readonly pricesChanged: (count: number) => string
  /** One changed item: the price of one with its options, before and now. */
  readonly priceChangedLine: (item: string, was: string, now: string) => string
  /** The same line for a screen reader. */
  readonly priceChangedRead: (item: string, was: string, now: string) => string
  /** Sends the order at the new price of one item, or the new prices of several. */
  readonly sendNewPrices: (count: number) => string
  /** Why a command was refused, by code; `refusedOther` for any other code. */
  readonly refusals: {
    readonly [C in Exclude<
      GuestRefusalCode,
      'below_minimum' | 'above_share' | 'rest_below_minimum'
    >]: string
  }
  readonly refusedOther: string
  /** The bill screen and paying from it (#114; the guide's "Guest words: the bill and paying"). */
  readonly paying: PayingStrings
  /** What a song request's money is doing, in the guest's own words (#523; D163). */
  readonly songMoney: SongMoneyStrings
}

/**
 * What the guest is told about the money of a song request (#523; D163, decision log row 1.18).
 *
 * The one promise these words keep: **a release is not a refund**. Nothing was ever taken from the
 * card, so no release may say money is coming back — the guest is told that nothing was taken.
 * The refund words of the bill (`paidRefundSending`, `paidRefunded`, `paidRefundFailed`) are for
 * money that did leave the card and is on its way back; a song that did not play never reaches
 * them, and `song-money.test.ts` holds the two sets apart in both languages. `playedRefunded` alone
 * says refunded: the song played, its payment was taken, and all of it was given back (#1388).
 *
 * SR-4 (#524) owns the song screen and where each of these lines sits on it; this ticket owns the
 * words themselves, because its releases are what the guest reads.
 */
export interface SongMoneyStrings {
  /** The hold stands: the song is in the queue and nothing has been taken from the card. */
  readonly held: string
  /**
   * The song played and the money is still in flight: the capture not yet made, or a refused one
   * still being let go. True whichever way it ends, so it promises nothing (D72: no local success).
   */
  readonly settling: string
  /** The one path that takes the money (D163): the DJ marked the song played. */
  readonly taken: string
  /** The song played, and all of what this guest's card was charged is refunded since (#1388). */
  readonly playedRefunded: string
  /** The song played and the money never moved: no reason given, there is nothing he can do. */
  readonly playedNotTaken: string
  /** The DJ marked it not played, or refused it: nothing was taken. */
  readonly notPlayed: string
  /** The guest took their own ask back while it was still waiting (D166). */
  readonly withdrawn: string
  /** The release time ran out with no play (D163, row 1.22). */
  readonly notInTime: string
  /** The night ended with the request still held (row 1.13). */
  readonly nightEnded: string
  /** The card was never completed, or the hold never stood: nothing was taken. */
  readonly notCompleted: string
  /**
   * Their own tap was refused because this song was already asked for with this card (#747): their
   * hold was let go and nothing was taken. Menu design's wording (D105): it says *this card*, never
   * *you*, because a card shared by two people reads as one, and it names the way out.
   */
  readonly sameCard: string
  /**
   * The song played and Restro lost access while the payment had no answer (#1290): nobody can say
   * whether it was taken, so the line says neither.
   */
  readonly playedUnconfirmed: string
  /** The same for a request that did not play, a song's or a greeting's. */
  readonly unconfirmed: string
}

/**
 * The words of a group payment (D160 §3, #544): sharing the bill by amount, so the table settles
 * together. "Split the amount" is the button's wording only — the thing is a group payment
 * (GLOSSARY). Martin's own words are the ticket's; the rest are the lead's, awaiting Martin.
 */
export interface ShareStrings {
  /** The button beside Pay under the ticked lines. */
  readonly splitAmount: string
  /**
   * Above Pay and "Split the amount" while "The whole bill" is picked, before any split starts: a
   * guest leaving before the others pays their own items instead (#1196). Not on the share screen,
   * where a running split holds every line and ticked lines would be refused.
   */
  readonly leavingEarly: string
  /** The title of the screen where this guest takes a part. */
  readonly partTitle: string
  /** The amount field's label. */
  readonly amountLabel: string
  /** "The rest": what is left of the shared amount, as one tap. */
  readonly rest: string
  /** The title of the share screen every phone of the table sees. */
  readonly title: string
  /**
   * "27,50 EUR of 109,00 EUR covered · 81,50 EUR left": the amounts are text. "Covered", never
   * "paid": the parts are only held until the last one comes in (D72, #1186).
   */
  readonly progress: (covered: string, total: string, left: string) => string
  /** Under it: what a held part is, so nobody reads the hold on their card as a charge (#1186). */
  readonly holdNote: string
  /** How long the share still has. */
  readonly minutesLeft: (minutes: number) => string
  /**
   * In place of the minutes once the deadline has passed while the share still gathers: it is
   * ending, and nothing is said of what was charged until the server lets the holds go (#987 item 7).
   */
  readonly timeUp: string
  /**
   * On the bill, while this guest set a share that still gathers aside with "Back to the bill": the
   * way back to it (#987 item 5).
   */
  readonly backToShare: string
  /** This guest gives their own part back, until the shared amount is covered. */
  readonly takeBack: string
  /** The control that shows the QR code and the link for the others. */
  readonly showOthers: string
  /** Under them: how the others use the code. */
  readonly invite: string
  /** Waiting with this guest's own part held and the others' still to come. */
  readonly waiting: string
  /** The shared amount is covered and the bill is being paid. */
  readonly closing: string
  /** This guest's part is being given back. */
  readonly releasing: string
  /** The table paid, on a phone that took no part of its own. */
  readonly settled: string
  /** Ended with nothing charged: staff cancelled, or the part came back. */
  readonly nothingCharged: string
  /** Ended with nothing charged because the share's time ran out (#1186). */
  readonly expired: string
  /** The bill changed under the share. */
  readonly billChanged: string
  /**
   * The share ended after some cards were taken (one guest's card did not go through, and the time
   * ran out or staff cancelled before they paid again): each card taken is being refunded in full
   * (D202, #1068).
   */
  readonly refunded: string
  /** This guest's own card was charged, and its refund did not go through (#1290). */
  readonly refundFailed: string
  /** This guest's own card was charged, and nobody knows whether it was refunded (#1290). */
  readonly refundUnknown: string
  /**
   * Above what is left, while the share takes parts again because one card did not go through
   * after the bill was set aside (D202, #1068).
   */
  readonly shortOfCard: string
  /** The button under it. */
  readonly startAgain: string
  /** An amount above what is left of the shared amount (`left` the amount as text). */
  readonly aboveShare: (left: string) => string
  /** An amount below the smallest card payment (`min` the amount as text). */
  readonly smallestCard: (min: string) => string
  /** An amount that would leave the others a rest nobody could pay. */
  readonly restBelowMinimum: (min: string) => string
}

/**
 * The words of the bill screen and of paying (#45, D127; the table in
 * `docs/guides/menu-template-functionality.md` → "Guest words: the bill and paying", Martin read
 * them 10-28). An amount is the text of a `ViewMoney`: "27,50 EUR" or "27.50 EUR".
 */
export interface PayingStrings {
  readonly billTitle: string
  readonly updated: (seconds: number) => string
  readonly stale: (seconds: number) => string
  /** Above the bill while a sent order the guests sent has not reached it yet (P15). */
  readonly sentOrderPending: string
  readonly beingPaid: string
  readonly leftToPay: string
  /**
   * A linked group's bill (#319, D160 §1): its title, the mark on this phone's own table, the mark
   * on a table whose reading failed (rule 6), the party's one total, and the line saying that total
   * is not final while a table is updating.
   */
  readonly groupTitle: string
  readonly yourTable: string
  readonly tableUpdating: string
  readonly groupLeftToPay: string
  readonly groupNotFinal: string
  /**
   * Paying a linked group's bill (#542): the tick that takes every free line of one table, the
   * line under a member table whose bill can't be read now (its lines and "The whole bill" wait),
   * and the one line where the venue's POS takes each table's payment on its own.
   */
  readonly wholeTable: string
  readonly tableNotRead: string
  readonly oneTableAtATime: string
  readonly emptyBill: string
  readonly payOpen: string
  readonly askWaiterToPay: string
  readonly pickTitle: string
  readonly wholeBill: string
  readonly tipLabel: string
  readonly tipOther: string
  readonly yourItems: string
  /** The party's prepayment taken off the ticked lines (D181), shown with its amount as minus. */
  readonly prepaidAtBooking: string
  readonly tip: string
  readonly total: string
  readonly payX: (amount: string) => string
  /** The second step's button, once the bill is prepared: "Confirm 27,50 EUR" (lane 3 S14). */
  readonly confirmX: (amount: string) => string
  readonly legalPrices: string
  readonly legalProcessor: (processor: string, venue: string) => string
  /** The link that opens the venue's legal details (#198, D127 log 1.6; guide `legal_links`). */
  readonly legalDetailsLink: string
  /** The link to the venue's privacy notice (guide `legal_links`). */
  readonly legalPrivacyLink: string
  /** The venue's ЕИК as the legal details list it. */
  readonly legalEik: (eik: string) => string
  readonly belowMinimum: (min: string) => string
  readonly notUpToDate: string
  readonly cardsPaused: string
  readonly nothingPicked: string
  /** Pay is greyed because every free line is in another phone's payment right now (#562). */
  readonly billBeingPaid: string
  /** The venue bar's total and the bill's line after a confirmed payment, until a new reading (#586). */
  readonly settling: string
  readonly settlingNote: string
  /**
   * The greyed Pay's reason when the ticked lines come to nothing or less, the POS's own discount
   * being as big as them (#293, DA-8): a card payment of zero does not exist, so the waiter does it.
   */
  readonly nothingOwed: string
  /**
   * Pay-first at Send, below the venue's smallest card payment (Martin 11-01, DA-1): the pay-first
   * part is greyed with this line while the on-the-bill lines still go.
   */
  readonly payFirstBelowMinimum: string
  /** The button under it: it calls a waiter with the bill so the guest pays cash (Martin 11-01). */
  readonly payCash: string
  /**
   * Pay-first at Send refused as rate-limited (3 open payments at the table, or a payment in the
   * last 15 s): the bill lines went, the pay-first lines stay (Martin 11-01, DA-1).
   */
  readonly payFirstBusy: string
  /** The slim line at the top of the menu while a payment is open and its sheet closed (DA-24). */
  readonly inProgress: string
  readonly sameQuestion: (minutes: number) => string
  readonly sameYes: string
  readonly sameNo: string
  readonly preparing: string
  readonly payLater: string
  readonly waiting: string
  readonly paid: string
  /**
   * This guest's own card was charged, and all of it is refunded, whether or not the bill is paid
   * yet (#1388): the whole screen, in the place of "Paid" and all that stands under it.
   */
  readonly refundedInFull: string
  readonly paidNumber: string
  readonly paidReceipt: string
  /** In place of every receipt line, while the bill was paid twice and this card is not refunded (D221). */
  readonly paidTwice: string
  /** The pay screen's optional email field (#186): "Receipt by email (optional)". */
  readonly receiptEmail: string
  /** Under the field when the address typed is not valid; Pay stays greyed (the lead's words, awaiting Martin). */
  readonly emailInvalid: string
  /** The Paid screen's line where Restro sent the POS's receipt file to the guest's email (#186). */
  readonly paidReceiptEmailed: (email: string) => string
  /** The same where the POS sends the receipt itself and Restro can only say it was asked (#186). */
  readonly paidReceiptRequested: (email: string) => string
  /** The bill's section of lines paid in the app in this sitting (D127 1.2). */
  readonly paidInApp: string
  /** A paid line the venue marked not served (148): the refund is on its way, made, or failed. */
  readonly paidRefundSending: string
  readonly paidRefunded: string
  readonly paidRefundFailed: string
  /** The Paid screen's button and the title of the Payment confirmation (D127 1.4). */
  readonly confirmTitle: string
  readonly paidByCard: string
  /** "This is not your receipt. Your waiter brings the venue's receipt." */
  readonly confirmNotReceipt: string
  /** The same line where an electronic receipt went to an email (#186). */
  readonly confirmReceiptEmailed: (email: string) => string
  /** The same where the POS sends the receipt itself (#186). */
  readonly confirmReceiptRequested: (email: string) => string
  readonly confirmSave: string
  /**
   * A Save that failed (the lead's words, awaiting Martin 10-30). No "Saved" line exists: the
   * phone's share sheet or download already shows it worked.
   */
  readonly confirmSaveFailed: string
  readonly backToBill: string
  readonly checkingTitle: string
  readonly checkingBody: string
  /** What a guest reads when card payments stop before their payment is settled (#1290). */
  readonly stopped: {
    /** The payment is open and nobody can say that nothing was charged. */
    readonly checkingTitle: string
    readonly checkingBody: string
    /** Under "Nothing was charged", where a hold was made for this guest. */
    readonly pending: string
    /** This guest's part of a shared bill was charged before the rest stopped. */
    readonly charged: (amount: string) => string
  }
  /** Ended with nothing charged, by how it ended. */
  readonly ended: { readonly [E in Exclude<PayEnd, 'below_minimum'>]: string }
  /** Released after the pricing, below the venue's smallest card payment (`min` the amount). */
  readonly endedBelowMinimum: (min: string) => string
  readonly payAgain: string
  readonly locationTitle: string
  readonly locationBody: string
  readonly allowLocation: string
  readonly callWaiter: string
  /** Pay: "Too many tries. Wait a moment and try again." (the guide's `rate_limited`). */
  readonly rateLimited: string
  /** The greyed Pay's reason when the tip is more than the amount (Martin 10-29). */
  readonly tipTooBig: string
  /** What the card form says when it could not load (Martin 10-29). */
  readonly cardFormFailed: string
  /** Sharing the bill by amount, so the table settles together (D160 §3). */
  readonly share: ShareStrings
}

/**
 * The words of the guest's song screen (#524; D162, D163, D165, D170): the entry in the menu, the
 * search, the decision, the card step, the waiting screen and the refusals. The hold's wording
 * (decision log row 1.22) stands at three points, in the flow: `hold.rule` where the guest
 * decides and on the waiting screen, and `mine.released` / `mine.releasedNotInTime` in the
 * release message. The word for the money is *held*, never *frozen* (GLOSSARY "Hold"), and no line
 * here promises a time: the one number of minutes is the venue's own release rule, inside the hold's
 * wording.
 */
/** What the page says when a price changed before the send (D222 point 6). */
export interface AmountChangedStrings {
  readonly title: string
  /** Both amounts on one line: what the page showed, and what it costs now. */
  readonly line: (was: string, now: string) => string
  /** The same line for a screen reader. */
  readonly read: (was: string, now: string) => string
  /** Goes back to the form, which keeps what the guest typed. */
  readonly back: string
}

export interface SongStrings {
  /** The menu's entry to the screen (a venue-level link, with or without a table). */
  readonly entry: string
  readonly title: string
  readonly intro: string
  readonly loadFailed: string
  readonly retry: string
  readonly closed: { readonly title: string; readonly text: string }
  readonly off: { readonly title: string; readonly text: string }
  /** A template that has no song screen: the host's notice. */
  readonly unavailable: { readonly title: string; readonly text: string }
  /** The venue cannot take a card payment now, so no request can be taken. */
  readonly cannotPay: string
  readonly search: {
    readonly label: string
    readonly placeholder: string
    readonly hint: string
    readonly searching: string
    readonly none: string
    /**
     * `none` without the advice to try another spelling, for a search that found nothing because it
     * was narrowed (#963): the spelling was not the problem, and the narrowed line says what was.
     * It exists as a string of its own because this one still has to be said: it goes in the
     * screen's one announced region, while the narrowed line beside it is not a live region, so a
     * guest who cannot see the empty list would otherwise be told nothing at all.
     */
    readonly noHits: string
    readonly wider: string
    readonly failed: string
    readonly closed: string
    /** The search is narrowed until the night is over (the ration, or this venue's share of it). */
    readonly narrowed: string
    /**
     * The search is narrowed for the time being (too many searches from this network, #963). It
     * cannot reuse `narrowed`: that one says "tonight", and this limit lifts on its own long before
     * the night is over. It promises no duration either — the block lasts a quarter of an hour and
     * a busy room can trip it again as soon as it lifts, so "for now" is all that is true, and
     * D165 wants no clock in it anyway.
     */
    readonly narrowedForNow: string
    readonly choose: (title: string, artist: string) => string
    readonly results: string
    /** Announced when results arrive: how many songs were found (a numeral). */
    readonly found: (count: number) => string
  }
  readonly decide: {
    readonly title: string
    readonly change: string
    readonly price: (price: string) => string
    /**
     * In place of `price` where the venue has set none, so every request is free (D196): the line
     * states the fact instead of an amount, and nothing on the step names money.
     */
    readonly free: string
    readonly nameLabel: string
    readonly nameHint: string
    /**
     * The optional email field of the pay step (D189 points 1 and 6a; the words are Menu design's,
     * 12-04): the address the **payment provider** sends its own confirmation of the payment to.
     *
     * The words deliberately say "an email confirming the payment" and never *receipt* (nor
     * разписка, касова бележка or бон), which keeps clear of anything receipt-shaped under
     * Н-18 чл. 7а, and they do not name the provider. Keep both properties.
     */
    readonly emailLabel: string
    readonly emailHint: string
    /** What the field says when it holds something that is not an address: emptying it is the way out. */
    readonly emailInvalid: string
    readonly send: (price: string) => string
    /** The send button where the request is free (D196): no amount on it, because there is none. */
    readonly sendFree: string
    readonly sending: string
    /**
     * The same-song line, on a paid form and a free one alike. **It names no price** (D162, D197,
     * D199, #1013): the first asker may have asked free, and the venue may have re-priced since, so
     * "at the same price" is untrue in either case; the price is on the form and on the button.
     */
    readonly sameSong: string
    /**
     * The guest's choice where the venue lets them ask free although it has a price (D162, #992).
     * The words are Menu design's, 12-07. Each hint is tied to its own radio. The two labels are
     * buttons and take the informal singular imperative; the two hints are sentences and take the
     * polite plural (copy-rules rule 12).
     */
    readonly kindLegend: string
    readonly kindPaid: (price: string) => string
    readonly kindPaidHint: string
    readonly kindFree: string
    readonly kindFreeHint: string
    /**
     * The DJ already has this song, so asking for it takes nothing (D200). It stands in place of
     * the price line, the kind choice, the same-song line and the send button, and it is always
     * shown on that path. It gives no time, makes no reading-order promise and says nothing about
     * anybody else's money, and it reads true before the tap as well as after.
     */
    readonly withDj: string
    /**
     * In the step's place, where no payment can be taken here and this song has no free way in,
     * at a venue that takes free requests for other songs (issue 1422). It is about this song
     * alone and says nothing about anybody else's money (D162).
     */
    readonly songCannotPay: string
    /**
     * Under it, only where a greeting is offered: the venue takes greetings tied to a song (D169)
     * and either has a price for one or gives that kind away (D196).
     */
    readonly withDjOffer: string
  }
  /**
   * The greeting's own form (D169, D203): one order, whether a song of theirs is named with it or
   * not, so there is one form and one price for every greeting.
   */
  readonly greetingOnly: {
    readonly title: string
    readonly label: string
    readonly hint: (price: string) => string
    /** The hint where the greeting is free (D196): the DJ still reads it first. */
    readonly hintFree: string
    readonly send: (price: string) => string
    /** The button where the greeting is free (D196): it names no amount. */
    readonly sendFree: string
    /**
     * The optional song to read it with (D203): a dropdown of the guest's own songs not yet played,
     * not drawn at all where they have none. `songNone` is its empty choice and is never shown alone.
     */
    readonly songLabel: string
    readonly songNone: string
    readonly songOption: (title: string, artist: string) => string
    /**
     * Under the dropdown. It promises nothing about order: no "before", "during", "after" or
     * "next", because nothing enforces one (D203). Keep it beside the dropdown.
     */
    readonly songHint: string
    /** The email field's hint on a paid greeting (D189 point 8a); the song's says "If the song is played". */
    readonly emailHint: string
  }
  readonly hold: {
    readonly rule: (minutes: number) => string
    /**
     * In place of `rule` on a paid greeting (D203): every greeting order, the one reached from the
     * offer on a song the DJ already has included (D200). A greeting is read out, not played, and
     * it is its own order, so what ends its hold is the DJ reading it and nothing the song does.
     */
    readonly ruleGreeting: (minutes: number) => string
  }
  readonly card: {
    readonly title: string
    readonly preparing: string
    readonly text: string
    /**
     * In place of `text` on the card step of every paid greeting (D203): a greeting is its own
     * order, so `text`'s promise that the request joins the queue is not the greeting's.
     */
    readonly textGreeting: string
    readonly by: (time: string) => string
    readonly pay: (price: string) => string
    readonly failed: string
  }
  readonly mine: {
    readonly title: string
    readonly withDj: string
    readonly place: (place: number) => string
    readonly waiting: string
    readonly played: string
    /** A greeting that is with the DJ, waiting to be read out: there is no approval (D203). */
    readonly greetingWaiting: string
    /** The heading of a greeting, where a song's title would stand. */
    readonly greetingTitle: string
    /** Under a greeting's title where the guest picked a song for it (D203). */
    readonly greetingSong: (title: string) => string
    readonly greetingRead: string
    /**
     * The money line of a paid greeting on its own that was read out (#762, D105): it replaces
     * `greetingRead`. A greeting is read out, not played, so the song's lines cannot be reused.
     */
    readonly greetingMoney: {
      readonly settling: string
      readonly taken: string
      /** Read out, and all of what the card was charged is refunded since (#1388). */
      readonly playedRefunded: string
      readonly playedNotTaken: string
      /** Read out, and nobody can say whether the payment was taken (#1290). */
      readonly playedUnconfirmed: string
    }
    /**
     * The money line of a paid greeting on its own that ended without being read out (#765, D105):
     * the ended-stage sibling of `greetingMoney`, standing in place of `services.songMoney`.
     *
     * **Two keys only.** These are the two outcomes whose song words say *played* — wrong verb and
     * wrong gender for a поздрав. The others an ended row can reach (`withdrawn`, `notCompleted`,
     * `nightEnded`, `unconfirmed`) speak of the guest's act, the payment or the night, so they are
     * already true of both kinds and must not be duplicated here. Row 1.18 binds these as it binds
     * the song's: a release is a release, so neither may say refunded, given back or returned.
     */
    readonly greetingEndedMoney: {
      readonly notInTime: string
      readonly notPlayed: string
    }
    /**
     * The headline of a FREE request that ended (#767, D105): the request's own words with the money
     * clause taken off, because a free request has no payment and its ended row is never about money.
     *
     * **Four keys.** A free request reaches `withdrawn`, `notPlayed`, `nightEnded` and, since
     * D193 (#949), `notInTime`: a free request now carries the venue's release time like a paid
     * one, so the release takes it and nothing is released because nothing was held. Only
     * `notInTime` became reachable. `notCompleted` stays unreachable, because a free request still
     * has no payment, and it must still not be given a free form: it would be dead copy. The
     * sub-line stays gated on `isFree` in the face; this is the headline above it.
     */
    readonly endedFree: {
      readonly withdrawn: string
      readonly notPlayed: string
      readonly nightEnded: string
      readonly notInTime: string
    }
    /**
     * The same headline for a greeting on its own, which is read out, not played. **No `withdrawn`
     * key**: "You took it back" fits both kinds and is read from `endedFree`. It has `notInTime`
     * for the same reason `endedFree` does (D193, #949); `notCompleted` stays unreachable here too.
     */
    readonly greetingEndedFree: {
      readonly notPlayed: string
      readonly nightEnded: string
      readonly notInTime: string
    }
    /**
     * The release sub-line of a greeting on its own that the release rule let go (#765, D105): it
     * stands in place of `releasedNotInTime`, whose first sentence says *played*, in the feminine.
     *
     * Its second sentence stays feminine on purpose: that one is about the sum, not the greeting.
     * `released`, the other release sub-line, is about the sum throughout and so is already true of
     * either kind — it has no greeting form and must not be given one.
     */
    readonly greetingReleasedNotInTime: (minutes: number) => string
    readonly withdraw: string
    readonly withdrawing: string
    readonly another: string
    /** A greeting sent on its own, once read out: his next step is another greeting, not a song (D105). */
    readonly anotherGreeting: string
    readonly unknownSong: string
    readonly releasedNotInTime: (minutes: number) => string
    readonly released: string
    /**
     * The same three release sub-lines while the release is still being made (#770): the request
     * has ended and its payment is `held` or `cancelling`. Only the verb of the release changes,
     * from done to in progress, so the guest reads one sentence that settles. They name no bank and
     * no timing, and they are not `role="status"`: the change to the finished form is quiet.
     */
    readonly releasingNotInTime: (minutes: number) => string
    readonly greetingReleasingNotInTime: (minutes: number) => string
    readonly releasing: string
    /**
     * The second line of a request whose payment Restro lost access to (#1290), one per
     * `SongMoneyNote`, for a song and a greeting alike. The bank lets the hold go and Restro does
     * not, so none of them says that we release it. Nobody at the venue is told of such a payment,
     * so none of them says that the venue is checking.
     *
     * The last three are of a payment still open while card payments are stopped (#1290):
     * `pausedHeld` is `paused` where a hold was made for this guest.
     */
    readonly moneyNote: {
      readonly notCharged: string
      readonly bankReleases: string
      readonly askStaff: string
      readonly paused: string
      readonly pausedHeld: string
      readonly beingChecked: string
    }
    /** The note above a request the guest joined (#784). Like `sameSong`, it names no price. */
    readonly joined: string
  }
  /**
   * Tonight's queue as the whole room reads it, and the one button that asks for a request too
   * somebody else asked for (#528, spec #520 feature set 8; rows 1.3, 1.5, 1.10).
   *
   * **No amount belongs to a request here** (row 1.3): the only figure is tonight's price, which is
   * what a join is charged (D197), said on the button where they are about to commit to it and never
   * a row's own amount, and "moved up" is a shorter place number and nothing else. Nothing in these
   * words implies a clock (D165).
   */
  readonly queue: {
    readonly title: string
    readonly empty: string
    /** The line on a request that is with the DJ. */
    readonly withDj: string
    readonly place: (place: number) => string
    /**
     * The line in place of a place on a waiting free request, at a venue that has a price (#992): a
     * free request has no place (D165), so without it the row read as information missing rather
     * than as free. It says where that row stands against the paid ones (D193).
     */
    readonly freeRow: string
    /** How many distinct guests have asked for it: a count of people, never money (D166). */
    readonly wanted: (count: number) => string
    readonly support: string
    readonly supporting: string
    /** The button's full name for a screen reader: which song it asks for. */
    readonly supportSong: (title: string, artist: string) => string
    /**
     * The button on a paid row at a venue that has a price, and its full name for a screen reader
     * (#992). Both name **tonight's** price, which is what the join is charged (D197), never the
     * row's own: the queue file carries no amount (rule 3), and showing one would say what another
     * guest paid (D162). The accessible name opens with the visible label (WCAG 2.5.3).
     */
    readonly supportPaid: (price: string) => string
    readonly supportSongPaid: (title: string, artist: string, price: string) => string
    /**
     * The same pair on a free row: a join takes the kind of the request it joins (D196), so this one
     * holds no money and names no amount.
     */
    readonly supportFree: string
    readonly supportSongFree: (title: string, artist: string) => string
    /**
     * They already asked for it, with their own ask or their own second ask: it counts them once
     * (D166).
     */
    readonly mine: string
    /**
     * The line above the list where the venue has a price and nothing free is in play: each row's
     * own button says what asking for it costs, so this names no amount of its own.
     */
    readonly hintPriced: string
    /**
     * In place of `hintPriced` where free requests are in play as well (#992, D162's second door):
     * the same line with the order of the two kinds added (D193).
     */
    readonly hintMixed: string
    /**
     * In place of both where the venue has set no price, so every request is free (D196): what is
     * left is the one thing that is still true, the order the free block is in (D193). Both of the
     * priced lines close on this sentence word for word, so a guest meets the same rule whichever
     * one they read.
     */
    readonly hintFree: string
    /** How many wait beyond the ones listed: a count, never a time. */
    readonly more: (count: number) => string
  }
  /**
   * His own report on one of his requests, on that request's own row (#530, row 1.18): the button,
   * the fixed list of reasons he taps one of, and what the row says afterwards.
   *
   * **Nothing here promises a time** (D165, row 1.18): the open line names *where* the reply will
   * show and never *when*, and there is no field on a report to state one from.
   */
  readonly report: {
    readonly button: string
    /** The heading of the list, which takes the focus when it opens. */
    readonly heading: string
    /** One sentence per reason, keyed by the code it sends; the list he sees follows his request's kind. */
    readonly reasons: { readonly [R in SongReportReason]: string }
    readonly close: string
    /**
     * Filed, and open: his reason back in his own words, and where the answer will appear. One
     * line, and only once the server reads the report back (D72).
     */
    readonly open: (reason: string) => string
    /** The frame above the venue's written reply, which closed the report. */
    readonly replied: string
    /** He has already reported this request (`report_open`): a second report is refused. */
    readonly alreadyReported: string
  }
  /** The music provider's mark and terms (D182 point 6). */
  readonly source: {
    readonly markAlt: string
    /** The sentence around the terms' link: before, the link's own text (`terms`), after. */
    readonly termsBefore: string
    readonly terms: string
    readonly termsAfter: string
  }
  readonly refusal: { readonly [R in GuestSongRefusal]: string }
  /** A song's, a greeting's or a join's price changed; `decide.kindFree` stands for free. */
  readonly priceChanged: AmountChangedStrings
}

/** The words of the booking page (#577): the form, the answer screen and the refusals. */
export interface BookingStrings {
  /** The prepayment changed before the request was sent; `none` stands for no prepayment. */
  readonly prepaymentChanged: AmountChangedStrings & { readonly none: string }
  readonly title: string
  readonly intro: string
  readonly night: string
  /** A night the club closed, as the night list shows it. */
  readonly closedMark: (label: string) => string
  readonly partySize: string
  readonly name: string
  readonly phone: string
  readonly email: string
  readonly note: string
  readonly send: string
  readonly sending: string
  readonly noNights: string
  readonly sentTitle: string
  readonly sentText: string
  readonly offTitle: string
  readonly offText: string
  /** A template that has no booking page. */
  readonly unavailableTitle: string
  readonly unavailableText: string
  /** The Area choice (#580): its label, and the empty first option. */
  readonly area: string
  readonly areaPick: string
  /** The spot choice (#580): the plan's heading, how to use it, and each spot's state in words. */
  readonly spots: string
  readonly spotsHint: string
  readonly spotsChecking: string
  readonly spotFree: string
  readonly spotTaken: string
  readonly spotPicked: string
  /** A spot's seats, "4 seats". */
  readonly spotSeats: (seats: number) => string
  /** The spots picked so far, or that none is and the club will place the party. */
  readonly spotsPicked: (names: string) => string
  readonly noSpotPicked: string
  /** The answer screen of a booking that confirmed itself (#580, D136). */
  readonly confirmedTitle: string
  readonly confirmedText: string
  /**
   * The booking's prepayment (#582; D136): its heading and amount on the form, the card form's
   * button, and how the prepayment stands after the request. The prepayment is never called a
   * receipt (D175); the one tick under the email field asks for the venue's receipt by email
   * (#585), where the venue can send one.
   */
  readonly prepayment: {
    readonly title: string
    readonly amount: (amount: string) => string
    readonly receiptEmail: string
    readonly hold: (amount: string) => string
    readonly preparing: string
    readonly formText: string
    readonly formFailed: string
    readonly held: (amount: string) => string
    readonly taken: (amount: string) => string
    /** All of what was taken is refunded (#1388): in the place of `taken`, and on the guest's link. */
    readonly refunded: (amount: string) => string
    readonly released: string
    readonly notTaken: string
    /** Restro lost access to the club's payment account (D213): nothing was taken. */
    readonly notCharged: string
    /** The same, with no answer whether the money was taken. */
    readonly checking: string
    /** Charged after it had ended (#1290): in the place of every other line and of the pay step. */
    readonly chargedLate: string
    /** While card payments are stopped at the venue (#1290): the prepayment waits for them. */
    readonly stopped: {
      readonly paused: string
      readonly held: (amount: string) => string
      readonly checking: string
    }
  }
  readonly refusals: {
    readonly booking_off: string
    readonly closed_night: string
    readonly outside_hours: string
    readonly too_far: string
    readonly night_passed: string
    readonly invalid_phone: string
    readonly human_check: string
    readonly rate_limited: string
    readonly invalid_request: string
    /** A body past the cap (#1094): the same words as `invalid_request`. */
    readonly too_large: string
    readonly unavailable: string
    /** Somebody took a picked spot meanwhile (#580): the plan is shown again. */
    readonly spot_taken: string
    /** The guest asked for this night before, with another choice: the first request stands. */
    readonly already_requested: string
    readonly page_outdated: string
  }
}

/** The words of a guest's own link to his booking (#579). */
export interface BookingLinkStrings {
  readonly title: string
  readonly night: string
  readonly time: string
  readonly partySize: string
  readonly spots: string
  readonly state: string
  /** How the booking stands, by `GuestBookingState`. */
  readonly states: {
    readonly requested: string
    readonly confirmed: string
    readonly arrived: string
    readonly cancelled: string
    readonly declined: string
    readonly ended: string
  }
  readonly cancel: string
  /** The one question before a cancel: the club is told, and the link cannot undo it. */
  readonly confirmText: string
  readonly confirm: string
  readonly keep: string
  readonly cancelling: string
  /** Once the club has the cancellation. */
  readonly cancelledText: string
  /** The night has started: a change is a call to the club. */
  readonly nightStarted: string
  /** The one page for a link that opens nothing: unknown, malformed or past its days. */
  readonly goneTitle: string
  readonly goneText: string
  readonly loadFailedText: string
  readonly retry: string
  /** The prepayment the club asks (#583), with its amount. */
  readonly prepaymentTitle: string
  readonly prepaymentText: (amount: string) => string
  /** The button that opens the card form, as the booking page's. */
  readonly pay: string
  readonly payStarting: string
  /** The pay step did not start: the guest may try again. */
  readonly payFailed: string
  readonly refusals: {
    readonly night_started: string
    readonly link_unknown: string
    readonly human_check: string
    readonly rate_limited: string
    readonly invalid_request: string
    /** A body past the cap (#1094): the same words as `invalid_request`. */
    readonly too_large: string
    readonly unavailable: string
  }
}

/** The links to Restro’s own notice and terms (#812) and to the venue’s notice beside them. */
export interface LegalLinkStrings {
  /** Restro’s privacy notice. */
  readonly privacy: string
  /** Restro’s terms for guests. */
  readonly terms: string
  /** The venue’s own privacy notice, where it is shown beside Restro’s. */
  readonly venuePrivacy: string
}

/** The words of one language. `lang` is the language the strings are really in. */
export interface Strings {
  readonly lang: Locale
  readonly newBadge: string
  readonly askWaiter: string
  readonly soldOut: string
  readonly unavailable: string
  readonly yes: string
  readonly no: string
  /** "from 12,50 €": the price prefix (R4). */
  readonly fromPrice: (amount: string) => string
  /** "from 18:00" (R1). */
  readonly scheduledFrom: (time: string) => string
  /** "tomorrow from 18:00". */
  readonly scheduledTomorrow: (time: string) => string
  /** "Fri from 18:00". */
  readonly scheduledOnDay: (day: string, time: string) => string
  readonly units: { readonly [U in MeasurementUnit]: string }
  readonly allergens: { readonly [A in Allergen]: string }
  readonly dietary: { readonly [D in DietaryLabel]: string }
  readonly guest: GuestStrings
  readonly services: ServiceStrings
  readonly booking: BookingStrings
  readonly bookingLink: BookingLinkStrings
  readonly songs: SongStrings
  readonly legal: LegalLinkStrings
}

const EN: Strings = {
  lang: 'en_US',
  newBadge: 'New',
  askWaiter: 'Ask your waiter',
  soldOut: 'Sold out',
  unavailable: 'Unavailable',
  yes: 'Yes',
  no: 'No',
  fromPrice: (amount) => `from ${amount}`,
  scheduledFrom: (time) => `from ${time}`,
  scheduledTomorrow: (time) => `tomorrow from ${time}`,
  scheduledOnDay: (day, time) => `${day} from ${time}`,
  units: { g: 'g', kg: 'kg', ml: 'ml', l: 'l', cl: 'cl', pcs: 'pcs' },
  allergens: {
    gluten: 'Gluten',
    crustaceans: 'Crustaceans',
    eggs: 'Eggs',
    fish: 'Fish',
    peanuts: 'Peanuts',
    soybeans: 'Soybeans',
    milk: 'Milk',
    nuts: 'Nuts',
    celery: 'Celery',
    mustard: 'Mustard',
    sesame: 'Sesame',
    sulphites: 'Sulphites',
    lupin: 'Lupin',
    molluscs: 'Molluscs',
  },
  dietary: {
    vegan: 'Vegan',
    vegetarian: 'Vegetarian',
    gluten_free: 'Gluten-free',
    lactose_free: 'Lactose-free',
    halal: 'Halal',
    kosher: 'Kosher',
  },
  guest: {
    table: (label) => (/^\d+[A-Za-z]?$/.test(label) ? `Table ${label}` : label),
    menu: 'Menu',
    language: 'Language',
    sections: 'Menu sections',
    filters: 'Filter the menu',
    filterIntro: 'Choose one or more labels.',
    filterAll: 'All',
    filterDiet: 'Diet',
    filterTags: 'Tags',
    noMatches: 'Nothing on the menu matches these filters.',
    clearFilters: 'Clear filters',
    more: 'More',
    less: 'Less',
    allergens: 'Allergens',
    allergensTitle: 'Allergens',
    allergensHint: 'These codes mark the allergens in each item.',
    footerTitle: 'Allergen information',
    footerText:
      'The codes on each item stand for the allergens it contains. Ask the staff if you have an allergy or any doubt.',
    allergensHintNames: 'A filled dot marks what this item contains.',
    footerTextNames:
      'The names on each item are the allergens it contains. Ask the staff if you have an allergy or any doubt.',
    close: 'Close',
    back: 'Back to menu',
    layout: 'Menu layout',
    layoutList: 'List',
    layoutOne: '1 column',
    layoutTwo: '2 columns',
    loading: 'Loading the menu',
    menuSchedule: (when) => `Menu ${when}`,
    notFoundTitle: 'This menu is not available',
    notFoundText: 'Check the link, or ask the staff for the right code.',
    notPublishedTitle: 'This menu is not published yet',
    notPublishedText: 'Please come back in a little while.',
    loadFailedTitle: 'The menu could not be loaded',
    loadFailedText: 'Check your connection and try again.',
    retry: 'Try again',
  },
  services: {
    preview: 'Preview',
    approx: 'approx.',
    add: 'Add',
    addNamed: (name) => `Add ${name}`,
    increase: 'One more',
    decrease: 'One less',
    quantity: 'Quantity',
    required: 'Required',
    choiceMissing: 'Choose here first.',
    optional: 'Optional',
    pickOne: 'Choose 1',
    pickUpTo: (max) => `Choose up to ${max}`,
    pickAtLeast: (min) => `Choose at least ${min}`,
    note: 'Note for the kitchen',
    notePlaceholder: 'e.g. no onion, sauce on the side',
    addToBag: 'Add to bag',
    bag: 'Your bag',
    viewBag: 'View bag',
    emptyBag: 'Your bag is empty. Add something from the menu.',
    remove: 'Remove',
    edit: 'Edit',
    sendToKitchen: 'Send to kitchen',
    estimateTotal: 'Total (approx.)',
    sent: 'Sent to the kitchen',
    sentHint: 'Your order has been received.',
    sending: 'Sending your order',
    sendReceived: 'Your order is received. We are waiting for the kitchen to confirm it.',
    sendFailedTitle: 'Your order was not confirmed',
    sendFailedHint: 'Nothing is lost: your bag is still here. Try again, or ask your waiter.',
    sendRejectedTitle: 'The kitchen could not take your order',
    sendRejectedHint: 'Your bag is still here. Ask your waiter.',
    unavailableLine: 'No longer available',
    unavailableHint: 'Remove the items that are no longer available to send your order.',
    reference: (ref) => `Reference ${ref}`,
    retry: 'Try again',
    bill: 'Bill',
    tab: 'Your table’s bill',
    tabIntro: 'Everything ordered at this table, from the app and from the waiter.',
    emptyTab: 'Nothing has been ordered yet.',
    sentOrder: 'Order',
    fromApp: 'From the app',
    fromWaiter: 'From the waiter',
    lineStatus: {
      received: 'Received',
      preparing: 'Preparing',
      served: 'Served',
      cancelled: 'Cancelled',
    },
    tableTotal: 'Table total',
    pay: 'Pay',
    callServer: 'Call a waiter',
    callPrompt: 'What do you need?',
    bell: 'Waiter',
    kinds: {
      waiter: 'Call the waiter',
      bill: 'Bring the bill',
      ice: 'Ice',
      water: 'Water',
      glasses: 'Glasses',
      clean_table: 'Clean the table',
      terminal: 'Card terminal',
    },
    kindWaiterTile: 'Something else',
    otherPlaceholder: 'Tell us what you need',
    send: 'Send',
    requesting: 'Sending your request',
    requestFailed: 'Your request did not go through. Try again, or call a waiter over.',
    requestStates: {
      sent: { title: 'Request sent', hint: 'Waiting for a waiter to confirm.' },
      accepted: { title: 'The team has your request', hint: 'You can keep browsing.' },
      on_the_way: {
        title: 'A waiter is on the way',
        hint: 'You can keep browsing. We let the team know.',
      },
      done: { title: 'Your call was handled', hint: 'The team has taken care of your request.' },
      cancelled: { title: 'Request cancelled', hint: 'You can send a new one.' },
      rejected: { title: 'The team could not take this request', hint: 'Ask your waiter.' },
    },
    cancelRequest: 'Cancel request',
    newRequest: 'Send another request',
    payTitle: 'Pay',
    tip: 'Tip for the team',
    total: 'Total',
    nothingToPay: 'Nothing to pay yet',
    done: 'Back to the menu',
    table: 'Table',
    tableOrder: 'Table order',
    emptyOrder: 'Nothing on the table order yet.',
    addMore: 'Add more from the menu.',
    saving: 'Saving…',
    removedNamed: (name) => `${name} removed`,
    undo: 'Undo',
    earlierOrder: 'Earlier order',
    restore: 'Restore',
    orderFromWaiter: 'Order this from your waiter',
    notUntilPaid: 'Not ordered until paid',
    sendAndPay: (amount) => `Send and pay ${amount}`,
    otherItem: 'Other item',
    heldLine: 'Being paid',
    orderingPaused: 'Ordering is paused right now, please order from a waiter.',
    orderingClosed: 'This table isn’t open for phone orders. Ask a waiter.',
    lastOrdersAt: (time) => `Last orders at ${time}`,
    orderingClosedTonight: 'Ordering from phones has closed for tonight',
    billStayed: (table) =>
      `Your bill stayed at ${table}. Ask your waiter or scan the code on your new table.`,
    orderingOpensAt: (time) => `Ordering from phones opens at ${time}`,
    offline: 'Weak connection. Nothing new was sent yet, we keep trying.',
    locationConsent: (venue) =>
      `${venue} and Restro check your location so only guests at the table can see and order onto its bill. Never stored. You can stop anytime and order from your waiter instead.`,
    locationAllow: 'Allow',
    locationNotNow: 'Not now',
    locationChecking: 'Checking your location…',
    locationFailed: 'We could not confirm you are at the venue.',
    locationWhy:
      'Your phone did not share a precise location, or it showed you elsewhere. To try again, allow location for this page and turn on precise location.',
    locationCallWaiter: 'Call a waiter',
    locationOrderFromWaiter: 'Please order from your waiter',
    locationCancel: 'Cancel',
    locationNeeded: 'Allow location to see and add to your table’s order and bill.',
    locationAllowAgain: 'Allow location',
    locationStop: 'Stop location check',
    sendLost:
      'We can’t reach Restro right now. If your order isn’t on your bill in a few minutes, please call a waiter.',
    callLost:
      'We can’t reach Restro right now. If nobody comes in a few minutes, please ask a waiter in person.',
    callTableNotOpen: 'This table isn’t open for phones. Wave to a waiter.',
    sendItems: (count) => (count === 1 ? 'Send 1 item' : `Send ${count} items`),
    sendingNow: 'Sending…',
    beingSent: 'Being sent',
    sentAdded: 'Added to your bill',
    sentUnpaid: 'Ordered, not paid: pay your waiter',
    sentAwaitingApproval: 'Waiting for the bar to take it',
    sentNotSent: 'We couldn’t send your order, please call a waiter.',
    sentNotSentPaused: 'Ordering is paused, please call a waiter.',
    sentNotSentFirstItem: 'Ask your waiter to put your first item on, then send again.',
    sentUnconfirmed: (ref) => `Not confirmed: show ${ref} to your waiter`,
    showWaiter: 'Show this to your waiter',
    showWaiterClose: 'Close',
    itemUnavailableNamed: (name) => `${name} is no longer available. Remove it and send again.`,
    duplicateAsk: (minutes) =>
      minutes < 1
        ? 'Same as a moment ago. Send another?'
        : minutes === 1
          ? 'Same as 1 minute ago. Send another?'
          : `Same as ${minutes} minutes ago. Send another?`,
    sendAnother: 'Send another',
    duplicateCancel: 'Cancel',
    lineSoldOut: 'Sold out',
    sendOthers: (count) => `Send the other ${count}`,
    notesAtStaff: 'Allergies or special requests? Tell the staff.',
    sentNotSentOutOfStock: 'Nothing was sent: something ran out. Send the rest when you’re ready.',
    pricesChanged: (count) => (count === 1 ? 'A price has changed' : 'Prices have changed'),
    priceChangedLine: (item, was, now) => `${item}: ${was} → ${now}`,
    priceChangedRead: (item, was, now) => `${item}: was ${was}, now ${now}`,
    sendNewPrices: (count) => (count === 1 ? 'Send at the new price' : 'Send at the new prices'),
    refusals: {
      order_changed: 'Someone at your table changed this. Here is the latest order.',
      line_held: 'This is being paid and can no longer change.',
      undo_expired: 'It is too late to undo that.',
      order_full: 'The order is full. Send it or remove something first.',
      quantity_limit: 'That is as many as one line can hold.',
      stale_action: 'That took too long to arrive. Try again.',
      rate_limited: 'Slow down a moment.',
      table_not_open: 'This table isn’t open for phone orders. Ask a waiter.',
      calls_off: 'Calling a waiter from your phone is off here. Ask your waiter.',
      kind_not_offered: 'This can’t be asked for from your phone here. Ask your waiter.',
      code_retired: 'This table code is no longer in use. Scan the code on your table again.',
      location_needed: 'Allow location to order onto the bill.',
      location_failed: 'We could not confirm you are at the venue.',
      human_check: 'We could not check this request. Try again.',
      ordering_paused: 'Ordering is paused, please call a waiter.',
      ordering_closed: 'Ordering from phones is closed right now. Please order from a waiter.',
      menu_unavailable: 'The menu is being updated. Try again in a moment.',
      order_empty: 'There is nothing to send yet.',
      item_unavailable: 'Something in your order is no longer available. Remove it and send again.',
      order_from_waiter: 'Something in your order has to be ordered from your waiter.',
      needs_first_item: 'Ask your waiter to put your first item on, then send again.',
      duplicate_order: 'Your table sent the same order a few minutes ago.',
      guard_tripped: 'Ask your waiter to take this order.',
      over_phone_limit: 'This order is over the limit for phone orders. Your waiter will take it.',
      paying_not_offered: 'Ask your waiter to pay.',
      paying_paused: 'Card payments are paused right now. Ask your waiter.',
      being_paid: 'Someone is already paying for this line.',
      table_busy: 'Others at your table are paying. Try again in a minute.',
      bill_changed: 'Your bill changed since you opened it.',
      table_not_read: 'A table’s bill can’t be read right now. Try again in a moment.',
      ask_waiter_to_split: 'Ask your waiter to split this bill.',
      turnstile: 'We couldn’t check this request. Try again.',
      sitting_ended:
        'Your visit at this table has ended. If you’re still here, scan the code again.',
      too_late: 'Too late to cancel: the payment is being processed.',
      unknown_payment: 'We can’t find this payment. Ask your waiter.',
      // Martin 10-29.
      tip_not_offered: 'A tip can’t be added right now. Pay without a tip.',
      share_not_offered:
        'Splitting the amount isn’t offered here. Pay the whole bill, or ask your waiter.',
      // D180.
      prepayment_reserved: 'Your party has a prepayment. Ask your waiter for the bill.',
      // D222.
      price_changed: 'Nothing was sent: a price has changed. Check your order and send it again.',
      page_outdated: 'This page is out of date. Reload it and send again.',
      share_over: 'Paying together has ended. Open the bill again.',
      share_covered: 'The others’ parts already cover the whole amount. Nothing was charged.',
      not_built: 'This is not available yet.',
    },
    refusedOther: 'That did not work. Try again.',
    songMoney: {
      held: 'Held until your song plays · nothing taken yet',
      settling: 'Played · the payment is being processed',
      taken: 'Played · paid',
      playedRefunded: 'Played · refunded in full',
      playedNotTaken: 'Played · nothing was taken',
      notPlayed: 'Not played · nothing was taken',
      withdrawn: 'You took it back · nothing was taken',
      notInTime: 'Not played in time · nothing was taken',
      nightEnded: 'The night ended · nothing was taken',
      notCompleted: 'The payment wasn’t completed · nothing was taken',
      sameCard:
        'This song was already asked for with this card, so nothing was taken. To ask for it too, pay with another card.',
      playedUnconfirmed: 'Played · we couldn’t confirm whether the payment was taken',
      unconfirmed: 'We couldn’t confirm whether the payment was taken',
    },
    paying: {
      billTitle: 'Your table’s bill',
      updated: (seconds) => `Updated ${seconds} s ago`,
      stale: (seconds) => `Not up to date · updated ${seconds} s ago`,
      sentOrderPending: 'The latest order is still reaching your bill',
      beingPaid: 'Being paid',
      leftToPay: 'Left to pay',
      groupTitle: 'Your group’s bill',
      yourTable: 'Your table',
      tableUpdating: 'Updating',
      groupLeftToPay: 'Left to pay, whole group',
      groupNotFinal: 'Not final: a table is still updating',
      wholeTable: 'Whole table',
      tableNotRead: 'This table’s bill can’t be read right now, so it can’t be paid yet.',
      oneTableAtATime: 'Here each table pays its own bill: you pay for your table.',
      emptyBill: 'Nothing on your bill yet',
      payOpen: 'Pay',
      askWaiterToPay: 'Ask your waiter to pay.',
      pickTitle: 'What are you paying for?',
      wholeBill: 'The whole bill',
      tipLabel: 'Tip: goes to the venue',
      tipOther: 'Other amount',
      yourItems: 'Selected',
      prepaidAtBooking: 'Prepaid at booking',
      tip: 'Tip',
      total: 'Total',
      payX: (amount) => `Pay ${amount}`,
      confirmX: (amount) => `Confirm ${amount}`,
      legalPrices: 'Prices in EUR incl. VAT. Complaints and refunds: the venue.',
      legalProcessor: (processor, venue) => `Payment processed by ${processor} for ${venue}.`,
      legalDetailsLink: 'About the venue',
      legalPrivacyLink: 'Privacy',
      legalEik: (eik) => `Company ID (ЕИК): ${eik}`,
      belowMinimum: (min) => `Card payments start at ${min}. Add an item or ask your waiter.`,
      notUpToDate: 'We can’t read the bill right now. We keep trying.',
      cardsPaused: 'Card payments are paused right now. Ask your waiter.',
      nothingPicked: 'Choose at least one line.',
      billBeingPaid: 'Your table’s bill is being paid right now. Try again in a moment.',
      settling: 'Updating',
      settlingNote: 'Your payment went through. The bill is updating.',
      nothingOwed: 'There is nothing to pay on these lines. Ask your waiter.',
      payFirstBelowMinimum: 'Your bill is under the minimum for card payment',
      payCash: 'Pay cash',
      payFirstBusy: 'Another payment is in progress, try again in a moment',
      inProgress: 'Payment in progress, tap to see',
      sameQuestion: (minutes) => `Same amount as ${minutes} minutes ago. Pay again?`,
      sameYes: 'Yes, pay',
      sameNo: 'Back',
      preparing: 'Preparing your bill…',
      payLater: 'Pay later',
      waiting: 'Processing your payment…',
      paid: 'Paid',
      refundedInFull:
        'Your card was refunded in full. If there is still something to pay, the staff will tell you.',
      paidNumber: 'Payment number',
      paidTwice:
        'The bill was paid twice, so the venue has to refund your card payment. Keep this number.',
      paidReceipt: 'Show this number to your waiter. Your waiter brings your receipt.',
      receiptEmail: 'Receipt by email (optional)',
      emailInvalid: 'Check the email address',
      paidReceiptEmailed: (email) =>
        `Show this number to your waiter. Your receipt was sent to ${email}.`,
      paidReceiptRequested: (email) =>
        `Show this number to your waiter. Your receipt was requested to ${email}.`,
      paidInApp: 'Paid in the app',
      paidRefundSending: 'Not served · refund being sent',
      paidRefunded: 'Not served · refunded',
      paidRefundFailed: 'Not served · please see the bar',
      confirmTitle: 'Payment confirmation',
      paidByCard: 'Paid by card',
      confirmNotReceipt: 'This is not your receipt. Your waiter brings the venue’s receipt.',
      confirmReceiptEmailed: (email) =>
        `This is not your receipt. Your receipt was sent to ${email}.`,
      confirmReceiptRequested: (email) =>
        `This is not your receipt. Your receipt was requested to ${email}.`,
      confirmSave: 'Save',
      confirmSaveFailed: 'Couldn’t save. Try again.',
      backToBill: 'Back to the bill',
      checkingTitle: 'The venue is checking the payment',
      checkingBody: 'You don’t need to do anything. If you have a question, call a waiter.',
      stopped: {
        checkingTitle: 'Your payment is being checked',
        checkingBody: 'Do not pay again. Ask your waiter.',
        pending: 'If your bank shows the amount as pending, it drops off within a few days.',
        charged: (amount) =>
          `Your card was charged ${amount}. Show this to your waiter. Do not pay this part again.`,
      },
      ended: {
        busy: 'Paying in the app is busy, try again in a minute or call a waiter.',
        paying_paused: 'Card payments are paused right now. Nothing was charged. Ask your waiter.',
        check_failed:
          'Your bill changed just before paying. Nothing was charged. Check the bill and try again.',
        isolate_refused: 'We couldn’t prepare this payment. Nothing was charged. Ask your waiter.',
        no_receipt:
          'The payment wasn’t completed. Nothing was charged. Any amount your bank reserved will be released.',
        expired: 'Your time ran out. Nothing was charged.',
        // The guide has no words of its own for a payment the guest cancelled or for a pay-first
        // release it has not worded yet (the lead drafts them): the calm general ones, true
        // wherever a payment was released.
        // Martin 10-29: the guest's own cancel, the pay-first release reasons, paying switched
        // off, and a pay-first sent order that reached the till and ended "No receipt".
        cancelled: 'Payment cancelled. Nothing was charged.',
        enter_refused: 'We couldn’t send this order. Nothing was charged. Please call a waiter.',
        item_unavailable:
          'Something ran out, so nothing was sent and nothing was charged. Pay for the rest when you’re ready.',
        price_changed:
          'A price has changed, so nothing was sent and nothing was charged. Check your order and send it again.',
        paying_off: 'Ask your waiter to pay.',
        pay_first_unpaid:
          'Nothing was charged. Your order went through, and your waiter will take the payment.',
        pay_first_access_lost:
          'Nothing was charged. Your order went through, and your waiter will take the payment. Any amount your bank reserved will be released.',
        other: 'We couldn’t prepare this payment. Nothing was charged. Ask your waiter.',
      },
      endedBelowMinimum: (min) =>
        `Card payments start at ${min}. Nothing was charged. Add an item or ask your waiter.`,
      rateLimited: 'Too many tries. Wait a moment and try again.',
      tipTooBig: 'The tip can’t be more than the amount you’re paying.',
      cardFormFailed: 'The card form didn’t load. Try again or ask your waiter.',
      share: {
        splitAmount: 'Split the amount',
        leavingEarly: 'Leaving before the others? Tick your items and pay them now.',
        partTitle: 'Your part',
        amountLabel: 'Amount',
        rest: 'The rest',
        title: 'Paying together',
        progress: (covered, total, left) => `${covered} of ${total} covered · ${left} left`,
        holdNote: 'Reserved on your card, taken only when the bill is covered.',
        minutesLeft: (minutes) => `${minutes} min left`,
        timeUp: 'Time’s up',
        backToShare: 'Back to paying together',
        takeBack: 'Take my part back',
        showOthers: 'Show the others',
        invite: 'The others scan this code, or open the link, to pay their part.',
        waiting: 'Your part is ready. Waiting for the others.',
        closing: 'The whole amount is covered. Paying the bill…',
        releasing: 'Giving your part back…',
        settled: 'The bill is paid.',
        nothingCharged: 'Nothing was charged.',
        expired: 'Time ran out. Nothing was charged.',
        billChanged: 'The bill changed. Nothing was charged.',
        refunded:
          'Paying together has ended and the bill is still open. Every card that paid is being refunded in full.',
        refundFailed:
          'Your card was charged, and we couldn’t refund it. Please ask the staff to give the money back.',
        refundUnknown:
          'Your card was charged. We couldn’t confirm whether it was refunded. Please ask the staff.',
        shortOfCard:
          'One card didn’t go through; the other cards have paid. Pay what’s left to finish.',
        startAgain: 'Start again',
        aboveShare: (left) => `Only ${left} is left to pay.`,
        smallestCard: (min) => `The smallest card payment is ${min}.`,
        restBelowMinimum: (min) => `That would leave less than ${min} for the others.`,
      },
      payAgain: 'Pay again',
      locationTitle: 'The bill shows only at the table',
      locationBody:
        'Allow location so we know you’re at the table. Otherwise your waiter tells you the total.',
      allowLocation: 'Allow location',
      callWaiter: 'Call a waiter',
    },
  },
  booking: {
    prepaymentChanged: {
      title: 'The prepayment has changed',
      line: (was, now) => `${was} → ${now}`,
      read: (was, now) => `Was ${was}, now ${now}`,
      back: 'Back',
      none: 'No prepayment',
    },
    title: 'Book a table',
    intro: 'Ask for a table for one night. The club looks at your request and answers by email.',
    night: 'Night',
    closedMark: (label) => `${label} (closed)`,
    partySize: 'Guests',
    name: 'Name',
    phone: 'Phone',
    email: 'Email',
    note: 'Note (optional)',
    send: 'Send the request',
    sending: 'Sending…',
    noNights: 'There is no night to book right now. Call the club to ask for a table.',
    sentTitle: 'Your request is with the club',
    sentText: 'The club will look at it and send you an email.',
    offTitle: 'No online bookings',
    offText: 'This club takes no online bookings. Call the club or ask at the door.',
    unavailableTitle: 'Online booking is not available',
    unavailableText: 'This page cannot take bookings. Call the club to ask for a table.',
    area: 'Area',
    areaPick: 'Choose an area',
    spots: 'Your spot',
    spotsHint: 'Tap a free spot to pick it. You can pick more than one.',
    spotsChecking: 'Checking which spots are free…',
    spotFree: 'free',
    spotTaken: 'taken',
    spotPicked: 'picked',
    spotSeats: (seats) => (seats === 1 ? '1 seat' : `${seats} seats`),
    spotsPicked: (names) => `Picked: ${names}`,
    noSpotPicked: 'No spot picked: the club will seat you.',
    confirmedTitle: 'Your booking is confirmed',
    confirmedText: 'Your spot is kept for you. You will get an email.',
    prepayment: {
      title: 'Prepayment',
      amount: (amount) => `The club asks for a prepayment of ${amount}.`,
      receiptEmail: 'Email me the receipt',
      hold: (amount) => `Hold ${amount} on my card`,
      preparing: 'Getting the card form ready…',
      formText: 'Your card is only held now. The amount is taken when the club confirms.',
      formFailed: 'The card form didn’t load. Try again in a moment.',
      held: (amount) => `Your card holds ${amount}. It is taken only when the club confirms.`,
      taken: (amount) => `The prepayment of ${amount} is taken.`,
      refunded: (amount) =>
        `The prepayment of ${amount} was refunded in full. Call the club if you need to.`,
      released: 'Nothing was taken from your card.',
      notTaken: 'The prepayment was not taken. The club will write to you.',
      notCharged:
        'The prepayment was not taken. If your bank is holding the amount, it will be released. The club will write to you.',
      checking: 'We couldn’t confirm whether the prepayment was taken. The club will write to you.',
      chargedLate:
        'Your card was charged for the prepayment. Do not pay again. Call the club if you need to.',
      stopped: {
        paused: 'Card payments are paused right now. Your booking is not paid yet.',
        held: (amount) =>
          `Your card holds ${amount}. Nothing has been taken yet. It can still be taken for this booking.`,
        checking: 'Your payment is being checked. Do not pay again. Call the club if you need to.',
      },
    },
    refusals: {
      booking_off:
        'This club takes no online bookings right now. Call the club to ask for a table.',
      closed_night: 'The club is closed that night. Choose another night, or call the club.',
      outside_hours: 'The club is not open that night. Choose another night.',
      too_far: 'That night is too far ahead. Choose a nearer night, or call the club.',
      night_passed: 'That night has passed. Choose another night.',
      invalid_phone: 'Check the phone number.',
      human_check: 'We could not check that you are a person. Try again.',
      rate_limited: 'Slow down a moment.',
      invalid_request: 'Check the form and try again.',
      too_large: 'Check the form and try again.',
      unavailable: 'The request did not go through. Try again in a moment.',
      spot_taken: 'Someone just took that spot. Pick another one on the plan.',
      already_requested: 'You already asked for this night. The club will write to you.',
      page_outdated: 'This page is out of date. Reload it and send again.',
    },
  },
  bookingLink: {
    title: 'Your booking',
    night: 'Night',
    time: 'Time',
    partySize: 'Guests',
    spots: 'Spots',
    state: 'Status',
    states: {
      requested: 'Waiting for the club’s answer',
      confirmed: 'Confirmed',
      arrived: 'You came',
      cancelled: 'Cancelled',
      declined: 'The club could not take it',
      ended: 'The night is over',
    },
    cancel: 'Cancel the booking',
    confirmText: 'Cancel this booking? The club will be told. You cannot undo this from the link.',
    confirm: 'Yes, cancel it',
    keep: 'No, keep it',
    cancelling: 'Cancelling…',
    cancelledText: 'Your booking is cancelled. The club has been told.',
    nightStarted: 'The night has started. To change the booking, call the club.',
    goneTitle: 'This booking has passed',
    goneText: 'This link no longer opens a booking. Call the club if you need to.',
    loadFailedText: 'The booking did not load. Try again in a moment.',
    retry: 'Try again',
    prepaymentTitle: 'Prepayment',
    prepaymentText: (amount) => `The club asks for a prepayment of ${amount} for this booking.`,
    pay: 'Pay the prepayment',
    payStarting: 'Opening the card form…',
    payFailed: 'The payment did not start. Try again in a moment.',
    refusals: {
      night_started: 'The night has started. To change the booking, call the club.',
      link_unknown: 'This link no longer opens a booking. Call the club if you need to.',
      human_check: 'We could not check that you are a person. Try again.',
      rate_limited: 'Slow down a moment.',
      invalid_request: 'Something went wrong. Try again.',
      too_large: 'Something went wrong. Try again.',
      unavailable: 'The cancellation did not go through. Try again in a moment.',
    },
  },
  songs: {
    priceChanged: {
      title: 'The price has changed',
      line: (was, now) => `${was} → ${now}`,
      read: (was, now) => `Was ${was}, now ${now}`,
      back: 'Back',
    },
    entry: 'Ask for a song',
    title: 'Song requests',
    intro: 'Ask the DJ to play a song.',
    loadFailed: 'The page could not load. Check the connection and try again.',
    retry: 'Try again',
    closed: {
      title: 'Requests are closed',
      text: 'The DJ isn’t taking requests right now. Come back a little later.',
    },
    off: { title: 'No song requests here', text: 'This venue doesn’t take song requests.' },
    unavailable: {
      title: 'Song requests aren’t available',
      text: 'This page can’t take song requests.',
    },
    cannotPay: 'Paying isn’t available here right now, so requests can’t be taken.',
    search: {
      label: 'Search for a song',
      placeholder: 'Song or artist…',
      hint: 'Type at least 3 letters.',
      searching: 'Searching…',
      none: 'No songs found. Try another spelling.',
      noHits: 'No songs found.',
      wider: 'Search wider',
      failed: 'The search did not go through. Check the connection and try again.',
      closed: 'Requests are closed, so there is nothing to search for.',
      narrowed: 'Tonight the search only covers songs already asked for here.',
      narrowedForNow: 'For now the search only covers songs already asked for here.',
      choose: (title, artist) => `Choose ${title} by ${artist}`,
      results: 'Songs found',
      found: (count) => (count === 1 ? '1 song found' : `${count} songs found`),
    },
    decide: {
      title: 'Your request',
      change: 'Choose another song',
      price: (price) => `Request: ${price}`,
      free: 'Requests are free here.',
      nameLabel: 'Your name (optional)',
      nameHint: 'The DJ sees it. Leave it empty to stay anonymous.',
      emailLabel: 'Your email (optional)',
      emailHint:
        'The DJ doesn’t see it. If the song is played and the money is taken, you get an email confirming the payment. The address is used only for that email.',
      emailInvalid: 'Check the email address, or leave it empty.',
      send: (price) => `Request for ${price}`,
      sendFree: 'Send request',
      sending: 'Sending…',
      sameSong: 'If this song was already asked for, you join that request.',
      kindLegend: 'How would you like to ask?',
      kindPaid: (price) => `Pay ${price}`,
      kindPaidHint: 'It goes ahead of every free request.',
      kindFree: 'Free',
      kindFreeHint: 'It waits behind every paid request.',
      withDj: 'This song is already with the DJ, so asking for it costs nothing.',
      songCannotPay:
        'Paying isn’t available here right now, so this song can’t be asked for. Choose another one.',
      withDjOffer: 'Would you like to send a greeting with it?',
    },
    greetingOnly: {
      title: 'Send a greeting',
      label: 'Your greeting',
      hint: (price) => `The DJ checks it before it is read out. It costs ${price}.`,
      hintFree: 'The DJ checks it before it is read out.',
      send: (price) => `Send greeting for ${price}`,
      sendFree: 'Send greeting',
      songLabel: 'Song for your greeting (optional)',
      songNone: 'No song',
      songOption: (title, artist) => `${title} by ${artist}`,
      songHint:
        'The DJ sees which song you picked, but can’t promise to read your greeting with it.',
      emailHint:
        'The DJ doesn’t see it. If your greeting is read out and the money is taken, you get an email confirming the payment. The address is used only for that email.',
    },
    hold: {
      rule: (minutes) =>
        `Nothing is taken until the DJ plays your song. Until then the money is held on your card, and if ${minutes} minutes pass without it, we release it.`,
      ruleGreeting: (minutes) =>
        `Nothing is taken until the DJ reads out your greeting. Until then the money is held on your card, and if ${minutes} minutes pass without it, we release it.`,
    },
    card: {
      title: 'Finish paying',
      preparing: 'Getting the payment ready…',
      text: 'Pay with your card, Apple Pay or Google Pay. Your request joins the queue once the money is held.',
      textGreeting:
        'Pay with your card, Apple Pay or Google Pay. Your greeting goes to the DJ once the money is held.',
      by: (time) => `Finish by ${time}.`,
      pay: (price) => `Confirm ${price}`,
      failed: 'The card form could not load. Reload the page and try again.',
    },
    mine: {
      title: 'Your requests',
      withDj: 'With the DJ now.',
      place: (place) => `You are number ${place} in the queue.`,
      waiting: 'Waiting in the queue.',
      played: 'Played. Thank you for asking.',
      greetingWaiting: 'Your greeting is with the DJ.',
      greetingTitle: 'Your greeting',
      greetingSong: (title) => `Song you picked: ${title}`,
      greetingRead: 'The DJ read out your greeting.',
      greetingMoney: {
        settling: 'Read out · the payment is being processed',
        taken: 'Read out · paid',
        playedRefunded: 'Read out · refunded in full',
        playedNotTaken: 'Read out · nothing was taken',
        playedUnconfirmed: 'Read out · we couldn’t confirm whether the payment was taken',
      },
      greetingEndedMoney: {
        notInTime: 'Not read out in time · nothing was taken',
        notPlayed: 'Not read out · nothing was taken',
      },
      endedFree: {
        withdrawn: 'You took it back',
        notPlayed: 'Not played',
        nightEnded: 'Not played · the night ended',
        notInTime: 'Not played in time',
      },
      greetingEndedFree: {
        notPlayed: 'Not read out',
        nightEnded: 'Not read out · the night ended',
        notInTime: 'Not read out in time',
      },
      greetingReleasedNotInTime: (minutes) =>
        `It was not read out within ${minutes} minutes, so we released the money. It was only held, never taken.`,
      withdraw: 'Withdraw request',
      withdrawing: 'Withdrawing…',
      another: 'Ask for another song',
      anotherGreeting: 'Send another greeting',
      unknownSong: 'Song',
      releasedNotInTime: (minutes) =>
        `It did not play within ${minutes} minutes, so we released the money. It was only held, never taken.`,
      released: 'The money was only held, never taken, and it has been released.',
      releasingNotInTime: (minutes) =>
        `It did not play within ${minutes} minutes, so we are releasing the money. It was only held, never taken.`,
      greetingReleasingNotInTime: (minutes) =>
        `It was not read out within ${minutes} minutes, so we are releasing the money. It was only held, never taken.`,
      releasing: 'The money was only held, never taken, and it is being released.',
      moneyNote: {
        notCharged:
          'Your card will not be charged. Any amount your bank reserved will be released.',
        bankReleases: 'Any amount your bank reserved will be released.',
        askStaff: 'If you have a question, ask the staff.',
        paused: 'Card payments are paused right now. Nothing was charged.',
        pausedHeld:
          'Card payments are paused right now. Nothing was charged. If your bank shows the amount as pending, it drops off within a few days.',
        beingChecked: 'Your payment is being checked. Do not pay again. Ask the staff.',
      },
      joined: 'This song was already asked for, so you joined that request.',
    },
    queue: {
      title: 'Tonight’s queue',
      empty: 'Nobody has asked for a song yet.',
      withDj: 'With the DJ now.',
      place: (place) => `Number ${place} in the queue.`,
      freeRow: 'Free. It waits behind every paid request.',
      wanted: (count) => (count === 1 ? '1 guest wants it.' : `${count} guests want it.`),
      support: 'Ask for it too',
      supporting: 'Sending…',
      supportSong: (title, artist) => `Ask for it too: ${title} by ${artist}`,
      supportPaid: (price) => `Ask for it too, ${price}`,
      supportSongPaid: (title, artist, price) => `Ask for it too, ${price}: ${title} by ${artist}`,
      supportFree: 'Ask for it too, free',
      supportSongFree: (title, artist) => `Ask for it too, free: ${title} by ${artist}`,
      mine: 'You already asked for this song.',
      hintPriced:
        'Each song’s button says what asking for it costs. The more guests ask for a song, the higher it goes in the queue.',
      hintMixed:
        'Each song’s button says what asking for it costs. Paid songs go ahead of free ones. The more guests ask for a song, the higher it goes in the queue.',
      hintFree: 'The more guests ask for a song, the higher it goes in the queue.',
      more: (count) => `And ${count} more waiting.`,
    },
    report: {
      button: 'Report a problem',
      heading: 'What went wrong?',
      reasons: {
        song: 'My song didn’t play',
        greeting: 'My greeting wasn’t read out, or was read wrong',
        money: 'Money was taken when it shouldn’t have been',
        other: 'Something else',
      },
      close: 'Close',
      open: (reason) => `You reported: “${reason}”. The staff’s reply will show here.`,
      replied: 'The venue replied:',
      alreadyReported: 'You already reported this request. The reply will show here.',
    },
    source: {
      markAlt: 'developed with YouTube',
      termsBefore: 'By using song requests, you agree to be bound by the ',
      terms: 'YouTube Terms of Service',
      termsAfter: '.',
    },
    refusal: {
      not_taking: 'Song requests are closed right now.',
      song_on_cooldown: 'This song played a moment ago. Choose another one.',
      already_supporting: 'You already asked for this song. Choose another one.',
      free_limit_reached:
        'You already have as many free requests waiting as this venue allows. Wait until one reaches the DJ.',
      greetings_off: 'This venue doesn’t take greetings.',
      free_not_allowed:
        'This song can’t be asked for free right now. Ask for it at the price, or choose another one.',
      free_greeting_not_allowed: 'This venue doesn’t take free greetings.',
      attachment_settled:
        'That song’s request is already over, so it can’t be picked for your greeting. Your words are still here: choose another song, or send the greeting with no song.',
      // One line for both codes: to the guest the song simply cannot be picked, and which of the
      // two the command found is not their business (the second is unreachable from the screen).
      attachment_not_yours:
        'That song can’t be picked for your greeting. Choose one from the list.',
      attachment_not_a_song:
        'That song can’t be picked for your greeting. Choose one from the list.',
      // No number: the cap is a platform constant, and a number in prose rots when it moves.
      greeting_limit_reached:
        'You already have as many greetings waiting as you can. Send another once one of them is over.',
      no_price: 'This venue hasn’t set a price for this yet.',
      page_outdated: 'This page is out of date. Reload it and send again.',
      paying_unavailable: 'Paying isn’t available here right now, so paid requests can’t be taken.',
      unknown_song: 'We couldn’t find that song. Search again.',
      already_with_dj: 'It is with the DJ now, so it can’t be taken back.',
      request_settled: 'That request is already over.',
      rate_limited: 'Too many taps. Wait a minute and try again.',
      invalid_request: 'Check the name and the greeting, then try again.',
      unavailable: 'That did not go through. Check the connection and tap again.',
    },
  },
  legal: {
    privacy: 'Privacy',
    terms: 'Terms',
    venuePrivacy: 'Venue’s privacy notice',
  },
}

const BG: Strings = {
  lang: 'bg_BG',
  newBadge: 'Ново',
  askWaiter: 'Попитайте сервитьора',
  soldOut: 'Изчерпано',
  unavailable: 'Недостъпно',
  yes: 'Да',
  no: 'Не',
  fromPrice: (amount) => `от ${amount}`,
  scheduledFrom: (time) => `от ${time}`,
  scheduledTomorrow: (time) => `утре от ${time}`,
  scheduledOnDay: (day, time) => `${day} от ${time}`,
  units: { g: 'гр', kg: 'кг', ml: 'мл', l: 'л', cl: 'cl', pcs: 'бр.' },
  allergens: {
    gluten: 'Глутен',
    crustaceans: 'Ракообразни',
    eggs: 'Яйца',
    fish: 'Риба',
    peanuts: 'Фъстъци',
    soybeans: 'Соя',
    milk: 'Мляко',
    nuts: 'Ядки',
    celery: 'Целина',
    mustard: 'Синап',
    sesame: 'Сусам',
    sulphites: 'Сулфити',
    lupin: 'Лупина',
    molluscs: 'Мекотели',
  },
  dietary: {
    vegan: 'Веган',
    vegetarian: 'Вегетарианско',
    gluten_free: 'Без глутен',
    lactose_free: 'Без лактоза',
    halal: 'Халал',
    kosher: 'Кашер',
  },
  guest: {
    table: (label) => (/^\d+[A-Za-z]?$/.test(label) ? `Маса ${label}` : label),
    menu: 'Меню',
    language: 'Език',
    sections: 'Раздели на менюто',
    filters: 'Филтриране на менюто',
    filterIntro: 'Изберете един или повече етикети.',
    filterAll: 'Всички',
    filterDiet: 'Диета',
    filterTags: 'Етикети',
    noMatches: 'Нищо от менюто не отговаря на тези филтри.',
    clearFilters: 'Изчисти филтрите',
    more: 'Още',
    less: 'По-малко',
    allergens: 'Алергени',
    allergensTitle: 'Алергени',
    allergensHint: 'Тези кодове отбелязват алергените във всяка позиция.',
    footerTitle: 'Информация за алергените',
    footerText:
      'Кодовете при всяка позиция обозначават алергените в нея. Попитайте персонала, ако имате алергия или съмнение.',
    allergensHintNames: 'Запълнената точка отбелязва какво съдържа позицията.',
    footerTextNames:
      'Имената при всяка позиция са алергените в нея. Попитайте персонала, ако имате алергия или съмнение.',
    close: 'Затвори',
    back: 'Обратно към менюто',
    layout: 'Изглед на менюто',
    layoutList: 'Списък',
    layoutOne: '1 колона',
    layoutTwo: '2 колони',
    loading: 'Менюто се зарежда',
    menuSchedule: (when) => `Менюто е ${when}`,
    notFoundTitle: 'Това меню не е налично',
    notFoundText: 'Проверете връзката или попитайте персонала за правилния код.',
    notPublishedTitle: 'Менюто още не е публикувано',
    notPublishedText: 'Моля, върнете се след малко.',
    loadFailedTitle: 'Менюто не можа да се зареди',
    loadFailedText: 'Проверете връзката си и опитайте отново.',
    retry: 'Опитайте отново',
  },
  services: {
    preview: 'Преглед',
    approx: 'прибл.',
    add: 'Добави',
    addNamed: (name) => `Добави ${name}`,
    increase: 'Още едно',
    decrease: 'Едно по-малко',
    quantity: 'Количество',
    required: 'Задължително',
    choiceMissing: 'Първо изберете тук.',
    optional: 'По избор',
    pickOne: 'Изберете 1',
    pickUpTo: (max) => `Изберете до ${max}`,
    pickAtLeast: (min) => `Изберете поне ${min}`,
    note: 'Бележка за кухнята',
    notePlaceholder: 'напр. без лук, сосът отделно',
    addToBag: 'Добави в поръчката',
    bag: 'Вашата поръчка',
    viewBag: 'Виж поръчката',
    emptyBag: 'Поръчката е празна. Добавете нещо от менюто.',
    remove: 'Премахни',
    edit: 'Промени',
    sendToKitchen: 'Изпрати към кухнята',
    estimateTotal: 'Общо (прибл.)',
    sent: 'Изпратено към кухнята',
    sentHint: 'Поръчката ви е получена.',
    sending: 'Поръчката се изпраща',
    sendReceived: 'Поръчката е получена. Чакаме кухнята да я потвърди.',
    sendFailedTitle: 'Поръчката не беше потвърдена',
    sendFailedHint:
      'Нищо не е изгубено: поръчката ви още е тук. Опитайте отново или попитайте сервитьора.',
    sendRejectedTitle: 'Кухнята не можа да приеме поръчката',
    sendRejectedHint: 'Поръчката ви още е тук. Попитайте сервитьора.',
    unavailableLine: 'Вече не е налично',
    unavailableHint: 'Премахнете артикулите, които вече не са налични, за да изпратите поръчката.',
    reference: (ref) => `Номер ${ref}`,
    retry: 'Опитай отново',
    bill: 'Сметка',
    tab: 'Сметката на масата',
    tabIntro: 'Всичко поръчано на тази маса — от приложението и от сервитьора.',
    emptyTab: 'Все още няма поръчки.',
    sentOrder: 'Поръчка',
    fromApp: 'От приложението',
    fromWaiter: 'От сервитьора',
    lineStatus: {
      received: 'Приета',
      preparing: 'Приготвя се',
      served: 'Сервирана',
      cancelled: 'Отменена',
    },
    tableTotal: 'Общо за масата',
    pay: 'Плати',
    callServer: 'Повикай сервитьор',
    callPrompt: 'Какво ви трябва?',
    bell: 'Сервитьор',
    kinds: {
      waiter: 'Повикай сервитьор',
      bill: 'Сметката, моля',
      ice: 'Лед',
      water: 'Вода',
      glasses: 'Чаши',
      clean_table: 'Почистване на масата',
      terminal: 'ПОС терминал',
    },
    kindWaiterTile: 'Друго',
    otherPlaceholder: 'Напишете от какво имате нужда',
    send: 'Изпрати',
    requesting: 'Заявката се изпраща',
    requestFailed: 'Заявката не стигна до екипа. Опитайте отново или повикайте сервитьора.',
    requestStates: {
      sent: { title: 'Заявката е изпратена', hint: 'Чакаме сервитьор да я потвърди.' },
      accepted: { title: 'Екипът получи заявката', hint: 'Може да продължите да разглеждате.' },
      on_the_way: {
        title: 'Сервитьор идва',
        hint: 'Може да продължите да разглеждате. Екипът е уведомен.',
      },
      done: { title: 'Повикването е прието', hint: 'Екипът се погрижи за заявката ви.' },
      cancelled: { title: 'Заявката е отменена', hint: 'Може да изпратите нова.' },
      rejected: { title: 'Екипът не можа да приеме заявката', hint: 'Попитайте сервитьора.' },
    },
    cancelRequest: 'Отмени заявката',
    newRequest: 'Изпрати друга заявка',
    payTitle: 'Плащане',
    tip: 'Бакшиш за екипа',
    total: 'Общо',
    nothingToPay: 'Няма какво да се плати',
    done: 'Към менюто',
    table: 'Маса',
    tableOrder: 'Поръчка на масата',
    emptyOrder: 'В поръчката на масата още няма нищо.',
    addMore: 'Добавете още от менюто.',
    saving: 'Записване…',
    removedNamed: (name) => `${name} е премахнато`,
    undo: 'Отмени',
    earlierOrder: 'Предишна поръчка',
    restore: 'Върни',
    orderFromWaiter: 'Поръчайте това от сервитьора',
    notUntilPaid: 'Не е поръчано, докато не се плати',
    sendAndPay: (amount) => `Изпрати и плати ${amount}`,
    otherItem: 'Друг артикул',
    heldLine: 'Плаща се',
    orderingPaused: 'Поръчките са спрени в момента, моля, поръчайте от сервитьор.',
    orderingClosed: 'Тази маса не е отворена за поръчки от телефон. Попитайте сервитьор.',
    lastOrdersAt: (time) => `Последни поръчки в ${time}`,
    orderingClosedTonight: 'Поръчките от телефон приключиха за тази вечер',
    billStayed: (table) =>
      `Сметката ви остана на ${table}. Попитайте сервитьора или сканирайте кода на новата маса.`,
    orderingOpensAt: (time) => `Поръчките от телефон започват в ${time}`,
    offline: 'Слаба връзка. Нищо ново не е изпратено още, продължаваме да опитваме.',
    locationConsent: (venue) =>
      `${venue} и Restro проверяват местоположението ви, за да могат само гостите на масата да виждат сметката ѝ и да поръчват към нея. Не се съхранява. Можете да спрете по всяко време и да поръчате от сервитьора.`,
    locationAllow: 'Разреши',
    locationNotNow: 'Не сега',
    locationChecking: 'Проверяваме местоположението ви…',
    locationFailed: 'Не успяхме да потвърдим, че сте в заведението.',
    locationWhy:
      'Телефонът ви не сподели точно местоположение или показа, че сте другаде. За да опитате отново, разрешете местоположението за тази страница и включете точното местоположение.',
    locationCallWaiter: 'Повикай сервитьор',
    locationOrderFromWaiter: 'Моля, поръчайте от сервитьора',
    locationCancel: 'Отказ',
    locationNeeded:
      'Разрешете местоположението, за да виждате и добавяте към поръчката и сметката на масата.',
    locationAllowAgain: 'Разреши местоположението',
    locationStop: 'Спри проверката на местоположението',
    sendLost:
      'В момента не можем да се свържем с Restro. Ако поръчката ви не се появи в сметката след няколко минути, моля, повикайте сервитьор.',
    callLost:
      'В момента не можем да се свържем с Restro. Ако никой не дойде след няколко минути, моля, обърнете се към сервитьор.',
    callTableNotOpen: 'Тази маса не е отворена за телефони. Махнете на сервитьор.',
    sendItems: (count) => (count === 1 ? 'Изпрати 1 артикул' : `Изпрати ${count} артикула`),
    sendingNow: 'Изпраща се…',
    beingSent: 'Изпраща се',
    sentAdded: 'Добавено към сметката ви',
    sentUnpaid: 'Поръчано, без плащане: платете на сервитьора',
    sentAwaitingApproval: 'Чака бара да я приеме',
    sentNotSent: 'Не успяхме да изпратим поръчката ви, моля, повикайте сервитьор.',
    sentNotSentPaused: 'Поръчките са спрени, моля, повикайте сервитьор.',
    sentNotSentFirstItem:
      'Помолете сервитьора да маркира първия ви артикул, после изпратете отново.',
    sentUnconfirmed: (ref) => `Непотвърдено: покажете ${ref} на сервитьора`,
    showWaiter: 'Покажете това на сервитьора',
    showWaiterClose: 'Затвори',
    itemUnavailableNamed: (name) => `${name} вече не е налично. Премахнете го и изпратете отново.`,
    duplicateAsk: (minutes) =>
      minutes < 1
        ? 'Същото като преди малко. Да изпратим ли още едно?'
        : minutes === 1
          ? 'Същото като преди 1 минута. Да изпратим ли още едно?'
          : `Същото като преди ${minutes} минути. Да изпратим ли още едно?`,
    sendAnother: 'Изпрати още едно',
    duplicateCancel: 'Отказ',
    lineSoldOut: 'Изчерпано',
    sendOthers: (count) => `Изпрати останалите ${count}`,
    notesAtStaff: 'Алергии или специални желания? Кажете на персонала.',
    sentNotSentOutOfStock:
      'Нищо не беше изпратено: нещо се изчерпа. Изпратете останалото, когато сте готови.',
    pricesChanged: (count) => (count === 1 ? 'Променена цена' : 'Променени цени'),
    priceChangedLine: (item, was, now) => `${item}: ${was} → ${now}`,
    priceChangedRead: (item, was, now) => `${item}: беше ${was}, сега ${now}`,
    sendNewPrices: (count) => (count === 1 ? 'Изпрати с новата цена' : 'Изпрати с новите цени'),
    refusals: {
      order_changed: 'Някой на масата промени това. Ето последната поръчка.',
      line_held: 'Това се плаща и вече не може да се променя.',
      undo_expired: 'Твърде късно е за отмяна.',
      order_full: 'Поръчката е пълна. Изпратете я или премахнете нещо.',
      quantity_limit: 'Един ред не може да побере повече.',
      stale_action: 'Това пристигна твърде късно. Опитайте отново.',
      rate_limited: 'Малко по-бавно, моля.',
      table_not_open: 'Тази маса не е отворена за поръчки от телефон. Попитайте сервитьор.',
      calls_off: 'Повикването на сервитьор от телефона е изключено тук. Попитайте сервитьора.',
      kind_not_offered: 'Това не може да се поиска от телефона тук. Попитайте сервитьора.',
      code_retired: 'Този код на маса вече не се използва. Сканирайте отново кода на масата.',
      location_needed: 'Разрешете местоположението, за да поръчвате към сметката.',
      location_failed: 'Не успяхме да потвърдим, че сте в заведението.',
      human_check: 'Не успяхме да проверим заявката. Опитайте отново.',
      ordering_paused: 'Поръчките са спрени, моля, повикайте сервитьор.',
      ordering_closed: 'Поръчките от телефон са затворени в момента. Моля, поръчайте от сервитьор.',
      menu_unavailable: 'Менюто се обновява. Опитайте отново след малко.',
      order_empty: 'Още няма какво да се изпрати.',
      item_unavailable: 'Нещо от поръчката ви вече не е налично. Премахнете го и изпратете отново.',
      order_from_waiter: 'Нещо от поръчката ви трябва да поръчате от сервитьора.',
      needs_first_item: 'Помолете сервитьора да маркира първия ви артикул, после изпратете отново.',
      duplicate_order: 'Масата ви изпрати същата поръчка преди малко.',
      guard_tripped: 'Помолете сервитьора да приеме тази поръчка.',
      over_phone_limit: 'Тази поръчка е над лимита за поръчки от телефон. Сервитьорът ще я приеме.',
      paying_not_offered: 'За да платите, попитайте сервитьора.',
      paying_paused: 'Плащането с карта е спряно в момента. Попитайте сервитьора.',
      being_paid: 'Някой вече плаща този ред.',
      table_busy: 'Други на масата ви плащат в момента. Опитайте отново след минута.',
      bill_changed: 'Сметката ви се промени, откакто я отворихте.',
      table_not_read:
        'Сметката на една от масите не може да се прочете в момента. Опитайте отново след малко.',
      ask_waiter_to_split: 'Помолете сервитьора да раздели сметката.',
      turnstile: 'Не успяхме да проверим заявката. Опитайте отново.',
      sitting_ended:
        'Посещението ви на тази маса приключи. Ако сте още тук, сканирайте кода отново.',
      too_late: 'Вече е късно за отказ: плащането се обработва.',
      unknown_payment: 'Не намираме това плащане. Попитайте сервитьора.',
      // Martin 10-29.
      tip_not_offered: 'В момента не може да се добави бакшиш. Платете без бакшиш.',
      share_not_offered:
        'Тук сумата не може да се разделя. Платете цялата сметка или попитайте сервитьора.',
      // D180.
      prepayment_reserved: 'Компанията ви има предплащане. Помолете сервитьора за сметката.',
      // D222.
      price_changed:
        'Нищо не беше изпратено: има променена цена. Прегледайте поръчката и я изпратете отново.',
      page_outdated: 'Страницата не е актуална. Презаредете я и изпратете отново.',
      share_over: 'Общото плащане вече приключи. Отворете сметката отново.',
      share_covered: 'Частите на останалите вече покриват цялата сума. Нищо не е таксувано.',
      not_built: 'Това още не е налично.',
    },
    refusedOther: 'Не се получи. Опитайте отново.',
    songMoney: {
      held: 'Запазена сума · още нищо не е взето',
      settling: 'Пусната · плащането се обработва',
      taken: 'Пусната · платено',
      playedRefunded: 'Пусната · сумата е върната изцяло',
      playedNotTaken: 'Пусната · нищо не е взето',
      notPlayed: 'Не е пусната · нищо не е взето',
      withdrawn: 'Оттеглихте заявката · нищо не е взето',
      notInTime: 'Не е пусната навреме · нищо не е взето',
      nightEnded: 'Вечерта свърши · нищо не е взето',
      notCompleted: 'Плащането не беше завършено · нищо не е взето',
      sameCard:
        'С тази карта тази песен вече е поискана, затова нищо не е взето. За да я поискате и вие, платете с друга карта.',
      playedUnconfirmed: 'Пусната · не успяхме да потвърдим дали плащането е взето',
      unconfirmed: 'Не успяхме да потвърдим дали плащането е взето',
    },
    paying: {
      billTitle: 'Сметката на масата',
      updated: (seconds) => `Обновено преди ${seconds} сек.`,
      stale: (seconds) => `Не е актуална · обновена преди ${seconds} сек.`,
      sentOrderPending: 'Последната поръчка още влиза в сметката',
      beingPaid: 'Плаща се',
      leftToPay: 'За плащане',
      groupTitle: 'Сметката на групата',
      yourTable: 'Вашата маса',
      tableUpdating: 'Обновява се',
      groupLeftToPay: 'За плащане, цялата група',
      groupNotFinal: 'Не е окончателна: една маса още се обновява',
      wholeTable: 'Цялата маса',
      tableNotRead:
        'Сметката на тази маса не може да се прочете в момента, затова още не може да се плати.',
      oneTableAtATime: 'Тук всяка маса плаща своята сметка: вие плащате за вашата маса.',
      emptyBill: 'Все още няма нищо в сметката',
      payOpen: 'Плати',
      askWaiterToPay: 'За да платите, попитайте сервитьора.',
      pickTitle: 'Какво плащате?',
      wholeBill: 'Цялата сметка',
      tipLabel: 'Бакшиш: отива за заведението',
      tipOther: 'Друга сума',
      yourItems: 'Избрано',
      prepaidAtBooking: 'Предплатено при резервацията',
      tip: 'Бакшиш',
      total: 'Общо',
      payX: (amount) => `Плати ${amount}`,
      confirmX: (amount) => `Потвърди ${amount}`,
      legalPrices: 'Цените са в EUR с ДДС. Рекламации и връщане на пари: заведението.',
      legalProcessor: (processor, venue) => `Плащането се обработва от ${processor} за ${venue}.`,
      legalDetailsLink: 'Данни за заведението',
      legalPrivacyLink: 'Поверителност',
      legalEik: (eik) => `ЕИК: ${eik}`,
      belowMinimum: (min) =>
        `Плащането с карта е от ${min}. Добавете артикул или попитайте сервитьора.`,
      notUpToDate: 'В момента не можем да прочетем сметката. Опитваме отново.',
      cardsPaused: 'Плащането с карта е спряно в момента. Попитайте сервитьора.',
      nothingPicked: 'Изберете поне един ред.',
      billBeingPaid: 'Сметката на масата се плаща в момента. Опитайте пак след малко.',
      settling: 'Обновява се',
      settlingNote: 'Плащането мина. Сметката се обновява.',
      nothingOwed: 'По тези редове няма нищо за плащане. Попитайте сервитьора.',
      payFirstBelowMinimum: 'Сметката ви е под минимума за плащане с карта',
      payCash: 'Плати в брой',
      payFirstBusy: 'В момента върви друго плащане, опитайте пак след малко',
      inProgress: 'Има текущо плащане, докоснете за да го видите',
      sameQuestion: (minutes) => `Същата сума като преди ${minutes} мин. Да платите ли отново?`,
      sameYes: 'Да, плати',
      sameNo: 'Назад',
      preparing: 'Подготвяме сметката ви…',
      payLater: 'Плати по-късно',
      waiting: 'Обработваме плащането…',
      paid: 'Платено',
      refundedInFull:
        'Цялата сума е върната на картата ви. Ако остава нещо за плащане, персоналът ще ви каже.',
      paidNumber: 'Номер на плащането',
      paidTwice:
        'Сметката е платена два пъти и заведението трябва да ви върне плащането с карта. Запазете този номер.',
      paidReceipt: 'Покажете този номер на сервитьора. Сервитьорът ще ви донесе касовата бележка.',
      receiptEmail: 'Касова бележка по имейл (по желание)',
      emailInvalid: 'Проверете имейл адреса',
      paidReceiptEmailed: (email) =>
        `Покажете този номер на сервитьора. Касовата бележка е изпратена на ${email}.`,
      paidReceiptRequested: (email) =>
        `Покажете този номер на сервитьора. Поискахте касова бележка на ${email}.`,
      paidInApp: 'Платено в приложението',
      paidRefundSending: 'Не е сервирано · връщането се изпраща',
      paidRefunded: 'Не е сервирано · върнато',
      paidRefundFailed: 'Не е сервирано · моля, идете до бара',
      confirmTitle: 'Потвърждение за плащане',
      paidByCard: 'Платено с карта',
      confirmNotReceipt:
        'Това не е касова бележка. Касовата бележка за плащането ви носи сервитьорът.',
      confirmReceiptEmailed: (email) =>
        `Това не е касова бележка. Касовата бележка е изпратена на ${email}.`,
      confirmReceiptRequested: (email) =>
        `Това не е касова бележка. Поискахте касова бележка на ${email}.`,
      confirmSave: 'Запази',
      confirmSaveFailed: 'Не успяхме да запазим. Опитайте отново.',
      backToBill: 'Към сметката',
      checkingTitle: 'Заведението проверява плащането',
      checkingBody: 'Не е нужно да правите нищо. Ако имате въпрос, повикайте сервитьор.',
      stopped: {
        checkingTitle: 'Плащането ви се проверява',
        checkingBody: 'Не плащайте отново. Попитайте сервитьора.',
        pending: 'Ако банката ви показва сумата като чакаща, тя ще изчезне до няколко дни.',
        charged: (amount) =>
          `Картата ви е таксувана с ${amount}. Покажете това на сервитьора. Не плащайте тази част отново.`,
      },
      ended: {
        busy: 'Плащането в приложението е заето. Опитайте след минута или повикайте сервитьор.',
        paying_paused:
          'Плащането с карта е спряно в момента. Картата ви не е таксувана. Попитайте сервитьора.',
        check_failed:
          'Сметката се промени точно преди плащането. Картата ви не е таксувана. Проверете сметката и опитайте отново.',
        isolate_refused:
          'Не успяхме да подготвим плащането. Картата ви не е таксувана. Попитайте сервитьора.',
        no_receipt:
          'Плащането не беше завършено. Картата ви не е таксувана. Ако банката е запазила сума, тя ще бъде освободена.',
        expired: 'Времето изтече. Картата ви не е таксувана.',
        // Martin 10-29: the guest's own cancel, the pay-first release reasons, paying switched
        // off, and a pay-first sent order that reached the till and ended "No receipt".
        cancelled: 'Плащането е отменено. Картата ви не е таксувана.',
        enter_refused:
          'Не успяхме да изпратим поръчката. Картата ви не е таксувана. Моля, повикайте сервитьор.',
        item_unavailable:
          'Нещо се изчерпа, затова нищо не е изпратено и картата ви не е таксувана. Платете останалото, когато сте готови.',
        price_changed:
          'Има променена цена, затова нищо не е изпратено и картата ви не е таксувана. Прегледайте поръчката и я изпратете отново.',
        paying_off: 'За да платите, попитайте сервитьора.',
        pay_first_unpaid:
          'Картата ви не е таксувана. Поръчката е приета, сервитьорът ще вземе плащането.',
        pay_first_access_lost:
          'Картата ви не е таксувана. Поръчката е приета, сервитьорът ще вземе плащането. Ако банката е запазила сума, тя ще бъде освободена.',
        other:
          'Не успяхме да подготвим плащането. Картата ви не е таксувана. Попитайте сервитьора.',
      },
      endedBelowMinimum: (min) =>
        `Плащането с карта е от ${min} нагоре. Картата ви не е таксувана. Добавете артикул или попитайте сервитьора.`,
      rateLimited: 'Твърде много опити. Изчакайте малко и опитайте отново.',
      tipTooBig: 'Бакшишът не може да е повече от сумата за плащане.',
      cardFormFailed: 'Формата за карта не се зареди. Опитайте отново или попитайте сервитьора.',
      share: {
        splitAmount: 'Раздели сумата',
        leavingEarly: 'Тръгвате преди останалите? Изберете своите артикули и ги платете сега.',
        partTitle: 'Твоята част',
        amountLabel: 'Сума',
        rest: 'Останалото',
        title: 'Плащате заедно',
        progress: (covered, total, left) => `Събрани ${covered} от ${total} · остават ${left}`,
        holdNote: 'Запазено на картата ви, таксува се само когато сметката е покрита.',
        minutesLeft: (minutes) => `Остават ${minutes} мин`,
        timeUp: 'Времето изтече',
        backToShare: 'Обратно към общото плащане',
        takeBack: 'Вземи частта си обратно',
        showOthers: 'Покажи на останалите',
        invite: 'Останалите сканират този код или отварят връзката, за да платят своята част.',
        waiting: 'Вашата част е готова. Изчакваме останалите.',
        closing: 'Цялата сума е събрана. Сметката се плаща…',
        releasing: 'Частта ви се връща…',
        settled: 'Сметката е платена.',
        nothingCharged: 'Нищо не е таксувано.',
        expired: 'Времето изтече. Нищо не е таксувано.',
        billChanged: 'Сметката се промени. Нищо не е таксувано.',
        refunded:
          'Общото плащане приключи и сметката остава отворена. Всяка карта, която е платила, получава цялата сума обратно.',
        refundFailed:
          'Картата ви е таксувана, но не успяхме да върнем сумата. Помолете персонала да ви я върне.',
        refundUnknown:
          'Картата ви е таксувана. Не успяхме да потвърдим дали сумата е върната. Моля, попитайте персонала.',
        shortOfCard:
          'Едно плащане с карта не мина, останалите карти са платили. Платете остатъка, за да приключите.',
        startAgain: 'Започни отначало',
        aboveShare: (left) => `Остават само ${left}.`,
        smallestCard: (min) => `Най-малкото плащане с карта е ${min}.`,
        restBelowMinimum: (min) => `Така ще остане по-малко от ${min} за останалите.`,
      },
      payAgain: 'Плати отново',
      locationTitle: 'Сметката се вижда само на масата',
      locationBody:
        'Разрешете местоположение, за да знаем, че сте на масата. Иначе сервитьорът ще ви каже сумата.',
      allowLocation: 'Разреши местоположение',
      callWaiter: 'Повикай сервитьор',
    },
  },
  booking: {
    prepaymentChanged: {
      title: 'Предплащането е променено',
      line: (was, now) => `${was} → ${now}`,
      read: (was, now) => `Беше ${was}, сега ${now}`,
      back: 'Назад',
      none: 'Без предплащане',
    },
    title: 'Резервирайте маса',
    intro: 'Заявете маса за една вечер. Клубът ще прегледа заявката и ще ви отговори по имейл.',
    night: 'Вечер',
    closedMark: (label) => `${label} (затворено)`,
    partySize: 'Брой гости',
    name: 'Име',
    phone: 'Телефон',
    email: 'Имейл',
    note: 'Бележка (по желание)',
    send: 'Изпрати заявката',
    sending: 'Изпраща се…',
    noNights: 'В момента няма вечер за резервация. Обадете се на клуба, за да заявите маса.',
    sentTitle: 'Заявката ви е при клуба',
    sentText: 'Клубът ще я прегледа и ще ви изпрати имейл.',
    offTitle: 'Без онлайн резервации',
    offText: 'Този клуб не приема онлайн резервации. Обадете се на клуба или попитайте на входа.',
    unavailableTitle: 'Онлайн резервациите не са достъпни',
    unavailableText: 'Тази страница не приема резервации. Обадете се на клуба, за да заявите маса.',
    area: 'Зона',
    areaPick: 'Изберете зона',
    spots: 'Вашето място',
    spotsHint: 'Докоснете свободно място, за да го изберете. Може да изберете повече от едно.',
    spotsChecking: 'Проверяваме кои места са свободни…',
    spotFree: 'свободно',
    spotTaken: 'заето',
    spotPicked: 'избрано',
    spotSeats: (seats) => (seats === 1 ? '1 място' : `${seats} места`),
    spotsPicked: (names) => `Избрани: ${names}`,
    noSpotPicked: 'Без избрано място: клубът ще ви настани.',
    confirmedTitle: 'Резервацията ви е потвърдена',
    confirmedText: 'Мястото е запазено за вас. Ще получите имейл.',
    prepayment: {
      title: 'Предплащане',
      amount: (amount) => `Клубът иска предплащане от ${amount}.`,
      receiptEmail: 'Изпратете ми касовата бележка по имейл',
      hold: (amount) => `Задръж ${amount} по картата ми`,
      preparing: 'Подготвяме формата за карта…',
      formText: 'Сега сумата само се задържа по картата ви. Взема се, когато клубът потвърди.',
      formFailed: 'Формата за карта не се зареди. Опитайте отново след малко.',
      held: (amount) =>
        `По картата ви са задържани ${amount}. Сумата се взема само когато клубът потвърди.`,
      taken: (amount) => `Предплащането от ${amount} е взето.`,
      refunded: (amount) =>
        `Предплащането от ${amount} е върнато изцяло. Обадете се на клуба, ако е нужно.`,
      released: 'Нищо не е взето от картата ви.',
      notTaken: 'Предплащането не беше взето. Клубът ще ви пише.',
      notCharged:
        'Предплащането не беше взето. Ако банката е задържала сумата, тя ще бъде освободена. Клубът ще ви пише.',
      checking: 'Не успяхме да потвърдим дали предплащането е взето. Клубът ще ви пише.',
      chargedLate:
        'Предплащането е взето от картата ви. Не плащайте отново. Обадете се на клуба, ако е нужно.',
      stopped: {
        paused: 'Плащането с карта в момента е спряно. Резервацията ви още не е платена.',
        held: (amount) =>
          `По картата ви са задържани ${amount}. Още нищо не е взето. Сумата все още може да бъде взета за тази резервация.`,
        checking:
          'Плащането ви се проверява. Не плащайте отново. Обадете се на клуба, ако е нужно.',
      },
    },
    refusals: {
      booking_off:
        'В момента клубът не приема онлайн резервации. Обадете се на клуба, за да заявите маса.',
      closed_night: 'Клубът е затворен тази вечер. Изберете друга вечер или се обадете на клуба.',
      outside_hours: 'Клубът не работи тази вечер. Изберете друга вечер.',
      too_far:
        'Тази вечер е твърде далеч напред. Изберете по-близка вечер или се обадете на клуба.',
      night_passed: 'Тази вечер вече мина. Изберете друга вечер.',
      invalid_phone: 'Проверете телефонния номер.',
      human_check: 'Не успяхме да проверим, че сте човек. Опитайте отново.',
      rate_limited: 'Малко по-бавно, моля.',
      invalid_request: 'Проверете формата и опитайте отново.',
      too_large: 'Проверете формата и опитайте отново.',
      unavailable: 'Заявката не беше изпратена. Опитайте отново след малко.',
      spot_taken: 'Някой току-що зае това място. Изберете друго от плана.',
      already_requested: 'Вече сте заявили тази вечер. Клубът ще ви пише.',
      page_outdated: 'Страницата не е актуална. Презаредете я и изпратете отново.',
    },
  },
  bookingLink: {
    title: 'Вашата резервация',
    night: 'Вечер',
    time: 'Час',
    partySize: 'Брой гости',
    spots: 'Места',
    state: 'Статус',
    states: {
      requested: 'Чака отговор от клуба',
      confirmed: 'Потвърдена',
      arrived: 'Посетена',
      cancelled: 'Отменена',
      declined: 'Клубът не можа да я приеме',
      ended: 'Вечерта мина',
    },
    cancel: 'Отменете резервацията',
    confirmText:
      'Да отменим ли резервацията? Клубът ще бъде уведомен. От линка това не може да се върне.',
    confirm: 'Да, отменете я',
    keep: 'Не, запазете я',
    cancelling: 'Отменя се…',
    cancelledText: 'Резервацията ви е отменена. Клубът е уведомен.',
    nightStarted: 'Вечерта вече започна. За промяна се обадете на клуба.',
    goneTitle: 'Тази резервация е минала',
    goneText: 'Този линк вече не отваря резервация. Обадете се на клуба, ако е нужно.',
    loadFailedText: 'Резервацията не се зареди. Опитайте отново след малко.',
    retry: 'Опитайте отново',
    prepaymentTitle: 'Предплащане',
    prepaymentText: (amount) => `Клубът иска предплащане от ${amount} за тази резервация.`,
    pay: 'Платете предплащането',
    payStarting: 'Отваря се формата за карта…',
    payFailed: 'Плащането не започна. Опитайте отново след малко.',
    refusals: {
      night_started: 'Вечерта вече започна. За промяна се обадете на клуба.',
      link_unknown: 'Този линк вече не отваря резервация. Обадете се на клуба, ако е нужно.',
      human_check: 'Не успяхме да проверим, че сте човек. Опитайте отново.',
      rate_limited: 'Малко по-бавно, моля.',
      invalid_request: 'Нещо се обърка. Опитайте отново.',
      too_large: 'Нещо се обърка. Опитайте отново.',
      unavailable: 'Отмяната не мина. Опитайте отново след малко.',
    },
  },
  songs: {
    priceChanged: {
      title: 'Цената е променена',
      line: (was, now) => `${was} → ${now}`,
      read: (was, now) => `Беше ${was}, сега ${now}`,
      back: 'Назад',
    },
    entry: 'Поискай песен',
    title: 'Заявки за песни',
    intro: 'Поискайте от диджея да пусне песен.',
    loadFailed: 'Страницата не се зареди. Проверете връзката и опитайте пак.',
    retry: 'Опитай пак',
    closed: {
      title: 'Заявките са спрени',
      text: 'В момента диджеят не приема заявки. Върнете се малко по-късно.',
    },
    off: {
      title: 'Тук няма заявки за песни',
      text: 'Това заведение не приема заявки за песни.',
    },
    unavailable: {
      title: 'Заявките за песни не са налични',
      text: 'Тази страница не приема заявки за песни.',
    },
    cannotPay: 'В момента плащането не е налично, затова не могат да се приемат заявки.',
    search: {
      label: 'Търсене на песен',
      placeholder: 'Песен или изпълнител…',
      hint: 'Въведете поне 3 букви.',
      searching: 'Търсене…',
      none: 'Няма намерени песни. Опитайте с друго изписване.',
      noHits: 'Няма намерени песни.',
      wider: 'Търси по-широко',
      failed: 'Търсенето не мина. Проверете връзката и опитайте пак.',
      closed: 'Заявките са спрени, затова няма какво да се търси.',
      narrowed: 'Тази вечер търсенето обхваща само песни, които вече са заявявани тук.',
      narrowedForNow: 'Засега търсенето обхваща само песни, които вече са заявявани тук.',
      choose: (title, artist) => `Избери ${title} на ${artist}`,
      results: 'Намерени песни',
      found: (count) => (count === 1 ? 'Намерена е 1 песен' : `Намерени са ${count} песни`),
    },
    decide: {
      title: 'Вашата заявка',
      change: 'Избери друга песен',
      price: (price) => `Заявка: ${price}`,
      free: 'Заявките тук са безплатни.',
      nameLabel: 'Вашето име (по желание)',
      nameHint: 'Диджеят го вижда. Оставете полето празно, за да останете анонимни.',
      emailLabel: 'Вашият имейл (по желание)',
      emailHint:
        'Диджеят не го вижда. Ако песента бъде пусната и сумата бъде взета, ще получите имейл, който потвърждава плащането. Адресът се използва само за този имейл.',
      emailInvalid: 'Проверете имейл адреса или оставете полето празно.',
      send: (price) => `Заяви за ${price}`,
      sendFree: 'Изпрати заявката',
      sending: 'Изпращане…',
      sameSong: 'Ако тази песен вече е заявена, се присъединявате към тази заявка.',
      kindLegend: 'Как искате да я заявите?',
      kindPaid: (price) => `Плати ${price}`,
      kindPaidHint: 'Минава пред всички безплатни заявки.',
      kindFree: 'Безплатно',
      kindFreeHint: 'Чака след всички платени заявки.',
      withDj: 'Тази песен вече е при диджея, така че да я поискате не струва нищо.',
      songCannotPay:
        'В момента плащането не е налично, затова тази песен не може да се заяви. Изберете друга.',
      withDjOffer: 'Искате ли да изпратите поздрав с нея?',
    },
    greetingOnly: {
      title: 'Изпрати поздрав',
      label: 'Вашият поздрав',
      hint: (price) => `Диджеят го проверява, преди да го прочете. Струва ${price}.`,
      hintFree: 'Диджеят го проверява, преди да го прочете.',
      send: (price) => `Изпрати поздрава за ${price}`,
      sendFree: 'Изпрати поздрава',
      songLabel: 'Песен към поздрава (по желание)',
      songNone: 'Без песен',
      songOption: (title, artist) => `${title} на ${artist}`,
      songHint:
        'Диджеят вижда коя песен сте избрали, но не може да обещае, че ще прочете поздрава ви с нея.',
      emailHint:
        'Диджеят не го вижда. Ако поздравът ви бъде прочетен и сумата бъде взета, ще получите имейл, който потвърждава плащането. Адресът се използва само за този имейл.',
    },
    hold: {
      rule: (minutes) =>
        `Нищо не се взема, докато диджеят не пусне песента ви. Дотогава сумата е запазена по картата ви, а ако минат ${minutes} минути без това, я освобождаваме.`,
      ruleGreeting: (minutes) =>
        `Нищо не се взема, докато диджеят не прочете поздрава ви. Дотогава сумата е запазена по картата ви, а ако минат ${minutes} минути без това, я освобождаваме.`,
    },
    card: {
      title: 'Довършете плащането',
      preparing: 'Подготвяме плащането…',
      text: 'Платете с карта, Apple Pay или Google Pay. Заявката влиза в опашката, щом сумата бъде запазена.',
      textGreeting:
        'Платете с карта, Apple Pay или Google Pay. Поздравът отива при диджея, щом сумата бъде запазена.',
      by: (time) => `Довършете до ${time}.`,
      pay: (price) => `Потвърди ${price}`,
      failed: 'Формата за картата не се зареди. Презаредете страницата и опитайте пак.',
    },
    mine: {
      title: 'Вашите заявки',
      withDj: 'При диджея е в момента.',
      place: (place) => `Вие сте на място ${place} в опашката.`,
      waiting: 'Чака в опашката.',
      played: 'Пусната. Благодарим, че я заявихте.',
      greetingWaiting: 'Поздравът ви е при диджея.',
      greetingTitle: 'Вашият поздрав',
      greetingSong: (title) => `Избрана песен: ${title}`,
      greetingRead: 'Диджеят прочете поздрава ви.',
      greetingMoney: {
        settling: 'Прочетен · плащането се обработва',
        taken: 'Прочетен · платено',
        playedRefunded: 'Прочетен · сумата е върната изцяло',
        playedNotTaken: 'Прочетен · нищо не е взето',
        playedUnconfirmed: 'Прочетен · не успяхме да потвърдим дали плащането е взето',
      },
      greetingEndedMoney: {
        notInTime: 'Не е прочетен навреме · нищо не е взето',
        notPlayed: 'Не е прочетен · нищо не е взето',
      },
      endedFree: {
        withdrawn: 'Оттеглихте заявката',
        notPlayed: 'Не е пусната',
        nightEnded: 'Не е пусната · вечерта свърши',
        notInTime: 'Не е пусната навреме',
      },
      greetingEndedFree: {
        notPlayed: 'Не е прочетен',
        nightEnded: 'Не е прочетен · вечерта свърши',
        notInTime: 'Не е прочетен навреме',
      },
      greetingReleasedNotInTime: (minutes) =>
        `Не беше прочетен в рамките на ${minutes} минути, затова освободихме сумата. Беше само запазена, не е взета.`,
      withdraw: 'Оттегли заявката',
      withdrawing: 'Оттегляне…',
      another: 'Заяви друга песен',
      anotherGreeting: 'Изпрати друг поздрав',
      unknownSong: 'Песен',
      releasedNotInTime: (minutes) =>
        `Не беше пусната в рамките на ${minutes} минути, затова освободихме сумата. Беше само запазена, не е взета.`,
      released: 'Сумата беше само запазена, не е взета, и вече е освободена.',
      releasingNotInTime: (minutes) =>
        `Не беше пусната в рамките на ${minutes} минути, затова освобождаваме сумата. Беше само запазена, не е взета.`,
      greetingReleasingNotInTime: (minutes) =>
        `Не беше прочетен в рамките на ${minutes} минути, затова освобождаваме сумата. Беше само запазена, не е взета.`,
      releasing: 'Сумата беше само запазена, не е взета, и сега се освобождава.',
      moneyNote: {
        notCharged:
          'Картата ви няма да бъде таксувана. Ако банката е запазила сума, тя ще бъде освободена.',
        bankReleases: 'Ако банката е запазила сума, тя ще бъде освободена.',
        askStaff: 'Ако имате въпрос, попитайте персонала.',
        paused: 'Плащането с карта в момента е спряно. Нищо не е таксувано.',
        pausedHeld:
          'Плащането с карта в момента е спряно. Нищо не е таксувано. Ако банката ви показва сумата като чакаща, тя ще изчезне до няколко дни.',
        beingChecked: 'Плащането ви се проверява. Не плащайте отново. Попитайте персонала.',
      },
      joined: 'Тази песен вече е заявена, затова се присъединихте към тази заявка.',
    },
    queue: {
      title: 'Опашката тази вечер',
      empty: 'Още никой не е заявил песен.',
      withDj: 'При диджея е в момента.',
      place: (place) => `На място ${place} в опашката.`,
      freeRow: 'Безплатна. Чака след всички платени заявки.',
      wanted: (count) => (count === 1 ? '1 гост я иска.' : `${count} гости я искат.`),
      support: 'Поискай я',
      supporting: 'Изпращане…',
      supportSong: (title, artist) => `Поискай я: ${title} на ${artist}`,
      supportPaid: (price) => `Поискай я за ${price}`,
      supportSongPaid: (title, artist, price) => `Поискай я за ${price}: ${title} на ${artist}`,
      supportFree: 'Поискай я безплатно',
      supportSongFree: (title, artist) => `Поискай я безплатно: ${title} на ${artist}`,
      mine: 'Вече поискахте тази песен.',
      hintPriced:
        'Бутонът на всяка песен казва колко струва да я поискате. Колкото повече гости искат една песен, толкова по-напред е тя в опашката.',
      hintMixed:
        'Бутонът на всяка песен казва колко струва да я поискате. Платените песни са пред безплатните. Колкото повече гости искат една песен, толкова по-напред е тя в опашката.',
      hintFree: 'Колкото повече гости искат една песен, толкова по-напред е тя в опашката.',
      more: (count) => `И още ${count} в опашката.`,
    },
    report: {
      button: 'Съобщи за проблем',
      heading: 'Какво се обърка?',
      reasons: {
        song: 'Песента ми не беше пусната',
        greeting: 'Поздравът ми не беше прочетен или беше прочетен грешно',
        money: 'Взеха ми пари, а не трябваше',
        other: 'Нещо друго',
      },
      close: 'Затвори',
      open: (reason) => `Съобщихте: „${reason}“. Отговорът на персонала ще се появи тук.`,
      replied: 'Заведението отговори:',
      alreadyReported: 'Вече съобщихте за тази заявка. Отговорът ще се появи тук.',
    },
    source: {
      markAlt: 'developed with YouTube',
      termsBefore: 'Като използвате заявките за песни, вие се съгласявате да бъдете обвързани от ',
      terms: 'Условията за ползване на YouTube',
      termsAfter: '.',
    },
    refusal: {
      not_taking: 'В момента заявките са спрени.',
      song_on_cooldown: 'Тази песен току-що беше пусната. Изберете друга.',
      already_supporting: 'Вече поискахте тази песен. Изберете друга.',
      free_limit_reached:
        'Вече имате толкова безплатни заявки в изчакване, колкото позволява заведението. Изчакайте някоя от тях да стигне до диджея.',
      greetings_off: 'Заведението не приема поздрави.',
      free_not_allowed:
        'Тази песен не може да се заяви безплатно в момента. Заявете я на цената или изберете друга.',
      free_greeting_not_allowed: 'Заведението не приема безплатни поздрави.',
      attachment_settled:
        'Заявката за тази песен вече приключи, затова не може да бъде избрана за поздрава ви. Текстът ви е още тук: изберете друга песен или изпратете поздрава без песен.',
      attachment_not_yours:
        'Тази песен не може да бъде избрана за поздрава ви. Изберете от списъка.',
      attachment_not_a_song:
        'Тази песен не може да бъде избрана за поздрава ви. Изберете от списъка.',
      greeting_limit_reached:
        'Вече имате максималния брой чакащи поздрави. Изпратете нов, щом някой от тях приключи.',
      no_price: 'Заведението още не е определило цена за това.',
      page_outdated: 'Страницата не е актуална. Презаредете я и изпратете отново.',
      paying_unavailable:
        'В момента плащането не е налично, затова не могат да се приемат платени заявки.',
      unknown_song: 'Не намерихме тази песен. Потърсете отново.',
      already_with_dj: 'Вече е при диджея, затова не може да се оттегли.',
      request_settled: 'Тази заявка вече приключи.',
      rate_limited: 'Твърде много натискания. Изчакайте минута и опитайте пак.',
      invalid_request: 'Проверете името и поздрава и опитайте пак.',
      unavailable: 'Не мина. Проверете връзката и натиснете пак.',
    },
  },
  legal: {
    privacy: 'Поверителност',
    terms: 'Условия',
    venuePrivacy: 'Поверителност на заведението',
  },
}

/** The words for a locale: Bulgarian for `bg_BG`, English for every other. */
export function stringsFor(locale: Locale): Strings {
  return locale === 'bg_BG' ? BG : EN
}
