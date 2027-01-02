# Menu Engine Data Architecture

Oct 8, 2026 · @Martin · brought up to date for Adjustments 01 on Oct 13, 2026 (D77–D97), for ordering on Oct 22, 2026 (D110–D124), for paying on Oct 25, 2026 (D125–D127) and against `staging` on Dec 3, 2026 (#593)

**This file and `stack.md` beside it are the one architecture source (Martin, 12-03).** The live document they used to mirror is retired; nothing outside the repository overrides them. Where they and a decision (`docs/decisions/`) differ, the decision wins and the difference is a bug here; where they and the code on `staging` differ, say so in a pull request that fixes one or the other.

Every menu value enters through one of four collection paths (manual editor, Barsy full pull, Barsy webhook, Barsy reconciliation). Each lands as a typed, sourced value in its own layer of one internal data source. It reaches a screen only through a deterministic resolver and an immutable snapshot, which every face renders under the same population rules. Faces differ in look only.

## At a glance

&#91;embedded content: data pipeline · 4 collection paths, 1 write path, 5 faces\]

Every source, the manual editor included, enters through `apply()`. Only the publisher writes what a shell reads. Service data (sittings, orders, payments, reservations, song requests, the Log) has its own writer, `applyService`, and a sent order reaches a venue's POS through a connector (see Outbound: orders and tables). Ordering, reservations and song requests are modules a venue switches on (see Modules).

**Adjustments 01 (Oct 12–13, 2026; T79)** changed the supporting tables, the venue, menu and table model, the guest addresses and published files, the purge and the snapshot's layout and colour fields. It did not touch node types, field types, layers and resolution, the validation gates V1–V12, the population rules R1–R12, R14 and R15, or the outbound outline. A section that changed names the decisions (D77–D97) it follows.

**Ordering, part 1 (Oct 22, 2026; D110–D124, spec #64)** rewrote Outbound: orders and tables and added the service write path to One write path. The rules below use the wording of `CLAUDE.md`, and the Vocabulary gained the ordering terms of the GLOSSARY. Ordering is built against a simulated POS until the pilot's POS answers.

**Paying in the app, part 2 (Oct 25, 2026; D125–D127, spec #102)** added the `PaymentProvider` seam beside the service connector, the payment tables and the platform-level `provider_notices` inbox (all written only in `core/service`), the payment route with its failure rules, and the guest pay commands. It is described in Paying in the app, under Outbound: orders and tables. The platform sections name no provider: the first one is named only in the connector section at the end and in the decision records (build order, decisions list). Paying is built against `sim-pay`, a simulated payment provider that stays as the test double, and the first real provider must pass the same conformance suite in its sandbox.

**Since then (to Dec 3, 2026)** the design record replaced the theme and the menus' layout (decisions 128 to 131), reservations (decisions 134 to 141) and song requests (decisions 162 to 174, and D182) were built as modules (D155), Restro may refund a line staff mark not served (D148), guest events got their own writer (D142), and staging moved to Coolify (D172, D179, D184). The sections below say where each sits.

## Core rules

Nine rules hold everywhere; a CI check or a database constraint backs each one (`stack.md`, How the nine rules are enforced).

1. **One write path.** Every change from every source goes through `core.apply(changeSet)`. Nothing else writes `field_values`, `events`, resolved documents or snapshots. Service data has its own writer (D122 §9, see Outbound: orders and tables).
2. **Provenance.** Every stored value carries its layer, source and job (NOT NULL). `events` is append-only. Service data (orders, payments, the Log) has no layer: it carries its source, actor and job (D122 §9).
3. **POS ids stay in the backend.** Snapshots, the shell, faces and URLs carry only our prefixed ids (`nd_`, `as_`, `sn_`, `tb_`) and public fields: no POS ids, internal names, cost prices or internal fields. One exception (D75): when barsy has no public name for an item, option or category, its own name (`article_name`, `cat_name`) is shown and the composer warns.
4. **The shell reads only snapshots.** Guest pages never read the database; they read the published files (snapshot, live overlay, indexes) and the context.
5. **Our layers only make the menu more cautious than the POS.** We can hide or mark sold out; we can never un-hide, put back on sale, or change the price of an orderable item.
6. **Absence is deletion only after a complete full read.** A read with any failed page concludes nothing.
7. **Restro writes into a POS only as a waiter would (D110).** Through the API it does what a waiter does at the POS's front end: open a bill, add an order to it, split or move a bill, take a payment, ask for the bill or a receipt, cancel within the POS's own rules. Never back-office work (items, prices, settings, users). Menu sync stays read-only. No POS webhooks or registration (D41); provider notices are fine (D125). Development and tests never run against a live venue's POS.
8. **Money is integer minor units** with the POS's rounding, through the `money` module only. barsy sends prices as JSON floats: parse losslessly, convert from the decimal string, round half-up. Never `x * 100`, never floats in storage.
9. **POS accounts:** one API user per connection per environment; staging config refuses production hosts; (later) one POS-registration owner and server-generated order uuids.

Rule 1 has two narrow writers beside the two paths, each a kind of data of its own with one entry point in `core`: the guest events (`recordEvents` in `core/events`, D142) and a cache of an outside system's own objects, today the song catalogue (`core/service/song-catalogue.ts`, D173) and the payment provider's notices (`recordProviderNotice`, D127). See One write path.

## Kickoff decisions (2026-10-08)

- QR → phone is the only channel (D38); kiosk, TV, print and delivery-feed faces are out of scope. The face contract stays so several phone designs can plug in.
- Freshness comes from polling (incremental every 5 minutes by default + nightly full pull); webhooks (path D) stay out (D41, D110).
- Allergens are a plain attribute; V4 and V5 are warnings, not gates, until the legal answer.
- The Barsy menu lands pre-mapped in a composer where items are moved, reordered, curated, hidden and enriched; placements keep layout apart from the schema.
- Stages and scope: the kickoff's stage plan is retired; the current phase is `CLAUDE.md` (Scope right now), and open work is the issues on the board (https://github.com/users/MartinKostadinov04/projects/1, D188); `docs/tracker.md` is frozen history.

## Vocabulary

Every later section uses these terms in exactly this sense.

| Term | Meaning |
| --- | --- |
| Tenant | A restaurant group or club operator: one account, one or more venues. The venue admin calls it the organisation, and its `tn_` id is the organisation's id |
| Venue | One physical outlet. Either served by one Barsy venue (`bid`) of one Barsy instance, or made by hand; the source is fixed when the venue is created (D87). Has several menus, exactly one of them live, and an address name guests see |
| Integration | A named instance of a connection to one POS installation (today Barsy): name, host, API user, venues, webhook subscriptions, cursors. An organisation can have several, also of one system (D81) |
| Template | A versioned schema tree: which node types exist, how they nest, which fields each carries |
| Menu | One instance of a template belonging to a venue ("Dinner", "Cocktails"). A venue has several; exactly one is live (D88) |
| Area | A hall, terrace or other group of a venue's tables (D95) |
| Table | One table, seat or bar spot of an area, with a QR code. In a Barsy venue it mirrors a Barsy place; `places` is the Barsy layer under it (D95) |
| Menu route | Which menu an area or a table opens. The most specific entry wins (D95) |
| Node | One element of a menu: Menu, Section, Item, Modifier group, Option, Special |
| Placement | The fact that an Item appears inside a Section at a sort position. One Item can have several placements |
| Field definition | A typed slot on a node type: key, type, required, constraints, owner |
| Field value | A typed value for one field on one node, in one layer, with provenance |
| Source | Where a value came from: `manual`, `barsy:<integration>` |
| Source record | The raw object exactly as a source returned it (a Barsy article JSON), hashed and kept |
| Source link | The mapping from an internal node id to an external id (`barsy article 102751`) |
| Layer | One stack of field values for a node: source layers, manual, override, edition layers |
| Override | An explicit, recorded replacement of a source-owned value, carrying the source value it replaced |
| Edition | A context that may change a few fields: master, venue, service period ("today") |
| Change set | The normalized output of any adapter: a list of typed field writes with provenance, applied atomically |
| Resolved document | The menu after applying every rule: one value per field per node, for one venue and edition |
| Snapshot | An immutable, versioned, published copy of a resolved document. The only thing a shell reads |
| Shell | The runtime that loads a snapshot, applies population rules and builds the view model |
| Face | A presentation design (a phone menu, A4 print, a TV board). Renders the view model; owns no data logic. In the venue admin a face is a "template" of the gallery (D69), not to be confused with the schema Template above |
| Population rules | The shared, deterministic rules for what is shown, in which order, in which state |
| POS bill | One bill as the venue's POS holds it: items owed plus the payments made against it. The table is an optional label on it, and a table can hold several open ones (D111) |
| Bill | Everything still open at a table: its open POS bills, shown to guests as one bill per table (D111, D115) |
| Order | The items the guests at a table have picked but not yet sent: one per table and sitting, shared by every phone at the table (D117, D122 §2). In code `tableOrder` |
| Sent order | What one Send creates: it goes onto the table's POS bill and has states (D116, D122 §4). In code `sentOrder`; "order" alone never means a sent order |
| Open for phones | A table where staff let phones order to the bill (D122 §4) |
| Sitting | One group's time at a table, from opening it for phones to its end (D122 §4) |
| Bar | The bar that serves a table, read from the POS where the POS has bars; optional (D122 §2, D124 §1) |
| Payment table | A POS table only Restro uses to take a payment at a POS with one bill per table (D122 §2, part 2) |
| Payment | One guest's card payment for chosen lines of the bill (or the whole bill) and an optional tip: a hold on the card, the lines moved to a payment table (the whole bill stays on the guests' own table, D221), the capture, then the close on the POS (D122 §8, D127, D202). Ids start `py_` |
| Payment provider | The company that moves a venue's card money. It plugs in through the `PaymentProvider` interface like a POS through a connector; the venue is the merchant on its own account and Restro never holds money (D98, D126) |
| Hold | Card money reserved for exactly the payment's amount, not yet taken. Capture takes it; release lets it go |
| Provider notice | A signed message from a payment provider to Restro. It is stored once and never trusted: the worker reads the object back from the provider (D125, D127) |
| Capability | Something a connector declares its POS lets Restro do or read (D122 §3) |
| Connection pause | A pause of one POS login, started and lifted by Restro; all connections paused is the venue pause (D120, D122 §6) |
| Tonight | The staff screen in the venue admin used during service (D122 §7, D123) |
| Module | A part of what a venue does that it can have or not: Ordering, Reservations, Song requests. Switched on per venue; off means not shown and refused. The menu is not a module (D155) |
| Design record | The venue's whole look: a value for every option of D130's list, a revision and the Style it came from (D129) |
| Floor plan, Spot | A drawing of one floor of a venue, and what a reservation holds on it: a table, a booth, a stool or a standing place (D134) |
| Reservation | A party's claim on one or more spots for one night, from an hour, held by the venue. It never reaches a POS (D135) |
| Song request | A song a guest asks the DJ to play, paid or free. It lives in the venue's queue for one service day and has no table and no bill (D162, D170) |
| Refund | Returning captured money. Restro makes two kinds through D148's route: a line staff mark not served on a payment Restro captured (`line`), and a card's whole capture given back when its group payment ends before the bill is paid (`share_ended`, D202). A song request's hold is released, never refunded |

## Schema layer

The template is the contract for what a menu can hold, and every menu document is an instance of its template tree.

### Node types

| Node type | Cardinality | Allowed parent | Purpose | Usual Barsy origin |
| --- | --- | --- | --- | --- |
| Menu | singular (root) | — | One menu: title, intro, schedule, languages | none (builder) |
| Section | many | Menu or Section (max depth 3) | A heading that groups items | category |
| Item | many | none: lives once, shown through placements | Something a guest can read about and maybe order | article |
| Modifier group | many | Item | A choice the guest makes, with min/max selections | combo (supplement) group, or builder-defined |
| Option | many | Modifier group | One choice inside a group, with an optional price delta | supplement article, or modificator |
| Special | series | Menu or Section | Dated entries ("today's fish"), each pointing to an Item and a date range | none, or a Barsy category marked as specials |

Nesting rules, enforced on every write: a `series` never sits under a `many`; an Item never contains an Item; an Option is always a leaf. Items are first-class rather than children of Sections because Barsy lets one article sit in several categories. A placement row (`item_id`, `section_id`, `sort_key`) records each appearance. An Item a person took out of a menu has no placement there, so a second row, `placement_removals` (`item_id`, `menu_id`), records that they did (Supporting tables).

### Field definition

Each node type carries an ordered list of field definitions. A definition is data, so tenants can extend their template copy.

```json
{
  "key": "price",
  "type": "money",
  "required": "when_orderable",
  "localizable": false,
  "constraints": { "min_minor": 0 },
  "owner": "barsy",
  "overridable": "never_when_orderable",
  "visibility": "public",
  "critical": true
}
```

`owner`, `overridable` and `critical` drive the resolution rules (see Layers, ownership and resolution). `visibility: internal` keeps a field out of every snapshot.

### Type vocabulary and canonical value shapes

Every collection path must output exactly these shapes. Adapters convert, the store never guesses.

| Type | Canonical value | Notes |
| --- | --- | --- |
| `short_text` | `"Negroni"` | Max length per definition |
| `long_text` | `"Gin, Campari, vermouth"` | Plain text; line breaks allowed |
| `localized_text` | `{"bg_BG": "Негрони", "en_US": "Negroni"}` | Keys match Barsy's language keys |
| `number` | `12.5` | Optional unit label in the definition |
| `boolean` | `true` |  |
| `date` | `"2026-12-31"` |  |
| `datetime` | `"2026-12-31T23:00:00+02:00"` | Always with offset |
| `money` | `{"amount_minor": 1250, "currency": "EUR"}` | Integer minor units. Never a float |
| `measurement` | `{"value": 250, "unit": "ml"}` | Units from a fixed list (g, kg, ml, l, cl, pcs) |
| `range` | `{"start": 0, "end": 3, "unit": null, "stops": [1, 2]}` | Start and end, an optional unit, optional stops |
| `tags` | `["signature", "new"]` | Free strings |
| `enum` | `"vegetarian"` | One value from the definition's list |
| `enum_set` | `["gluten", "milk", "sulphites"]` | Allergens use the 14 EU codes; dietary labels a fixed list |
| `image` | `{"asset_id": "as_9f2…", "alt": {…}, "focal": {"x": 0.5, "y": 0.4}}` | Points to the asset store, never a URL |
| `file` | `{"asset_id": "as_71c…", "filename": "allergens.pdf", "size": 182044}` |  |
| `availability` | `{"timezone": "Europe/Sofia", "rules": [{"days": [5, 6], "from": "22:00", "to": "04:00"}]}` | `to` earlier than `from` means past midnight, which clubs need |
| `reference` | `{"node_id": "nd_4a1…"}` | Used by Specials |

### Standard Item fields

| Key | Type | Required | Default owner |
| --- | --- | --- | --- |
| `name` | localized\_text | yes | barsy (display override allowed) |
| `description` | localized\_text | no | barsy (our text ranks first per language, #1381) |
| `price` | money | when orderable | barsy |
| `image` | image | no | builder (falls back to Barsy picture) |
| `allergens` | enum\_set | yes for food (may be an explicit empty set) | barsy when mapped, else builder |
| `dietary` | enum\_set | no | builder |
| `portion` | measurement | no | barsy (`amount_unit`) |
| `abv` | number | no | builder |
| `tags` | tags | no | builder |
| `availability` | availability | no | builder schedule, combined with Barsy's for-sale flag |
| `internal_note` | long\_text | no | builder, `visibility: internal` |

**A venue's own attributes (#1447).** Beside these fixed fields an item has one `localized_text` field for each attribute of its venue (`restro.attributes`, see Menus, areas, tables and menu routing), owned by the builder, `visibility` `public` or `internal`. The template of a venue is `venueTemplate(attributes)` (`packages/core/src/attributes.ts`): the fixed fields, then the attributes in the venue's order. `apply` checks a change set against the template of the venue its authority names, so a text under another venue's attribute, or under none, is refused as `unknown_field`. Writing the text asks what the item's description asks: `menu.item_text` in the main language, `menu.item_translate` in another.

Ordering mode (decided 2026-10-08): each Item carries a builder-owned `order_mode` the venue owner sets: `orderable`, `ask_waiter` (shown with price, ordered through the waiter; e.g. bottle service, minimum spend) or `hidden` (no longer offered on any screen, #1370: an item stored with it stays off, and showing it with its switch clears it). It can only make an Item more cautious than Barsy: `orderable` still requires the computed `orderable` to be true.

`orderable`, `badges` and the formatted price are computed by the resolver and never stored as field values.

### Template versioning

Template versions are immutable and every menu pins one. Moving a menu to a new version runs explicit migration steps: adding a field changes nothing; renaming keeps an alias; changing a type converts values or archives them; removing a field archives its values. Nothing is deleted.

## The internal data source

The internal data source has four tiers, and data only ever moves down them: raw → layered → resolved → published. Every tier below raw can be rebuilt from the tier above it, so a bug in a mapping or a rule is fixed by re-running, never by hand-editing data.

| Tier | Store | Holds | Written by | Read by |
| --- | --- | --- | --- | --- |
| 1. Raw | `source_records` | Every object exactly as a source returned it, with a content hash and fetch time. A new version is appended only when the hash changes | Adapters | Mappers, debugging, replay |
| 2. Layered | `field_values` | One row per node × field × layer, with provenance | The change-set applier only | Resolver, editor UI |
| 3. Resolved | (not stored on `staging`) | One computed document per menu × venue × edition, plus validation results. The resolver (`packages/core/src/resolve/`) is a pure function run by the preview and the publisher; no `resolved_documents` table exists yet | The resolver only | Editor preview, publisher |
| 4. Published | `snapshots` | Immutable, versioned JSON (see Publishing and the snapshot contract) | The publisher only | Shell, via CDN |

### Supporting tables

The tables `staging` has are listed, with each role's privileges, in `packages/db/src/table-access.ts` (a test fails when the database and the list differ), and their area (core, events, money, auth, jobs, bookings; D103, D219) in `packages/db/src/table-areas.ts`. Every table is in the schema `restro`; the queue is in `pgboss`. Rows marked *design only* below are not built.

| Table | Key | Holds |
| --- | --- | --- |
| `tenants` | id | The organisation: name and `settings`, whose `systems` lists the POS systems it chose in Settings › Integrations (D81, D91) |
| `venues` | id | One row per venue: name, the address name `slug` (unique within the organisation, D84), the internal public code `public_id`, timezone, currency, `default_locale` (the main language) and `enabled_locales` (the languages people chose, the main one always among them; read only through the one languages function, D77, D218), `live_menu_id`, `unpublished_at`, `archived_at` and `settings` (see Settings kept as JSON). It holds no link to a till; that link is `barsy_venues.venue_id` |
| `integrations` | id | One row per named instance (D81): `kind`, `name` (1–80 characters), Barsy host, API user, credentials sealed so only the worker can open them (D55), status, webhook secrets, sync cursors, `config`, and `removed_at` (set when the instance is removed: it is hidden and never synced, but the row, its credentials and what it synced stay until the purge clears them, D91) |
| `barsy_venues` | (integration, `bid`) | The venues of an instance as the till lists them: name, `venue_id` (the one venue of ours it serves; at most one), its catalogue, the price source, and the menu roots the till designates for it, `public_cat_id` and `tree_cat_id` (D88) |
| `pos_registrations` | venue\_id | *Design only* (POS registration stays out, D41). The Barsy `pos_key` for that venue. Exactly one writer, because re-registering a POS silently deregisters the previous one |
| `templates`, `nodes`, `placements` | id | The schema tree, nodes (with `parent_id`, `node_type`, `status`) and Item-in-Section placements |
| `placement_removals` | (item, menu root node) | A person took this Item out of this menu (#824, migration 0102): the removal's provenance, `removed_at`, and `cleared_at` once the Item is placed there again. Written only by `apply()`, in the same change set. While it is open, a POS read does not place the Item in that menu |
| `menus` | id (the menu's root node id) | One row per menu of a venue: venue, template and version, `name` (the header name; null = the venue's name), `sort_key` and `deleted_at` (the menu bin, D91). Its `settings` (layout and guest switch, D92) moved into the design record and the column was dropped (migration 0052, D129). Several per venue; `venues.live_menu_id` names the live one. A menu's venue, template and root node are pinned once it exists |
| `source_links` | (integration, external\_type, external\_id) | Internal node id ↔ external id, with state (`active`, `missing`, `deleted`), first and last seen, last hash |
| `overrides` | id | *Design only.* Explicit replacements of source-owned values: value, the source value at the time (basis), author, reason, state |
| `assets` | id | Images and files: origin (upload or Barsy), origin reference, checksum, the size the photo is shown at (its EXIF orientation applied), CDN variants |
| `areas` | id | A venue's halls and groups of tables: name, `sort_key`, `hidden`, `source_key` (the till's hall id; null for the owner's own areas), `archived_at` (D95) |
| `tables` | id | A venue's tables: `area_id`, `name` (ours; shown to guests when set), `number` (the till's or the owner's), `sort_key`, `hidden`, `qr_token` (opaque; unique across all organisations), `archived_at` (D95) |
| `places` | id | The Barsy layer under `tables`: `place_id`, `place_num`, hall (`salon_id`, name, weight), public flag, state; `table_id` points to the platform table it is mirrored into. Carries no token and no label |
| `menu_routes` | one row per area or table | Which menu an area or a table opens: exactly one of `area_id` and `table_id`, and `menu_id` (null = no choice of its own) (D95) |
| `venue_slug_history`, `organization_slug_history` | (organisation, slug), slug | Earlier address names of venues (per organisation) and of organisations (platform-wide). They keep redirecting and stay reserved (D84) |
| `tombstones` | (kind, value) | Public codes and table tokens of purged venues; never issued again. Only the purge writes it (D83) |
| `purge_log` | sequence | What each purge erased, without content: kind (`venue`, `menu`, `instance`, `versions`, `tables`), the subject's id and rows deleted per table (D83), and the paths of the files to remove; a second row (`files_of`) says they are gone, and a first row without its second is finished by the next run (#1546). A removed photo has two rows, told by the subject's `as_` id: its row and which files it had, then its files gone (#830) |
| `job_runs` | id | Every sync, resolve and publish run, and every upload of "Fill in from a file" and its Undo (our ids only, D208): type, status, counters, error log |
| `webhook_inbox` | `X-Webhook-ID` | *Design only* (webhooks stay out, D41). Every webhook received: payload, signature check result, processing state |
| `events` | sequence | Append-only changelog: node, field, layer, old → new, source, actor, job. The actor here, on `field_values` and on every published version is `system`, `integration:<id>`, `user:<id>` or, for a person of Restro's team, `operator:<id>` (D211, migration 0090), written at the moment of the change because a grant can end later. The app role cannot delete it; only the purge erases rows (older than two months, and a purged venue's own, D96) |
| `review_queue` | id | *Design only.* Proposed changes waiting for a person: new Barsy items, stale overrides, conflicts |
| `design_styles` | id | An organisation's saved Styles: presets of the design record (D128, D129; migration 0053) |
| Service tables: `bars`, `sittings`, `table_orders`, `sent_orders`, `sent_order_notes`, `locks`, `bill_readings`, `log_entries`, `waiter_calls`, `alerts`, `pauses`, `service_days`, `night_items`, `staff_members`, `venue_roles`, `staff_assignments`, `roles`, `role_assignments`, `shared_devices`, `person_phone_codes`, `person_phones`, `push_subscriptions` | id | Orders, sent orders, readings, the Log, staff and their roles and devices, and the totals of each closed night, written only by `applyService` (see Outbound: orders and tables); `bars` is the floor and is written by `apply()` |
| `operators` | user id | Restro's own admin team (D122 §7, D211). Platform-level; the app only reads it, and granting is an operator task. An account with an unrevoked row, on its own sign-in and never on a shared device, is Restro's team: it works in the organisation it entered, and its changes are recorded as the team's. Whoever restores an ended grant sets `granted_at` anew: a sign-in older than the grant does not count |
| Reservation tables (area `bookings`): `floor_plans`, `spots`, `venue_spot_kinds`, `reservations`, `reservation_spots`, `reservation_settings`, `reservation_nights`, `guests`, `guest_private_notes` | id | The Reservations module (see Modules; migration 0046 and later). Written only by `applyService`; erasing a guest empties the row (D140) |
| Song tables: `song_prices`, `song_settings`, `song_nights`, `song_requests`, `song_supports`, `song_awaiting`, `song_cooldowns`, `songs`, `music_searches` | id | The Song requests module (see Modules; migration 0068 and later). Written by `applyService`, except `songs`, the platform-wide cache of the music service's tracks, which has its one writer (D173, kept by D174's clock), and `music_searches`, the platform's daily ration of search calls, kept by `apps/web/src/music/` |
| `guest_events` | id | Anonymous guest events (area `events`; D142, migration 0045): no personal data and no foreign key into the core, so they can move to their own store (D103). Written only by `recordEvents` |
| `worker_heartbeats` | id | The worker's own bookkeeping (area `jobs`) |
| `payments` | id (`py_`) | Part 2 (D127), service data: one row per payment. Venue, real table, bar, sitting, kind (`on_bill` or `pay_first`), state, the hash of the paying phone's handle, amount and tip in minor units, currency, deadlines, payment table, provider kind, the provider's payment reference and, for a song request or a prepayment, the provider account its hold was asked at (`provider_account_ref`, backend only, null on payments from before it was kept, #1287), `capture_before`, the receipt number and fiscal memory number once the close or a reading shows them, when the bill's items were proven back on the guests' table (`lines_back_at`, D213), and the retention date. Tenant-scoped; written only in `core/service` |
| `payment_lines` | (payment, position) | One row per picked line: the POS line reference (backend only, rule 3), the quantity, the POS's own amount and the name the guest saw. Tenant-scoped |
| `payment_holds`, `payment_refunds` | id | One guest's card in a group payment (D160), and each refund Restro sends for a line staff mark not served (D148) or for a group payment's card when the share ends before its close (`share_ended`, D202), with its state as the provider reads it back. `pending_at` is when a reading found the provider holding the refund, and is emptied once it is made or fails (#1398; `payment_refunds_held_idx` serves the every-minute look at the held ones); `confirmed_at` is written only then. A refund whose result nobody knows has `unknown_at`, and one made outside Restro only with the provider's id (`payment_refunds_unknown`, #1412); a person's answer to it is `answer`, `answered_at` and `answered_by`, apart from the provider's `confirmed_at`; `no_receipt_at` and `no_receipt_by` record that no receipt was printed (D214, #1290). A hold also has the provider account it was asked at (`provider_account_ref`, backend only, written before the hold is asked for, D213; null on older holds). Tenant-scoped; written only in `core/service` |
| `payment_steps` | `seq` | Append-only, one row per POS or provider write attempt: the step, its outcome (`attempting`, `done`, `refused`, `unknown`), the answer in short, the idempotency key and the time. A "capture stopped" record also keeps `cause_seq`, the Log entry of what stopped it (#1290; see Paying in the app). `lines` keeps the payment table's lines as they were read, before a move back or after a stopped payment left them there (`linesLeft`). `request_id` is the provider's own id of the call, on its answer's row only: null where nobody answered or the record is Restro's own. It is *Backend*: no screen, file, alert or guest answer carries it (#1290). Tenant-scoped; SELECT and INSERT only |
| `provider_notices` | `seq`; (provider kind, event id) unique | The inbox of provider notices, **platform-level with no venue and no tenant**: provider kind, event id, live or test, the provider's account reference (backend only), type, the provider's own time, received and handled times, what handling it came to (`outcome`, written with the handled time) and when Restro's team was told of it (#1290; all three null on older rows). A removal of access that could not be recorded because its venue is busy or deleted stays unhandled for a later run. The notice route stores each event once; the worker maps the account to a venue when it handles the notice. A notice is written with source `provider`, actor `system` and the provider's event id as its job id. The app never deletes a notice; the purge erases it 18 months after it was received (#166), and the notice route's reach is pinned by the dependency rule `notice-route-records-only`, which lets it import from `core/service` only `@restro/core/service/notices` (`recordProviderNotice`). Inserted only by `recordProviderNotice`; the worker's later updates (handled time, venue mapping) go through `applyService` |
| `payment_accounts` | (tenant, venue) | A venue's account at its payment provider (D125): provider kind, the provider's account reference (backend only), the account's name, state (`connecting`, `connected`, `lost_access`, `disconnected`), the provider-side checks and what is missing (D125 2.3), whether the club removed Restro at this account or at one it used earlier (inside the checks, D213), the Log entries of its removal or restriction (inside the checks) and of its pause (`paying_paused_seq`, #1290), and the checked and connected times. Tenant-scoped; written by the worker through `applyService` |

**Venue lifecycle (D76, D83, D86).** Owners and admins rename a venue; only an owner deletes it, after typing its name. It is refused while card money there is open (`openCardPayment`, asked under the venue's row lock; D214 number 5, #1290), and the refusal names the first open thing: a payment that has not ended before one that only lets a hold go, then a table's payment, a booking's prepayment, a song request, and last a refund still to be sent or read back. A refund already sent at an account whose removal is recorded (`accessRemovedAt`, for the account the card was charged at) is left out, because nobody can read it again. Which payments are open, and how the first is named, is one rule with Disconnect (`openVenuePayment`): not settled, `unconfirmed` at a table, or settled with a hold still to be let go, until the hold's own deadline. Deleting **archives** it (`venues.archived_at`, null = live): the venue goes to the bin and nothing is erased yet; it stays restorable for 30 days and is then purged (see Deletion and the purge). One transaction sets the flag, releases the till link (`barsy_venues.venue_id` goes back to null, so the till venue is free for another venue) and remembers the till venue it served in `settings.till_before_delete` (`{integration_id, bid}`); the venue's public code, menus, tables and QR tokens stay. Every core writer of one venue first locks its row (`FOR SHARE`, the delete takes `FOR UPDATE`) and refuses an archived one (`venue_archived`), so a save and a delete never interleave; `apply()` refuses writes into an archived venue's menus and its `venue:` scope. The admin's reads, the sync and its schedule, and the publish jobs leave an archived venue out. The worker withdraws the guest files by **removing** them (the venue index `v/<code>.json`, the table files `t/<token>.json` and the song queue file `q/<venue id>.json`, which holds the names guests chose to show (#1111); no marker; the venue also drops out of the organisation's index `o/<organisation>.json`; the booking file `b/<venue id>.json` stays as it is, and with the venue gone from the index its booking page cannot find it), keeping the QR tokens so a restore brings the same codes back, and whichever job runs last leaves what the database says. A restore clears the flag and links the remembered till venue again when it is still free; when another venue serves it now, the restore is refused (`till_taken`, naming that venue) and nothing changes. A restored venue comes back unpublished: its guest files, the table pages and the song queue file included, return with the next publish, and the same addresses work again. **Venue states (D86):** Draft (never published, or unpublished by the owner, `unpublished_at`, which any publish clears), Live (its live menu has a published version) and Archived (in the bin); one core function, `venueStateOf`, decides it for every screen and job.

**Settings kept as JSON (D77, D81, D82, T76).** `tenants.settings.systems`: the connector kinds the organisation chose; an instance can only be added for a chosen system, and a system with instances cannot be unchosen. `venues.settings`: `sync` = `{mode: auto | manual, incremental_minutes, full_pull_time}` (the venue's sync mode, in its own time zone; `full_pull_time` only when a time was set, D222); `publish` = `{after_sync: auto | manual, auto_paused}` (the publishing rules and the pause after a rollback); `languages_report` (the connector's last report, see Barsy to canonical mapping); `menu_languages` = `{shown, from_till, main_before}` (D218: the switch of every listed language, the languages the POS has filled, and what the last change of the main language replaced, for its Undo; see Menu languages in Barsy to canonical mapping); `home_language` (the main language the venue was created with, stored the first time the main language changes and never written again; see the same place); `till_before_delete` (above); `paying` = `{minCardMinor}` (the smallest card payment in minor units, null for the provider's minimum; set only through the `settings.paying_set` command, which refuses less than the provider's minimum, D127; the venue's legal details for the pay screen, #198, are `legalDetails` = `{name, eik, address, privacyUrl}`, saved by the same command); `design` (the design record, see The design record; it replaced `theme` and `presentation`); `guest_features` (the guest services: filters, call a waiter, bill, ordering, pay; D71); `modules` = `{ordering, reservations, song_requests}` (D155: which are on, switched by `setModules`; a venue with no key reads ordering and reservations on, a new venue starts with none) and `modules_opened`, the same three booleans (D210: which the venue has access to, given and removed by `setOpenedModules`; a module that is on always reads as one the venue has access to); `provisionVenue` sets both for a new venue, and every write of `modules` stores `modules_opened` beside it; `ordering` (service hours, closed nights and the alerts, written by the commands `settings.ordering_set` and `settings.alerts_set`, read by Reservations too); `payFirst` (D113); `qr` (which address the table codes carry); and `floor_source` (which part of the instance's floor the venue serves). Each key is Zod-checked in `packages/core/src` and has one writer (rule 1); `publish` has those of `apply/venue-publish-rules.ts`, one of which a return to an earlier version calls in its own transaction. A venue with no `sync` or `publish` of its own reads its integration's `config` of before D82, so nothing changes until someone saves.

One row in `field_values` looks like this:

```json
{
  "node_id": "nd_7c3e…",
  "field_key": "price",
  "layer": "barsy",
  "scope": "venue:vn_beach",
  "value": { "amount_minor": 1250, "currency": "EUR" },
  "value_hash": "9a41c0d2",
  "source_record_id": "sr_barsy_article_102751_v4",
  "job_id": "job_webhook_88213",
  "actor": "integration:barsy-club-x",
  "observed_at": "2026-10-08T21:03:41+03:00",
  "mapping_version": 3,
  "valid": true
}
```

`scope` is `master` for values shared by every venue, or `venue:<id>` for Barsy values that differ per venue (price, for sale).

Layer names: `barsy`, `manual`, `override`, and `edition:<edition_id>` for venue and service-period editions.

### One write path

No adapter writes to tiers 2–4. Each adapter produces a change set and hands it to `apply(change_set)`, which runs in one database transaction:

1. Validate every write against its field definition (type, shape, constraints). Invalid writes are kept as rejected rows with a reason; they never replace the last good value.
2. Resolve identity: find the node through `source_links`, or create the node and link (see Identity and linking).
3. Skip writes whose `value_hash` equals the current value in that layer. Re-delivered webhooks and repeated pulls become no-ops.
4. Ask whether whoever writes may do all of it (see Who may write a menu). One refusal refuses the whole change set, also one that may be accepted in part.
5. Upsert the remaining `field_values` rows and append one `events` row per change.
6. Mark the affected menus dirty and queue a resolve.

**Who may write a menu (D212).** `apply()` and every writer of the menu's values take a required `authority`, which only `core/access` can make. It names who acts: a person or Restro's team (`menuAuthority` and its kin in `core/service`, which read the person's rights), a job of ours with its reason (`systemAuthority`, for the worker only: `sync`, `catalogue_upload`, `stock`), or a seed or test (`seedAuthority`, which app code can't import). The check runs in the write's own transaction, once every change is decided in memory and before the first row. It returns the author and source every row carries, and the write takes them from nowhere else, so a writer that skips the check does not compile. A change set whose stated author or source is not the authority's is refused. Every other exported writer of `core/apply` takes a proof too. A test reads the code and refuses one without it (`core/access/without-proof.test.ts`), and there is no list of exceptions.

- **What is asked** follows from the old and the new value, not from the operation's name, in one file (`core/apply/needs.ts`). A field or node type it doesn't know is refused.
- **Where.** The caller names the venue, and the item must be there. An item on the menus of several venues needs the permission at every one of them; an item on no menu, at the named venue only; an item that is only on a deleted venue's menu can't be changed; sold out is enough at one. An item brought from another venue's menu must be one the person can see there. The organisation's own Styles are asked of the organisation.
- **Bulk writers** carry their own permission and core limits what they write: fill in from a file and its undo write only the fields of the kinds of information a file may hold (the one list, `packages/core/src/fill-kinds.ts`: an item's name, alcohol %, description, portion, allergens, dietary labels, tags and picture, the names of its options, the venue's attributes, a section's name), and each value also asks what the same change asks by hand (D220); copying a menu writes only what it makes, and asks to see the menu it copies.
- `core/apply` never reads the staff tables: the authority brings the reader. It locks no staff row, so a write that began a moment before somebody lost a right may finish; their next one is refused.

**Who may change the tables (D212).** The writers of tables, areas, table codes, menu routes and the floor need one fixed permission each, so they ask for that one, at the venue of the row they loaded and before the first write; a no throws `not_allowed` and nothing is written. Who asks comes in three forms:

- **A person on the Tables page:** `placeAuthority`. The writer has the person's rights read inside its own transaction (`requireAt`).
- **A service command** (the `…In` writers): the command's own check already ran under its locks, so it hands on the proof, a `Can`, of the permission its definition names in `proves`. That holds where everybody the command lets through has that permission; where they may not (`asked`: a new code, `codes.replace`), the engine also asks the person's rights for it in the same transaction, a recent sign-in included. One command stands outside that rule until #1275 settles the module: `table.set_tag` also runs with the ordering module off, though its permission `tables.payment_table` belongs to that module, and it is not `asked`. The writer compares the proof's permission, organisation and venue with the row (`requireProof`) and doesn't check again. Only the engine makes such a proof (`passed-proof-only-from-engine`).
- **The worker:** `systemAuthority` with the reason `floor` (the floor reading, and archiving what is gone from the POS) or `upkeep` (sealing and clearing codes kept as plain text). Each opens those writers only.

The reads of the Tables page take a proof too: the tables, areas and routes, the download and the print page need `tables.see`, showing a code needs `codes.see`. The proof names the venue they answer for, so a read without one does not compile. What the guest page's publishing reads for itself takes none.

**Who may change the menu list, tags, languages, stored pictures and fill runs (D212).** The same way: each writer asks inside its own transaction, under the locks it already took and before the first write.

- **The menu list, tags and languages:** `placeAuthority`, one fixed permission per writer. Choosing the live menu needs two, `menu.menu_live` and `publish.now`, because the chosen menu goes to guests.
- **A stored picture** belongs to the organisation and to no venue. Storing one asks for a permission that uses pictures (`menu.item_photo`, `menu.section_layout`, `design.edit` or `menu.fill_from_file`) at any one venue (`pictureAuthority`, `requirePictures`). It is asked before the bytes are stored (`askToStorePicture`), and again with the row. Putting a stored one to use asks at the venue being worked on; filling in from a file asks for `menu.fill_from_file` there.
- **A tag a file names** is found by its name in any language, or made, by one writer (`findOrCreateTags`, `menu.tags_edit`) under the tenant's document lock, so two uploads make one. One upload adds at most 100: the page counts the whole file, the server each batch of its Save. An archived tag is neither restored nor made again. Undo of the upload leaves the tag in the list.
- **Words of allergens** are read by one reader for the POS's texts and for files (`packages/core/src/allergen-words.ts`). In a file, a word it does not know is asked about; a word of absence, or an unknown word said of an allergen, makes the whole cell ask; and the server refuses a batch with one nobody settled.
- **A fill run:** `fillAuthority`, and `fillUndoAuthority` for its Undo. An Undo that left values its person may not change is not the last: somebody who may undoes the rest.
- **The worker:** the reason `sync` stores the pictures from the POS and records which languages the POS fills; `upkeep` records a picture's phone-sized copies.

Their reads take a proof too: the menu list needs `menu.see` (or `tables.see`, for the Tables page), the tags `menu.see`, the languages `venue.features`, the uploads `menu.fill_from_file`. Two reads take none, because each runs inside a transaction its caller owns: `venueLanguagesIn`, which only `readVenueLanguages` calls, after its own proof, and `loadTagVocabulary`, which only building a menu's snapshot calls, for a draft or a publish.

**Who may publish (D212).** A tap and the job that follows it are two steps, and the person is asked at the first.

- **Asking for a publish** (`requestPublish`) needs `publish.now`; approving a held one, `publish.held`. The check and the queue entry are one transaction, so nothing is queued for somebody who may not, and the entry names the person the version will name. Choosing the live menu queues its publish in its own transaction (`setLiveMenu`), under the one check it already made; when the queue fails, the menu is live all the same and the answer says that nothing is queued.
- **Returning to a version** (`rollbackTo`) needs `publish.back`. It pauses automatic publishing in the same transaction, under that one check, so no venue goes back while the next sync would publish over it. An older file may hold an attribute that only staff see now (#1447): then a version of its own is published first, the older file without those attributes, and the return goes to that one; the older version itself is never changed. **Rejecting a held one** (`rejectHeld`) needs `publish.held`. Both write at once, with no job.
- **The worker:** `systemAuthority` with the reason `publish` opens `publishMenu`, and resumes automatic publishing after a person's publish; it never pauses it, and opens nothing else. It does not ask the person again, because the job runs within seconds of the tap. Automatic publishing belongs to the system, not to whoever switched it on.
- **The reads:** the versions, the history and one version's content need `publish.see`. How the menus stand, their held publishes and how a publish is getting on need `publish.see` or `bookings.see`, because the publish header is drawn on Reservations too. A menu's draft, and whether automatic publishing is paused, take either of those or `menu.see`. The Automation settings take `publish.see`, or `menu.see` for "Fill in from a file", which says whether the next sync publishes what it saves. The version being served, as the worker reads it to write the published files and ordering reads it to check an order, takes none (`loadSnapshotToServe`).

**Who may change a venue, its settings and the organisation (D212).** The same way: each writer asks inside its own transaction, and the place it opens is the authority's own.

- **A venue:** its name and address name need `venue.name`, taking it offline `venue.offline`, its modules `venue.modules`, its guest services `venue.features`. Which modules a venue has access to (`setOpenedModules`) is Restro's own, `restro.module_open`.
- **Deleting and restoring** both need `owner.venue_delete`. Deleting asks for a fresh sign-in and restoring does not, so restoring is an action with a sign-in level of its own (`core/access/action-sign-in.ts`).
- **The organisation:** its name and address need `owner.rename`, the systems it chose `pos.connect`.
- **A new venue, and its first menu,** need `venues.create` in the organisation. The worker's catalogue upload makes the first menu too, with its own reason `catalogue_upload`; no other job does.
- **A new organisation** is made by signing up, when nobody can hold a permission there yet. The sign-up has a proof of its own (`signUpAuthority`, which only the sign-up code may import: `sign-up-proof-only-from-sign-up`). It makes the one organisation it names, opens nothing else, and changes nothing where the organisation is already there.
- **The settings a command writes** (ordering, alerts, paying, pay first): the command asks, and hands the writer its proof in the same transaction. The writer works out which permissions the change touches and refuses one that was not shown, so a command for the alerts cannot change the service hours.
- **What a venue does by itself after a sync:** its publishing rules and the pause need `publish.auto`, when its POS is read `venue_pos.rules`.
- **A Telegram group** is linked by the worker, with the reason `telegram`: whoever made the signed link was asked then (`venue.telegram`). It opens the group's one field and nothing else.

Their reads take a proof too: the modules, the ordering settings and the alerts need `venue.see`, the paying settings `account.see`, whether an organisation's address is free `owner.rename`. The organisation's own address needs `owner.rename`, `venues.create` or `venue.see`, by the page that shows it, and the systems it chose `pos.connect`, `pos.edit` or `venue_pos.see`. One venue's printed address takes none, because every screen's frame draws it, a shared device's included; nor does the list of venues a person may open, which is worked out from their rights.

**Who may change the POS connections (D212).** The same way, and a job writes only what it read.

- **A connection** belongs to the organisation. Connecting one, and changing the address, account or key of one, needs `pos.connect`; its name and settings `pos.edit`; removing it `pos.remove`. `updateIntegration` works out from the patch which of them it needs. Linking a POS venue to a venue needs `venues.create`. Whose prices a venue takes needs `venue_pos.rules` at that venue.
- **Asking for a sync or an upload** is two steps, as publishing is. The check and the queue entry are one transaction (`core/apply/request-sync.ts`): one venue's sync needs `venue_pos.now`, all of them `pos.sync_all`, a check of a connection `pos.edit` or `pos.connect`, and a catalogue upload `restro.test_catalogue`. The job then runs as the system and does not ask the person again.
- **The worker:** the reason `sync` writes what a sync reports: the POS's venues, places and tables, the stored records and tree, how the sync stands, and the connection's own state. It cannot change a connection's name, address or key. `catalogue_upload` stores the uploaded records and names the test catalogue its connection serves.
- **A job's run** is opened and closed only by the reason its kind belongs to: `sync`, `catalogue_upload`, `stock`, `floor`, `publish`, or `purge` for the erasing of deleted venues, which opens nothing else. `upkeep` closes runs that were left open.
- **The reads:** the connections need `pos.edit`, `pos.connect` or `venue_pos.see`, one venue's menu source `venue_pos.see`, and the POS venues that can become a venue `venues.create`.

Service data is not the menu and has its own writer. `applyService(command)` in `core/service`, beside `apply()`, with its form for the organisation `applyOrganization(command)`, is the only writer of the service tables (sittings, orders and sent orders, readings, the Log and the rest, see Outbound: orders and tables). It never writes `field_values`, `events`, resolved documents or snapshots, and `apply()` never writes the service tables.

Three narrow writers sit beside the two paths, each the one entry point for its table, and none writes the other paths' tables:

- **Guest events** (`guest_events`): `recordEvents` in `core/events` (D142), called by the service write path, the worker and the guest API's routes (`core-events-only-from-event-callers`).
- **A provider's notices** (`provider_notices`): `recordProviderNotice` in `core/service/notices`, the only thing the notice route may import from `core/service` (D127).
- **The song catalogue** (`songs`): `core/service/song-catalogue.ts`, called only by the web app's record of the song a guest chose and the worker's nightly `song-refresh` (D173, `song-catalogue-only-from-its-two-callers`).

`packages/core/src/write-targets.test.ts` pins which tables each writer may name, and the dependency rule `db-write-only-from-core-write-paths` lets only `core/apply`, `core/service` and `core/events` import the write side of `db`.

Recommended storage: Postgres with `jsonb` for tiers 2–3 and the supporting tables, because change sets need transactions and placements and links need joins. Snapshots and assets go to object storage behind a CDN.

### Menus, areas, tables and menu routing (D88, D90, D92, D95)

Field values, links and events still enter only through `apply(change_set)`. The tables below are side tables of the model, not field values: they are written by core's own writers inside `core/apply`, the only importer of the write side of `db`, like `places` and `tags`.

- **Several menus, one live.** A venue has any number of menus (`menus`, in `sort_key` order); `venues.live_menu_id` names the one guests see at the venue's address and wherever no route says otherwise. The pointer is a composite key to a menu of the same venue, and purging that menu clears it. Each menu has its own draft and published versions (`snapshots` and `publish_pointers` are per menu and venue). The venue's design record and guest functions are shared by all its menus; the design is copied into each menu's snapshot when that menu is published. A menu's layout and guest switch (D92) are now part of the design record (D129); `name` is its header name; `deleted_at` puts it in the venue's bin (D91): a binned menu is never the live one and is left out of every list.
- **Where menus come from.** A hand-made venue: the owner adds, renames, reorders, bins and restores menus, and may import a menu of another hand-made venue once, as a copy (tags are left out: a venue's tags are its own, D88). A Barsy venue: one menu per root the till designates for it, its public menu and its till tree (`barsy_venues.public_cat_id`, `tree_cat_id`; D88); the public menu is live by default. A menu is tied to its root by a `menu_root` link on its root node (external id `<root>@<vn_ id>`, qualified by the venue because venues share catalogues). Items are shared between the venue's menus, and absence is concluded over all of them. A root the till changes re-points that menu; its old sections go missing by the usual rules.
- **What a Barsy venue may change.** Its structure is our mapper (order) and dictionary (names) over a copy of the till's: reorder, rename over the till's text, hide, move items between sections (D90, D91) and add its own sections (D92). Own sections and moved items live in our layout layer; a new till item still lands in its own category's section; own sections can be deleted, the till's only hidden. Sections are vertical or horizontal (D92). A hand-made venue has full control (D89).
- **Areas and tables** are the platform's own model of where guests sit: a venue has areas, an area has tables. In a venue without a till the owner creates, renames, renumbers and deletes them (deleted ones are marked `archived_at` and purged after 30 days). In a Barsy venue the mirror turns the stored `places` into areas, keyed by the till's hall id in `areas.source_key` and kept in the till's order (places in no hall go to an area called "Tables", last), and into tables, with the place's number; a non-public, `--` placeholder or numberless place starts hidden. The manager's name, order and hidden flag survive later reads; the number and the hall follow the till; a deleted place archives its table and retires its code. Restro renames, reorders and hides; the till is never written to. A hidden table or area gets no code and no `t/<token>.json`; its token is kept for when it is shown again.
- **Menu routing (D95).** `menu_routes` holds one entry per area or table. Three levels: the venue (its live menu), an area, a table; the most specific entry wins and a level with no entry inherits. One code always opens exactly one menu, with no guest switch. An unpublished menu falls back to the next level up, and a binned menu cannot be chosen. The publisher resolves the dictionary into each table file (`menu_id`); guests never read `menu_routes` (rule 4). A purged menu clears its routes' `menu_id` only.

### Deletion and the purge (D83, D91, D96)

- **Attributes (#1447).** `attributes` holds a venue's own fields for its items: a key that never changes (`attr_` and 24 letters or digits), the name per language, `guests_see` and `sort_key`. An attribute belongs to one venue and serves all its menus; two venues may each have one of the same name. Its text on an item is an ordinary `manual` value in `field_values` under that key, so a till sync never touches it and a menu copy leaves it out, as it does tags. `findOrCreateAttribute` finds one by its name in any language or makes it, and `updateAttribute` and `moveAttribute` rename, translate, show and order (a name is written per language, only in the languages that change, and another attribute's name is refused); each asks `menu.attributes_edit` and works under the organisation's document lock, so two people cannot make the same one twice. Nothing removes one. "Fill in from a file" makes them of columns nobody knows (#1448): when its run opens, before any item is written, with the person's own `menu.attributes_edit`, and never under a name that reads as a price (`packages/core/src/price-words.ts`) nor a price as a value, because guests would see two prices (D220); undoing the upload takes the values back and leaves the attribute. Venues that share an item each see only their own attributes, in the item panel and in the item's history.
- **Headings of options from the POS (#1447).** `option_headings` (same migration, 0103) keeps a venue's translations of the headings its POS gives to groups of options, once per venue by the POS's own words, so they also hold for an item the POS adds later; other words are a new heading. `translateHeading` writes them under the organisation's document lock and asks what renaming such a group by hand asks: `menu.item_options` for the main language, `menu.item_translate` for another. They are not values of the menu: `withHeadingTranslations` (`packages/core/src/option-headings.ts`) puts them into the group names as the document is resolved for a draft, a publish or a check of what changed, only in a language the group itself has no name in. A heading made by hand has none. In a language still empty then, Restro fills in its own translation of a common heading ("Размер", "Добавки"; `packages/core/src/common-headings.ts`, #1446): of the words a guest would read there instead, found by their whole text in Bulgarian or English, for a heading made by hand too. Nothing of it is stored, and it replaces no words that are there. Known limit: where the venue's main language is not the one the POS writes in, guests of the main language read the POS's words until the group is renamed.
- **What the app role may delete.** Only the three row kinds `apply()` removes as the action itself (`placements` when an item is unplaced, `field_values` when a field is cleared, `source_links` when an item is unlinked) and Better Auth's session and verification rows. Everything else is archived, binned or marked (`archived_at`, `deleted_at`, `removed_at`, a node's `status`). The list of what each role may do is `packages/db/src/table-access.ts`, and a test pins the delete list: widening it is a guardrail change.
- **What only the purge erases.** The worker's purge job connects through its own database role, `restro_purge` (`DATABASE_URL_PURGE`; only that job imports it). The role has SELECT and DELETE on every venue-scoped table (the menu side, the service, payment, reservation and song tables, and the guest events), on `provider_notices` and `music_searches`, INSERT on `tombstones` and `purge_log`, SELECT on `tenants`, and no UPDATE anywhere; it holds nothing on the `auth_*` tables, and may EXECUTE three routines: `restro.purge_device_accounts` (migration 0075, #863): a pinned SECURITY DEFINER function that, for a venue in the bin and inside that organisation's scope, erases the venue's shared devices and the sign-in accounts of its paired tablets (device email, a member of this organisation alone, named by nothing else), so a purged venue leaves no tablet account behind; it erases those accounts' push subscriptions with them, and no other account's (migration 0077, #935). And `restro.purge_orphan_device_accounts` (migration 0077, #935), pinned the same way, which the daily tick calls for each organisation: it erases that organisation's tablet accounts that a refused pairing left behind (device email, a member of this organisation alone, no device row, staff, operator, push or invitation row, made more than a day ago). And `restro.purge_phone_accounts` (migration 0106, #1280), pinned the same way, which a purge of erased people calls in its own transaction: it erases the accounts made for their phones (the phones' reserved address, a member of this organisation alone, named by nothing else), with their passkeys and sessions. The exact list is the `purge` column of `packages/db/src/table-access.ts` and its `ROUTINE_ACCESS`, and `db-purge-only-from-worker-purge-job` keeps `@restro/db/purge` inside the purge job. It is held to row-level security like the app role: every purge is one transaction scoped to one organisation and ends with a content-free `purge_log` row. Files leave the CDN after the transaction committed; a run that stops in between, or a store that refuses, is finished by the next run from the paths in that row (#1546). In the daily tick every venue, menu, instance and step fails on its own: the rest of the night is done, what failed is tried again the next night, the job ends as failed and Restro's team is told once, with the ids (#1546).
- **The bins.** A deleted venue stays in the bin 30 days (Organisation › Deleted venues), then the daily purge (04:30 Europe/Sofia) erases it; an owner can erase it at once with "Delete permanently" (typed name; a venue that is not in the bin, or is still linked to a till venue, is refused). A binned menu goes after 30 days, and so does a deleted area or table (D95).
- **What a venue purge erases.** Its areas, tables, routes, menus with their sections, the items only its menus placed, its own values and change log, tags, attributes with their texts and option headings, versions, address names and the venue row. Items the till or another venue still uses stay. Its public code and table tokens are written to `tombstones` and never issued again (old codes say "not available"); its address name may be used again inside its organisation. The organisation's index is written again. Its guest files are removed: the venue index `v/<code>.json`, the table files, each menu's `current.json` and `live.json`, its snapshots, the booking file `b/<venue id>.json` and the song queue file `q/<venue id>.json`.
- **Versions (D96).** Per menu and venue: the live version is never purged; the two newest earlier published versions stay restorable while they are younger than 30 days; every other row of the history (older versions, held and rejected publishes, rollback records) goes once it is 30 days old; a snapshot a kept rollback record points to stays as long as the record does. The snapshot file goes with the row. The change log (`events`) is kept two months, then erased.
- **Removed POS instances (D91).** Removing an instance marks it (`integrations.removed_at`) and hides it. The purge clears it 30 days after the removal (`INSTANCE_BIN_DAYS`), and only while no venue links to it: its till layer, its records and links, the items no section places and the sections in no menu. An item a venue still uses keeps its till values, so the records they cite and the instance row stay until nothing cites them; the `purge_log` row has the kind `instance`.
- **Photos nobody uses (#830).** The last step of the daily purge removes them, and keeps a photo whenever it is not sure. A photo is in use while its id stands in any row the organisation has: the step reads the list of tables from Postgres itself and searches every one as text, except the few named with a reason in `TABLES_WITHOUT_PHOTOS` (`apps/worker/src/jobs/purge-photos.ts`). So hidden and removed items, both sides of the change log (what Undo can bring back), stored versions, designs, saved Styles, and any table or field added later all keep a photo, and a table that cannot be read keeps every photo. A photo also stays 7 days after it was uploaded, processed or last picked (`PHOTO_GRACE_DAYS`), and while its sizes are not made. At most 100 photos go a night, over all organisations (`PHOTOS_PER_NIGHT`); a deleted venue's photos go in a later night than the venue. The search and the row's delete are one transaction under the organisation's document lock; the published sizes and the original follow the commit, and files a night could not delete are tried again the next. Code that puts an already stored photo to use again asks `claimStoredAssets` (`core/apply`) for it, never a plain read: the claim renews the photo's 7 days, or answers that it is gone.

## Collection path A: the manual editor

The manual editor is a form generated from the template. Every save becomes a change set with source `manual` and goes through the one write path.

### How the form is built

The editor reads the node's field definitions and renders one input per type. Inputs cover short text, long text, number, boolean, date, file, image, tags, measurement, range, money (amount + currency, stored in minor units), localized text (one tab per listed language, also one guests do not see yet, D218), enum set (allergen and dietary chips) and availability (day and time windows, past midnight allowed).

Each field shows its state, so the person always knows who controls it:

| State | Shown as | Editable |
| --- | --- | --- |
| Owned here | Normal input | Yes |
| From Barsy | Barsy's value, read-only, with an Override button when allowed | Through an override only |
| Overridden | Your value, Barsy's value beside it, and Revert | Yes |
| Stale override | Warning: Barsy changed after you overrode it | Choose keep or take Barsy's |
| Locked | Barsy's value and "Change this in Barsy" | No (price on an orderable item, existence of a Barsy item) |
| Edition value | The venue or today's value over the master value | Only fields the edition allows |

### What a save writes

| Node | Field | The save writes |
| --- | --- | --- |
| Created by hand (no source link) | any | `manual` layer |
| Linked to Barsy | builder-owned (image, tags, dietary) | `manual` layer |
| Linked to Barsy | a text in several languages (name, title, description), in a language Barsy holds | The `override` layer, for that language, with the current Barsy value as its basis (`basisLocales`) |
| Linked to Barsy | such a text, in a language Barsy lacks | `manual` layer |
| Linked to Barsy | Barsy-owned and overridable, any other type (portion, allergens) | The `override` layer with the current Barsy value as its basis |
| Linked to Barsy | Barsy-owned and not overridable (price when orderable) | Nothing. Refused with "Change this in Barsy" |
| Any, inside a venue or service edition | fields the edition allows (hidden here, sold out today, featured) | `edition:<id>` layer |

Translations (decided 2026-10-08): a language Barsy lacks is added by hand in the editor's translations tab and saved per locale to the `manual` layer. It is not an override. `localized_text` resolves per locale: the text a person typed (`override`, then `manual`), then Barsy's, then the default (#1381). So a translation of ours stays in force when Barsy later sends its own text in that language, and is marked for a person to choose (see Overrides and staleness); a language nobody typed keeps following Barsy. A read never writes into our layers. A venue's menu languages are the ones the till fills plus the ones its people add, and each has a switch for what guests see (D218, see Shared transforms). When Barsy's name for an item changes, our hand-added translations of it in the languages Barsy lacks are flagged for review in the admin (D24); they stay live meanwhile. A venue may later opt in to push our translations into its Barsy, if the API allows it; that writes item texts, which is back-office work that rule 7 excludes (D110), so it would need its own decision and is not researched yet.

### Creating structure by hand

People can add Sections with no Barsy counterpart, such as a curated "Signature cocktails" section; sections are layout. Items, Modifier groups and Options are made by hand only in a venue without a till (D64). In a venue with a till, the till is the only source of items, because nothing made here can reach the POS (D66); the venue enriches those items with photos, descriptions and tags. A venue's source is fixed when the venue is created (D87), and what a Barsy venue may do with the till's structure is listed under Menus, areas, tables and menu routing: hide, rename, reorder, move items between sections and add own sections (D89–D92), never create, delete or re-price a till item or section. Hand-made nodes have no source link and are display-only: `orderable` is false. Display-only items in a till venue may come back later as an explicit setting.

### Linking and unlinking

1. **Link.** "Link to POS item" searches the cached Barsy articles (tier 1, not a live call). Choosing one creates the source link and triggers an immediate fetch of that article.
2. **Merge on link.** For every Barsy-owned field where the hand-entered value differs from Barsy's, the hand value is turned into an override (basis = Barsy's value) and a review item asks "keep yours or take Barsy's". A text in several languages needs no such step: ours stays in `manual`, still shows, and is marked in every language where Barsy's text differs (#1381). Nothing is silently lost.
3. **Unlink.** The current Barsy values are copied into the `manual` layer, so the item keeps showing, and `orderable` becomes false. A text in several languages is copied only into the languages `manual` lacks, so every language reads as it did (#1381). An override stays until the text is next edited: an item without a source link takes no override, so that save moves what is left of it into `manual`. After a later link the copied texts are texts of ours like any other (step 2).

### Concurrency, order and bulk edits

- Every save from the item sheet carries the value it was based on (`expected`: the field's value in that layer as the sheet loaded it, or none). If someone changed the same field since, `apply()` refuses the write with `stale_value` and returns the stored value; the sheet says so and reloads (#829). The check is per field, so edits to different fields never block each other; till reads and jobs send no `expected` and are unchanged. An override saved from the sheet takes as its basis the till value the sheet showed, and is refused the same way if a sync has moved the till since (#1165): the sheet sends that till value back, the save is refused before planning when it is no longer the till's, and `apply()` refuses an override with `expected` whose basis is not the till slot's value under the lock. The basis sent is always the till's whole value; which languages of it are then stored is a separate step after that check ("Overrides and staleness" below). Where the till holds no value there is nothing to compare: the sheet sends the stored reference and names no language, `apply()` leaves that reference as it is, and one language of ours can still be given up (#1381). A stale write stores nothing, and a write the layer rules refuse shows their refusal instead.
- Sort order is builder-owned and stored as fractional `sort_key` strings, so moving one item writes one row. New items arriving from Barsy go to the end of the section their Barsy category maps to (decided 2026-10-08: our section map is generated from the Barsy tree as the default composition, then editable).
- Multi-select edits ("mark these 12 items vegan") are one change set, applied atomically.
- Saves land in the layers immediately but reach guests only on publish. The preview renders the draft resolved document through any face.
- Every save writes `events` rows with the person as actor: `user:<id>`, or `operator:<id>` for Restro's team.

## Collection path C: Barsy onboarding and the full pull

Onboarding connects one Barsy installation once; the full pull then copies its catalog into tier 1 and maps it into the `barsy` layer. A full pull is also the only operation allowed to conclude that something was deleted in Barsy.

### Onboarding steps

1. **API user.** The venue's Barsy admin creates a dedicated API user for us; only they can. Rights: view articles, list categories, list modifiers, webhook subscription, and later the account and client-order rights for ordering. Use one API user per integration per environment, because Barsy allows one webhook subscription per user per event type, so staging and production cannot share a user.
2. **Credentials.** Store host, username and password in the secret store. Test with `Misc_ping` and then `Misc_ping_user`; both return `1`.
3. **Venues.** `Barsys_getlist` lists the instance's venues. A new venue is made from an instance by picking one of its till venues; nothing is typed, and the name, address name and languages are derived and editable later (D85). The link records the `bid` and is fixed for the venue's life (D87): another till venue is a new venue. The same read reports the menu roots the till designates for each venue (D88).
4. **Settings to discover.** `Languages_getlist` (which locales exist), `Currencies_getlist`, `Articledetails_gettree` (which characteristic keys exist, so the admin can map one to allergens and another to calories), `Places_getlist` (halls and tables: they become the venue's areas and tables, D95, and serve ordering later).
5. **Scope.** The catalog roots are the ones the till designates for each venue, one menu per root (D88); the earlier choice of a single root (D56) is no longer read by the sync. Public articles only (recommended), placement mode (mirror the Barsy category tree, or curate our own), and the price context used for display (venue plus Barsy client).
6. **Ordering, later.** Registering Restro as a POS (`Poses_register`, with the `pos_key` kept in `pos_registrations` by a single writer) is setup, not a waiter action, and stays out until a decision brings it back (D41, D110).
7. **Start.** Run the first full pull and start the reconciliation schedule (path E). Subscribing the webhooks (path D) stays out (D41, D110).

### The full pull, per venue

All calls carry `?bid=<venue>`, because prices and for-sale flags depend on the venue. Every call must finish within Barsy's 30-second limit, so pages are sized to stay well under it.

1. **Job.** Create a `barsy_full` job.
2. **Structure.** `Categories_getalltree` with `cat_id` = root (for each root the venue has) and `only_public` = 1. Large catalogs use `articles_lazy_load_mode` = 2 so the tree comes back without every article. Store each category, and the tree itself, as source records.
3. **Articles.** `Articles_getlist`, paged with `offset` and `length` (at most 1000; smaller if a page nears 30 s). `extra_properties`: `ml_data`, `description_public`, `picture_url`, `article_details`, `categories`, `has_supplements`, `supplements`, `slug`. Each article is a source record with its hash.
4. **Combos.** For articles with supplements, `Articlesupplements_get`. Several go in one multi-method request to `POST /endpoints/json/`.
5. **Modifiers.** `Modificators_getlist`.
6. **Map.** Turn every changed source record into change-set writes (see Barsy to canonical mapping) and apply them in chunks through `apply()`, all tagged with the job id.
7. **Images.** Queue a download for each new or changed `picture`. Images are fetched in the background and never block the pull.
8. **Deletions.** Only if every page succeeded: source links that are `active` but absent from this pull become `missing`, and their nodes are hidden. A pull with any failed page skips this step entirely. Absence is concluded over all of the venue's menus (one per root), not per menu. A complete read is adopted however much it hides, even when it lists no items at all; one that hides more than 30% of the active items (and at least 5), or lists none, raises the `menu_changed_a_lot` alert instead of a hold (D191). The floor's own 30% hold is unchanged.
9. **Close.** Record counters (categories and articles seen, created, updated, unchanged, missing, failed), mark the job complete, queue a resolve. The publisher ignores a menu while its pull job is still running.

Barsy publishes no rate limit beyond the 30-second limit per call. Keep at most two concurrent requests per installation, and prefer one multi-method request over many small calls.

### Corrections from the official docs (verified 2026-10-08)

- Per-venue for-sale exceptions (`is_for_sale_barsys`) come back only with the extra property `limits_by_barsys`; add it to step 3.
- Without `order_by` the article list is not reordered, so offset paging can skip or repeat rows: page with `order_by` = `article_id` ascending.
- The `delete_flag` filter defaults to 0, so deleted articles never appear in lists; the incremental loop cannot see deletions, only step 8 can.
- Prices arrive as JSON floats (2.40): parse losslessly, convert from the decimal string, round half-up.
- Examples show timestamps without an offset; keep the widened cursor overlap.
- Barsy has 11 language keys: `bg_BG`, `en_US`, `de_DE`, `es_ES`, `fr_FR`, `it_IT`, `ro_RO`, `ru_RU`, `sr_RS`, `el_GR`, `tr_TR`.
- A test environment is requested by email to helpme@lukanet.com; every example uses the demo installation demo.barsyonline.com (password via barsy.bg/demo).

## Collection path D: Barsy webhooks

Webhooks are the main way Barsy changes reach us, typically within one to two minutes. A webhook only tells us which ids changed; the data itself is always fetched afterwards, through the same mapping and write path as the full pull.

**Not used in the first stages (decided 2026-10-08; D41, D110).** Subscribing to webhooks is setup, not a waiter action, so it stays out: freshness comes from path E's incremental loop and the nightly full pull.

### Subscriptions

Each integration subscribes with its own API user to its own URL, `https://hooks.<our-domain>/barsy/<integration_id>`, so every request identifies its installation and its secret.

| `event_type_id` | Barsy object | Our use | Fetch with |
| --- | --- | --- | --- |
| 1 | Articles | Menu items | `Articles_getlist` filtered by the changed ids, per venue |
| 6 | Categories | Sections | `Categories_get` |
| 8 | Modifiers | Options | `Modificators_getlist` |
| 2 | Accounts | Table and bill state (ordering, later) | `Accounts_get` |
| 5 | Orders | Order-row state (ordering, later) | `Orders_getlist` |
| 3 | Client orders | Pre-orders (later) | `Clientorders_get` |

Barsy sends a `HEAD` request when a subscription is created; the endpoint answers it with 200.

### The receiver: small and fast

1. Read the raw body.
2. Verify `X-Signature` = `sha256=` + HMAC-SHA256(body, secret), comparing in constant time. The secret comes from `Webhooks_get_subscription` and is stored on the integration. A failed check is stored and answered with 401.
3. Insert the payload into `webhook_inbox` with `X-Webhook-ID` as a unique key. A duplicate id means Barsy re-sent it: answer 200 and stop.
4. Answer 200 only after that insert is committed. Barsy holds changes until it gets a 200 and then drops them, so answering 200 before the payload is safe would lose data.

The receiver never calls Barsy and never does mapping work. Slow answers trigger Barsy's retries.

### The processor

1. Parse the payload into (type, id, operation) tuples. Example: `{"articles":[{"101811":"U","102750":"D","102751":"C"}]}`.
2. Coalesce them in a refetch queue keyed by (integration, type, id), with a 10-second debounce. Five updates to one article become one fetch; an update followed by a delete becomes a delete.
3. Fetch in batches. An article event does not say which venue changed, so re-fetch the article for every venue on that integration (`?bid=` each), because price and for-sale flags are per venue.
4. **C and U:** store the source record and apply the mapped writes (no-op when the hash is unchanged).
5. **D:** set the source link to `deleted` and hide the node. Hand-entered enrichment (photos, copy) stays on the node in case it needs relinking.

### Keeping the subscription alive

| Barsy behaviour (official docs) | Our response |
| --- | --- |
| Checks for changes once a minute | Expect one to two minutes from a Barsy edit to our inbox |
| Retries a failed delivery at 1, 2, 4, 8… minutes, capped at 60 | Nothing to do; changes are held for us |
| Emails the API user after every fifth failure | Point the API user's email at an ops mailbox |
| Deactivates the subscription after 14 days without a success | A daily job reads `Webhooks_get_subscriptions` and `Webhooks_get_events`. If it is deactivated: call `Webhooks_restart`, then run an incremental reconciliation, or a full pull if more than 14 days passed |
| One subscription per user per event type | One API user per integration per environment |

If reconciliation (path E) keeps finding changes that no webhook announced, mark webhook health as degraded and alert.

## Collection path E: Barsy reconciliation

Reconciliation is the safety net under webhooks. It re-reads Barsy on a schedule and catches anything a webhook missed. It uses the same mapping and the same `apply()`, so a change it finds that a webhook already delivered costs nothing.

| Loop | How often | Barsy call | Catches |
| --- | --- | --- | --- |
| Tree check | Every 5 min per venue | `Categories_getalltree` in lazy mode, hashed by us (no `checksum` parameter is documented) | Any structural change; skips all work when the checksum is unchanged |
| Incremental articles | Every `incremental_minutes` per venue (default 5; 1, 5, 10, 15 or 30) | `Articles_getlist` with `filters.last_update = ">" + cursor` | Changed articles whose webhook was lost or delayed |
| Stock (optional) | Every 5 min per venue, only if the venue wants stock-based sold out | `Articles_getlist` with `amount_last_update` and `has_amount` | Items that ran out |
| Nightly full pull | Once a day at the venue's `full_pull_time`, in the venue's time zone; where nobody set one, an hour before the venue opens (D222, see Per venue) | Path C in full | Deletions with no webhook, category moves, modifier changes, anything else |
| Subscription health | Daily | `Webhooks_get_subscriptions`, `Webhooks_get_events` | Deactivated subscriptions (see path D) |

### Per venue (D82)

The change check and the full read run per venue under the venue's own sync settings (`venues.settings.sync`): `mode` is `auto` (on its schedule) or `manual` (both loops off; "Sync this venue" still works), with `incremental_minutes` and `full_pull_time` as in the table. A time is set only when `full_pull_time` is stored, and a stored one (12:00 too) is kept as it is until a person changes it or, where the venue has opening hours, clears the field. Without one (D222) the read of a service day starts 60 minutes before that day's opening (`venues.settings.ordering.serviceHours`), at 12:00 on a day with no opening, and at 12:00 every calendar day for a venue with no opening hours; each service day is read once (`config.sync.<bid>.last_full_pull_day`), so hours changed after it do not ask for another. One worker tick a minute asks each mapped venue whether a check or a read is due. A venue that never saved a sync mode runs on its integration's schedule of before D82. In manual mode a venue still receives item changes that other venues' reads of the same catalogue write, because items are shared; only its own reads, its venue-scoped values and its publishing are manual (T79 plan review). Instance settings hold the whole connection (the connection itself, the allergen characteristic, a sync of everything, all runs, and the language of untagged till text, D77); venue settings hold that venue's own (main language, menu source, sync mode, history, publishing rules, the rollback pause). Neither edits the other's (D82).

### Cursor rules

- The cursor is stored per venue on the integration and advances only after a successful run.
- Each run asks for changes since the previous run's start time minus five minutes. The overlap covers clock skew between our servers and Barsy and Barsy's one-minute webhook cadence; unchanged hashes make the overlap free.
- Barsy also offers a marker stored on its side (`all_last_update = -1`, advanced by writing a detail value back). Do not use it: sync bookkeeping must never write into a venue's Barsy, so our footprint stays read-only.

### Prices that change by time

Barsy price lists can be time-based (happy hour). `current_price` reflects the rule active at the moment of the fetch, so a 10-minute loop can lag a rule boundary by up to 10 minutes. Two options, an open decision for the owner:

1. **Show the base price** (`actual_price`) on the menu and present promotions as a separate, scheduled badge. Simple and always correct; orders are priced by Barsy anyway.
2. **Follow live prices.** Read the price-rule schedule (`Pricelists_index`) and add targeted refreshes at each rule boundary.

## Barsy to canonical mapping

The mapping is versioned configuration per integration, not code paths scattered through workers. Because every Barsy object is kept raw in tier 1, changing the mapping means replaying tier 1 into the `barsy` layer, with no calls to Barsy.

### Categories → Sections

| Barsy field | Canonical field | Transform and notes |
| --- | --- | --- |
| `cat_id` | source link (`category`) | Identity only |
| `parent_id`, `cat_path_ids` | Section parent | Used only when the menu mirrors the Barsy tree |
| `cat_name_public_ml` | `title` (localized\_text) | `cat_name` is barsy's own name. It stands in, under the default language, only when the public name is empty in every language (D75), with a warning in the run and the composer |
| `description_ml` | `description` |  |
| `cat_picture` | `image` | Downloaded into the asset store |
| `category_color`, `category_icon`, `cat_public_view` | display hints | Faces may use them; never required |
| `slug` | `slug` |  |

### Articles → Items

| Barsy field (extra property needed) | Canonical field | Transform and notes |
| --- | --- | --- |
| `article_id` | source link (`article`) | Identity only |
| `article_name_public_ml` (`ml_data`) | `name` | `article_name` is barsy's own name, unique per catalog. It stands in, under the default language, only when the public name is empty in every language (D75), with a warning in the run and the composer; the same for an option's article |
| `description_public` (`description_public`), `description_ml` | `description` | Our text wins, per language (see ownership) |
| `actual_price`, `current_price` | `price` | Parse as a decimal string, round half-up to 2 places, store integer minor units. Which one feeds `price` is the open price decision |
| `amount_unit` + `amount_type_id` | `portion` | Unit name from `Amounttypes_getlist` |
| `is_public` | source visibility | Combined with builder visibility by AND |
| `is_for_sale`, `is_for_sale_barsys` | for-sale flag, stored with venue scope | The per-venue exception list wins over the base flag |
| `delete_flag` | source link state `deleted` | Node hidden |
| `picture`, `picture_url` (`picture_url`) | `image`, as fallback | Downloaded; re-fetched only when `picture` changes |
| `article_details` (`article_details`) | `allergens`, custom fields, tags | Per mapping config: e.g. key "Алергени" → `allergens` through the synonym table, key "Калории" → a calories field. Unmapped keys are ignored |
| `categories` (`categories`) | placements | Only in mirror mode |
| `supplements`, `has_supplements` | Modifier groups and Options | One group per `supplement_group_id`; each supplement article is an Option, `supplement_price` becomes its price delta |
| `slug`, `article_color`, `article_icon` | display hints |  |
| `menu_id` | scope filter | Articles outside the configured catalog are skipped |
| `is_service` | scope filter | Services (cover charge, delivery fee) are skipped unless configured |
| `code`, `barcode`, `ref_num`, `export_id` | none | Kept in tier 1; used only for matching (see Identity and linking) |

### Modifiers → Options

| Barsy field | Canonical field | Transform and notes |
| --- | --- | --- |
| modifier `id` | source link (`modificator`) |  |
| name, description | Option `name`, `description` | Usually kitchen requests ("без лук", no onion) |
| type / operation | Option kind | Placed in a builder-defined "Requests" group with no price. Shown only if the builder enables it |

### Shared transforms

- Barsy language keys (`bg_BG`, `en_US`, `de_DE`, `es_ES`, `fr_FR`, `ro_RO`) map one-to-one to our locales.
- **Menu languages (D77, D218).** A venue's menu languages are decided in one place, core's `venueLanguages`; every workflow asks it, and no new code reads `venues.enabled_locales` on its own (a guardrail test refuses new readers; the older ones are being moved to the function). It answers with the main language (`default_locale`, on the venue) and two lists, and a caller says which one it means:
  - **listed**, every language of the menu: where people write texts (the Studio, the item panel, tags, "Fill in from a file") and the venue's settings;
  - **shown**, the languages guests see: the publisher's `locales`, the guest page, and every reminder of a missing text. The one place that also counts the other listed languages is the list in the venue's settings, which says what each still lacks and leads there (#1374); the Studio reads their gaps apart and shows them only when arrived at that way.

  A language is listed when a person added it (`enabled_locales`) or as soon as the till fills one text in it. Each listed language has a switch in `venues.settings.menu_languages.shown`; the main one is always on. After every complete full read the connector reports which languages the till offers and how many guest-facing texts (names and descriptions of sections, items and options) it fills in each (`venues.settings.languages_report`; the report replaces the previous one). A language the till fills for the first time has its switch decided then, once: on when the till fills about 20% of the texts or more, else off. After that only a person moves it, whatever the till sends. An incomplete read reports nothing, so it decides nothing (rule 6). A venue from before the choice was stored has no `menu_languages`: the rule in force until then answers for it (a language a person switched on, or one the till fills for 20% or more), and the first write of any kind stores that answer before it changes anything, so guests keep what they saw.

  The main language is a setting of the menu and moves nothing outside it. The country a typed phone number is read in, and the language of what Restro writes to staff (alerts, reminders, Telegram, the night report, the note on a payment at the till), follow the venue's **home language**: core's `homeLanguage` reads `venues.settings.home_language`, or `default_locale` where there is none (a venue that never changed its main language). The names of items, sections and tables follow the menu.

  A person adds, removes, switches and makes main in the venue's settings, through one writer (core's `changeVenueLanguages`, under the venue's row lock; each change is a line in the Log). A language from the till is switched off, never removed; the main one can be neither. A language is refused as the main one while an item or a section guests see has no name in it. None of these touches a stored text: a language added again brings its texts back. A rename in the Studio's structure is refused only when it would leave the item or the section with no name in any language, so a name missing in the main language can be added, corrected and undone like any other. A hand-made venue has no report, so its languages are the ones its people chose (D91).
- **Untagged till text (D77).** Text the till sends without a language tag is stored in the language of the instance's `default_locale` setting (`integrations.config.default_locale`, default `bg_BG`): an instance setting, not the venue's main language. The guest-side language fallback (R3) is unchanged.
- Currency is the installation's system currency (EUR). The price formula matches Barsy's own rounding, so displayed and billed amounts agree to the cent.
- Every write records `mapping_version`, so a replay can tell which values a mapping change will affect.

## Identity and linking

Our own ids are the only ids the model, the snapshots and the shell use. External ids live in `source_links` and never leave the backend, so a Barsy re-numbering or a second POS can each be linked without touching anything downstream.

### Rules

- **Internal ids** are opaque and prefixed by kind: `nd_` node, `as_` asset, `sn_` snapshot, `ar_` area, `tb_` table. A menu's id is its root node's `nd_` id.
- **Items belong to the tenant's catalog, not to a menu.** Menus and Sections hold placements that point to catalog Items. The same Barsy article on the Dinner menu and the Bar menu is one Item with one set of photos and copy, placed twice.
- **Link key** = (integration, external type, external id). Barsy ids are unique per installation, and all venues on that installation share the catalog. So one article = one Item; what differs per venue (price, for sale) is stored per venue: those barsy-layer rows carry scope venue:\<id> instead of master.
- **One link per source per node.** A node has at most one Barsy link.

### Link lifecycle

| From | Event | To | Node effect |
| --- | --- | --- | --- |
| — | First seen in a pull or webhook | `active` | Created (hidden or in review, per publish policy) |
| `active` | Absent from a complete full pull | `missing` | Hidden |
| `active` or `missing` | `D` webhook, `delete_flag`, or missing for 7 days | `deleted` | Hidden; enrichment kept |
| `missing` or `deleted` | Seen again with the same external id | `active` | Shown again with its enrichment |

### Matching existing nodes to Barsy

When Barsy is connected to a menu that was already built by hand, each Barsy article is scored against the existing Items.

| Evidence | Strength | Action |
| --- | --- | --- |
| Same name after normalising case, accents and Cyrillic–Latin transliteration, and same price | Medium | Suggested, not ticked |
| Name similarity of 0.85 or more | Weak | Shown as a possible match only |
| Anything else | — | New Item |

Nothing links without a person confirming it, at least once during onboarding. Confirming a match is the link-and-merge step from path A.

### Relinking recreated items

Staff often delete a Barsy article and create a new one instead of editing it, which gives it a new id. When a new article appears whose name closely matches an Item whose link was deleted in the last 30 days, a review item asks: "Is the new 'Negroni' the old 'Negroni'?" Confirming moves the link onto the old Item, which keeps its photos, copy, placements and history; the newly created Item is discarded. Splits (one article becoming S and L sizes) are never automatic.

### Tables

A table is the platform's own row (`tables`, a `tb_` id) in an area of a venue (D95). In a Barsy venue it mirrors a Barsy place, which `places` identifies by (integration, venue `bid`, `place_id`), and its area mirrors the place's hall, identified by the hall id (`areas.source_key`), never by name: halls can share a name. Its QR code carries a random 128-bit token (`tables.qr_token`, 22 characters, unique across all organisations) mapped to the table, never the `place_id` or the table id, so a guest cannot edit a URL to order onto another table. Tokens can be rotated without reprinting the Barsy setup. A purged venue's tokens are tombstoned and never issued again (D83). Ordering changes how a code is kept: at least 128 random bits stored as a hash with a sealed copy, and the published file named by the code's hash (D122 §9, see Outbound: orders and tables).

## Layers, ownership and resolution

The resolver is a pure function: `resolve(template, layers, rules, venue, edition) → resolved document`. The same inputs always give the same output. Each field's owner and combinator, declared in its field definition, decide which layers may supply it and how they combine.

### The layer stack

From lowest to highest: schema default → `barsy` → `manual` → `override` → `edition:<venue>` → `edition:<service period>`. Higher does not automatically win; the combinator decides.

### Combinators

| Combinator | Rule | Used for |
| --- | --- | --- |
| `source_first` | override → barsy → manual → default (first non-empty) | Barsy-owned fields that are not a text in several languages: portion |
| `source_first` on a `localized_text` | per language: override → manual → barsy → default (#1381) | name, title and description, of items, sections, modifier groups and options |
| `builder_first` | manual → barsy → default | Builder-owned fields: image, sort order, the menu's own title and intro |
| `locked` | barsy only; overrides refused | Price on an orderable Item |
| `all_true` | every layer that has a value must say true | Visibility, for sale |
| `union` | the set of all values | Tags, dietary labels |
| `must_agree` | if two layers disagree the field is in conflict; a person chooses, and the choice is stored as an override | Allergens |

### Ownership matrix (Item)

| Field | Owner | Combinator | Override allowed | When Barsy changes after an override |
| --- | --- | --- | --- | --- |
| `name` | barsy | `source_first`, per language | Yes, display only (receipts keep Barsy's name) | Our text stays, marked stale → review |
| `description` | barsy | `source_first`, per language | Yes | Our text stays, marked stale → review |
| `price` | barsy | `locked` when orderable, `source_first` otherwise | Only on display-only Items | n/a |
| `image` | builder | `builder_first` | n/a | Nothing |
| `allergens` | barsy when mapped, else builder | `must_agree` | Through conflict resolution only | Conflict re-opened; publish of that Item blocked |
| `dietary`, `tags` | builder | `union` | n/a | Barsy-mapped tags join the set |
| `portion` | barsy | `source_first` | Yes | Override marked stale → review |
| visibility | both | `all_true` | Builder can hide, never unhide | Barsy hiding wins at once |
| for sale | both | `all_true` (Barsy venue flag, builder schedule, today's sold-out) | Builder can mark sold out, never back on sale | Barsy taking it off sale wins at once |
| placement and sort | builder; the section map is generated from the Barsy category tree, then editable per venue | `builder_first` | n/a | New Items go to the end of their section. An Item a person moved to Unsorted stays there on later reads, however long ago it was: the open `placement_removals` row says so, never the change log (erased after two months, D96). Placing the Item in that menu again closes the row; a move leaves none. Items whose Section was deleted have none either, so the next read places them in their Section of the source |

The rule behind the asymmetry: the builder can always make the menu more conservative (hide, sold out) but never less safe than the till. Anything a guest could be charged for or harmed by follows Barsy unless a person explicitly resolves it.

### Overrides and staleness

An override stores its value and its basis, the Barsy value at the moment it was made. Each time the `barsy` layer changes for that field, the resolver compares the new Barsy value with the basis. If they differ, the override becomes stale. The field definition's policy then applies: `review` (default; the override stays in force and a review item opens), `keep`, or `drop` (Barsy's new value takes over).

A field has one basis and one mark, also when its text is in several languages. What the basis holds is the source value a person has looked at, so in a text it moves one language at a time (#1378). A save over an existing override names the languages the person changed (`basisLocales`): for those the source's value of today is stored, and every other language keeps the value it had in the stored basis. So a source change in a language nobody touched stays marked, whichever other language is saved, and the mark goes when the last changed language has been edited. "Keep ours" and "take the source's" of a text are answered one language at a time (#1381): the first stores the source's text of that language as the basis, the second removes our text of that language only, from `override` and `manual`, and the language follows the source from then on. Asked for a whole field, "keep ours" names no languages and takes the source's whole value, and "take the source's" removes the override and, for a text, our translations in every language the source holds. A first override takes the whole value too. A save that changes neither our text nor the basis writes nothing. The one rule is `overrideBasis` in core, used by the planner and by `apply()`, which runs it under the document lock after the check of #1165. Overrides stored before this hold a whole source text and work unchanged. An Undo of Fill in from a file looks at nothing, so an override that still stands keeps the basis it has at that moment; one that the run had removed goes back over the source's value of today. The basis from before the run is not kept anywhere, so a mark that the run itself settled does not come back with the Undo.

The mark looks only at the languages our own text covers (#1381): in any other language guests read the source's text, so there is nothing to choose. A translation of ours in the `manual` layer has no basis. Where the source holds the same language, with another text and with no override there, nobody has chosen yet, so it is marked; "keep ours" then writes it to the `override` layer with the basis, which is what tells a kept text from one the source has changed again. Equal texts are not marked; only an override whose basis is unknown, or whose field the source no longer holds at all, waits for a person whatever its text. A mark needs no stored value of its own, and a read raises or clears one only through a text it brought.

A `manual` text carries one time for all its languages, and the D24 review flag compares it with the source's. So a translation typed in one language also clears the flag of the field's others, but giving a language back does not: a write that only takes languages out keeps the stored time (#1381). "Keep ours" is offered in the item panel only, so on a section the mark stays until a text of ours is saved in that language or taken away.

### Computed fields

The resolver adds fields that are never stored:

- `orderable` = linked to a Barsy article AND has a price AND is for sale at this venue. The shell adds runtime context (ordering switched on, a table token present).
- `price_from` = Item price + the cheapest price delta among required modifier groups, when that differs from the Item price.
- `badges`: `new` (first published less than 14 days ago), plus badges derived from dietary labels and tags.
- `conflicts` and `warnings`: per node, for the editor and the publish gate.

### Resolution of one field

```text
for each node, for each field definition f:
    candidates = layers(node, f) filtered to the layers f.owner allows
    value      = combine(f.combinator, candidates)
    if f.combinator == must_agree and candidates disagree: mark conflict
    if f.overridable and an override exists and override.basis != barsy value: mark override stale
        (a localized_text: per language our text covers; ours in manual, where barsy holds another
         text and no override answers it, is marked too)
    validate(value, f) -> errors and warnings
add computed fields; drop fields with visibility = internal from the public view
```

## Validation and quality gates

Validation runs at three points, and each failure has one fixed consequence: a bad write is rejected, a bad node is left out of the snapshot, a bad menu is not published. One validator library serves the editor, the Barsy adapters and the publisher, so no path can be looser than another.

| ID | Check | Runs at | Failure means |
| --- | --- | --- | --- |
| V1 | Value matches its type's canonical shape and the definition's constraints | Write (`apply`) | Write rejected; the last good value stays; reason recorded |
| V2 | Money is a non-negative integer of minor units with a known currency | Write | Write rejected |
| V3 | Item and Section have a name in at least one language (D218) | Node (resolver) | Node left out of the snapshot. A name missing only in the main language is a V7 warning: guests see the name in another language |
| V4 | Every food Item has allergens set (an explicit empty set is allowed) | Node | Item left out of the snapshot |
| V5 | No allergen conflict between layers | Node | Item left out until a person resolves it |
| V6 | A priced menu's Item has a price | Node | Item left out |
| V7 | Every language guests see has a translation | Node | Warning; the population rules' language fallback applies |
| V8 | The image meets the minimum size the installed faces declare | Node | Warning; faces use their no-image layout |
| V9 | A Section has at least one visible Item | Menu (publish gate) | Section hidden, warning |
| V10 | The menu has at least one visible Item | Menu | Publish blocked |
| V11 | One change set hides or removes more than 30% of visible Items (and at least 5) | Menu | No longer blocks (D191): the automatic publish goes out and raises the `menu_changed_a_lot` alert to the venue and Restro's team, with counts only |
| V12 | No open stale override on a field whose policy is `review` | Menu | Warning in the publish dialog |

Rejected writes and left-out nodes appear in the editor's Data issues panel with the source, job, row or Barsy id, and the reason. A node left out of a snapshot is never silently gone: the editor shows it with its blocking issue.

## Publishing and the snapshot contract

The shell never reads the database. It reads one immutable snapshot per menu and venue from the CDN, plus an optional live overlay for sold-out states. Publishing creates the snapshot; a pointer file says which snapshot is current.

### Publish policy

| Change | Default policy |
| --- | --- |
| Barsy price change | Publish automatically |
| Barsy hides an Item or takes it off sale | Publish automatically (the safe direction) |
| Barsy puts an Item back on sale | Publish automatically |
| Barsy deletes an Item | Hide and publish automatically |
| New Item from Barsy | Publish automatically (decided 2026-10-08). The "hold for review" and "publish hidden" options were removed (D96): new till items go live without review |
| Hand edit in the editor | Published when someone presses Publish |
| Any change set that trips V11 | Publish automatically, and raise the `menu_changed_a_lot` alert (D191) |

Automatic publishes within a 30-second window are merged into one snapshot.

These defaults hold while the venue's publishing rule `settings.publish.after_sync` is `auto` (the default); with `manual`, a sync changes the draft and a person presses Publish (D96: own edits always need publishing, in both modes). After a rollback, automatic publishing pauses for that venue (`settings.publish.auto_paused`) until a person publishes (T76). Publishing is per menu: each menu has its own draft and its own published version (D90), and the venue is Live when its live menu is published. Unpublish withdraws a venue's guest files and makes it a Draft until the next publish (D86).

### Files on the CDN

| Path | Contents | Cache |
| --- | --- | --- |
| `/snap/<snapshot_id>.json` | The snapshot. Never changes | Immutable, cache for a year |
| `/m/<menu>/<venue>/current.json` | `{snapshot_id, version, hash}` | 30 seconds, or pushed over SSE to always-on screens |
| `/m/<menu>/<venue>/live.json` | Live overlay: `{version, items: {"nd_x": {"sold_out": true}}}` from the service edition | 15 seconds |
| `/a/<asset_id>/<variant>.webp` | Image variants, turned upright. Made by the worker's `asset-variants` job, or by the `variants:backfill` command (`docs/guides/local-development.md`) | Immutable |
| `/o/<organisation>.json` | The organisation's index (D84): its live venues (D86) by address name, each with `venue_id`, its live `menu_id` and its internal public code, and an `old_names` map from an earlier venue name to the current one. Under an earlier organisation name the file is only `{redirect_to}` | 30 seconds |
| `/v/<code>.json` | `{venue_id, menu_id, slug, organization}`: the venue's live menu only (D88), for the older address `/m/<slug>-<code>` | 30 seconds |
| `/t/<code hash>.json` | `{venue_public_id, venue_slug, organization_slug, table_label, menu_id}`: what a table's code means and the menu it opens, resolved by the publisher from the routes (D95). Named by the code's SHA-256 since the codes were sealed (D122 §9) | 30 seconds |
| `/b/<venue>.json` | What the venue's booking page shows (#577): its name, whether it takes online bookings, its clock, weekly hours and closed dates; and the venue's own privacy notice address (`privacy_url`, #1136), which the song and booking pages and Restro's notice page `/legal/privacy?venue=<public code>` link. Written for every published venue, whatever its modules, by the worker's `publish-booking` job, queued in the same transaction as a change to what it holds | 30 seconds |
| `/q/<venue>.json` | The venue's song queue as the whole room reads it (#525): the night, the requests with the DJ and the requests waiting with their places, each with its song, its supporter count and the name its guest chose to show. Public fields only: no amount, no name nobody opted into, no greeting text, nothing that implies a clock (D165). Written by the worker's `publish-song-queue` job, which every write that moves the queue, and every switch of the song requests module, queues in its own transaction, merged per venue; with the module off the file has no song and no name in it | 15 seconds |

The shapes are `packages/core/src/guest-files.ts`; the publish store is `packages/assets` (R2 behind the CDN, or one local volume served by the web app on staging, D172).

Rollback is moving the pointer back to an earlier snapshot. Per menu and venue the live version and up to two earlier published ones can be restored; any other version is purged (see Deletion and the purge, D96). The overlay lets bar staff mark items sold out ten times a night without publishing ten snapshots.

#### Guest addresses (D84)

A venue's menu is at `<our domain>/m/<organisation>/<venue>`: the organisation's address name (`auth_organization.slug`, unique platform-wide) and the venue's address name (`venues.slug`, unique within its organisation); both are generated from names and editable. The page is a static shell. It reads `o/<organisation>.json`, follows an earlier venue name (`old_names`) or an earlier organisation name (`redirect_to`), corrects the address bar, then reads the live menu's files; a table file may name another menu (D95), so the page waits for it. It never reads the database (rule 4). The venue's random public code (`venues.public_id`, 12 characters) is internal: the key of `v/<code>.json` and what a table file names. The older address `/m/<slug>-<code>` keeps working and moves to the new address once its `v/` file names the organisation, and `/t/<token>` leads to the new address. Earlier names stay reserved (`venue_slug_history`, `organization_slug_history`): nobody else can take them, a venue may take its own earlier name back, and a purged venue's names are free again inside its organisation. The CDN keeps these small files 30 seconds, so a rename reaches a guest who typed the old address within that time through the redirect entries. The venue's booking page (#577) is at `<our domain>/book/<organisation>/<venue>`, and a guest's own link to their booking (#579) at `/book/<organisation>/<venue>/<token>`. The page resolves the address through the same `o/<organisation>.json` and corrects the address bar the same way, then reads the live menu's files and the booking file `b/<venue id>.json`; a missing booking file means the page was never written. The path parts that custom domains drop (D80) are not built yet (DM1).

### Snapshot shape

Normalised by id, with ordering carried by the id arrays:

```json
{
  "schema": "menu-snapshot/1",
  "snapshot": {
    "id": "sn_5d2…", "version": 128, "hash": "b71e…",
    "published_at": "2026-10-08T21:04:12+03:00",
    "menu_id": "nd_m01", "venue_id": "vn_beach",
    "edition": ["master", "venue:vn_beach", "service:2026-10-08"]
  },
  "locales": { "default": "bg_BG", "available": ["bg_BG", "en_US"] },
  "currency": "EUR",
  "theme": { "palette": ["#f1f2f3", "…"], "font": "Inter", "radius": 4, "shadow": 2, "logo": "as_logo",
             "roles": { "light": { "background": "#f6f1e7", "…": "…" }, "dark": { "background": "#13201a", "…": "…" } },
             "scheme": "auto" },
  "assets": {
    "as_9f2": { "w": 1600, "h": 1200, "focal": { "x": 0.5, "y": 0.4 },
                "alt": { "en_US": "Negroni on ice" },
                "variants": { "thumb": "/a/as_9f2/w320.webp", "card": "/a/as_9f2/w640.webp" } }
  },
  "field_types": { "abv": { "type": "number", "label": { "en_US": "ABV" }, "unit": "%" } },
  "menu": { "id": "nd_m01", "title": { "en_US": "Bar" }, "intro": {}, "availability": null,
            "sections": ["nd_s1"] },
  "sections": {
    "nd_s1": { "title": { "en_US": "Cocktails" }, "description": {}, "image": null,
                "hints": { "color": null, "icon": null, "layout": "vertical" }, "sections": [], "items": ["nd_i1"] }
  },
  "items": {
    "nd_i1": {
      "name": { "bg_BG": "Негрони", "en_US": "Negroni" },
      "description": { "en_US": "Gin, Campari, vermouth" },
      "price": { "amount_minor": 1250, "currency": "EUR" }, "price_from": null,
      "image": "as_9f2", "allergens": ["sulphites"], "dietary": ["vegan"], "tags": ["signature"],
      "portion": { "value": 90, "unit": "ml" }, "badges": ["new"],
      "availability": { "state": "available", "schedule": null },
      "orderable": true, "modifier_groups": ["nd_g1"],
      "fields": { "abv": 24 }
    }
  },
  "modifier_groups": { "nd_g1": { "name": { "en_US": "Gin" }, "min": 0, "max": 1, "options": ["nd_o1"] } },
  "options": { "nd_o1": { "name": { "en_US": "Premium gin" }, "price_delta": { "amount_minor": 300, "currency": "EUR" } } },
  "design": { "general": { "corners": "soft", "...": "..." }, "items": { "layout": "list", "guest_switch": "on", "...": "..." }, "...": {} },
  "features": { "filters": true, "call_waiter": { "enabled": false, "kinds": [] },
                "bill": false, "ordering": false, "pay": false },
  "layout": { "default": "list", "guest_switch": true }
}
```

A venue's attributes are published through the same `field_types` and `fields` (#1447), only those guests see: neither the name nor the text of a staff attribute is in any file. An attribute's key in the file carries its place (`attr_0003_…`), because the file's keys are sorted and the guest page lists extra fields in that order. Moving one therefore changes the file, and the publish summary compares without the place. The leak guard knows them in two places only: a name or a text guests see may read like a POS id where the file carries it, because a person typed it here, and a staff-only text is compared with the file's texts but not with the format's own key names; no staff-only attribute's key may stand anywhere in the file. The same narrow rule holds for a venue's translation of a POS's option heading, only in the name of the group it fills and only in that language (`headingTexts`); Restro's own translations of common headings (#1446) have no such exception. `attributesWaiting` compares the file guests have with the one the next publish would make, for the Studio's "Guests will see the change after you publish".

Each item also carries `order_mode` (`orderable` or `ask_waiter`); `hidden` items are left out of the snapshot (decided 2026-10-08). `locales.default` is the venue's main language and `locales.available` the languages guests see (D77, D218). The publisher leaves out every text in a language guests do not see, with one exception: a name that has no text in any language they do see is published in one other language it has, so that the item, the section or the choice does not disappear.

#### The look, the template, the layout and the guest services (D69–D71, D92, D93)

Six fields were added to `menu-snapshot/1` after it first shipped. All are optional. The look and the guest services come from venue settings; the layout comes from the venue's design record (D129) and from a field of each section (D92). The schema stays `menu-snapshot/1`; the additions are additive.

| Field | Holds |
| --- | --- |
| `theme.roles` | The eight colour roles (`background`, `surface`, `accent`, `on_accent`, `text`, `muted`, `accent_text`, `border`), each a lower-case `#rrggbb`, for a `light` and a `dark` screen, and, when the roles are derived from the venue's three colours, the ten roles of D93 (see The theme, R13), each optional. The publisher always writes it |
| `theme.scheme` | The venue's light/dark policy: `auto` (follow the guest's phone), `light` or `dark`. Always written |
| `design` | Every option of the venue's design record (D129, D130), page by page: short lower-case tokens the contract schema checks, and the leak guard allows only the contract's words. Written whenever the publisher publishes; a snapshot without it (one published before it) reads as before |
| `presentation` | `{face, options}`: the template the venue chose. **New snapshots no longer write it (D129)**: the schema keeps it optional so a snapshot published before still parses and draws its template |
| `features` | The guest services the venue switched on: `filters`, `call_waiter` (`enabled` and the request `kinds`), `bill`, `ordering`, `pay`. Always written; a venue that has set nothing gets filters on and every service off |
| `layout` | `{default, guest_switch}`: how the menu starts (`list`, `one` column or `two` columns) and whether guests may switch it. From the design record's Layout and Guest switch (D129; before it, the menu's `settings`). The publisher always writes it; a venue with no record publishes Basic's `list` with the switch on. Replaces the face options `layout` and `layoutSwitch` |
| `sections.<id>.hints.layout` | `vertical` or `horizontal` (drawn as a row, the face's photo strip). Set per section in the composer; the publisher always writes it, and a snapshot without it reads as `vertical`. Replaces the face option `featureFirstSection` |

The menu's header name (`menus.name`, D92) is not in the snapshot yet; `menu.title` still comes from the menu node (a T79 follow-up).

**Optional forever, parser-first after deploy.** Inside `menu-snapshot/1` a new field is optional forever, so a snapshot published before it still parses (no `roles`: the shell derives them from the palette as it always did; no `features`: the defaults; no `presentation`: the default template; no `layout`: the shell reads `two` columns with the guest switch on, and sections as `vertical`). After the first deploy, a new field ships in the reader one deploy before the publisher writes it. A phone still running an older reader keeps its current menu on screen until it reloads, because the pointer poll ignores a snapshot it cannot parse. The live overlay's top level ignores keys it does not know; the snapshot itself stays strict for unknown keys. A breaking change needs a new schema version. One consequence of the new fields: the first publish of each venue after the deploy makes a new snapshot, because the look fields are always written.

### What a snapshot never contains

External ids (Barsy article, category, place ids), Barsy internal names (except the D75 stand-in for a missing public name), cost or delivery prices, `internal_note` and any other internal field, override bases, review state, or anything a guest should not see. The order backend maps `nd_` ids to Barsy ids on the server side.

## The visualization shell

The shell turns a snapshot into a view model by applying the population rules; a face only draws that view model. Every rule lives in the shell, so a new face can change how things look but never what is shown, in what order or in what state.

### What the shell does, in order

1. Load `current.json`, then the snapshot it names, then `live.json`.
2. Build the context: language (URL, then browser, then the snapshot default), the venue's local time, the channel (`qr`, `print`, `tv`, `kiosk`), the table token if any, whether ordering is switched on for the venue, and which guest services the platform supports (`capabilities`, all off until a service exists).
3. Apply rules R1–R15 below to produce the view model.
4. Hand the view model to the face with the host props: the asset base URL, the menu's languages, the table label, the font stacks, the colour scheme, the template's options from `presentation`, and the `services` binding when the host has one. The face gets nothing else.

The same snapshot, overlay and context always produce the same view model, so the rules are unit-tested without any face.

### Population rules

| ID | Rule |
| --- | --- |
| R1 Visibility | A node is shown only if it is in the snapshot. Outside its schedule it is shown as scheduled ("from 18:00") on `qr` and `kiosk`, and left out on `print` and `tv` |
| R2 Order | Sections, Items, groups and Options appear in snapshot array order. A face may flow them into columns or pages but may not reorder or regroup them |
| R3 Language | For each text: requested language, then the menu default, then any available. Never empty. A fallback text carries its real language so the face can set the `lang` attribute. A tag has no fallback: without a name in the requested language it is left out of the items and the filter (D220). A venue's attribute has none either: it shows only with both its name and the item's text in the requested language (#1447); the fixed fields, such as abv, show in every language. The heading of a group of options that the POS gives in another language takes the venue's translation of it at publishing, then Restro's own where it is a common one (#1446), before any fallback (#1447) |
| R4 Money | Formatted from minor units for the language's locale and the snapshot currency. `price_from` shows as "from …". Option deltas show as "+3,00 €" |
| R5 State | Each Item is `available`, `sold_out` (overlay or snapshot), `scheduled` or `unavailable`. The menu setting `sold_out_display` (`show` or `hide`) is applied here, never by a face |
| R6 Allergens | Every face must make each food Item's allergens reachable: icons or codes inline, a numbered legend (print), or a visible allergen-info link or QR code (TV). No face may omit them; EU food law requires this information |
| R7 Required slots | Name; price when priced; allergen access; state. A face that cannot render one cannot be installed |
| R8 Empty optional slots | Description, image, badges, portion, dietary, custom fields: an empty slot collapses. No face prints placeholder text such as "No value set" |
| R9 Text length | Names are never truncated; print and TV reflow or paginate instead. Descriptions may be cut only where the face offers a way to read the rest (`qr`, `kiosk`). Text that does not fit is a preview warning |
| R10 Images | The shell picks the asset variant from the face's declared slot size and pixel density, crops around the focal point, and uses the face's declared no-image layout when there is no image |
| R11 Ordering controls | Shown only if the Item is `orderable` and its order\_mode is orderable, ordering is on for the venue, the channel supports ordering, and a valid table token is present. An ask\_waiter Item shows its price and an "Ask your waiter" action instead |
| R12 Custom fields | Rendered through `field_types` with one renderer per field type, in template order (the fixed fields, then the venue's attributes in the venue's order), into one `extra_fields` slot |
| R13 Theme | Faces use theme tokens only, never hard-coded colours. The snapshot carries the venue's eight colour roles for a light and a dark screen (`theme.roles`), and, when derived from the venue's three colours, the ten more of D93 for status, disabled, selected, focus, backdrop and strong border, so a face never improvises them; every text-on-colour pair reads at 4.5:1 or better, and a control outline or ring at 3:1. The shell checks the published roles again, repairs a failing text colour with the nearest readable one (it drops a failing D93 role instead of repairing it), and derives the roles from the palette when a snapshot has none. `theme.scheme` is the venue's light/dark policy, passed on to the face. A face declares the pairs it paints (`colour_pairs` in its manifest), and the contract tests check each one in both schemes |
| R14 Determinism | No rule reads anything outside the snapshot, the overlay and the context |
| R15 Features | Fail-closed. A control for a guest feature (filters, call a waiter with its request kinds, the bill, ordering, pay) is allowed only when the venue switched it on, the platform supports it, the channel is interactive (`qr`, `kiosk`) and a confirmed table token is present; filters need the venue's switch and at least one tag or dietary chip on the menu, not a table. A missing, unreadable or unknown input means off. Allergen information is not a feature and has no switch (R6). The face marks each control with its `menu.*` slot, and a control that is off is not in the page at all |

### The theme (R13)

A venue chooses three colours in the composer's Design subtab (D92): a **primary** (about 60%: the page), a **secondary** (about 30%: the panels behind photos, the header) and a **tertiary** (about 10%: badges, buttons, highlights). The colour card is brand-first: it starts with the brand colour (the tertiary), and the page and the panels start as calm tints of it and stay editable. The publisher works out the roles for both schemes in OKLCH (the eight below and the ten of D93, after the list) and never stores them, so a better derivation reaches every venue with its next publish.

| Role | Light screen | Dark screen |
| --- | --- | --- |
| `background` | The primary | The primary's hue at lightness 0.18, chroma reduced |
| `surface` | The secondary | The secondary's hue at lightness 0.24, chroma reduced |
| `accent` | The tertiary | The tertiary, lightened until it stands out (3:1) on the dark page |
| `text` | A deep, low-chroma ink in the primary's hue, darkened until it reads on page and panels | A light ink in the primary's hue |
| `muted` | The softest blend of the ink toward the page that still reads | Same rule |
| `accent_text` | The accent with its lightness moved until it reads on page and panels | Same rule |
| `on_accent` | The first of page, ink, white and black that reads on the accent | Same rule |
| `border` | 15% of the ink in the page | Same rule |

**Ten more roles (D93).** Faces no longer choose their own status, disabled, selected, focus, overlay or strong-border colours; the engine derives them for both schemes, with decorative mixes in OKLab. All are optional in stored and published JSON, so a snapshot from before still parses.

| Role | Holds | Must read |
| --- | --- | --- |
| `error`, `error_text` | A status fill, and the same colour as text | `error_text` 4.5:1 on page and panels |
| `success`, `success_text` | A status fill, and the same colour as text | `success_text` 4.5:1 on page and panels |
| `disabled_text` | Text of a disabled control | 3:1 on page and panels |
| `selected`, `selected_text` | A soft accent fill for a selected item, and its text | `selected_text` 4.5:1 on `selected` |
| `focus` | The focus ring | 3:1 on page and panels |
| `backdrop` | The colour behind a sheet (a face blends it with alpha) | none |
| `border_strong` | A control's outline | 3:1 on page and panels |

Text pairs read at 4.5:1 and controls at 3:1 (WCAG 1.4.11); a scheme is checked on a D93 pair only when it has both of its roles. Still to come under D93: softer dark accents, an APCA second check and an increase-contrast variant.

- **Readable for any three colours.** The seven pairs (`text`, `muted` and `accent_text` on `background` and on `surface`; `on_accent` on `accent`) read at 4.5:1 (WCAG AA). Where colour theory cannot reach it the ink falls back to black, white or the grey between. When the page and the panels sit on opposite sides of mid-grey, no colour reads on both, and only then the panels move in lightness (hue and chroma kept).
- **Overrides.** Under a collapsed "Advanced", any of the eight base roles of either scheme can be set by hand and is kept as set. A theme with a pair that does not read cannot be saved. The ten D93 roles are derived only for now; Advanced shows them read-only (a T79 follow-up).
- **Suggestions, no presets.** Colour-theory suggestions (complementary, analogous, triadic, split-complementary, monochrome) turn one colour into three. The Design subtab no longer offers theme presets or a swatch palette (D92); the designer's four starting points (Botanical, Midnight, Nordic, Terracotta) remain in core, and the Design form never saves one.
- **Fonts, corners, shadow.** Six families with Cyrillic letters (Inter, Manrope, Montserrat, Playfair Display, Lora, Unbounded), served by the web app itself so a guest's phone never calls a font host; corner radius 0–32 px; shadow 0–5.
- **Older venues.** A venue that only set a brand colour, or nothing, publishes as before: its roles come from its palette.

### The design record (D128–D130)

From 10-27 the venue's look is one **design record** per venue (D129): a value for every option of D130's list, a revision number, and the name of the Style it came from. It replaces `venues.settings.theme` and `presentation` (the template choice and per-face options) and absorbs the menu's `layout` and `layout_switch`; the three colours, the Advanced roles and the logo stay as this section describes, and the Styles (D128: Basic, Editorial, Soft, Classic, Club, plus an organisation's saved Styles) are presets of the same record. It is stored at `venues.settings.design` (migration 0051 gave every venue a Basic record with what it had set: colours, roles, logo, screen and font as they were; radius and shadow as the nearest Corners and Depth word, at square 0, soft 8, round 16, extra 24 px and none 0, low 1; the live menu's layout and switch). A venue without a record reads as Basic at revision 0. A stored value that is not a valid record (a value or option later removed from the contract, a hand-edited row) reads as Basic for the editor, whose next save replaces it, but a publish is refused (`invalid_design`). Writes go through `core.apply`'s one op `setDesign` with provenance and one event (rule 1), the only writer, held by `scripts/design-writers.test.ts`; a stale revision is refused and answers with the stored record. The snapshot publishes the record's values as the `design` block beside `theme`, every value a short lower-case token checked by the contract schema; the renderer draws from it, and the leak guard allows only the contract's words. Nothing in the record can hide an item, a price, allergens or a part of an item's row (D130's never-list; D131 hides sold-out items in the shell, not in the design). The option list itself lives in D130 and in the contract file the spec issue names; the two are kept equal by a test.

### The face contract

Each face ships a manifest. Installing a face validates the manifest against R6, R7, R9 and R15, and the contract tests run against it. The example is the manifest of the Editorial Market, the default template:

```json
{
  "face": "editorial-market",
  "version": "1.0.0",
  "channels": ["qr"],
  "slots": {
    "item.name": "required",
    "item.price": "required",
    "item.allergens": "required",
    "item.state": "required",
    "item.description": { "optional": true, "lines": 3, "overflow": "expand" },
    "item.image": { "optional": true, "variant": "card", "aspect": "4:3" },
    "item.badges": "optional",
    "item.portion": "optional",
    "item.dietary": "optional",
    "item.tags": "optional",
    "item.extra_fields": "optional",
    "item.modifiers": "optional"
  },
  "allergen_mode": "inline_codes",
  "no_image_layout": "text_only",
  "ordering": true,
  "paging": null,
  "features": ["filters", "call_waiter", "bill", "ordering", "pay"],
  "colour_pairs": [
    { "fg": "text", "bg": "background" }, { "fg": "text", "bg": "surface" },
    { "fg": "muted", "bg": "background" }, { "fg": "muted", "bg": "surface" },
    { "fg": "accent_text", "bg": "background" }, { "fg": "accent_text", "bg": "surface" },
    { "fg": "on_accent", "bg": "accent" }, { "fg": "background", "bg": "text" }
  ],
  "options": {},
  "tokens": ["color.background", "color.surface", "color.accent", "color.on_accent", "color.text",
             "color.muted", "color.accent_text", "color.border", "font", "radius", "shadow", "logo"]
}
```

- **`features`** lists the guest features the face has controls for. A feature the face does not list is never offered; one it lists is drawn only when R15 allows it. A face that lists `ordering` must declare `ordering: true`.
- **`options`** are the settings a venue may change, by camelCase key, each with a `type` (`enum` with its `values`, or `boolean`), a `default` and a `label` in Bulgarian and English, so the admin builds its form from the manifest. A `group` of `look` puts the option in the Design tab; `feature` puts it in the composer's Guest features panel. The shell's `resolveOptions` keeps a published value only where it fits the declaration and falls back to the default otherwise; the face keeps no defaults of its own. Since D92 the Editorial Market declares none (`options: {}`): the menu's layout, whether guests may switch it and which sections are drawn as the photo strip are menu and section settings, published as `layout` and `hints.layout` (see Snapshot shape), not face options.
- **`colour_pairs`** lists what the face puts on what (a foreground role on a background role). The contract tests check each pair in both schemes of every fixture, and a face with a raw inline colour fails (R13).
- **Tokens.** The face lists the theme tokens its CSS reads (`palette.50` to `palette.950`, `color.<role>`, `font`, `radius`, `shadow`, `logo`).
- **Host props.** Every face receives the same props from its host: the view model, the asset base URL, the menu's languages and a language callback, the table label, the font stacks, the colour scheme, the venue's `options` and the `services` binding.

### The template registry (D69)

A venue's template is the `presentation.face` of its snapshot; a snapshot published since D129 names none and draws the default. Templates are code packages (`packages/faces/*`), listed in the web app in two files:

- `faces/manifests.ts` holds what is known without loading a template: its manifest, its names in Bulgarian and English, its picture and whether it is hidden. Server code reads this one (the Design tab's actions check that a template is real and visible, and what its options are).
- `faces/registry.ts` is built from it and adds `load()`, a lazy import of the template's components. Only client code imports it: a server module that imports the registry makes the build follow `load()` into the components and fail.

The registry holds one face, `editorial-market`, the renderer (D128); the guest page no longer reads a face from the snapshot, so an old snapshot's `presentation` draws the renderer too. A template can be listed only if it passes the face contract on every fixture: the registry test runs the shell's `faceContractSuite` for every entry. The venue picks its template in the composer's Design subtab (D92), which previews the unsaved look on a phone frame; the guest functions (the service switches) are their own card there. A template's own options, if it declares any, are `look` or `feature` options as above; the layout is not one of them.

### Guest services: the face side (D71, D72)

The faces draw the bag, the table bill, call a waiter, pay and the receipt before any backend exists, so the platform half can be built against a fixed contract. The two halves meet in the services contract of `@restro/shell`; the platform half is Outbound: orders and tables, and Paying in the app, below (first designed in `docs/reviews/connector-architecture/A5-guest-outbound.md` section 5.1).

- **Host to face: state.** `ServiceState` is the host's own record of the bill (sent orders, lines, total), the waiter requests (with their status), the payment quote (subtotal, tip, VAT, total, the methods allowed) and the receipt. The face draws it and nothing else.
- **Face to host: commands.** The guest's actions are `order.send`, `service.request`, `service.cancel`, `pay.quote`, `pay.start` and `receipt.action`. Each carries an `actionId`, a uuid made once per user action and reused on a retry, so the host can answer a repeat with its first answer. A command carries our ids (`nd_`), quantities and notes, never a barsy id or a table token. One command names a price: each line of `order.send` carries the unit price the phone showed, options included, in minor units, and the server only compares it with its own (D222). No command sets a price.
- **The host answers** `accepted`, `rejected` or `pending`, with an optional message and a short reference.
- **No local success.** A face shows *pending*, then *accepted* or *rejected*, and never succeeds on its own: it adds no order to the bill, confirms no waiter and reports no payment. An order is "sent" only when the host accepts it or its bill holds it; a rejected order keeps the guest's bag. A waiter is "on the way" only when a request of the host's says so. A payment is "paid" only after the host accepted it and its state holds a receipt that was not there before.
- **What the face may compute.** The bag estimate (unit price plus the chosen options, times quantity), labelled approximate, with the money module; nothing else. Totals, tips, VAT and splits come from the platform's quote.
- **Fail-closed.** A service control is drawn only when R15 allows it and the host bound `services`. Guests see a service only once the platform supports it and the venue has its module on (D155).
- **The admin's preview** (the Design tab's "Preview guest services" switch) binds a demo host from the face's `./preview` subpath. It shows the services the venue switched on at a demo table, every sheet marked "Preview", and sends nothing anywhere. Guest pages never import it.

### Planned faces

| Face | Channel | Paging | Ordering | Allergen mode |
| --- | --- | --- | --- | --- |
| QR phone: the renderer (`editorial-market`, built, D128) | `qr` | Scroll | Yes | Inline codes |

Decided 2026-10-08 (D38): QR → phone is the only channel. Kiosk, A4 print, TV board and delivery-feed faces are dropped from scope; further faces are alternative phone designs that pass the same contract.

### Contract tests

A set of 13 fixture snapshots covers the hard cases: 60-character names, six languages, no images, sold out, scheduled, 300 Items, deep modifier groups, ask-the-waiter items, tags and dietary labels, custom colour roles, and the guest features all on and all off. Every face renders every fixture on every channel it declares, through the shell's `faceContractSuite`. The tests assert that each visible Item has every required slot (each slot carries a `data-slot` attribute), that only `nd_`, `as_` and `tg_` ids appear (never a Barsy id or an internal field), that the feature slots (`menu.filters`, `menu.call_waiter`, `menu.bill`, `menu.bag`, `menu.pay`) exist exactly when R15 allows them, that the face's CSS chooses no colour of its own, and that it styles nothing outside its own root (no `html`, `body` or `:root` rule). The tests read markup; they compare no screenshots. A separate Playwright run saves a matrix of screenshots (themes, schemes, languages, widths) for people to review.

## End-to-end traces

Four changes, followed from where they start to the guest's screen. A Barsy price change reaches guests in about two minutes; a sold-out mark from our editor reaches them in about 15 seconds.

### 1. A bartender changes a price in Barsy

1. **21:03:10** In Barsy, the Negroni goes from 11,00 € to 12,50 € at both venues.
2. **By 21:04:10** Barsy's once-a-minute check sends `{"articles":[{"102751":"U"}]}` to `/barsy/int_club`. The receiver verifies the signature, stores the payload in the inbox and answers 200.
3. **+10 s** The debounce window closes. One multi-method request fetches article 102751 with `?bid=1` and with `?bid=2`.
4. The new source records are stored (hash changed). The mapping writes `price = 1250` to the `barsy` layer with scope `venue:1` and `venue:2`, and appends two `events` rows.
5. The resolver recomputes the Bar menu for both venues. The policy for a Barsy price change is to publish automatically.
6. **+30 s** The publish window closes. Snapshot v129 is written for each venue and the pointers are updated.
7. **Within 30 s more** Phones pick up the new pointer; TV boards get it pushed. Total: about two minutes. A guest who sends an order from a page that still shows the old price is asked first: from step 4 on Restro has read 12,50 €, so the Send is refused with the old and the new price, and goes in once the guest confirms (D222). In the seconds before Restro has read the change it cannot ask; the bill is still Barsy's, at 12,50 €.

### 2. The manager adds a photo and new copy by hand

1. The manager opens the Negroni in the editor. Name, description and price show as "From Barsy"; the image is "Owned here".
2. They upload a photo and write a description. The save writes the photo to the `manual` layer and the description to `override`, over Barsy's text, or to `manual` in a language Barsy has none in, with the manager as actor.
3. The preview shows the draft through the QR and print faces. The print face warns that the description runs to four lines and will be cut to three.
4. They press Publish. Snapshot v130 goes out.

### 3. Staff delete an item in Barsy and recreate it

1. A `D` webhook for article 102751 arrives. The source link becomes `deleted`, the Item is hidden, and a snapshot is published automatically. The photo and copy stay on the Item.
2. A `C` webhook for new article 103020 ("Negroni") arrives. A new Item is created and published automatically, per the publish policy.
3. The relink check sees a deleted link with the same name from 4 minutes ago and opens a review item: "Is the new Negroni the old Negroni?"
4. The manager confirms. The link moves to the old Item, which keeps its photo, copy, placements and history; the new Item is discarded; the next snapshot shows the Negroni again.

### 4. The bar runs out of limes during service

1. At a hand-made venue, a manager taps Sold out on the mojito in our editor; hand-made venues keep that switch, while on a POS venue the POS says what ran out and nobody marks sold out in Restro (D124 §6). The save writes `sold_out = true` to the `edition:service` layer for today.
2. The shell overlay `live.json` is regenerated: `{"nd_i7": {"sold_out": true}}`. No snapshot is published.
3. Within 15 seconds every phone shows the mojito as sold out and hides its order button (rule R11).
4. At a POS venue the mark comes from the POS: staff take the mojito off sale there, or a menu reading or the check right before a Send finds it unavailable. A sold-out mark sourced from the POS is written through `apply()` and the item greys out the same way (D122 §4, Stock). For Barsy the change is found by the next incremental read and takes the trace 1 route; when the venue turns on the optional stock loop, items that run out in Barsy's stock follow the same route.

## Failure modes and guarantees

The system is built so that no failure empties a menu or shows a guest something unsafe. When in doubt it keeps serving the last good snapshot, and the only thing allowed to run ahead of a person is a change in the safe direction (hidden, off sale, sold out).

This table covers the menu side and the failures of ordering onto the bill (D116, D120, D122 §4 and §6). The failures of paying in the app are set out under Paying in the app (unknown outcomes, deadlines and recovery, D127).

| Failure | What happens | Guarantee |
| --- | --- | --- |
| Barsy unreachable or timing out | Jobs retry with backoff; the integration shows as degraded in the editor | The last snapshot keeps serving; nothing is hidden because Barsy is down |
| A full pull fails part-way | Pages already applied stay (they are valid updates); deletion detection is skipped; the publisher waits | Absence means deletion only after a complete, successful pull |
| A webhook never arrives | The 10-minute incremental loop or the nightly pull finds the change | Every Barsy change lands within 10 minutes, or by the next morning for deletions |
| A webhook arrives twice | The inbox's unique `X-Webhook-ID` stops the second; unchanged hashes make any re-fetch a no-op | Re-delivery changes nothing |
| A forged webhook | Signature check fails; stored and answered 401 | No unsigned payload is processed |
| Our receiver is down | Barsy retries and holds the changes; the daily health job restarts a deactivated subscription and reconciles | No change is lost, even past Barsy's 14-day cut-off |
| A Barsy call exceeds 30 seconds | The page size halves and the call retries | Large catalogs still sync |
| A wrong catalog root or mapping hides most Items | The complete read is adopted and published, and the `menu_changed_a_lot` alert tells the venue and Restro's team how many items went and came (D191) | A big change never goes unnoticed; a read with a failed page still concludes nothing (rule 6) |
| A mapping bug | Fix the mapping, bump `mapping_version`, replay tier 1 | Repaired without calling Barsy |
| Barsy credentials revoked | Calls return 401; the integration goes to error and the tenant admin is alerted | Data stays as it was |
| The POS key is invalidated (the POS was registered elsewhere) | Order calls fail with the POS error and alert | Only one owner may re-register; nothing registers itself automatically |
| Clock skew between us and Barsy | The 5-minute cursor overlap absorbs it | No change falls between two incremental runs |
| A hand edit and a webhook touch the same Item | They write to different layers; the resolver decides. Same-layer edits are caught by the editor's base revision | No write silently overwrites another |
| Allergen data disagrees between sources | V5 leaves the Item out until a person resolves it | A guest never sees allergen data that a source contradicts |
| A bad snapshot is published | Move the pointer back to the previous snapshot | Rollback in one step, within 30 seconds at the edge |
| A sent order gets no answer from the POS | The worker reads the table back and matches the new lines itself; it never sends the order a second time. If it still cannot tell, the sent order is Unconfirmed, the table pauses and staff are alerted | A sent order is never doubled and never silently lost (D116, D120, D122 §4) |
| The POS stops answering for a login or the venue | A connection pause, or the venue pause when all connections are paused; phones show that ordering is paused; the Restro team is alerted; the pause lifts by itself after good probes. During service hours, or while a table staff opened by hand outside them is open, a quiet connection is checked about once a minute, so this is found before a guest sends (D192) | The menu keeps serving from files; nothing is sent while the POS is down (D102, D120, D122 §6) |
| A POS reading is partial or fails | It counts as a failed reading: it ends no sitting, clears no order, lifts no pause and never says "Your bill changed" | Rule 6 |
| The POS reports an item unavailable | A sold-out mark sourced from the POS is written through `apply()`, the item greys for every phone and Tonight gets a notice; it clears when a later complete reading shows the item available | Rule 5: our layers only make the menu more cautious (D122 §4, D124 §6) |

## Outbound: orders and tables

Ordering from the menu is open (D79, map #29). Part 1 puts a guest's order onto the table's bill and gives staff the Tonight screen; it is specified in spec #64 and built on `staging` against a simulated POS, because the pilot's POS (Mistral) has not answered yet. Paying in the app (part 2) is specified in spec #102 and described in Paying in the app below; it is built against a simulated payment provider and Stripe's sandbox. This section describes the seams those decisions fix; where it and a decision differ, the decision wins and the difference is a bug here.

The face half of this path is built (D71, D72): see Guest services under The visualization shell. It fixes what the guest's phone sends (commands with an `actionId`; a Send names the price the phone showed, which is compared and never charged, D222) and what it draws (the host's state, never its own success).

The order path runs the opposite way to collection: the menu is read from a POS and merged, while an order is added to the POS's bill the way a waiter adds one (D110). The POS stays the only truth of the bill; Restro keeps only its own orders and payments (D111). Nothing in the platform or the integration layer knows a specific POS: a connector does the safest thing its POS allows, and the platform only says "put these lines on this table's bill" (D115, D122 §1). The terms are the GLOSSARY's: order, sent order, POS bill, bill, sitting, open for phones, bar, payment table, Tonight.

### From the phone to the bill (D111–D117, D122 §4)

- **The guests' order** is one per table and sitting, shared by every phone opened from the table code (D117). Pay-first items stay in it until someone pays for them (part 2).
- **Send** turns the on-the-bill lines into one sent order for the table: priced on the server, never from the phone (D72, D121): a POS item at the newest price Restro has read, also where the venue has not published it yet, and a hand-made item at the published one. One sent order is in flight per table. It goes onto the table's oldest open POS bill of the current service day, the way a waiter adds an order (D115, D124 §2); the guest still sees one bill (D111).
- **The guest agrees to the price** (D222). The phone sends the unit price it showed for every line, and `changedPrices` (`packages/core/src/service/price-check.ts`) compares each with the server's. Any difference, up or down, refuses the whole Send with `price_changed` and the old and new price of every changed line: nothing is written for the table, no payment opens and the POS is not called. The phone that sent asks once about all of them, and the guest sends at the new prices or takes the item out. A Send with no shown price, from a page opened before this existed, is refused as `page_outdated`. The agreed price never goes to the POS (rule 5).
- **The POS itself is asked last** (D222 point 5, #1482), where its connector declares `currentPrices`: right before `addLines`, beside the read of item availability, the worker asks what the order's items and options cost now (`apps/worker/src/jobs/current-prices.ts`). Any difference from the price the guest agreed to ends the order as Not sent with the reason `price_changed`. Its lines go back to the table's order, each stored line keeps the price the POS gave (`newUnitMinor`), and the phone that sent it opens the same popup from the table's state (`newPricesToAsk`), with only the changed items that are still in the order; where none is, it opens nothing.
  - **It never stops an order.** The read gets `PRICE_READ_LIMIT_MS` (3 s) for its turn and as long to answer. One that fails, is incomplete or is late concludes nothing (rule 6): the order goes in as it would without the check, and the log says so.
  - **It is no menu read.** What it finds is never written to the menu (rule 1). `loadSendMenu` takes a price from the newest order that ended for it only until the menu is read again, so a price the guest has just confirmed is not asked about twice.
- **So does a booking or a song** (D222 point 6). A booking request, a new song request, a greeting and joining a request each carry the one amount the phone showed, in minor units, 0 for free or no prepayment. The command compares it with the server's own amount inside the transaction that would write the row: a difference, free to paid and back included, answers `price_changed` with both amounts and writes no booking, request or payment; no amount at all answers `page_outdated`. A repeat of an accepted action id is answered as before, whatever the price is now. A waiting song request keeps its price and a join is compared with tonight's (D162, D197). A tap on a song the DJ already has takes nothing (D200), so nothing is compared.
- **The sent order's states** are those of D116 as refined by D122 §4: Waiting, Sending, Checking, Added, Not sent, Unconfirmed, and Awaiting approval only where the connector declares approval at the bar.
- **Did it land?** A timeout tells Restro nothing, so it is never answered by a second write. The worker reads the table before sending and, after a timeout, reads it back and matches the new lines itself; only when it still cannot tell is the sent order Unconfirmed, the table pauses (D120) and staff are alerted (D122 §4).
- **Only guests at the table can order** (D118, D119, D121, D122 §4): the table must be open for phones inside the venue's opening hours, or opened by hand outside them once staff confirmed the question (kept on its sitting, `sittings.opened_outside_hours`, #1338); the phone must hold a location pass from the table's current sitting, and each sent order and each table has a cap and a pace limit.
- **Stock lives in the POS.** An item the POS reports as unavailable is marked sold out in the POS layer through `apply()` (rule 1, rule 5), greyed for every phone and reported to Tonight; on a POS venue nobody marks sold out in Restro (D122 §4, D124 §6).
- **Pauses.** A failed POS connection pauses one POS login, and all connections paused is the venue pause; a table pauses when a sent order is Unconfirmed or a guard trips. Both lift by themselves or by a staff act as D120 and D122 §6 say, and a partial reading is a failed reading that concludes nothing (rule 6).

### The connector seam: `ServiceConnector` and its conformance kit (D110, D122 §3, D124)

The integration layer owns a POS-neutral `ServiceConnector` interface; connector packages implement it. It has `capabilities`, `probe`, `readFloor`, `readTable` and `addLines`, the four payment steps (`isolateLines`, `readIsolated`, `payAndClose`, `undoIsolate`), which part 2 uses and part 1 only declares and tests on the simulator, an optional read of item availability and one of current prices right before an order, and an optional `closeEmptyBill`; each optional call is present only where its capability is declared.

- **Two rules are part of the interface, not only its types.** A timeout is always `unknown`, never `refused`, and never a second write. A reading with any failed part is `complete: false` and concludes nothing.
- **Refusals carry a scope** (this line or item, this bill, or the whole login or venue), so the first venue-scoped refusal pauses the connection at once.
- **The probe never writes.** It reports "ok", the POS's mode where it gives one (training mode, D124 §5), "degraded", and the fiscal device's state where readable.
- **A reading is grouped per POS bill**: the POS's own total, what is paid against it, its opening time where the POS gives one, whether it is the isolated bill of a payment in flight, and its lines. A line has a signed amount and a quantity carried as a decimal string, never a float, and its total is never recomputed from quantity × price (rule 8). POS ids stay in a backend-only reference type (rule 3).
- **The floor** gives tables, payment tables and, where the POS knows them, bars. A bar is optional: never a made-up bar row (D124 §1).
- **Part 2 adds three things** (D127): `payAndClose` takes `tipMinor`, the tip as its own amount in minor units; the capability `recordTipOnClose` says the connector puts the tip on the same bill and fiscal receipt, its own way; and `addLines` on an empty payment table returns the new bill's reference, where the capability "first items open a bill" is declared. Pay-first and tips are offered only where these are declared.
- **Closing bills adds one call and two facts** (D221, #1465). The first two are used for an empty, paid bill ("An empty, paid bill" under the payment route), the third for a whole bill paid on the guests' own table ("The whole bill").
  - **What an emptied bill does:** `emptiedBillClosesItself` (the POS closes it), `closeEmptyBill` (an outside app can), or neither. Never both, and an unknown is neither.
  - **`closeEmptyBill`** closes one bill with nothing on it: no payment, no receipt. A bill with anything on it is refused `bill_not_empty` and stays as it was; one already closed is done, and its id never closes a newer bill on that table; one the POS does not have is refused `bill_changed`, never done. A connector that cannot tell those two apart answers both with that refusal, and Restro reads the table again. A refusal closes and changes nothing, on any bill. It is present only where declared.
  - **`closeRefusesChangedBill`:** the POS refuses to close a bill that changed since it was read; an unknown is no. There `payAndClose` may carry `billAsRead` (total, paid, and every line's id, quantity and amount), and the POS compares and closes in one step. A difference in any of those is refused `bill_changed`, with nothing closed and nothing recorded. A change of only the table, or of a line's item, options or note, is not compared and not noticed. Where it is not declared, a request that carries `billAsRead` is refused `not_supported` before any call to the POS.
  - The bill `payAndClose` closes may sit on a payment table or on the guests' own table. An item still waiting at the bar is on no reading, so `billAsRead` cannot name it: Restro closes a guests' own bill only while no order of the table is waiting, on its way or unconfirmed.
- **Current prices** (`currentPrices`, `readCurrentPrices`, D222 point 5, #1482): what the POS charges now for a few named items and options. A complete answer prices every one asked, once; anything else is `complete: false`. Off by default. Whether each POS is known to offer the read:

  | POS | Known? | Declared |
  |---|---|---|
  | `sim-pos` | Yes, its own `GET /api/prices`, behind the switch `readsCurrentPrices` | Where the switch is on (off by default) |
  | barsy | Its documents name a filter `search_article_ids` and a field `current_price` (`docs/tracker.md`, read 2026-10-08). Not checked for this use | No |
  | Mistral | Not known | No |

- **Capabilities** are what a connector declares its POS lets Restro do or read (D122 §3), with "add to a staff-opened bill" added by D124 §3. A setting or guest feature that depends on one appears only where it is declared.
- **Writes are waiter actions only** (rule 7, D110). The conformance kit carries the guard that every exported write is declared as one of them; it replaces the old empty-export-list test of `packages/barsy/src/write/`.
- **The conformance kit** lives in the integration layer's test kit and runs the same checks on every connector: on `sim-pos` with both profiles in CI, and on barsy's fixtures for reads. Checks that depend on a capability, such as "adds to the oldest bill", apply only where it is declared.
- **Dependency rules.** `barsy-only-from-worker` and `web-no-barsy` become `connectors-only-from-worker` and `web-no-connectors`, covering `packages/barsy/` and `packages/connectors/`; `packages/connectors/sim-pos/src` joins the vendor-word wall's zones. The guards only tighten (D67).

### The service write path: `applyService` (D122 §9)

Menu values, links and events still enter only through `apply()`. Service data, which is not the menu, has a write path of its own in `core/service`, beside `apply()`.

- **`applyService(command)`**, with its form for the organisation below, is the only writer of service tables. A command is one Zod-checked union member with the origins that may send it (guest, staff, worker) and the permission it needs. Its rows carry `source`, `actor` and `job_id`, NOT NULL, plus `via` (rule 2). Taking a lock is its one conditional statement; every other write locks its rows first, in one fixed order. The result is accepted or refused with a code, never a local success (D72). `readTableState` and `readTonight` are its read side, filtered by permission.
- **`applyOrganization(command)`** is its form for what belongs to the organisation and to no one venue (D212): the same steps and the same result, with a list of its own commands, so neither form takes the other's. Its Log entries have no venue and no service day, only their time, and a change that touches venues is written in each of their Logs too. **The fixed lock order** begins: the venue (several in the order of their ids, the command's own in its place among them), the organisation's row in `tenants` (`FOR NO KEY UPDATE`), then the service rows; the whole list is `LOCK_RANKS` in `packages/core/src/service/lock-order.ts`. Every command on people or roles takes the `tenants` lock, and one that may end an owner is refused when no other owner who can sign in would remain.
- **What it writes:** sittings, the table's order and sent orders (with their notes), locks, readings per POS bill, the Log, waiter calls, alerts, pauses, service days and their night items, staff members, roles, assignments and shared devices, and push subscriptions. Part 2 adds `payments`, `payment_lines`, `payment_holds`, `payment_steps`, `payment_refunds`, `payment_accounts` (written by the worker through `applyService`) and the worker's updates to `provider_notices` (see Paying in the app). The modules add the reservation and song tables (see Modules). The list is `SERVICE_WRITE_TARGETS` in `packages/core/src/write-targets.test.ts`.
- **Modules.** Each command belongs to a module or to none (`packages/core/src/service/command-modules.ts`); a command of a module the venue switched off is refused `module_off`, except the steps of money already moving and every command from the worker (D155).
- **What `apply()` keeps:** the floor and the menu side: `bars`, and the `tables` columns `bar_id` and `is_payment_table`, written with POS provenance from a floor reading. A table that vanishes from a complete floor reading is marked through `apply()`, never deleted, and its open sitting pauses rather than ends. The venue's ordering settings are Zod-checked keys of `venues.settings`, written by `apply()`.
- **Every service table** is tenant-scoped with row-level security in the existing pattern and has its entry in `table-access.ts`; append-only ones are SELECT and INSERT only. Log entries are kept by class (`night` or `record`) and the purge deletes by date through `restro_purge` (D83, D122 §9).
- **Dependency rules.** `db-write-only-from-core-write-paths` lets `core/apply`, `core/service` and `core/events` use the write side of `db`; `@restro/core/service` may be imported only by the guest API routes, the admin's server actions, the worker, and the payment notice route, which may import only the subpath `@restro/core/service/notices` (`recordProviderNotice`) and so writes only `provider_notices` (D127). A write-target guard test pins which tables each path writes.
- **Table codes** are random with at least 128 bits, stored as a hash with a sealed copy so stickers can be printed again, and a re-issue raises a `code_generation` that kills the passes. Only the worker opens seals (D55); showing a sealed value goes through an internal reveal endpoint of the worker's HTTP server (D122 §9).

### The guest API (D121)

Two endpoints on the web app, `GET /api/guest/state` and `POST /api/guest/actions`, with the table code in a header, strict Zod both ways, small bodies, `no-store` and a walk that refuses forbidden values on every answer (rule 3). Part 2 adds a third, `GET /api/guest/payment`, which answers only the paying phone (see Paying in the app).

- **The web app never calls a POS.** Readings and writes are worker jobs, and their outcome reaches the phone through the state (rule 7, D121).
- **`TableState`** carries the order, the sent orders' line states for every phone (progress only on the sending phone), the bill as the POS gives it with Restro's item names, and the ordering state: open for phones, paused, last orders, guards. From part 2 each line also carries `beingPaid` while it is in a payment that is not final, with no payer, amount or timer.
- **Commands** change the order, Send it, or call a waiter. Every command carries an action id, so a repeat is a no-op, and its age, so a stale one is refused. Part 2 adds `pay.start`, `pay.returned` and `pay.cancel`, and a Send with pay-first lines carries its tip (D127).
- **Polling, not push:** the order and bill every few seconds, the menu less often, none while the page is hidden, the server's `next` hint wins. Order edits are optimistic and rolled back on refusal; Send never is. One version per table is bumped by every writer that changes the state.
- **The location pass** is a signed note over the venue, the code's generation, the sitting and an expiry; Restro keeps no copy and never stores a position (D118, D119, D121).
- **The shell's services contract** (`@restro/shell`) carries every new shape and refusal code, and faces word the codes through shell strings (D72). The guest template is designed last, by its own agent (D122), so build tickets drive end-to-end tests through the renderer, on Basic and Editorial.

### The simulated POS: `sim-pos` (D122, spec #64 §2)

`packages/connectors/sim-pos` (source kind `sim`) behaves like the one-bill POS the pilot runs, so the platform is built and tested without Mistral and without coming to depend on the fake.

- **Parts:** a pure engine (injected clock, seeded random source, no I/O), a POS-shaped HTTP wire, the `ServiceConnector` adapter over that wire with a host guard, a standalone server with a CLI and a control page for waiter actions, and a `./testing` export with MSW handlers, an in-process transport and scenario files. State is in memory with an optional JSON snapshot; it never uses Postgres.
- **Prices** change as staff would change them, with `engine.waiter.setPrice` and `setOptionPrice` or from the control API, and no menu read follows (#1482).
- **Switches** default to the cautious answer, there are `cautious` and `pilot` profiles, and anything the POS has not stated answers HTTP 501 (`undefined_behaviour`). A new switch needs a Mistral question number. Faults are planned and deterministic, and seeded chaos prints its seed.
- **Source kind `sim`** is accepted by core's connector maps and the kind check, refused by the worker in production and hidden from the source picker there; a test pins it.
- **"Demo Bar"** is a dev-seed venue on a `sim` instance. Its menu is written through `apply()` with POS provenance from the scenario file, and its floor comes from `readFloor`.
- **Where it runs:** locally, in CI, and on staging beside the web app and the worker (Martin's OK, 11-25; D172). The worker refuses kind `sim` in production.

### Staff, Tonight and the Log (D120, D122 §7, D123)

- **Tonight** is a screen of the venue admin where staff open tables for phones, see what needs a person (an order that could not be confirmed, a waiter call, an out-of-stock notice, a pause) and answer it with one tap. It is designed before it is coded (D123).
- **Roles and PINs.** What a person may do comes from the roles they hold (D212, below), an owner included; Restro's team holds every permission at every venue (D211), never through a shared device. Staff need no account: a generated PIN, stored with a lookup hash and a sealed copy, unlocks Tonight's actions on a shared device and never settings. Whoever typed it stays on that device until it has been idle a few minutes, they leave, or their PIN is replaced (`PIN_STILL_THEIRS`). Permissions are checked only on the server, inside `applyService` and the reads of Tonight, the night and the Log (`open` in `night-read.ts`), which ask for each part's own permission. A shared tablet with nobody named holds what its role says, cut to what a tap opens. From D212 every server action and route of the admin is also made by one wrapper (`apps/web/src/server/action`), which checks the permission it names before the work starts, or says why anybody may call it. Every action and route is made that way: a door staff don't use (a guest's, signing in, a provider's notice, the published files) says why no staff permission applies.
- **The organisation's roles (D212, migrations 0093, 0100 and 0105).** `roles` and `role_assignments` say who may do what: a role belongs to the organisation, and an assignment is for one venue or, with no venue, for all of them. A shared tablet's row names the role it holds with nobody named, and a session's row says how it was made. Migration 0100 moved every role, assignment, owner, admin and live tablet over; `venue_roles` and `staff_assignments` stay as they were on that day, and the app can neither read nor write them. Its way back is `migrations-reverse/0100_move_roles.down.sql`, with the steps at its head. `auth_member` says only that an account may sign in to the organisation: its `role` gives nothing. One statement (`access/facts.ts`) reads everything that decides access, once for each page request, and every write asks again in its own transaction. Roles are stored in single permissions (`packages/core/src/access`), and every check, door and screen asks one of them; a screen opens for its own "see" permission. No code reads a role's kind to decide what a person may do, but for the Owner safeguards, which `scripts/old-questions.test.ts` names; the same test refuses the old permissions, the "owner or admin" question and a guess of a whole role from one thing it holds. The old permissions and their conversion live on only under `packages/core/src/testing/old-permissions`, for tests and the access record, until the old tables are dropped. `roles.venue_id` names the venue a role belongs to, if it belongs to one. Staff and Manager are the organisation's, one each (migration 0105 joined those nobody had edited, where they held exactly the same; way back: `migrations-reverse/0105_join_roles.down.sql`); one that stayed apart is its venue's, carries the venue's name, and is what "Staff" means at that venue (`defaultRoleOf`). Only the venue's own Owner role is still made for each venue. **Who may change whom** is one function, `powerRefusal` in `power.ts`, for every command on a person, a role or a tablet's role: nobody gives what they don't hold at that place, and nobody changes, or sees the PIN of, a person who holds something they don't, across all that person's roles and venues. It compares what people hold, never a role's name; the one role it knows is Owner, which only an owner (or Restro's team) adds or takes off. A role at a deleted venue gives its person nothing, and still counts for who may change that person or that role, because the venue may be brought back: only what somebody holds for the whole organisation reaches there, so only they change either, or end that role. A role with a permission this version doesn't know is given by nobody. A role of one venue is edited with `roles.edit` there, and one of the organisation only with `roles.edit` for the whole organisation, however few venues use it, because any other may give it later. What is added has to be held wherever the role is used, and a role loses a permission only when nobody who has it holds more than the editor. Somebody who holds `roles.edit` at one venue copies a role instead: their copy (`role.duplicate`) is that venue's own and holds nothing they don't hold there; `role.duplicate` by somebody who holds it for the whole organisation makes a role of the organisation. These commands lock every live venue and the organisation's row first (`organizationLock`), so of two at once the second is compared with what the first one left. Making a Telegram link for somebody else asks the same (`refusalToLinkTelegram`, which the worker asks); a link, a person's or the group's, names who made it and works only while they may still make one. When a tablet's code is used, whoever made it has to hold its role still, or the tablet pairs with none. Pairing with a code is the one way a browser becomes a shared tablet; one a person marked as theirs before marking was removed (#1281) works until somebody stops it. A person may have several roles, at chosen venues or for the whole organisation (`staff.give_role`, `staff.end_role`); `role.save` writes single permissions and a name against the version that was on the screen and answers with what came along (`access/closure.ts`); the night's money comes with its tips, and a stored role that has the first without the second is read without both (`countedKeys`), by everybody who reads a role (`ROLE_COLUMNS`); `team-read.ts` has the reads of the roles page. Somebody whose only role is one of those (an owner or admin who works at no venue) is on the Staff page's "No role at any venue" list, where somebody who gives roles there and holds everything they do can give them one beside it; it is a list only, and never means they have left. Restro's team may, as everywhere. A role that begins or ends is written in the organisation's Log and in the Log of each venue it reaches (`roles-held.ts`). **Who has been shown a PIN** is kept on the person's row (`staff_members.pin_seen_by`, `pin-marks.ts`): `pin.reveal` marks the viewer before the worker opens the PIN, which opens only one that carries the mark, and a new PIN starts with none. When somebody is given more and a person who holds less has been shown their PIN, the same command draws another and its answer says `newPin`. When a role is edited, or whoever saw a PIN is given less, no PIN changes: `readSeenPins` names the people until `pin.reset_many` gives them new ones. Restro's team is never marked, and somebody who has left holds nothing.
- **People's own phones (D212, #1280, migration 0106).** Somebody with `people.phone`, over somebody who holds nothing they don't, makes a code for one named person (`phone.code_issue`): it works once, for 10 minutes and for five wrong tries, and `person_phone_codes` keeps only its keyed hash. The person types it on their phone, which makes a **passkey**, a key that stays behind the phone's own lock; from then on it signs in with that, without email or password. `auth_passkey` holds the public half, on the account, because a sign-in finds it before any organisation is known; `person_phones` says whose phone it is in this organisation and who let it in. **The command that saves a phone, `phone.save`, also writes Better Auth's tables**: for somebody's first phone it makes their account and its one membership in the same transaction as the phone and the spent code, all or nothing. No other service command makes an account; renaming the person renames this one, and `write-targets.test.ts` names the two files that may write these tables. Restro's team is told in its Telegram chat when a passkey is added to or removed from an account of the team (#1541): the change queues a `team-passkey` job in its own transaction, which the worker sends and tries again until it goes out; the name, the kind of device and the time, and nothing else. Such an account has a made-up address on `people.restro.invalid`, no password, and belongs to one person at one organisation; whoever signs in with an email of their own gets no code, since theirs may open other organisations. Everything about the code is asked again as the phone is saved, whoever gave it included. A code that ran out, was replaced, taken back or used says it has expired to whoever types the whole of it in the next hour (its pointer in `auth_verification` outlives it by that much); any other code is wrong, and both count as wrong tries for the network. The endpoints are `/api/auth/phone/…` and `/api/auth/passkey/…` (`apps/web/src/server/own-phones-plugin.ts`): SimpleWebAuthn checks the answer, each question is an `auth_verification` row used once and for five minutes, and a shared tablet is refused: by its sign-in, and, wherever a passkey would be made, also by the tablet's own key in the browser (`isPairedTablet`), whoever has signed in on it, until the tablet is removed. A session made with a passkey names it (`auth_session.passkey_id`), and `getAccess` reads in its one question about the account whether that passkey still counts, so ending a phone ends every sign-in made with it at the next request, on any device the phone's maker copied the passkey to. A phone ends when somebody removes it, when its person leaves or is linked to another account, and when whoever gave it leaves or now holds less than its person; the phone's alerts stop with it. **What was set up from a phone goes with it** in the same transaction: a code and a phone keep the passkey the code was made with (`given_from`), which is also how the Log says that a code came from the person's own phone; so the phones its person added for themselves from it end too, down the line, and every code still waiting that was made with one of them, or for that person, is taken back. A phone given from it to somebody else stays, listed under them. A phone Restro's team gave stays until somebody removes it or its person leaves: the team holds everything a club can, so its person never holds more. **A change to people's roles that would end phones because of who gave them asks first**: every such command (`holdsChange` in `commands.ts`) answers `phones_would_end` with how many and `which`, a hash of their ids, and changes nothing until it is sent again with that same hash as `endsPhones`; where other phones would end by then, it asks about those. A command that changes nobody's permissions (a name, a PIN, a link) never asks and ends no phone for this reason. **Alerts go with the person, not the phone.** The worker sends to the account that switched them on in a browser, signed in or not, so a sign-in with a passkey that takes another account's place, a tablet paired where somebody was signed in, and a sign-out, end that account's row for this browser (`push.end`), and after any sign-in the browser gives up a subscription the server doesn't know as that person's (`/api/auth/alerts/mine`). **Somebody with an email of their own adds passkeys themselves** (`/passkey/new` and `/passkey/add`), from a sign-in of at most 15 minutes; such a passkey is on the account alone, with no `person_phones` row, so it opens what the account opens and ends only when its owner removes it. Anybody may list and remove their own (`/passkey/mine`, `/passkey/remove`); a phone set up with a code is ended by `phone.end_mine`, with what hangs on it and a line in the Log. A passkey added to an account with an email, or removed from it, leaves a line in the Log of each organisation its person works in, with the kind of device and never the key. `applyMyPasskey` writes the lines, then the passkey, then the end of the alerts, in one transaction over all those organisations (`withTenantsWrite`, scoped to one at a time, in the order of their ids), so where one of them is busy nothing changes anywhere; and it runs on the tenant pool, so no sign-in waits for a busy club with it. Restro's team works in no organisation: its own passkeys leave a line in the server's log (`team_passkey_added`, `team_passkey_removed`). Removing a passkey ends every sign-in made with it. An alert device's row doesn't say which sign-in it is from, so once a passkey has ever signed anybody in, removing it ends the person's alerts on every browser but the one they removed it from (there too, if that sign-in was made with it), and Tonight switches them on again wherever they are still signed in; where the alerts can't be ended, the passkey stays and the person is told so. Somebody with no role left still has their phone, and whoever could remove them for good, by the same rule asked of `people.phone`, can end it. The worker's look at a session (`sessionIsLive`) asks for the passkey too. An end is an update (`revoked_at`); only the purge erases. A passkey works only for the address it was made for (`PASSKEY_RP_ID`, else the host of `BETTER_AUTH_URL`); in production it has to be set, or no phone can be set up.
- **Leaving, and stopping a shared device (D141, #1252).** Access ends first, in one transaction. `staff.archive` ends the person's roles, PIN, installed devices, place on every venue's alert list and the browsers they share. Unlinking their account, or linking another, does the same to the old account and leaves the person. From that commit the membership gives nothing: `endedAccounts` (core) reads a plain membership as ended when an archived staff row names the account and no live one does (unlinking leaves such a row behind, so an account can be on several: `staffNames` calls it by the live one, else the newest). The web app then deletes the sessions and marks the row `auth_member.role = 'left'` (the app deletes no membership row), so it stays ended after the purge erases the archived row; linking the account again takes the mark off. If that second part fails they are already out; the same change asked again, or their next request, finishes it. That holds for an owner or admin too, whose role is one of those that end; an account that also belongs to another organisation keeps its sign-in and that organisation. The membership of an account of Restro's team ends the same way: its rights as the team come from its grant. `staff.unassign` ends only what belonged to that venue: the role, the place on its alert list and the browsers shared there. Somebody left with no role at any venue is removed for good from the venue of their last role by somebody who holds what it held, or from any venue by an owner or admin. Stopping a shared device, marked or paired, ends that browser's session, and `getAccess` refuses it until it is gone. `getAccess` asks this of the active organisation alone, in one statement, and of another only when that one has ended. Better Auth's organisation endpoints are all closed over HTTP. The worker reads who an alert may ring again right before each push. Known limit: a stopped marked device can keep ringing, because its push subscription names no session.
- **Alerts** are rows with a kind and a subject. The kind names the one permission of whoever reads and is told of it (`alertPermission` in `alert-rules.ts`, D212), whatever a stored row says; the kinds about money also ask `payments.alerts` of the phones they ring. They reach staff by Web Push and, per venue, by one Telegram group read by long polling in the worker, so no public endpoint is added. The Restro team has its own Telegram alerts and an outside watchdog (D102, D120). How often each receiver is told is the delivery planner's (`alert-delivery.ts`, D120 "How often"): a pause that ends is announced "back" once it has stayed over for 10 minutes, and any other alert that closes by itself (paying lost and found again, the payment recovery working again, and a refused hold release the bank dropped after all, although the owners may also mark that one Done) is announced resolved once, on the next pass, to each receiver that was told it began. So is the stray-refund stop when Restro's team, the only ones who can, switches refunds back on (`resolvedByRestro`, #1081). Nothing new is sent when a venue person closed it (they know), when the night's end cleared it (nothing got better), or to a receiver that never heard of it (#1060). An alert answered in Restro has its Telegram message edited to "Done by …".
- **The Log** records every state change of a sent order, sitting, pause, alert, waiter call, setting, role and permission (D120).
- **How Restro's team enters an organisation (D211).** Not by a membership: the team chooses from every organisation (`/organizations`), `recordTeamEntry` (core) checks the grant and the device again and writes `restro.entered` in the Log of every venue that is not deleted, and only after that commit does the session's active organisation change (`apps/web/src/server/staff/team.ts`, the one place that answers whose sign-in is the team's). An organisation with no venue keeps no line. `getAccess` reads the grant on every request, gives the role `owner` in the entered organisation and no other, a membership of the account's own included, and ends a sign-in older than 12 hours. A sign-in of the team starts in no organisation. An action that names no venue and no other row of the organisation also sends the organisation its page was drawn in, and is refused when the session has moved to another; that id never chooses where anything is saved.
- **What Restro's team changes (D211).** Menus, tables, areas, venues, the organisation and its systems store nobody, so their writers in `core/apply` take an optional `ChangeTrace` and call it inside their own transaction: the change and its record are saved together or not at all. The web passes one (`apps/web/src/server/restro-record.ts`, `restroTrace` in `core/service`) only when the person is on Restro's team; an owner's change leaves no line, as before. The kinds are `restro.changed` (its `reason` is the part: menus, tables, areas, venue, organization, system, modules, sync, publish, features), `restro.venue_created`, `restro.venue_deleted` and `restro.venue_restored`, in the filter's "Settings and staff", kept 18 months. A change of the organisation or its systems is a line in every venue that is not deleted; an organisation with no venue keeps none. For a row that stores `operator:<id>`, the Log, the item history, the published versions, the night's file and Telegram say "Restro's team" and not the person; the account stays in the row. Erasing a venue for good takes its Log with it, so the team asking for that is a line of the server's own log, with ids only (`venue_purge_by_restro_team`). **Service commands** by an account of the team store `operator:<id>` from every screen, with every permission: one helper, `signedInActor` in `apps/web/src/server/staff/acting.ts`, names who acts for the whole web app. What is a person's own the team does not have: a push subscription and a private guest list (D140).

### Fitting any POS (D124)

A bar is optional (§1); a sent order never joins a POS bill from before the service day (§2); where a POS will not let outside apps add to a waiter's bill, the order joins the oldest open POS bill Restro itself opened (§3); card holds are a must-have for paying (§4); training mode is met only on a test installation (§5); on POS venues the owner's "sold out tonight" switch goes too (§6).

### Paying in the app (D98, D125–D127, spec #102)

Paying settles lines of the table's bill from the phone: a hold on the guest's card, the lines moved to a payment table, the capture, then the bill closed on the POS with the card payment. The whole bill is not moved: it is closed on the guests' own table ("The whole bill" below). It reuses everything above: the service write path, the guest API, the readings, the locks, the pauses and the payment tables. The venue is the merchant on its own account at the payment provider, and Restro never holds money (D98). The sections below name no provider; the last one names the first. Where they and a decision differ, the decision wins and the difference is a bug here.

#### Where each piece runs (D127)

| Piece | Runs in | Why |
| --- | --- | --- |
| The guest pay commands (`pay.start`, `pay.returned`, `pay.cancel`) | The web app, through `POST /api/guest/actions` (D121) | The same path as every guest command: table code header, action id, Turnstile, limits. The web app never calls a provider or a POS |
| Pricing, the hold, the route, capture and release: every provider call | The worker, in pg-boss jobs on a queue of their own with a short check interval, one job per payment at a time | Only the worker imports a provider package, and the route already needs the worker for its POS writes |
| The provider's notices | The web app, `POST /api/payments/notices/<kind>` | The endpoint must be public and the worker is not. It checks the signature and stores the notice, and does nothing else |
| The card form | The guest page, in the browser, loaded from `apps/web/src/connectors/<kind>/` into a slot the template places | A face only places the slot and never loads a provider library (D72) |

- **The worker creates the hold while the guest waits.** The paying phone shows "Preparing your bill…" and polls every 2 s (D121). Calling the worker straight from the web app was rejected: it would put a provider call on a web request and add a second route into the payment.
- **Two provider values reach the paying phone only,** in that payment's answer: the payment's secret for the form and the venue's provider account reference. Neither is in a snapshot, a URL or another phone's state, and neither is a POS id (rule 3).
- **The import rules** are in `stack.md`: only the worker imports a provider package, and the web app reaches `core/service` through one function, `recordProviderNotice` (D127).

#### The `PaymentProvider` seam (D98, D127)

The integration layer owns a provider-neutral `PaymentProvider` interface beside `ServiceConnector`. One package per provider implements it, and the platform knows no provider's name. The worker holds the implementations; the web app holds only the part that checks notices and the part that mounts the card form.

- **Capabilities:** the shortest hold window the provider promises, whether it can capture less than it held, the wallets it offers (Apple Pay, Google Pay), whether it sends refund notices, and its smallest payment per currency.
- **Connecting:** it starts a connection (the owner is sent to the provider's own hosted form), reads whether the account can take payments and what is missing, and registers the guest domain for wallets (D125).
- **Paying:** it creates a hold, finds a payment again by Restro's payment id after a timeout, reads a payment (status, held amount, `capture_before`, the bank-check result, the authorisation code), captures an amount and releases a hold. Every write carries an idempotency key made from the payment id.
- **One refund, `refundLine`** (D148, which reversed the "Restro never refunds" of D122 §8, D125 and D127). When staff mark a line not served on a payment Restro captured, the worker's `payment-refund-tick` sends that line's money back once, with the refund row's id as the idempotency key, through a separate refund key only the worker reads, and reads it back; only the provider's answer makes it "refunded" (D72). The attempt is recorded before the first call, and from then on the provider's list of refunds is read before every call (#1290), as it is before the first call of a refund asked over an hour ago; a worker whose list is older than another worker's call makes none, and reads on its next run. A refund the list holds is recorded and not sent again, because the provider keeps an idempotency key only for a time; one it does not hold is sent under the same key; while the list can't be read, nothing is sent. A refund refused for Restro's access is no try and no failure (#1290): the same row is sent again on the job's tick, under a new key, the bill's line says it waits, and it ends only once Restro was removed from the account: failed, or not known (below); after more than 30 refusals it is asked every 15 minutes. Each run goes through every refund that is not final, a page at a time and for at most 45 seconds, and the next run goes on where it stopped, so none waits behind others for good (#1290); one that nothing can be asked about (its payment names no provider payment, or the venue is deleted) is counted in the job's log. A refund sent a day ago and still not read back raises one `payment.stuck` to Restro's team, once per refund (`payment.refund_unread`), and goes on being read. Refunds nothing can be asked about (their venue is deleted, their provider has no adapter here) are counted and logged once after a start and when their number changes. A refund seen before the payment's own captured amount is recorded (a card of a running share, a taken card whose bill is not closed) is kept on the card's row at once; the payment's total takes it in the write that records its captured amount, so `payments_refunded_minor` always holds. After any other failure the next try asks for no more than what is still left of the charge. Nothing caps or blocks a confirmed refund; an alarm tells the owner of an unusual night, and a refund made with Restro's key that has no refund row switches the route off. Every other refund and every dispute is the venue's own, observed through notices and the nightly read-back (`payment-refund-nightly`). `scripts/no-refunds.test.ts` allows a refund call in exactly two files: the step in the provider package and the worker's refund job.
- **A refund the provider holds** (#1398): it was asked for, by Restro or outside it, and the provider has not made it, usually because the account's balance doesn't cover it (Stripe's `pending` and `requires_action`; `ProviderRefund.pending`). Two amounts are kept apart. What was *asked for or made* is `refunded_minor`, held refunds included: it decides money (what is left to refund, "paid twice", the end of a share, what a prepayment can still give). What was *made* is `refundMadeMinor` (`core/service/refund-result.ts`), the same total without what is held: it decides what people are told. While held, Restro's own refund reads as being sent, the guest keeps reading what they read before, staff read "Not made yet", and a refund made outside Restro asks for no storno; that is asked when the money goes back. A held refund that fails goes the way of any failed refund; on a booking already marked given back, the Log says that the refund didn't go through (`refund_undone`). After the refunds that wait to be sent, the refund job reads each card with a held refund again at most once an hour (`held-refunds.ts`, `heldRefundReads`), besides the provider's notices. It stops when the refund is made or failed, when Restro was removed from the account, and when a complete reading no longer lists the refund; the last two end it as not known (below), and the older `refundNotListed` step is still read. Held for a day, it raises one `payment_refund_held` to the people who are told when a refund fails, and that closes when the refund is made, fails or ends as not known. A refund that fails after the provider had listed it raises one `payment_refund_failed`, to the people who see a refund that failed, while the guest still has to get the money: no other refund of the same money is made, under way or not known (`refundStillOwed`, #1412); where that other one fails too, they are told then. Two refunds of the same line and card that the provider both made raise one `payment_refund_twice` (`core/service/refund-alerts.ts`).
- **A refund whose result isn't known** (D214, #1290). At a removed account the refund job reports that it could not read the list (`unread`), and `payment.refund_sent` decides from the refund's last `refundLine` step (`refundResultOpen`): `attempting` or `unknown` means that a call may have gone through, or that the list could not be read before a first call (`unread` leaves `unknown` too; taking it for open is the careful side), so `unknown_at` is set and the Log gets `payment.refund_unknown`; `refused`, or no step, means it did not, so `failed_at` is set as before. A refund is asked again only after a full read of the provider's list, so a stored refusal says that no earlier call went through. While `unknown_at` stands with no answer, `failed_at` stays null, so the row still blocks a second refund (`payment_refunds_line`), the job makes no call for it, and it stands in the way of neither Disconnect nor the venue's delete. Staff answer with `payment.refund_answer` and take it back with `payment.refund_answer_undo`: `refunded` leaves `confirmed_at` and `payments.refunded_minor` alone, `not_refunded` sets `failed_at`. The provider's later word wins over both. Where the same line on the same card, or the same whole card, has an earlier refund with `unknown_at` (`earlierUnknownSql`; not looked for across the cards of one line), the job reads the provider's list before the first call of the new one (`earlierUnknown`): unread, it waits as any refund that must be read first; where the list holds the earlier refund, not failed, `payment.observe` lets that one stand and ends the new one unsent (`endRepeat`, Log reason `already_refunded`), unless the new one was sent or answered, or a call of it may have gone through, when both rows stay as they are. While the list shows the earlier refund alone, the new one waits and Restro’s team gets the alert of a refund that waits; once it shows both, `refunded_minor` counts both, and only the worker’s log says so (`refundsUnmatched`). Refunds failed at a removal before this stay as they were recorded.
- **A refund the provider had may end as not known too** (#1412), made by Restro or outside it: Restro was removed from the account while it was held or sent, or a complete list no longer holds it. It keeps `provider_refund_ref` and `pending_at` and gets `unknown_at`; of the two times the later one stands, so a later reading that lists it again wins. Its amount stays in `refunded_minor` until somebody answers "It wasn't refunded" or the provider says it failed, so the same money is not given back twice by accident, and it counts as made nowhere until somebody answers "It was refunded". An "It wasn't refunded" is no longer said, on any screen, once another refund of the same money was made, is under way or isn't known (`refundAskedAgainSql`); an answer to a refund that the provider settled meanwhile is refused (`refund_settled`). At an account Restro still reaches, the nightly read goes on reading a refund whose result isn't known for 60 days (`NOT_KNOWN_READ_DAYS`): Stripe fails a card refund it holds after 45 days at the latest.
- **A storno only where a receipt may exist** (D214, #1290). `receiptNotKnown` (`core/service/refund-receipt.ts`) reads it from the payment at every read: money went back while the close or a prepayment's receipt is not known. The storno line then asks only if a receipt was printed, and `payment.no_receipt` records that none was. The rule is asked again at each read, so a receipt that turns up brings the ordinary storno back.
- **Statuses are the platform's own:** awaiting the guest (with "needs guest action" while the guest's bank asks for a step), held, captured, released, failed. A timeout is `unknown` and a partial reading concludes nothing, as in the service connector.
- **The page's form part** is the provider's browser code. It mounts the form into the template's slot, reports "returned" and never decides an outcome. **The notice part** checks a signature by hand over the raw body, so the web app needs no provider SDK.
- **Conformance.** One suite runs on `sim-pay`, the simulated provider, and on the first real provider's sandbox, like the connector suites (D122 §9). `sim-pay` stays as the test double. Tests never run against a venue's live account (rule 7, D125).

#### The payment route (D122 §8, D127, D202)

Every state change is a compare-and-set through `applyService`, from the state the job expects, so two jobs racing for the same change cannot both win. Every POS or provider write is recorded in `payment_steps` as `attempting` before the call, and as `done`, `refused` or `unknown` after.

1. **Requested (web app).** The knock is checked against the latest reading, the lines are greyed for every phone, and `payment.prepare` is queued in the same transaction.
2. **Priced (worker).** The real table is read fresh. A picked line that changed or went → `bill_changed`; a partial reading retries and concludes nothing. The amount is the POS's own line amounts for the picked quantities plus the tip, never price × quantity (rule 8). Below the smallest card payment → `below_minimum`.
3. **Awaiting the guest.** The provider creates the hold with an idempotency key, and the form's values go to the paying phone.
4. **Held.** On the phone's `pay.returned` or the provider's notice, whichever comes first, the worker reads the payment back and needs a hold for exactly the amount. The phone's word is a nudge, never a fact.
5. **Queued.** The payment joins its bar's queue (the venue's where the table has no bar, D124 §1) and takes a free payment table after reading it empty. After 60 s of waiting the hold is released and the guest sees "busy", or that paying is paused where ordering or paying still is (`paying_paused`, and the Log names the pause). A wait for a payment table over 10 s is counted (`longWait` on the Log's line) where the payment gets its table or the 60 s are used up; one that something else ends (a stop, the account gone, the hold gone) is not.
6. **Isolated.** The picked quantities move to the payment table, holding the real table's write turn so no Send writes that bill at the same moment. A POS that answers `busy` wrote nothing, so the move is asked again every 2 s until the same 60 s of step 5 (`queueEndsAt`) are used up; then the payment ends as in step 5, with no further ask (#1521): `busy`, or `paying_paused` while ordering is still paused. A wait for a busy POS over 10 s, from its first `busy`, is counted apart from the wait for the table, on the Log's line of the move or of an ending because the 60 s were used up; one that something else ends (the bill changed, a stop, the account gone, the hold gone) is not. Each try is its own `attempting` and `refused` rows in `payment_steps`. Before each new try the payment is ended if its capture is stopped or Restro was removed from the account, with that reason and not as "busy" (also after a move with no answer, and over several tables where some have moved), it waits without asking while ordering is paused for the venue, the bar, the table or the connection, and the move reads the bill again. Between tries the payment keeps its payment table and its lines' locks, and gives back the real table's write turn; no database transaction is open. A move with no answer is never counted as refused by a later `busy`: the payment then ends only as what a reading of the guests' tables shows (#1429, #1442). A plainly refused move moved nothing, so a payment whose every move was refused has its items where they were (`mayHaveMoved`).
7. **Checked.** The isolated POS bill must show exactly the confirmed lines and amounts, and be open. Any extra line, missing line or earlier close → move back (again holding the real table's write turn), release, alert staff. A lower amount is captured only after a fresh read of the real table shows the missing line was voided.
8. **Captured (D202).** Right after the check, before any close, the hold is captured for the checked amount, with an idempotency key. The payment stays `checked`, with what was taken in `captured_minor`. A capture refused for good takes nothing: no close is sent, the lines go back (reason `capture_refused`) and the guest is told it did not go through and Pay again is offered (a pay-first sent order, already on the till, is `capture_failed` for the owner). An unknown capture is read back from the provider. A capture refused while an earlier one has no answer is read back too (#1290): taken, it is recorded as taken; gone at the provider, that is recorded (an `unknown` step with the answer `gone`) and the refusal stands; still held and refused for the card itself, the hold is let go first (the `release` step and its key) and the refusal stands only once the provider confirms it; still held and refused for Restro's access, or not readable, it runs again, a capture refused for access at most once a minute. Core refuses `payment.captured` as refused from `checked` (`capture_unanswered`) until one of those steps is there. A payment Restro recorded it will never charge (`payment.stop_capture`, one append-only `stopCapture` row in `payment_steps` whose answer is why, `access_refused` or `paying_paused`, #1290) is never captured: `payment.step` refuses a capture's `attempting` row once the record stands, both written under the payment's row lock, and `payment.end_stopped` lets the hold go. The record is refused while a capture has no answer, once the whole payment is taken, for a bill closed before its capture and for a booking's prepayment. No card is charged while paying is stopped (#1290, D214), which is `payingStopped` in `core/payment-connection.ts`: the account is in `lost_access`, or `paying_paused_at` is set, an outage's pause included. The command that stops paying (`paying.breaker`'s pause, or the account's way into `lost_access`, never a removal) locks the account, then its live payments in id order, and writes the record for each that may be stopped. A hold that lands meanwhile is recorded by the command that records the hold (one card, a group's card, a song's). `payment.step` refuses a capture's `attempting` row while paying is stopped (`paying_stopped`), read under the payment's lock: the worker then records the payment, or, for a bill already closed on the POS and for a booking, waits with no attempt. An open payment with an earlier attempt unanswered (a table's, a group's card, a song's) has it answered first: the provider is read, and a hold that still stands is released, at most once a minute, before the record is written. A payment recorded before its card form opened opens none. The recovery's tick starts the job that ends each recorded payment, whether or not paying is back. A capture refused because the provider refuses Restro's access (`access_lost`, `account_restricted`: `isAccountRefusal`, #1290) is no refusal of the card: with no attempt unanswered the worker records "capture stopped" first, and only then does the payment end (lines back, or a pay-first order's hold let go), with reason `access_refused`, which offers no Pay again. A closed bill's payment, a booking's prepayment and a song's hold end as they do for a card's own refusal; a closed bill's payment or card with an attempt unanswered and the hold still held first waits for access, or has its hold let go, unless Restro was removed from the account.
9. **Closed.** The card payment closes that POS bill with the amount and the tip, and the receipt prints; proven, the payment is `captured` and the guest's screen, which said "Paid" from the capture on, keeps it.

A group payment (D160) takes the money the same way (D202, #1068): after the last check (the bill, and every hold read again) each guest's hold is captured on its own, with its own key, and the one close follows with one card payment per card; no group bill is closed before every card on it is captured. One card short after the lines moved (a hold gone at the last check, or a capture refused for good) leaves the other cards held or captured and the payment where it is with reason `share_short`: the share takes parts again for a fresh 10 minutes, the phones see what is left and Pay, and that guest pays with another card; covered again, the last check runs again, then the captures and the close. Past the 10 minutes, on staff's "Cancel sharing", or on a failed check after a card was taken, every captured card is refunded in full through D148's refund job (`payment_refunds` origin `share_ended`, one row per card, never twice, never above its charge), the reason becomes `share_refunded`, and the lines go back only once every card's refund was sent or failed on its last try; a card whose tries ran out is listed on Tonight's "Needs you" for a manager, as a refund that did not go through, so the venue refunds that guest itself; that card's own phone says it was charged and asks its guest to speak to the staff (`mine.reason` `refund_failed`), until the provider's reading says the money is back (#1290). A refund of a group payment's line (D148) is one storno to-do listing its cards, answered for all by one "Storno done"; a `share_ended` refund owes no storno (no receipt was printed). A payment closed before its capture under D127, one card or a group, in flight when D202 shipped, is captured the old way; while paying is stopped it waits, with no attempt, except at an account Restro was removed from: that one never comes back, so the provider's refusal ends it `capture_failed` and an owner is told, or `outcome_unknown` where an earlier attempt was never answered (#1290). A group payment recorded as never to be charged again (#1290) asks for no new card: with none charged its lines go back and every hold is let go; with one charged that money stays taken, the other holds are let go, and it is `unconfirmed` for a manager, "Paid by card, bill not closed", with the charged cards' amount and tip as the payment's own (D214 number 3). The worker records it when a card's capture is refused for Restro's access and no card's answer is missing: that refusal is no try of the card and never `share_short`. A card that was never answered is so once its hold reads as gone at the provider, recorded as an `unknown` step with the answer `gone`; while it reads as held the payment waits. Core gives no card up (`share.hold_captured` refused, `access_refused`) while the latest `done` or `refused` answer to a capture on any of its cards is a refusal of Restro's access, so no guest is asked for a new card then. Nor while that card's own capture has no answer (`capture_unanswered`, #1290): refused for the card itself on its last try and still held, its hold is let go at the provider first (its `release` step), and only a confirmed release, or a read that shows the hold gone, lets the refusal stand; a read that shows the money taken is recorded as taken. A hold let go that way is `released` at once, and no second release is asked for. A charge that lands late is recorded wherever a read shows it (#1290, `share.hold_captured`): on a card still `held`, also in `share_short` and at the last check, it counts as any captured card does; on a card being let go (`releasing`, or any card of a share that is `cancelling`), in any state of the payment, the hold becomes `captured` but keeps its reason, which is what says that it counts for nothing (`chargedAfterLetGo`: not towards the bill, the payment's captured or refunded amount, or a line's refund), and its `share_ended` refund is asked for at once. `share.withdraw` is refused (`too_late`) while that card has a capture with no answer. The Log's entry keeps the amounts from before (`amountBeforeMinor`, `tipBeforeMinor`), so earlier entries still show them, and the alert carries what is still to collect (`toCollectMinor`).

- **The states** are `requested`, `priced`, `awaiting_guest`, `held`, `queued`, `isolated`, `checked`, `closed` and `captured`; pay-first has `entered` in place of `isolated`, and a cancel passes through `cancelling`. `pay.cancel` works only before the hold: it is a compare-and-set to `cancelling` and is refused with `too_late` if the hold won the race. The refusals a phone can get are `paying_not_offered`, `paying_paused`, `being_paid`, `bill_changed`, `below_minimum`, `ask_waiter_to_split` (a whole-bill discount), `turnstile`, `rate_limited`, `sitting_ended`, `too_late`, `unknown_payment` and `busy`; the template words them (D72).
- **While paying is stopped (D214, #1290)** the guest's reads carry `stopped`: on a payment, on the table's share, on this phone's own card of it (`mine`) and on a song request `checking`, `uncharged` or `uncharged_held` (that card was really held), and on their own card also `charged`, with `chargedMinor`. A charged card whose refunds, as the provider lists them, cover the charge goes out as `outcome_unknown` and follows the table. A booking's reads carry `paused`, `held` or `checking`. It is worked out at every read (`core/service/guest-stopped.ts`) from the rule that stops the charges, the recorded `stopCapture` step and the charges with no answer; nothing is stored. The payment, the share and the song list are each read at one moment (`withTenantAtOneMoment`, REPEATABLE READ), so a charge that lands during the read is in the whole answer or in none of it. Only `uncharged`, `uncharged_held` and an ending where nothing was charged may be worded "Nothing was charged". Such a payment is not final, so the phone reads it on, every ten seconds. A page sends `X-Restro-Stops: 1` to be given these fields, because an older page refuses an answer with a field it does not know; `2` asks for the full refund below as well, `3` also for `paidTwice` (D221, below), and `4` also for `priceChanged` (#1479, below).
- **A card refunded in full no longer reads "Paid" (#1388).** `refundMadeInFull` (`core/service/refund-result.ts`) is the one rule: something was captured, and the refunds the provider made cover all of it; one it still holds does not count (#1398). The guest's reads carry only its result: `refundedInFull` on a payment, on this phone's own card of a share (whether or not the bill is paid yet), on a song request and on a booking's prepayment, and `prepaymentRefunded` (the amount) on a booking's own link. A refund asked for, under way, held, failed or in part changes nothing, and one the provider fails later lowers `refunded_minor`, so the phone reads "Paid" again. A share that ended with its cards refunded, and any card while paying is stopped, keep their own words.
- **Money taken is never given back on its own** (D202). The close is sent once and proven by a done answer, the connector's `already_done`, or a closed bill carrying Restro's reference or a receipt number; an empty payment table alone is no proof. Not proven, or refused, the payment is `unconfirmed` with its money taken, and a manager or owner is asked "Paid by card, bill not closed" (the alert's `question: 'paid'`): "Receipt printed" or "I'll close it in the POS" (`close_on_till`) both end it `captured`, with a paper receipt to bring; "No receipt" is not an answer. Until answered, or refunded in full through D148's route (which accepts such a payment), it stays on the end-of-night list; the phone shows "Paid" and that the waiter brings the receipt. Where a close came before the capture (a payment in flight at D202's change, see above), D127's rule stands: never undone or released once attempted, "Receipt printed" captures and "No receipt" releases and moves the lines back.
- **A payment owns its payment table** from step 5 until it is final and a reading shows the table empty. A held `payment_table` lock has no deadline (the `locks_holder_deadline` check allows none for that scope), so it never runs out: the payment releases it when it is final and the table reads empty. A payment the worker lost is finished or undone by the recovery job, never overtaken by another.
- **Pay-first** is offered only where the connector opens a bill on an empty table and returns its reference. The price is the POS's own (rule 5), at the newest one Restro has read, and the one the guest agreed to in the Send (D222). The steps are the same, except that step 6 enters the lines on the payment table, with the note "for Table 7" where notes reach the ticket. They then print at the bar, so after it Restro never releases on its own: a lower POS amount is captured, a higher amount or a failed check keeps the hold as `unconfirmed`. Where the connector declares `currentPrices` (#1482), the POS is asked for the prices twice: before the hold is created, so a changed price asks for no card, and again right before step 6 enters the lines. An entry the POS answers `busy` is asked again as a move is, within the same 60 s, ending with the same reasons, and with the prices asked again each time (#1521). After a change `payment.prices_changed` ends the payment for `price_changed`: nothing was entered, a hold is released, nothing is captured, and the order ends Not sent once the hold is let go. A read that fails or is late changes nothing.
  - **A price read while the card form is open stops the payment too (D222, #1479).** After every menu read and every publish the worker looks for the venue's pay-first payments up to the card form whose lines no longer cost what they were sent at (`openPaymentsAtOldPrices`, `core/service/price-while-paying.ts`) and checks each; the payment's own steps compare again before the hold is created, right after it, and at every check until the card holds the amount. `payment.prices_changed` moves `awaiting_guest` to `cancelling`, and the form closes with it. Just before it lets go the worker reads the payment at the provider: a hold made meanwhile is released as well, never captured.
  - **From the hold on, the last check decides.** A payment whose card already holds the amount goes on, and a menu price read after that stops nothing. An order that is in keeps its price. A menu that can't be read stops nothing (rule 6). Nor does a menu read stop a line whose price is the POS's own last answer to this table (`lastFromPos`): in a happy hour the menu and the POS differ, and a confirmed price is not asked about twice, so there the POS's read before the entry decides, also when the menu's price changes meanwhile.
  - **Only the phone that paid is asked.** Its payment carries `priceChanged`: the changed items with the old and new price, and how far the card had come (`unopened`, `opened`, `held`). No sent order on another phone shows it. The popup waits until the lines are free again (D72); confirming is a new Send and a new payment, and the tip comes back with the order.
- **Final states:** `captured`; `released` with a reason; `unconfirmed` (waiting for staff: held under D127's order, the money taken under D202's); `stranded` (lines could not be moved back, or nothing showed them back, staff alerted); `capture_failed` (the bill is closed but the provider refused the capture; the owner is alerted because the venue is owed money); and two for a club that removed Restro at its payment provider (D213): `not_charged` (the money was never asked for, or every ask for it is answered: refused, or the hold read as gone or let go since) and `outcome_unknown` (an ask has no such answer). Each card of a group payment is judged by its own steps, and one without an answer makes the payment `outcome_unknown`. A bill already closed on the till owes its money, so it is never `not_charged`: it ends `outcome_unknown` where an ask never got a plain refusal, even if the hold was let go since (#1523). Core's `service/payment-account-gone.ts` chooses between them, and only when the account that holds the payment is marked `access_removed`; a booking's prepayment never gets `outcome_unknown` (#1290).
- **When the lines go free:** the trigger `payments_close_lines` lets a payment's lines go when it becomes `captured`, `released`, `stranded` or `capture_failed`, and a `not_charged` payment's once `lines_back_at` is set too, whichever of the two is written last. `unconfirmed` and `outcome_unknown` keep them. A deducted prepayment (D181) goes free on `released` and `stranded`, and on `not_charged` with `lines_back_at`; the index `payments_advance_reservation_unique` and `advanceHeld` in core state that one rule.
- **Lines left on the payment table** (#1290). A payment that ends `not_charged` with its lines not back keeps them locked until a POS reading shows them on the guests' table again: the move back failed or was not seen done, or an order paid first was entered there. The worker's reading of the payment table is kept once, as the `linesLeft` step (reference, quantity and amount of each line; its answer is the payment table's id), and only when it shows the payment's own bill with every one of its lines; where that bill has left the payment table, the lines recorded before a move back are kept instead, and only when they are the whole payment (#1429). A bill that left before any move back leaves nothing to look for, so its lines stay locked. The recovery then reads the payment table and after it every table the lines came from, about every five minutes, also once another payment has freed the payment table, until the sitting ends. `payment.lines_back` (`core/service/payment-lines-back.ts`, worker only) decides: every line kept is on the guests' tables by its own reference with at least its quantity and amount, and none is on the payment table; then it sets `lines_back_at` and closes the stranded alert. A tap alone frees nothing, and neither do the references in `payment_lines`: the rest of a split line keeps the old one. Refused where any card was charged, one charged after it was let go or found charged later included, and where nobody knows whether it was. An order paid first stays entered. Each result (`back`, `incomplete`, `not_found`, `not_recorded`) is a `payment.lines_checked` entry when it differs from the last one, recorded and not shown.
- **The whole bill** (D221, #1465) is paid and closed on the guests' own table: steps 5 and 6 move nothing, and the payment never waits for a payment table.
  - **When:** `core/service/whole-bill.ts` decides in the payment's turn, from a complete reading made in it, and `payment.whole_bill` records it. The POS declares `closeRefusesChangedBill`; the table has exactly one bill, with nothing paid on it, whose lines are exactly the payment's, in full quantity and at the same amounts; no other payment of the table is live; no order of the visit is waiting, on its way or unconfirmed; the payment covers one table. A bill shared by several cards also needs `closeWithSeveralPayments`. Any doubt means the route over a payment table. The last split payment is a whole bill too, by one card or by several. Linked tables paid together still use one payment table.
  - **How it is recorded:** the payment is `isolated`, then `checked`, with no payment table, and a `wholeBill` row in `payment_steps` (`done`, its answer the bill) says so; a later `refused` row, written only by `leaveWholeBill`, says it left the guests' table.
  - **The turn:** the payment holds the table's `order_slot` while a run of it works, so Restro's own orders and other payments for the table wait. It gives the turn back at the end of every run, also when the close got no answer, and a worker that dies lets it run out. The next run takes a new one and reads the bill again, so an order that went in between shows there as a changed bill. The payment's lines stay claimed all the while.
  - **Before the money** the last check reads the guests' bill again. Changed or gone: nothing is charged and nothing has to move back (`bill_changed`).
  - **Several cards** are charged one after another, and the last check is made before the first of them; the bill is not read again between cards charged in the same run. A run that finds a card charged by an earlier run, with another still to charge, reads the bill again first. Changed: the payment leaves for a payment table and the other cards are charged there. One card refused after another was charged: it leaves as well and is `share_short`, so a guest has 10 minutes to pay that part; after them every charged card is refunded in full and the lines go back. With no payment table free meanwhile it stays where it is, its lines claimed, until the same 10 minutes end. A card whose charge got no answer is settled first: nothing is closed on either table before that.
  - **After the money** `payAndClose` carries `billAsRead`. Refused `bill_changed`, nothing was closed: the payment leaves the guests' table, goes before every payment not charged yet, and moves its lines to a payment table, where it closes once, with its own reference. The item that was added stays on the table's bill. No payment table free within 60 s, or lines that are not there: `unconfirmed`.
  - **Proof** is stricter than on a payment table, because staff can close this bill too: only Restro's own done answer, or a closed bill carrying this payment's reference. `already_done`, a receipt number or a bill that is gone prove nothing, and the payment is `unconfirmed`. No phone can pay its lines again until a reading shows the bill gone.
  - **"Paid twice"** (`paid_twice`, `core/service/paid-twice.ts`) is a third answer, for whoever holds the permission to answer the receipt question, only for a payment that is `unconfirmed` and whose bill still stands on the guests' own table: the bill was paid another way too, and the receipt is for that payment. It moves no money and changes no state. No receipt is brought, no storno is asked for with a refund, and the alert is not sent again. It stays on Tonight, after the day closes too, and on the end-of-night list until the full refund is recorded. A refund the provider still holds counts as recorded here, so nobody refunds the card twice; where a refund then fails and less than the full amount is left, the same row comes back, and nobody is told a second time (`followPaidTwice`, #1398). It cannot be changed afterwards. The guest's reads carry it as `paidTwice`.
  - **Reopened at the till:** once the POS proved the close, `linesPaidOnBill` counts the paid lines as paid in the table's next visit for five minutes only (`CLOSED_LINES_STAND_MS`). A bill paid in the app that staff reopen later than that can be paid by phone again.
  - **Where the bill stands** is one rule (`onOwnTable` in `core/service/whole-bill-route.ts`, #1510): on the guests' own table until a move was sent that may have been made. The worker writes an `attempting` row of `isolateLines` in `payment_steps` before each call leaves, and a `refused` row for each plain no of the POS, which moves nothing. No row means no move was ever sent; more attempts than refusals means the lines may have moved. `payment.step` refuses a new attempt (`payment_moved_on`) once the payment is being undone, asked about or over, under the payment's lock, so an answer "never sent" stays true. A claimed payment table alone changes nothing: the alert names the guests' own table, "Paid twice" is offered, an undo ends with nothing to move back and no alert about items, and the payment's steps say it waited for a payment table, not that it moved there. **The payment table is given back** by one rule too (`givesPaymentTableBack` in `core/service/paid-twice.ts`), which `payment.table_freed`, the worker and recovery share: the payment is final, a reading shows the table empty, and the payment is not `unconfirmed` unless it was answered "Paid twice". That answer is taken only where no move may have been made.
- **An empty, paid bill** (D221, #1465). When payments have emptied a table's bill and it still stands open at the POS, `reading.record` decides on it with every complete reading (`core/service/emptied-bill.ts`): nothing, wait, close it, or staff close it. While the answer is wait or close, the sitting stays open; the reading that shows the bill gone ends it.
  - **Restro closes it** only when a payment took lines from this bill in this sitting and its money was taken, every payment that took lines from it is over with its money taken or its lines seen back, and no order of the sitting is waiting or on its way, nor, where Restro or the POS can close the bill, unconfirmed. A bill nobody paid from the phones, or one with lines not back, is left as it is. The stored bill keeps, for the backend only, which of its lines payments took, how often Restro asked the POS and whether staff were asked (`closing` in `bill_readings.bills`); the last two start over when items are on the bill again. A call that never left Restro (`no_turn`) does not count: the next reading decides again. A `busy` answer is counted apart, up to ten.
  - **The call** runs in the worker, outside any transaction, holding the table's `order_slot` for longer than the call may take, so no order and no payment of Restro's writes to the table meanwhile. Whatever the POS answers, the table is read again at once, and only a reading says the bill is gone. An order sent meanwhile keeps the sitting and opens its next bill.
  - **Staff are asked** once for each time the bill was emptied, with the alert `bill_to_close` (one still open is kept, never doubled), where the POS offers no such close, after three tries, after ten `busy` answers, or when a POS said to close such bills itself has not done so after three readings. The sitting then ends. The alert stays until a person presses Done, past the end of the day too.
  - **On a payment table** the empty bill of an undone payment is closed the same way, before the table is freed: only the bill that payment moved its lines back from, only when it is the one bill there, and only when a reading shows the lines on the guests' table.
- **Unknown outcomes are read back, never guessed.** A hold creation that timed out is found by Restro's payment id; if none exists, whatever the key created is released and the guest sees "Try again". A stuck hold creation is released, never retried with the same key for ever. A move or undo that timed out is resumed from a reading of both tables. A move onto the payment table that stops counts as "nothing moved" only when the POS plainly refused every move sent, or a reading shows every line of the payment on the guests' tables; otherwise the undo decides (#1429). An undo ends `returned` only when every one of the payment's lines is back (#1442): the POS answered its move back `done` in that run, or a reading of the guests' tables, made once and only when a line is missing, shows it by its POS reference with at least its quantity and amount. Otherwise it ends `stranded` and staff are told: the lines go free too, except those of a payment that ends `not_charged`, which stay locked until a reading shows them back (above). An empty payment table, another bill on it or a bill closed under the move is no proof (#1429). Among the lines moved back, one whose reference changed is matched by quantity and amount: a line the move onto the payment table split (the move's `attempting` step names which, `part_of_line`), or, where it split none, every line if none kept its reference. The limit: a waiter's line of the same quantity and amount on the payment's own bill can then be taken for a missing one. A split line not found that way is not looked for on the guests' tables, where the reference that was picked may name the part left behind. A pay-first entry that timed out is looked for on the payment table and, if not found, may still print, so the payment is `unconfirmed`. A close with no proof either way is `unconfirmed`. A capture that timed out is read back and retried with the same key; one that is refused, or a hold the read shows gone, takes nothing (step 8), or is `capture_failed` after a D127 close. A cancel is proven only by the provider reading the payment released (or not knowing it): a declined card reads `failed` there, and its form still takes another card. Refused or unanswered with the form open and nothing held, the cancel is asked again under a new key until it lands, and a card held meanwhile is let go; a table payment's standing hold whose release was refused is only read back until the provider drops it (#1215), except where the refusal was of Restro's access: the release is then asked again under a new key until access is back (#1290).
- **Deadlines:** 2 minutes to confirm, when the worker reads the provider's payment: if the guest's bank is still asking for a step, or the hold exists, the limit extends to the 10-minute provider session; otherwise the payment is cancelled and the lines ungreyed. At 10 minutes the same happens. The third is the 60 s wait for a payment table. A **recovery job** runs at worker start and every 30 s, finds payments whose last step has been `attempting` or unchanged too long, and acts from the last recorded step (how long a payment has been stuck counts from its last change of state, however often its step ran, #1290): before a close was attempted, finish or undo; after, prove the close and capture, or `unconfirmed`. Holds track `capture_before`; an `unconfirmed` payment reminds staff at half the time left and with 24 h left, and a hold that expires uncaptured is `released` with reason `expired`. The job reads each organisation in phases (table payments, prepayments, song payments, orphan payment tables, provider probes, prepayment warnings), each with its own failure handling: a phase that fails is logged at error level with the organisation, the phase and the failure's error types and SQLSTATE codes only, counted in the pass's `failed`, and leaves the other phases, their stuck alarms and the other organisations to run (#1050). After 3 failed passes in a row of one organisation and phase (about 90 s), Restro's team gets the `payment_recovery_failing` alert, one open per organisation and phase, on one of its venues; it closes by itself on that phase's first good pass, and the team is then told once that it is resolved (#1060). The count lives in the worker's memory, so a restart starts it again.
- **The provider breaker** is per venue account and follows D120's rule: no provider call succeeded for 60 s, with at least 3 attempts, pauses paying, and it lifts the same way. Ordering to the bill goes on. Lost access pauses paying at once. A held, unfinished payment is never charged (D125). When a hold, a capture, a release or a payment read is refused for access (never a refund, never a refused card), the worker proves why with up to three reads (#1290): Restro's own account, then the venue's account and a read made as that account. A fault of Restro's own key pauses every venue of that provider (`restro_key`) and lifts after three good reads of Restro's own account; an account that refuses Restro pauses its venue (`access_refused`) and lifts after three good reads made as it. The cause is kept in `payment_accounts.breaker`, so a restart keeps it. A write that does not know a stored access cause (another worker's older state) changes nothing. A pause is recorded for the account the reads were about, checked under the lock: a venue whose account is another one by then is not paused. An `access_refused` pause ends with its account (removed, closed, disconnected or replaced by a new one) and its alerts close with no message; a pause for Restro's key or an outage is about every account and stays. When a pause lifts, "card payments are back on" goes out only where the venue's account is connected and can take cards; otherwise the pause's alerts close silently (`closedQuietly`) and the account's own alert stays. For a fault of the key, the venue whose refusal started the proof is paused first, with the one alert to Restro's team, which names every venue about to be paused. A table whose payment stopped raises its own `payment_check_failed` in every case, with the refused access as its reason, beside the venue's alert. What that alert says is one rule in core, for Tonight and for Telegram (`service/check-failed.ts`, #1516): first whether a card of the payment was charged (`payment_holds.captured_minor`), and then Restro sends its whole refund, whatever the refund's own state is, and staff take the payment in the POS where the alert keeps that Restro lost its access; then whether a one-card payment that ended `not_charged` was charged after all (`chargedAfterNotCharged`, below); otherwise the reason the alert keeps (`access_refused`, or `access_removed` where the venue removed Restro at its account). Where a release is refused because one card's payment was charged by hand at the provider (`already_captured`), which Restro does not refund, the open `payment_check_failed` closes in the transaction that raises `payment_release_refused`; that code is told once per payment, also where staff are done with a refused release told before for another reason (#1529). A closed account is recorded as lost (`payment_account.lost`), a restricted one as read (`payment_account.observed`). A missing permission pauses nothing and is told to Restro's team; a read without an answer proves nothing. Restro's own account id is kept in `payment_accounts.checks`, learnt when the venue connects, or from a proof in which the read made as the venue's account is good too; a different one counts as a fault of the key. A hold, capture, release or refund that waits because the provider refuses Restro's access raises `payment_access_waiting` to Restro's team 30 minutes after the first refusal of the present wait (`payment.access_waiting`, #1290). It pauses nothing. A refund with no final answer for 30 minutes, whatever the reason (no answer, a list that can't be read, a refund the list holds and Restro can't record), raises `payment_stuck` with `step: 'refund'`, and its `waitsFor` says whether the refund waits for the provider's answer or for Restro to record one the provider holds. For both kinds a payment has one open alert about its refunds and one about the payment itself (its capture or release), and neither silences the other; a wait that began after the earlier alert was raised is told again once that alert is done, and the same wait is not.
- **Access nobody is paying to notice** (#1290). Once a day the recovery pass looks at each connected account no paying call reached for 24 hours: it makes the read made as the account and reads the account's own record, and a refusal or a closed account goes to the proof above; the look decides nothing itself, and no answer waits for the next day. The day is kept in `payment_accounts.checks.accessCheckedAt`, written before the reads (`payment_account.watched`, which only the worker that read the last stamp can write), so a restart reads nothing again; at most five accounts are read per pass. It looks while a pause stands too, which is how a closure is learnt then.
- **One call refused three times running** at an account (#1290) is proven at once. When the key and the account both answer and the account isn't closed, nothing is paused: Restro's team gets one `payment_call_refused` with the call in its general form, the provider's code and its request id, and the next good answer to that call at the venue's present account closes it with no message. The count lives in the worker's memory; a restart starts it again.
- **A refund's refusal** never starts that proof, never counts for the breaker and never pauses paying (#1290). After a refund run in which one was refused for access, or while the alert is open, the worker reads Restro's own account once with the refund key. A refund refused in the run and the read refused for access: one `payment_refund_key_refused` to Restro's team for the provider. It closes, and says so, when a refund was accepted in the run (even if another venue's was refused for access; nothing is read then), or when no refund waits because access was refused, one that was not asked in the run included (`refundsWaitForAccess`), and the read is good or refused only for want of the right to make it: both show that the key is taken. While a refund waits so, neither read closes it, and a refund that only rests raises nothing. The refunds wait and are asked again each run, every 15 minutes after more than 30 refusals.
- **"Card payments are back on" is said once, and only where paying is back** (#1290). A lost account connected again while a pause stands closes its alert with no message, and waits for that pause's lift; it waits no more when the pause ends with its account. At the lift each receiver hears it from one alert that really reached them: the lost account's, else the pause's own (`quietFor` in the alert's details names those who hear it from another). The alert about Restro's key says, whatever its venue's account does, that the key is accepted again.
- **What every other phone sees:** `beingPaid` on each line in a payment that is not final, with no payer, amount or timer. A friend's `pay.start` on such a line is refused with `being_paid`.
- **The payment handle** is a 128-bit random value held only by the paying phone. Only its hash is stored; it is never in a URL or a log, and the page keeps it in `sessionStorage`. `GET /api/guest/payment` reads with it.
- **Tips** are chosen before Pay and are part of the hold: the tip is its own amount in minor units, and `amount = lines + tip`. A tip is offered only where the connector declares `recordTipOnClose`, so it lands on the same bill and fiscal receipt. It starts at zero with none preselected, says it goes to the venue and is never called a service charge (D127).
- **Limits.** Turnstile at `pay.start` and at a Send with pay-first lines. Per phone: one start per 15 s, five per 10 minutes, one open payment. Per table: three open payments, and a line is in only one payment at a time. The smallest card payment is the venue setting `venues.settings.paying.minCardMinor`: null means the provider's minimum, and it is set only through the `settings.paying_set` command, which refuses less than the provider's minimum (D127, #61).

#### Provider notices (D125, D127)

- **Receiving.** `POST /api/payments/notices/<kind>` reads the raw body and checks the signature. It refuses and counts anything unsigned, stale, or whose live or test flag does not match this environment. While a signing secret is being rolled, any signature in the header may match. The secret lives only in the web app's environment.
- **Storing.** `recordProviderNotice` inserts the notice by its event id and queues a worker job in the same transaction. A duplicate is answered 200 and dropped.
- **Acting.** The job never trusts the event's copy: it reads the object back from the provider, so repeated or out-of-order events do no harm. Restro acts on: a hold arrived (step 4); a payment cancelled or failed (check against the record); a refund the venue made in its own dashboard (record it and, once it is made, add the storno to-do, #54; none where no receipt covers that card's money, #1290); a dispute (mark the payment "Disputed", #54); a change to the account (check the connection, pause or lift paying); and lost access (pause paying at once).
- **A notice that belongs to no venue's Log** (#1290). A removal at an account no venue has, and any notice still waiting after a day, are told to Restro's team directly, once each. `team_told_at` is written only after the message went out, so a failed send is tried again on the next run and a restart tells nothing twice.
- **What ended a payment** (#1290, D213). `log_entries.cause_seq` on a payment's ending, and `payment_steps.cause_seq` on its "capture stopped" record, hold the `seq` of the Log entry of what stopped it: `payment_account.removed` (access removed or the account closed, told by its reason), `settings.changed` with `payments_lost` (a restriction), `paying.stopped` (access or Restro's key refused), or an outage's `alert.raised`. `core/service/stop-cause.ts` chooses it, the first cause that stopped the payment, and nothing decides by it. What a person ended (the guest, staff or the venue) has none, and neither has an ending whose cause is not known for certain: no link is better than a wrong one. It is no foreign key: the purge erases the night's entries after 31 days and records after 18 months, so a link may point at an erased entry, and then the ending says no cause. **Read back** by `core/service/stop-chain.ts` for Tonight's Log: a fixed number of queries counts what each entry of a page ended, a payment once by its last ending, under the reader's own permissions, so the number always equals the payments it unfolds. Each payment is in one part (not charged, not known, charged after all) by what is known now: its cards, their steps and the later answers, never by the ending's state alone. `core/service/ended-money.ts` holds that one rule, for these counts and for the mark of a payment that ended not known (`payment-look.ts`): a shared bill is not known while any card of it has no answer. A card's answer after such an ending can write no entry, so Tonight's change mark (`screen-mark.ts`) also reads those cards' answered steps. **An answer that comes after the ending** is a `payment.late_answer` entry (`core/service/late-answer.ts`, to state `charged` or `not_charged`), written once per payment and answer, and once per card of a group payment found charged (its hold id in the details, *backend*); the payment does not change. A one-card payment that ended `not_charged` changes what its `payment_check_failed` alert says: the card was charged, and a person refunds it through the provider. Only somebody who holds `payments.answer` may then mark it done, and where staff were already done with it, it is raised once more in the transaction of the entry (#1529). Where the provider's reading shows refunds that are made and come to the whole charge (`refundsCoverCharge`; one the provider still holds does not count, #1398), nobody is told and Restro closes that alert; the entry is still written once. A late charge changes nothing in a group payment's alert. That alert, once a card of the payment was charged, sends staff to the POS while the account the card was charged at is over for Restro, also where the venue removed Restro after the alert was raised and where it has connected another account since, as Restro can refund nothing at the removed one; after a lost access that is not such a removal, until the venue has connected an account since with which guests can pay (`core/service/charged-cards.ts`, read with the alerts and never stored). A shared bill that a stop left partly charged (`unconfirmed`) carries its cause on that road only, and is counted with the others; one the POS left so has none. A stop by a pause with no entry to point at says which pause in its details where Restro knows it (`pausedBy`: `paying`, or `ordering` with the pause's id); without it the cause is unknown.
- **What a payment keeps while it can't end** (#1290). `core/service/payment-trace.ts` writes, besides `payment.lines_checked` (above, never shown), two kinds of Log entry, kept 18 months, that move neither the payment nor its money and point at no ending. `payment.not_ended`: a removal could not end it by itself, with the reason (`NOT_ENDED_CODES`) and the removal in `cause_seq`, once per payment, reason and removal, decided under the payment's lock; the command that wrote it succeeds and says `notEnded`, so the entry is kept. `payment.team_told`: Restro's team was told, because the payment is not moving on (`not_moving`, once per raising) or because a card was charged and Restro could not record it (`charge_not_recorded`, once per payment and code, also while an earlier alert is open), with the state, the last call and its answer as codes; never for a refund. Both are shown under "Money" in the Log and in a booking's history.
- **Why a payment ended, as the screens read it** (#1290). `core/service/payment-because.ts` reads a page of Log entries at once, never per row: the stored reason as a code, whose pause it was (`details.pausedBy`, never guessed) and who paused ordering or took the cash, and a group payment's cards that stopped, only on the entry that says how the payment stands now. A line a stop explains (`stop-chain.ts`) keeps that one explanation. The web app turns a code into words in `server/tonight/payment-why.ts`; a code without a word shows no line, never the raw code. End of night lists a charged card whose refund failed after its group payment ended (`NightPayments.cardRefunds`) under "To fix" until it is seen, for `money.follow_up`.
- **A missed notice** is covered by the recovery job, which reads every open payment back. A provider that sends refund notices needs no daily list (D122 §8).

#### Records and evidence (D122 §9, D127)

- The tables are listed under Supporting tables and written only in `core/service`; a write-target guard test pins them there. The tenant payment tables carry `source`, `actor` and `job_id`, NOT NULL (rule 2). The inbox is written by the web route before any job exists, so a notice carries source `provider`, actor `system` and the provider's event id as its job id.
- **Dispute evidence** is read from `payments`, `payment_lines` and `payment_steps`, plus the bank-check result and the authorisation code read from the provider at capture. The receipt number and fiscal memory number are stored once the close or a reading shows them.
- **No card digits and no phone, device or IP identifier are stored** (D111). Records are kept 18 months, set by the service path and purged by date through `restro_purge` (D83, D122 §9).
- **The Log** records each step staff should see: held, moved, closed, captured, released, unconfirmed, capture failed, and staff answers.

#### Connecting a payment account (D98, D125)

- **One button** in the venue's settings opens the provider's own hosted form for the business, bank and ID details and its terms. Restro never sees a password or a key. Each venue gets a new account of its own through Restro; the venue owns it fully, and its money never passes through Restro.
- **Connecting and disconnecting are a permission** (`account.connect`), which the shipped Owner, Admin and venue Owner roles hold and which needs a sign-in within the last 15 minutes; Restro's team holds it as it holds every permission. Disconnecting waits until no payment is open (the rule the deletion of a venue uses, Venue lifecycle above), and its refusal names the open one.
- **Paying turns on only when every check passes:** the provider allows card payments on the account, the card payment type is chosen in the till, payment tables are marked, and the provider's own receipt emails to guests are off. Until then the settings show what is missing and pay-first items say "Order this from your waiter".
- **Restro's own provider key** is restricted, lives only in the worker's environment, and cannot refund; the separate refund key of D148 is also the worker's alone.

#### Stripe, the first provider (D126, D125, D127)

This is the connector layer, like barsy for the till. The package is `packages/payments/stripe` (the `stripe` library), and the page's part is `apps/web/src/connectors/stripe/` (`@stripe/stripe-js`); build tickets name the dependencies.

- **Direct charges on the venue's own Stripe account,** created at connection (Accounts v2). Stripe charges its fees to the venue, and the venue carries its own disputes.
- **Payment Intents with manual capture, not Checkout Sessions,** because completing a Checkout Session needs the guest's email and Restro never passes it on. Cards only, which include Apple Pay and Google Pay, with the bank's check (3-D Secure) requested on every payment. No receipt email and no customer on the payment, and Restro's payment id in its metadata.
- **The restricted key:** Payment Intents write, Charges and Disputes read, Payment Method Domains write, Refunds none. The smallest payment is €0.50.
- **The refund key** (D148, `STRIPE_REFUND_KEY`): "Charges and Refunds" write in its Connect column and nothing else, used with the `Stripe-Account` header. Stripe has no refund-only permission, so it is refund-only by use: the worker alone reads it and only the refund step calls `refunds.create`.
- **Notices:** one endpoint for events from connected accounts. The signature is HMAC-SHA256 over the timestamp and the body, with Stripe's 5-minute tolerance.
- **The page** mounts the Payment Element and confirms without a redirect where it can. For a redirect it strips Stripe's values from the address with `history.replaceState` before any request, then reads the handle from `sessionStorage` and sends `pay.returned`. The page's content policy allows Stripe's script, frame and API hosts.
- **Before the pilot, six sandbox checks:** the key refuses a refund and still reads the charge; a hold is captured, also in part; a released hold costs nothing; a test account's notices arrive signed; Apple Pay and Google Pay show on a real phone with the domain registered by API; the bank's check completes inside the page.
- **The pretend till stays** (D126): Stripe knows nothing of tables or bills, so paying runs against `sim-pos` and `sim-pay` until the pilot's till is connected. Going live with paying at the pilot club still needs that till, because a payment is matched against the club's actual bill.

### Not built yet

- **Paying live.** Paying in the app (part 2) is built on `staging` against `sim-pos`, `sim-pay` and Stripe's sandbox. Going live at the pilot club needs the club's POS connected (D126), because a payment is matched against the club's actual bill.
- **The Mistral connector** gets its own spec when Mistral answers (#48). The barsy connector's writes (#47) are proven only on Lukanet's test installation (rule 7, D110), and the connector foundation (CF-05 to CF-08) is parked.
- **What barsy documents** for that later work: `Accounts_place` deduplicates on `account.uuid`, which must be our server-generated id and never the client's; creating accounts requires a registered POS; incoming accounts wait in "For confirmation" for the user assigned to the table's zone; totals are read back with `Accounts_get`; payment uses `Accounts_getpaymentlink`. POS registration and webhooks are setup, not waiter actions, and stay out (D41, D110). Open barsy questions are in `docs/connector-questions.md`.

## Modules: ordering, reservations and song requests (D155)

The menu is what every venue has (the Studio, Tables & QR, Publish). Ordering, reservations and song requests are **modules**, switched on per venue in `venues.settings.modules`. A venue needs **access** to a module first (`venues.settings.modules_opened`, D210): Restro's team gives and removes it (`openModuleAction`, `setOpenedModules`), and the organisation's owner switches what the venue has access to (`switchModuleAction`, `setModules`). Both keys are written only in `core/apply`, under the venue's lock, and never published. Off means not shown and refused, pages, actions and service commands alike, and deletes nothing. A switch of song requests writes two published files again: the venue's song queue, its job queued in the switch's own transaction, and the organisation index, after it. A switch is refused while it would strand something: ordering off while the live menu still offers ordering, the bill, paying or a waiter call; reservations off while bookings are to come; ordering on where the venue's source cannot take orders onto a bill (decided by the integration layer, never by a POS name); any module on that the venue has no access to; access removed from a module that is on.

- **Where the code sits.** Each module owns one folder of the admin, `apps/web/src/ordering`, `reservations`, `songs` (and the venue's own `venue-settings`), with its own Settings (D156) and rights (D157). A module never imports another (`modules-do-not-import-modules`); what two share lives in `apps/web/src/service/`, which imports none of them (`service-imports-no-module`). On the server side every service command is classed by module (`core/service/command-modules.ts`).
- **Ordering** is Outbound: orders and tables above: the guest API, Tonight and the Log, and paying.
- **Reservations** (decisions 134 to 141) live on the venue's own floor plans and spots, which belong to reservations and never touch the POS (D134); a spot may name the table codes that belong to it. A reservation has seven statuses (D135); arrivals, walk-ins, the waiting list and bill moves happen on the night's plan (D137); linked groups are one party across several tables (D139); the venue keeps its own guest list, and erasing a guest empties his row (D140). Guests book on a hosted page, `/book`, which reads only the published booking file `b/<venue>.json` and posts to `/api/booking/*` (D136); every change is emailed to the guest by the worker's `guest-email` job. A prepayment is held on the venue's own payment account like any payment (D136), and its receipt and its deduction from the bill follow D175, D180 and D181. Tables are in area `bookings`.
- **Song requests** (decisions 162 to 174) have no table and no bill; the way in is the venue's own menu (D170). A request has one price the venue sets (D162); the guest's money is held when they ask and captured only when the DJ marks the song played, otherwise released, never refunded (D163). The worker asks the provider for it ten seconds after the DJ's one-minute undo has ended, once a last look under the night's lock has found the mark still standing by the database's clock; from that moment no undo is accepted, however early it was tapped, nor once any of the request's money was taken. A guest who asks again after taking their ask back, or after their payment ended, gets a new payment; the earlier one, which no `song_supports` row names any more, is let go at the provider and never held or taken. A hold that was to be let go and still is not ten minutes later raises `payment_stuck` to Restro's team once, and so does one whose money still is not taken ten minutes after the worker could first ask for it; either goes on being tried. The same alert says that a card form ended ten minutes ago and Restro still could not read or record how it stands: a song's, a booking's prepayment's or a table payment's, never a group payment's. A paid request reaches the DJ, the published queue and a place in it only once a guest's hold stands, and ends when no guest's hold, open card step or free ask is left behind it (D207). The room reads the queue from the published file `q/<venue>.json` (D164, D165), written by `publish-song-queue`; guests ask and support through `/api/songs/*`. A song just marked played takes no new request for the venue's pause between two requests for one song, and never for less than the DJ's one-minute undo of the mark, so an undo made in time finds the song's place free; an undo that a new request overtook at the very end of the minute is answered as too late, and an undone mark leaves no pause (D209). The DJ opens and closes the door (D168), and the worker's `song-door-tick` closes it at the venue's automatic stop (D171); `song-night-tick` releases what ran out and sweeps each finished night.
- **The music search** (D182) is its own layer, neither a connector nor a payment provider: a server action in `apps/web/src/music/` calls the one package that speaks to the provider, `packages/music/<provider>` (today `packages/music/youtube`), with Zod on every answer; only that folder and the worker may import it (`music-only-from-web-music-and-worker`). The key (`MUSIC_SEARCH_API_KEY`) is one server secret for the platform, never `NEXT_PUBLIC_`; the platform-wide daily ration of calls is `music_searches`. The provider is named to guests beside its results because its licence requires it (D182, D187). The songs guests chose are cached in `songs` by their one writer (D173) and refreshed by id before thirty days are up by the nightly `song-refresh` (D174).

## Build order and open decisions

Build the internal model and one face first, with no Barsy at all. Barsy then becomes one more source feeding a model that already works.

Stack (decided 2026-10-08): TypeScript end to end: a Next.js web app and a pg-boss worker, Postgres for data and jobs (staging's own on its server, D216; production's on Supabase, EU, D43), Cloudflare R2 for files; staging runs on Coolify on Martin's own server and production's host is open (D172). AI coding agents write the code; Martin manages and makes the decisions. The build order was decided at kickoff (2026-10-08, D39): a staged proof of concept on one venue; the list below is the original engine order, kept as history (steps 3 and 4 were dropped with webhooks, D41, and the QR-only channel, D38).

The full stack design, costs, environments and how CI enforces the nine rules are in `stack.md`.

1. **Core.** Template, canonical store, `apply()`, manual editor, resolver, publisher, snapshot, QR face. Done when a hand-built menu publishes and renders on a phone.
2. **Barsy read.** Onboarding, full pull, mapping configuration, tier 1 replay, the matching screen. Done when a Barsy catalog becomes a published menu with photos.
3. **Barsy live.** Webhook receiver and processor, reconciliation loops, subscription health. Done when a Barsy edit reaches a phone in under 3 minutes and a deliberately dropped webhook is caught within 10.
4. **More faces.** Print and TV faces, the contract-test fixtures, the live sold-out overlay.
5. **Ordering.** Part 1 (D79), ordering onto the table's bill and Tonight, is built against `sim-pos` from spec #64; part 2, paying in the app (spec #102, D125–D127), is built with Stripe as the first provider (D126), against the simulated provider `sim-pay` and Stripe's sandbox; reservations and song requests followed as modules (D155); the Mistral connector waits for Mistral (#48). Webhooks and POS registration stay out (D41, D110).

### Decisions for the owner

- [x] Placement: decided 2026-10-08. Our own section map, generated from the Barsy category tree as the default composition and editable per venue. A new Barsy item lands at the end of the section its Barsy category maps to.
- [ ] Display price: Barsy's base price plus promotion badges, or the live current price?
- [x] New Barsy Items: decided 2026-10-08. Publish automatically. The show/hold rule was removed (D96). V11 no longer blocks mass changes: they publish and raise a notification (D191).
- [ ] Allergens: which Barsy characteristic key holds them for each client, or are they entered in our editor? First check what Bulgarian law requires (and re-check per country before any expansion), then whether pilot venues hold allergens in Barsy.
- [x] Languages: decided 2026-10-08, refined 2026-10-12 (D77) and 2026-12-26 (D218). Per venue, from one core function: one main language, every language the till fills and every one added by hand, each with a switch for what guests see (first decided by the 20% coverage rule, then by a person); BG + EN for the pilot. Open: should our translations later be written back to Barsy? That is back-office work, which rule 7 excludes (D110); it would need its own decision.
- [x] Nightly pull time per venue (clubs close late): decided 2026-10-12 (D82). A venue setting, `full_pull_time` in the venue's time zone; when nobody set one, before the opening (D222), 12:00 without opening hours.
- [x] Sold-out Items: decided 2026-10-08. Shown greyed out, with no order button.
- [ ] Card payment: paying in the app is part 2 of the ordering spec (#102); the route, receipts and closing are D122 §8 as refined by D127, and card holds are a must-have (D124 §4). Which barsy flow prints exactly one fiscal receipt stays a question for Lukanet when its connector is built.
- [x] Payment provider: decided 2026-10-25 (D126, D125). Stripe is the first provider, connected by the owner with one button on a new account of the venue's own; the venue is the merchant and Restro never holds money (D98). More providers follow through the same interface.
- [ ] Tips: decided 2026-10-25 (D127) to offer one only where the till puts it on the same bill and fiscal receipt. Open: whether each connected POS's API can add a tip line to a bill, and in which fiscal group (a question per connector), and whether a day-end tip receipt is acceptable (the venue's accountant). Until answered, no tip is offered at that venue.
- [x] Service day: decided 2026-10-08. Ends at 07:00 local, a per-venue setting; used for sold-out resets, table tabs, stats and money reconciliation. Service editions are named by service day.
- [x] Bill model: decided 2026-10-18 (D115). A sent order is added to the table's oldest open POS bill, and a new POS bill opens only where the table has none; how barsy does this stays a connector question (`docs/connector-questions.md`).
- [ ] Split rules: paying one's own lines moves them onto a POS bill or payment table of their own (D112, D122 §8) and is part 2 (#102); group payment, the leftover cent and the payment window wait for group payment (D112).
- [x] Writes into a POS: decided 2026-10-18 (D110). Restro writes only as a waiter would (bills, orders, payments, cancels at the front end), never back-office; tests only on a test installation. Webhooks and POS registration stay out (D41).
- [x] Sold out: decided 2026-10-22 (D124 §6, D122 §4). On a POS venue the POS is the source (Barsy's for-sale flag, or its stock where the venue turns that on) and nobody marks sold out in Restro; hand-made venues keep the admin's switch.
- [ ] Default order\_mode for items published automatically.
- [x] Call a waiter: decided 2026-10-21 (D122 §4). It is in the pilot and reaches staff in Tonight. Asking for the bill waits for part 2.
- [x] Which menu each table or zone shows: decided 2026-10-12 (D95). Menu routes: venue (its live menu), area, table; the most specific published menu wins; one menu per code.
- [ ] Allergens on drinks: check V4 covers "food" only and no field marks an item as food; EU rules may cover drinks too (legal check, Q42). Until then (2026-10-08) allergens are a plain attribute and V4/V5 are warnings, not gates.

## Sources

Barsy API reference (Docs 2.0; free registration required):

- [Direct connection: hosts, Basic auth, multi-method requests, `bid`](https://docs.lukanet.com/barsy.api/usage/raw.html)
- [Downloading articles: incremental sync, 30-second limit](https://docs.lukanet.com/barsy.api/integrations/20-articles.html)
- [Webhooks: event types, signature, retries, deactivation](https://docs.lukanet.com/barsy.api/integrations/40-webhooks.html)
- [Accounts\_place: parameters, `uuid`, `original_current_price`](https://docs.lukanet.com/barsy.api/methods/accounts/place.html)
- [Accounts\_getpaymentlink](https://docs.lukanet.com/barsy.api/methods/accounts/getpaymentlink.html)
- [Categories\_getalltree: the menu tree and its fields](https://docs.lukanet.com/barsy.api/methods/categories/getalltree.html)
- [Registered POS requirement](https://docs.lukanet.com/barsy.api/faq/91-posnotfound.html)
- [Setting the POS key](https://docs.lukanet.com/barsy.api/examples/set_pos_key.html)
- [Duplicate-account protection](https://docs.lukanet.com/barsy.api/faq/41-account-create-duplicate-protection.html)
- [How Barsy calculates a bill total](https://docs.lukanet.com/barsy.api/faq/100-calculations.html)

Barsy help (public):

- [Zones and accounts for confirmation](https://docs.lukanet.com/barsy.help/120-posx/110-zones.html)
- [Client order vs. account](https://docs.lukanet.com/barsy.help/210-dictionary/client-order.html)
- [Order rows in an account](https://docs.lukanet.com/barsy.help/210-dictionary/account-order.html)
- [Web order scenarios](https://docs.lukanet.com/barsy.help/220-workflows/90-eshop.html)
- [Settings reference: order verification, payment-link lifetime](https://docs.lukanet.com/barsy.help/extra/settings.html)
- [Account: states, fiscal receipt on closing](https://docs.lukanet.com/barsy.help/210-dictionary/account.html)

Other:

- Ordering: the decisions D110–D124 (`docs/decisions/`), spec #64 (part 1 of the POS-neutral ordering spec, map #29) and the filed research behind them (`docs/deliverables.md`).
- [Lukanet Postman: Barsy API collection](https://www.postman.com/lukanet/lukanet-public/documentation/pm1rtc4/barsy-api)
- Passport system: `SynexCloud/Platform` branch `main`, read for this document: `OntologyController`, `TemplateController`, `PassportController`, `SkuController`, `ImportController`, the `MassImportCoordinator` and `MassImportWorker` jobs, `Pages/Ontology/RenderGraph.jsx`, `Pages/Passport/View.jsx`.
