# Restro

Restro turns a venue's menu into a page guests open on their phone from a QR code. This glossary is the project's own language: one word per concept, for docs, briefs, code names and interface text.

## Organisations and venues

**Organisation**:
The business that uses Restro. It owns venues, POS instances and domains.
_Avoid_: tenant, account, company

**Venue**:
One place guests visit, with its own menus, areas, tables and guest address.
_Avoid_: location, club, restaurant, store
_Interface_: "Venue" / „заведение“.

**Source**:
Where a venue's items come from: one POS instance, or by hand. Fixed when the venue is created.
_Avoid_: menu source (that is the POS root a menu reads from)

**POS venue**:
A venue whose items come from a POS. Restro may hide, rename, reorder, regroup and enrich them, but never creates, deletes or re-prices them.
_Avoid_: barsy venue, till venue, synced venue

**Hand-made venue**:
A venue with no POS, whose menus Restro's users build and fully control. "By hand" is the source a hand-made venue is created with.
_Avoid_: by-hand venue, Restro venue, manual venue

**Module**:
A part of what a venue does that it can have or not: Ordering, Reservations, Song requests (D155). Each has its screens, its entries in the venue's side menu (D217), its own Settings and its rights (D161, D156). The menu is not a module: every venue has it. A venue has **access** to a module (Restro's team gives it), and a module it has access to is **on** or **off** (the organisation's owner switches it), both in Venue › Settings › Модули (D210; `venues.settings.modules_opened`, written by `setOpenedModules`, and `venues.settings.modules`, written by `setModules`). Off means not shown and refused, and deletes nothing. A venue from before the switch reads with Ordering and Reservations on; a new venue starts with access to none. Interface: "Модул / Module"; code: `module`.
_Avoid_: feature base, add-on, feature (clashes with Guest feature); for access: open, unlocked, enabled

**Screen**:
One destination of the admin, opened from the sidebar: the Studio, the Table manager, Tonight, Reservations, a module's Settings (D161). A screen may have one row of views (Tonight › Log) or sections (Settings › Hours).
_Avoid_: tab (for a destination), page (a page is a route)

**Venue state**:
Draft (never published, or unpublished), Live, Archived, or Deleted.

**Archived**:
A venue an owner has removed but can still restore, for 30 days. Guests and the admin no longer see it.
_Avoid_: deleted (while it can still be restored), binned
_Interface (D76, D83)_: an owner "deletes" a venue, and the Settings page that lists the archived ones is "Deleted venues" (БГ „Изтрити заведения“). Keep those words: they are the decisions' own, and the page says that a venue stays restorable for 30 days until it is purged. "Delete permanently" is the button that purges it at once. Do not rename the page or the button to "Archived".

**Deleted**:
A venue that can no longer be restored: its own data has been purged.
_Avoid_: archived, removed

**Purge**:
The permanent erasure of an archived venue's own data, which makes it Deleted: 30 days after archiving, or at once when an owner deletes it permanently.
_Avoid_: hard delete, wipe

**Permission**:
One thing a person may do or see, named on its own ("Change prices", "Take a refund"). Permissions stand in groups, and every group belongs to an area such as Menu or Reservations. A person without it does not see the button and is refused if they try.
_Avoid_: right, access, capability (that is what a POS can do)
_Interface_: "Permission" / „Право“.

**Role**:
A named set of permissions that the organisation gives to people, for one venue, several, or the whole organisation. A person may have several, and they add up. Restro starts every organisation with some, which it changes and adds to; only Owner is fixed.
_Avoid_: profile, job title, group, access level
_Interface_: "Role" / „Роля“.

**Shared tablet**:
A tablet that belongs to a venue and to nobody in it, paired with a one-time code. Whoever does something that needs a name enters their PIN on it (D153). What it may do with nobody named is a role it holds (D212).
_Avoid_: bar tablet account, kiosk, terminal

**Passkey**:
A key a phone or computer makes and keeps behind its own lock (a fingerprint, a face, a PIN), with which its person signs in to Restro without a password (D212). Whoever has an email adds their own; anybody else's is made on their own phone with a one-time code.
_Avoid_: fingerprint login, biometric, token
_Interface_: "Passkey" / „Ключ за достъп“.

## POS and sync

**POS**:
The venue's own point-of-sale system (barsy, Mistral), which holds the items, prices and tables the venue actually sells from.
_Avoid_: till, cash register, ERP

**POS system**:
A kind of POS that Restro can connect to, such as barsy.
_Avoid_: vendor, provider

**Restro's cash desk**:
The place inside the venue's POS that the POS books Restro's orders to. The venue's admin assigns it to Restro's POS user, and its approval mode must match "Orders wait for the bar's approval" (D116, D120).
_Avoid_: каса, till
_Interface_: "Restro's cash desk" / „работното място на Restro“.

**Instance**:
One organisation's connection to one installation of a POS system, with its own credentials, settings and sync history.
_Avoid_: integration, connection, account

**Connector**:
Restro's adapter for one POS system: it reads that system's data and translates it into Restro's model.
_Avoid_: plugin, driver

**Sync**:
Reading a POS's current data into Restro. Sync only ever reads; it never writes into a POS.
_Avoid_: import, pull (on its own)

**Full read**:
A sync that reads everything the POS holds. Only a complete full read can conclude that an item was deleted in the POS.
_Avoid_: full pull, full sync

**Changes read**:
A sync that reads only what changed in the POS since the last read. It never concludes that an item was deleted; only a full read can.
_Avoid_: quick sync, incremental sync

**Layer**:
One origin of a stored value: the POS, a user's manual edit, an override, or an edition. Restro's layers can only make the menu more cautious than the POS.

## Menus

**Menu**:
A set of sections and items that a venue shows guests. A venue can have several.
_Avoid_: catalogue, card

**Live menu**:
The one menu a venue shows guests by default, unless an area or table has its own.
_Avoid_: main menu, default menu

**Section**:
A named group of items inside a menu.
_Avoid_: category (the POS's word), group

**Item**:
Something on a menu a guest can see, usually with a price.
_Avoid_: product, article, dish, drink

**Item schema**:
The set of fields an item can have, such as name, description, price, photo and allergens.
_Avoid_: template, style (those are the phone design)

**Placement**:
An item's membership of a section and its position there. Placements are layout, kept apart from what an item is.

**Mapper**:
Restro's own arrangement of a POS venue's sections and items over the POS's structure: order, grouping, hidden entries, own sections.

**Dictionary**:
Restro's own texts written over a POS's names.
_Avoid_: translations (for this specific overlay)

**Enrichment**:
What Restro adds to an item beyond the POS's data: texts, photos, tags, allergens.

**Tag**:
A venue-defined label on an item, such as a dietary label, shown to guests.
_Avoid_: badge, label (on its own)

**Attribute** (атрибут):
A field a venue adds to its items beside the fixed ones, such as country or grape: a name in every language, and a text under it on an item. It belongs to one venue and serves all its menus; guests see it, or only staff do. Abv, portion and allergens are fixed fields, not attributes.
_Avoid_: custom field, property, column (a column is the file's)

**Sold out**:
An item the POS stopped selling, or a manager marked sold out for tonight; guests do not see it until it is back on sale (D131).
_Avoid_: unavailable, out of stock

**Hidden**:
An item or section guests do not see at all.

## Publishing and design

**Studio**:
The admin tab where a venue's menus are arranged (Structure), styled (Design) and its tags kept (Tags).
_Avoid_: composer (its old name, still in code), editor, builder

**Structure**:
The part of the Studio where a venue arranges its menus: sections, items, order, hiding, sold out.

**Tags**:
The part of the Studio where a venue keeps its tags: their names, colours and order, which items hold each, and whether guests can filter by tags and diet.

**Design**:
The part of the Studio where a venue styles its menus: the Style, the colours and fonts, and in Advanced every component of the guest page.
_Avoid_: designer (the tool, not the screen), theme editor

**Publish**:
Making a menu's current draft the version guests see.

**Version**:
One published state of a menu. A venue keeps the live version and up to two restorable ones.

**Style**:
A complete set of design choices for the guest page. Restro's premade Styles (Basic, Editorial, Soft, Classic, Club) and an organisation's own saved Styles; a venue picks one and changes what it likes (D128).
_Avoid_: template (the old word, still in code and file names), face (the renderer's code), theme, skin, preset (on its own); never for the item schema

**Basic**:
The Style every venue starts on: a plain, well-working menu.
_Avoid_: default, plain

**Guest page**:
The page a guest opens on their phone: one venue's menu in that venue's Style.
_Avoid_: guest menu, public page, shell (the host code around the renderer)

**Guest feature**:
A service a venue can switch on for guests, such as the order, the bill or calling a waiter. Guests see it only once Restro supports it.
_Avoid_: guest function, service screen

## Tables and addresses

**Area**:
A part of a venue with its own tables, such as a hall or a terrace.
_Avoid_: hall, salon, zone, room

**Table**:
A place in an area where guests sit and scan a table code. On a POS venue, a table tagged Guest (D194).

**Table manager**:
The screen that lists a venue's tables and their codes; on a POS venue, every table the POS lists, each with one table tag (D194). Replaces "Tables & QR".
_Interface_: "Table manager" / „Управление на масите“.
_Avoid_: Tables & QR, linker

**Table tag**:
What the owner says a POS table is: **Not assigned** (where every POS table starts; no code; the staff's own part-bill tables stay here), **Guest** (a real table with a table code) or **Payment** (a payment table). **New** is a badge on a table read for the first time, gone at the first click on its row (D194).
_Interface_: "Not assigned" / „Неразпределена“, "Guest" / „За гости“, "Payment" / „За плащане“; badge "New" / „Нова“.
_Avoid_: physical table, settling table, state, mark

**Table code**:
The QR code on a table; it opens the menu routed to that table.
_Avoid_: QR token, QR link, sticker

**Spot**:
What a reservation holds on a venue's floor plan: a table, a booth, a stool or a standing place, as the venue defines it. It belongs to reservations and may name the table codes that belong to it.
_Avoid_: place, seat, reservable

**Floor plan**:
A drawing of one floor of a venue with its spots; a venue has one or more.
_Avoid_: map, layout, venue map

**Linked group**:
The tables one party, booked or walk-in, holds for a stretch of a night, reviewed and paid together. Each table keeps its own bill in the POS and its own tickets; Restro shows the total grouped by table yet cumulative for the group, and one payment can cover lines of several of its tables.
_Avoid_: merged table, table combination

**Open for phones**:
A table where staff let phones order to the bill, opened and closed by staff in Restro (one table, "Open all", "Close all") or closed at the venue's closing hour. Phones at other tables see the menu only. Outside opening hours its phones can order only if staff opened it by hand then and confirmed the question.
_Avoid_: open table, seated table, active table, occupied table

**Sitting**:
One group's time at a table, from when it opens for phones until its POS bill closes, staff close it, or staff tap "New guests". Location passes, the unsent order and the phones' saved state belong to one sitting and end with it.
_Avoid_: visit (Restro has none), session, occupancy

**Bar**:
The bar that serves a table and prints its tickets. One per table, read from the POS.
_Avoid_: area (where guests sit), station, counter

**Payment table**:
A POS table only Restro uses, of the table's bar, where lines are moved to be paid and closed, at a POS with one bill per table.
_Avoid_: virtual table (the venue's and the connector's word; the staff's own part-bill tables are Not assigned, D194), buffer table, settling table, QR table

**Menu routing**:
The rule that picks which menu a table code opens: the table's own menu, else its area's, else the venue's live menu.

**Guest address**:
A venue's public web address, on Restro's domain or on the organisation's own domain.
_Avoid_: URL, link, slug

**Service day**:
A venue's business day, which ends at 07:00 local time by default, not at midnight.
_Avoid_: day, night, shift

## Reservations

A **spot** and a **floor plan** are above, with tables and addresses.

**Reservation**:
A party's claim on one or more spots for one night, from an hour, held by the venue. It never reaches a POS.
_Avoid_: booking record, table booking, event

**Walk-in**:
A party seated now, with no reservation taken beforehand and no name needed.
_Avoid_: unbooked guest, drop-in

**Waiting list**:
The parties with no spot for a night, in the order they were added. A hostess gives a spot and calls by hand; nothing on it is automated.
_Avoid_: queue, standby list

**Requested**:
A reservation a guest asked for on the booking page that the venue has not answered yet. Staff confirm it, giving it its spots, or decline it; one nobody answers is declined at the night's end.
_Avoid_: pending, unconfirmed, inquiry

**Declined**:
How a request the venue could not take is recorded: by staff, or by the night's end when nobody answered. It is the venue's answer to a request; calling off a reservation is cancelling it, which is a different word and a different email.
_Avoid_: rejected, refused, cancelled (for a request)

**Not seated**:
How a party still on the waiting list when the night ends is recorded. It is not a no-show: nobody failed to come.
_Avoid_: unseated, missed, expired

**Block**:
A spot taken out of use with a reason, as a reservation on that spot, until someone removes it or its dates pass.
_Avoid_: lock, out of order, closed table

**Turn time**:
One value per spot: how long it is held and the shortest gap before a later reservation on it.
_Avoid_: duration, slot length, buffer

**Guest record**:
What a venue keeps about one guest — a name, a phone, an email, a note and this venue's own counts of coming and not coming — keyed by his phone, and erased on request as an update that leaves his past reservations standing.
_Avoid_: customer, contact, CRM entry

**Regular**:
A guest on the venue's own list, suggested while a hostess types a name. The list belongs to the venue; a manager may also keep a private one.
_Avoid_: VIP, favourite, loyal customer

**Booking page**:
A venue's public page where guests ask for or book a spot themselves, in that venue's Style.
_Avoid_: reservation widget, booking form, landing page

**Prepayment**:
Money a guest pays in advance to hold a reservation, taken on the venue's own payment account.
_Avoid_: deposit (which is the guest's own word for it), down payment, booking fee

**Pay rule**:
What a table's guests must do before they can order — the venue's own rule, everything on the bill, or pay first — settled per table, per reservation, and per venue.
_Avoid_: payment mode, pay-first setting

## Ordering and bills

**Order**:
The items the guests at a table have picked on the guest page but not yet sent. One per table and sitting, shared by every phone opened from its table code. Pay-first items stay in it until someone pays for them. In code `tableOrder`.
_Avoid_: bag, cart, basket, the table's order

**Earlier order**:
An order left unchanged for the venue's idle time, set aside so the table can restore it until its sitting ends.
_Avoid_: earlier bag, old cart, saved order

**Sent order**:
What leaves a table's order in one Send, or in one payment for pay-first items. It goes onto the table's POS bill (or a new POS bill where the POS allows several and the table has none) and is then part of the table's bill. A pay-first sent order is paid and closed at once. In code `sentOrder`; "order" alone never means a sent order.
_Avoid_: round, request (that is a song request), ticket

**Sent order state**:
Where a sent order stands. **Waiting**: stored, waiting for the table's turn. **Sending**: on its way to the POS. **Checking**: no answer came, so Restro is finding out whether it landed. **Awaiting approval**: in the POS, waiting for the bar to approve it (only where the venue uses approval). **Added**: the POS has it. **Not sent**: certainly not in the POS. **Unconfirmed**: still unknown after the check.
_Avoid_: pending, accepted, rejected, failed, unknown

**Read-back**:
Reading a table's POS bills to find out whether a sent order that got no answer reached the POS.
_Avoid_: reconcile, lookup

**Reading**:
Restro's short-lived copy of a table's open POS bills, shared by every phone at the table and shown with its age. Kept for minutes, never as a record.
_Avoid_: snapshot (that is the published menu), cache, sync

**Approval**:
The bar confirming an on-the-bill order in the POS before it counts as added. A venue setting, where the POS supports it.
_Avoid_: confirmation, acceptance

**Table pause**:
A stop on ordering at one table after one of its orders ends Unconfirmed. The rest of the venue keeps ordering.
_Avoid_: table lock, blocked table

**Venue pause**:
A stop on ordering and paying at every table of a venue, while the menu and the last reading of each bill stay. Started by Restro when it can't work with the POS, or by the owner's "Pause ordering" switch.
_Avoid_: breaker, outage mode, menu-only, offline

**Pre-opening check**:
Restro's check, before a venue opens, that it can work with the venue's POS. A failure is fixed before guests arrive; until then the venue opens paused.
_Avoid_: health check, smoke test

**Log**:
A venue's record of what happened in service, one entry per step: orders and each of their states, payments, pauses, alerts and tripped guards, and when Restro's team entered and what it changed. Searchable by the venue for a month. A change that belongs to no one venue, such as who is an owner, is an entry of the organisation (D212).
_Avoid_: history, audit trail, orphaned-orders list, activity feed

**Restro's team**:
The people of Restro itself, who help an organisation set up and run its venues. They work in one by entering it, not as its members, and its Log shows each time they do (D211). The record of what they change says "Restro's team" and not the person. Code: `operator`.
_Avoid_: operator (in text), support, admin, superuser
_Interface_: "Restro's team" / „Екип Restro“.

**Tonight**:
The staff screen in the venue admin used during service (working name): alerts, the tables open for phones, the night's sent orders, sold out, and the Log for roles that may see it. Staff keep working in the POS as before.
_Avoid_: operations panel, staff app, waiter screen, dashboard

**Connection pause**:
A pause of one POS login (one bar's, where bars log in separately), started and lifted by Restro. When every connection is paused, it is the venue pause.
_Avoid_: breaker, circuit

**Capability**:
Something a connector declares its POS lets Restro do or read, such as moving lines or approval at the bar. A setting or feature that needs one shows only where it is declared.
_Avoid_: feature flag, support level

**Bill**:
Everything still open at a table: its open POS bills, with what is owed and anything already paid against them. A POS bill that closes drops off it. Guests see and pay one bill per table, however many POS bills sit behind it.
_Avoid_: tab, check, ticket, account, visit (Restro has none)

**POS bill**:
One bill as the venue's POS holds it: items owed plus the payments made against it, open until settled, then closed with a fiscal receipt. The table is an optional label on it, and a table can hold several open POS bills at once.
_Avoid_: account (barsy's word), сметка (in English text), check

**Payment mode**:
Whether an item is paid on the bill or paid first, when it is ordered. A venue default and an override per item; whether pay-first applies is set for the venue, a group of tables and a table, the most specific winning.
_Avoid_: payment type, prepaid flag

**Split**:
Moving chosen items off a POS bill onto a new one, so they can be paid on their own.
_Avoid_: divide, separate

**Part payment**:
A payment that leaves its POS bill open with something still owed.
_Avoid_: partial (on its own), instalment

**Group payment**:
Several guests' cards settling one bill, or one share of it, together: each card is held for the amount its guest chose, and the bill closes once, with one receipt, when the amounts cover it. On the guest's screen the button reads "Split the amount".
_Avoid_: split payment (a split moves items), split tender

**Location check**:
Checking, before a phone adds to or sends on-the-bill items, that it is at the venue. The location is used once and never kept.
_Avoid_: geofence, geolocation, GPS check

**Location pass**:
What a phone holds after passing the location check: a note signed by Restro that, for the venue's set time (2 hours by default), lets it see the table's bill and order and make on-the-bill changes without a new check. It belongs to the table's sitting and dies with it; another table needs a new check, and no pass lasts past the service day. Restro keeps no copy.
_Avoid_: location token, geo session, verified device

## Song requests and payments

**Song request**:
A song a guest asks the DJ to play, paid or free. It lives in a venue's request queue for one service day and belongs to the guests who asked for it, not to a table: a request has no table and no bill.
_Avoid_: bid, track, song (alone), dedication

**Asking for the same song**:
What a guest does when the song they want is already in the request queue: they ask for it too, at the venue's one price (D162). Nobody tops an amount up and nobody can pay their way past anybody; what more guests asking does is move the song up the queue (see Interest priority). There is no noun for the person, on purpose: call them a second guest, or a guest who asked for it too, and keep the verb a verb — they ask for it too, they take their ask back. Where the act itself needs a name it is a second ask, or a second guest's ask; where a stored row needs one, name the row (`song_supports`) and not the person.
_Avoid_: support, supporter, backer, bidder, boost, bid, bid up, top up, upvote, contributor, joiner, joining ask, joining guest, stands behind (right of the card or the money that stands behind a request or a reservation, never of a guest behind a song)

**Interest priority**:
Why one song reaches the DJ before another: more people want it. Among the paid requests that is the money paid for the song, and among the free requests, where nothing has been paid, it is the number of guests who asked. It is not bidding, and nobody outbids anybody — every guest pays the venue's one price and can pay nothing else, so the only way a song comes to hold more is more people wanting it. Requests that are level keep their order by time.
_Avoid_: bidding, auction, ranking by money, boosting

**Paid request**:
A song request with money held on it, one hold per guest who asked for it.

**Free request**:
A song request with no money, where the venue allows asking without paying. Queued behind every paid request.

**Greeting**:
Words a guest sends to be read out in the room. An order of its own, with its own price, its own hold and the DJ's own mark, never a field on a song. A guest may name one of their own songs for it to be read with; that is a request to the DJ and not a promise, and it never holds the song back.
_Avoid_: shout-out, dedication, message, tied greeting, free-standing greeting

**Request queue**:
A venue's song requests for the current service day, in the order they will reach the DJ: paid before free; then, among the paid requests, more money paid for it before less, and among the free requests, where nothing has been paid, more guests asking for it before fewer; and in both, the earlier ask before the later one.
_Avoid_: playlist, bids, list

**Awaiting-play set**:
The handful of requests that are with the DJ now, in the order they entered it. The DJ plays them in whatever order they like. Its size is a venue setting the DJ can change from their own screen; a request leaves the set only when they mark it.
_Avoid_: lock window, buffer, freeze, up next

**Requests open**:
The venue is taking new requests tonight. The DJ opens and closes requests themselves during the night; the only setting is the automatic stop.
_Avoid_: intake on, accepting, queue open

**Requests closed**:
The venue is taking no new requests tonight. What is already in the queue is unaffected: those requests keep the time they were promised.
_Avoid_: intake off, paused, queue closed

**Played**:
A song request the DJ marked as played, or a greeting they marked as read out. Its holds are captured, after a short window in which they can undo the mark.

**Not played**:
A song request the DJ marked as not played, with a reason, or a greeting they will not read out. Its holds are released at once, and no money is ever taken.
_Avoid_: skipped, rejected, declined, denied

**Withdrawn**:
A song request whose guests all took their asks back while it was still waiting. Their holds are released.

**Refused**:
A status nothing writes any more: it was the end of a greeting the DJ would not read out, before a greeting became an order marked like a song. Rows from before that keep it; a greeting the DJ will not read is Not played.

**Released**:
A song request that ended without being played, marked not played or withdrawn: the venue's promised time ran out, or no guest's payment stood behind it any more (a card form ran out, or a hold was refused or let go) and nobody had asked for it free. Any holds went back, and nothing was taken.
_Avoid_: expired, timed out, cancelled, refunded

**Swept**:
A song request still waiting when the night ended. Its holds are released.
_Avoid_: cleared, purged, expired

**Hold**:
Money reserved on one guest's card for a request, not yet taken.
_Avoid_: authorisation, pre-auth, freeze

**Held**:
A hold that stands: the money is reserved and untaken.

**Captured**:
Held money taken. It happens only when the DJ has marked a request played and the window to undo that has passed; nothing else takes a song request's money.
_Avoid_: charged, collected, settled

**Release**:
Letting a hold go without taking the money. A release is not a refund: nothing was taken, so there is nothing to give back.
_Avoid_: cancel, void, refund, reverse

**Not charged**:
How a payment, or one guest's card in a group payment, ends when the club removed Restro at its payment provider and the money is known not to be taken: it was never asked for, or every ask was refused. Restro could not let the hold go, so the guest's bank drops it (D213). In code `not_charged`.
_Avoid_: released (the provider confirmed that one), failed, declined, cancelled

**Outcome unknown**:
How a payment, or one guest's card in a group payment, ends when the club removed Restro at its payment provider while an ask for the money had no definite answer. It may have been charged; only the club can see it, in the payment account used then (D213). It is said of a payment only, never of a sent order, whose word is Unconfirmed. In code `outcome_unknown`.
_Avoid_: unconfirmed (a payment's bill with no proven close in the POS), failed, not charged

**Refund**:
Returning money that was captured. A song request's hold is never refunded; it is released.

**Song cooldown**:
How long a venue leaves between playing one song and taking a request for it again. Set per venue, counted per song, and never shorter than the minute the DJ has to undo a played mark, so 0 means one minute.
_Avoid_: repeat block, cooloff, blacklist

**Payment provider**:
A company that moves card money for a venue: myPOS, Stripe. Plugged in through a connector, like a POS system.
_Avoid_: PSP, gateway, acquirer

**Payment account**:
A venue's own account at a payment provider, into which its guests' money is paid. One per venue.
_Avoid_: merchant account, wallet

**Guest session**:
One phone's anonymous visit to a venue's guest page, with or without a table code. Never an account.
_Avoid_: user, account, login

**DJ**:
Whoever runs a venue's request queue. Not a role Restro ships: an organisation makes a role holding the song-queue permission and nothing else, so a DJ account cannot read a bill.
_Avoid_: deejay, host, operator
_Interface_: "DJ" / „диджей“.
