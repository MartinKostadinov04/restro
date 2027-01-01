# Decisions index
One line per decision, every decision ever made (D-numbers are never reused or renumbered). The full text of each is its own file in `docs/decisions/D<n>.md`, which wins on any difference. Read only the files your ticket names and any D-number cited in the code you change; never all of them.

Status: **firm** (agreed), **applied** (done or in force), **pending** (stated or wanted, not yet firm), **direction** (Martin's decision on where a feature goes; agents build nothing on it until its own grilling, named in the file, has happened), **refined by D<n>**, **superseded by D<n>**. A superseded or refined decision keeps its file; the file says which decision changed it.

| ID | Title | Status |
|---|---|---|
| [D1](decisions/D1.md) | Target segment: nightclubs in Bulgaria | pending (unvalidated) |
| [D2](decisions/D2.md) | MVP lean enough for one person to hold in their head | firm |
| [D3](decisions/D3.md) | No extra friction against walk-outs | pending (stated) |
| [D4](decisions/D4.md) | Order-first MVP: self-ordering, multi-tenant online payments, receipts | firm |
| [D5](decisions/D5.md) | An order holds many items and is paid when placed | superseded by D111, D112 and D113 |
| [D6](decisions/D6.md) | Pilot clubs all run barsy | firm |
| [D7](decisions/D7.md) | Pilot: our software free | pending (at risk) |
| [D8](decisions/D8.md) | Tips: optional line on payment, paid out to the venue, which distributes them | firm |
| [D9](decisions/D9.md) | Guests need no app and no account | firm |
| [D10](decisions/D10.md) | Menu languages: all barsy holds plus ones added by hand | firm (refined 10-08); refined by D77 (only languages with filled texts); Q65 |
| [D11](decisions/D11.md) | No in-app age check; the door handles it | firm; Q66 |
| [D12](decisions/D12.md) | Own waiter view only for venues without barsy, billed separately | firm |
| [D13](decisions/D13.md) | Paid orders go to barsy without our own staff-confirmation step | superseded by D116; see D18, Q38, Q49 |
| [D14](decisions/D14.md) | Guests can split the bill in the web app | firm; refined by D112 |
| [D15](decisions/D15.md) | Config-driven app: venue data rendered by a visual shell changeable per customer | applied |
| [D16](decisions/D16.md) | Sync a copy of barsy's data into our own model | applied |
| [D17](decisions/D17.md) | Architecture = the Menu Engine doc including its nine rules | applied |
| [D18](decisions/D18.md) | The waiter must learn of every app order inside the venue's existing barsy setup,… | firm |
| [D19](decisions/D19.md) | Payment route: barsy's payment link if it supports Apple/Google Pay, split payments… | superseded by D126 and D125 |
| [D20](decisions/D20.md) | Our own section map, generated from barsy's category tree, editable per venue | firm; see D47 |
| [D21](decisions/D21.md) | New barsy items publish automatically | firm; see D50 |
| [D22](decisions/D22.md) | Sold-out items are greyed out with no order button | firm; source is D46; superseded by D131 (sold-out items are hidden) |
| [D23](decisions/D23.md) | TypeScript end to end | firm |
| [D24](decisions/D24.md) | A missing language is added by hand in the translations tab | firm; refined by D218 |
| [D25](decisions/D25.md) | Legal checks per country | firm |
| [D26](decisions/D26.md) | A venue may opt in to push our translations into barsy, only if the API allows it | pending (wanted); back-office write, needs its own decision (D110) |
| [D27](decisions/D27.md) | Table access in v0: the QR token only | superseded by D118 |
| [D28](decisions/D28.md) | Delivery in v0: to the table only | firm |
| [D29](decisions/D29.md) | Ordering mode per item, set by the owner | firm; refined by D113 |
| [D30](decisions/D30.md) | Time for other guests to pay their share of a split order | firm; reopened by D112, then settled by D160 §3: 10 minutes from the first hold |
| [D31](decisions/D31.md) | Venue stats: first research what barsy exposes, then ask owners | firm |
| [D32](decisions/D32.md) | Store every payment at the finest grain so any disaggregation is possible | firm |
| [D33](decisions/D33.md) | A barsy test installation | firm |
| [D34](decisions/D34.md) | No loyalty accounts in v0 | firm |
| [D35](decisions/D35.md) | Traffic is low: choose the cheapest effective option | firm |
| [D36](decisions/D36.md) | Stack per the doc's Stack tab | refined by D38, D41, D43 |
| [D37](decisions/D37.md) | The architecture doc stands alone | applied |
| [D38](decisions/D38.md) | Channel: QR to phone only | firm |
| [D39](decisions/D39.md) | Staged proof of concept on one venue | firm |
| [D40](decisions/D40.md) | Build the doc's document model plus a generic shell/face contract | firm |
| [D41](decisions/D41.md) | barsy freshness by polling | firm; refined by D110 and D125 (POS webhooks only) |
| [D42](decisions/D42.md) | Allergens are a plain EU-14 enum_set attribute | firm |
| [D43](decisions/D43.md) | Supabase Postgres only, free plan, restro-staging and restro-prod, Data API off | refined by D54 and D215; staging refined by D172 and D216 |
| [D44](decisions/D44.md) | E:\Restro is the repo | firm |
| [D45](decisions/D45.md) | Service day ends 07:00 local, per venue | firm |
| [D46](decisions/D46.md) | Sold out: barsy's for-sale flag is the source | firm |
| [D47](decisions/D47.md) | Composer: the barsy menu lands pre-mapped | firm; refined by D90 (POS venues: reorder, rename, hide; no own sections) |
| [D48](decisions/D48.md) | Lead writes briefs and reviews every diff | firm; refined by D58 |
| [D49](decisions/D49.md) | The Synex Platform is the reference for document → view engine, management and navigation | firm; refined by D51 |
| [D50](decisions/D50.md) | Defaults unless vetoed | applied; refined by D88 (several menus per venue) |
| [D51](decisions/D51.md) | Platform code and patterns may be reused, ported to TypeScript | firm |
| [D52](decisions/D52.md) | pnpm 10.34.6 and Node 24.21.0 pinned per repo via use-node-version | applied |
| [D53](decisions/D53.md) | Local Postgres without Docker | applied |
| [D54](decisions/D54.md) | restro-staging is in West EU | applied; refined by D216 |
| [D55](decisions/D55.md) | Stage 2 plan approved | firm |
| [D56](decisions/D56.md) | Read public catalogue data only | firm; refined by D88 (a venue's menus are barsy's designated roots) |
| [D57](decisions/D57.md) | Menu photos in private R2 bucket restro-assets-staging | applied |
| [D58](decisions/D58.md) | Haiku for simple exactly specified tasks, Sonnet by default, Opus only for genuinely… | firm; refined by D104 (planning tiers) and D133 |
| [D59](decisions/D59.md) | Publishing is a sync setting | firm; refined by D82 (allergen key per instance) and D77 (languages); the daily read's time when nobody set one refined by D222 |
| [D60](decisions/D60.md) | Venue-defined tags and dietary labels are assigned in the composer and shown on the… | firm |
| [D61](decisions/D61.md) | QR links: ours (/t/<token>, default) or the venue's own link, both supported with a… | firm; refined by D80 (custom domains) |
| [D62](decisions/D62.md) | Stage 3 plan approved | firm |
| [D63](decisions/D63.md) | Guest menu design comes from Martin's Lovable shell | superseded by D105 |
| [D64](decisions/D64.md) | Restro is not barsy-only | firm (direction); shape pending |
| [D65](decisions/D65.md) | Spreadsheet import dropped | firm; replaced by D208 for filling in existing items only |
| [D66](decisions/D66.md) | In a venue with a till, the till is the only source of items | firm |
| [D67](decisions/D67.md) | Guardrails only tighten | applied |
| [D68](decisions/D68.md) | Public address <base>/m/<slug>-<code> | refined by D84 (clean addresses; the code is internal only) |
| [D69](decisions/D69.md) | Template gallery: a venue picks a face in the Design tab | firm; superseded in part by D128 (a template is a Style preset, not a code package) |
| [D70](decisions/D70.md) | Venue colours: Primary ~60%, Secondary ~30%, Tertiary ~10% | firm |
| [D71](decisions/D71.md) | Guest features are venue settings in the composer | firm; refined by D100 |
| [D72](decisions/D72.md) | Faces stay pure: a face draws the host's service state and sends commands with an… | firm |
| [D73](decisions/D73.md) | What is set once for the organisation and what per venue | firm |
| [D74](decisions/D74.md) | The sidebar lists the venues and the organisation's Settings | superseded by D161 (off a venue it keeps this list) |
| [D75](decisions/D75.md) | When barsy has no public name for an item, option or category, Restro shows barsy's… | firm |
| [D76](decisions/D76.md) | Deleting a venue (owners, after typing its name) archives it | firm |
| [D77](decisions/D77.md) | A venue's menu languages come from one core function every workflow calls | firm; refined by D217 and D218 |
| [D78](decisions/D78.md) | Superseded by D87: a venue's source never changes | superseded by D87 |
| [D79](decisions/D79.md) | The pilot's till is Mistral / Zamboo | firm |
| [D80](decisions/D80.md) | Custom domains (owner self-service, subdomains only, guest menu and table codes only) | firm |
| [D81](decisions/D81.md) | Settings › Integrations is source-agnostic now | firm |
| [D82](decisions/D82.md) | Instance settings = the whole connection | firm; the daily read's time when nobody set one refined by D222 |
| [D83](decisions/D83.md) | A deleted venue is restorable 30 days, then purged by a worker job | firm |
| [D84](decisions/D84.md) | Guest address = <our domain>/m/<organisation>/<venue> | firm |
| [D85](decisions/D85.md) | New venue: from a POS, pick instance and venue, nothing typed | firm |
| [D86](decisions/D86.md) | Venue states: Draft | firm |
| [D87](decisions/D87.md) | A venue's source is fixed at creation | firm |
| [D88](decisions/D88.md) | A venue holds several menus, exactly one live | firm; refined by D95 (one menu per code: venue → area → table) |
| [D89](decisions/D89.md) | Hand-made venues: full create/edit/delete of menus, sections and items | firm |
| [D90](decisions/D90.md) | Restore re-links a POS venue's till venue if still free, else refused | firm |
| [D91](decisions/D91.md) | Organisation › General | firm |
| [D92](decisions/D92.md) | Composer has Structure and Design subtabs | firm; revised by D128 and D129 (Style presets; the Studio tab; Simple and Advanced; the layout moves into the designer) |
| [D93](decisions/D93.md) | Colour upgrades with D92 | firm |
| [D94](decisions/D94.md) | Tables & QR shows the codes' address read-only | firm |
| [D95](decisions/D95.md) | Areas and tables: barsy's halls and tables | firm |
| [D96](decisions/D96.md) | Versions: live + up to 2 restorable, non-live purged after 30 days, change log 2 months | firm |
| [D97](decisions/D97.md) | Venue page tabs: Composer | firm; refined by D156, D157 and D161 |
| [D98](decisions/D98.md) | Payments are a connector kind; the venue is the merchant; Restro never holds money | firm; refined by D126 (Stripe first) and D125 (its open line closed); its open charging model (Q77) is decided by D201: a fixed monthly fee only |
| [D99](decisions/D99.md) | Song requests, the first direction: the paid bidding queue it describes is superseded by D162 to D171 | superseded in part by D162 to D171; the bidding queue is dead and must not be built; what survives is listed in the file |
| [D100](decisions/D100.md) | A guest feature declares whether it needs a table code | firm; refines D71; refined by D170 (song requests declare no, and the way in is the venue's menu) |
| [D101](decisions/D101.md) | Reservations become a module of the platform on Areas and Tables, hosted page first | direction; after ordering from the menu (T83) |
| [D102](decisions/D102.md) | The night promise: the menu never goes down; everything else degrades to paused and alerts | firm; refined by D120 (push alerts, the outside watchdog) |
| [D103](decisions/D103.md) | Keep the D43 hosting split through 10 clubs; agent time goes into portability, not moves | firm; staging refined by D172; refined by D215; amended by D219 (no split into separate schemas) |
| [D104](decisions/D104.md) | Fable plans the heavy zone; "I don't know" gets a higher model's proposal | firm; refines D58; refined by D108 and D133 |
| [D105](decisions/D105.md) | Templates are designed by agents in the repo, from the menu functionality file | firm; supersedes D63; refines D69; refined by D128 (a template is a Style preset; how a Style is made) |
| [D106](decisions/D106.md) | The design-skill set in force: frontend-design vendored for templates, Vercel rules pinned, UI UX Pro Max rejected | firm; refined by D109, D123, D146 |
| [D107](decisions/D107.md) | Operational screens are for an owner who is not a tech person: plain words, undo, few taps | firm |
| [D108](decisions/D108.md) | Planning climbs one rung at a time; the rung is sticky; the lead switches itself | firm; refines D104; refined by D133 |
| [D109](decisions/D109.md) | What enters from Emil Kowalski's skills, where, and what stays out | firm; refines D106, D105, D107 |
| [D110](decisions/D110.md) | Restro writes into a POS only as a waiter would | firm; rewrites rule 7; refines D41; refined by D125 (scope line, provider notices) |
| [D111](decisions/D111.md) | A bill is the table's view of the POS's bills; Restro keeps only its own orders and payments | firm; supersedes D5 with D112 and D113; refined by D115 (no visit, no bar counter) and D120 (table and venue pauses); refined by D122; its line on prices within the night refined by D222 |
| [D112](decisions/D112.md) | How an order reaches the POS and how a bill is paid | firm; supersedes D5 with D111 and D113; refines D14; reopens D30; refined by D115 (rounds on the table's POS bill), D116 and D117 (the shared bag; a mixed bag no longer waits); refined by D122 |
| [D113](decisions/D113.md) | Payment mode per item, with one switch per table; Restro is the gatekeeper | firm; supersedes D5 with D111 and D112; refines D29; refined by D122 |
| [D114](decisions/D114.md) | Agents' deliverables are filed in docs/deliverables and kept for revisiting | firm |
| [D115](decisions/D115.md) | No table visit: the bill is the table's open POS bills, and a guest's order joins the table's POS bill like a waiter's | firm; refines D111 and D112; refined by D117 and D118 (only at open tables; the location check); refined by D122 |
| [D116](decisions/D116.md) | The life of an order: its states, what the guest sees, no cancelling after Send, and approval at the bar as a venue setting | firm; supersedes D13; refines D112; refined by D120 (Unconfirmed orders, the Log); refined by D122; its line on a changed price replaced by D222 |
| [D117](decisions/D117.md) | One shared bag per table, guarded by server locks; pay-first lines stay in the bag until someone pays them | firm; refines D112 and D115; refined by D120 (how a table pause lifts) and D121 (bag edits show at once; an order's progress on the sending phone); refined by D122; its line on a changed price at Pay replaced by D222 |
| [D118](decisions/D118.md) | Guards against fake orders on the bill: only at open tables, a location check, a cap per round and a pace limit per table | firm; refines D115; supersedes D27; refined by D119 and D121 (the location pass); refined by D122 |
| [D119](decisions/D119.md) | The location check's consent screen, its proof and paperwork, and Turnstile's settings | firm; refines D118; refined by D121 (a shorter consent screen); refined by D122 |
| [D120](decisions/D120.md) | Failure and pause during service: a table pause and a venue pause, how each starts and lifts, alerts to everyone, and the venue's Log | firm; refines D102, D111, D116 and D117; refined by D122 |
| [D121](decisions/D121.md) | How the guest page talks to the platform: two endpoints, the table code in a header, polling, the guards on each request, and the location pass | firm; refines D117, D118 and D119; refined by D122 |
| [D122](decisions/D122.md) | Ordering at a one-bill POS like the pilot's Mistral: sent orders, tables open for phones, sittings, payment tables, staff roles and the connector capabilities | firm; refines D111, D112, D113, D115–D121; refined by D126; refined by D129 (the guest-feature screens are pages of the designer from the start); refined by D131 (a sold-out item leaves the guest menu); §7's roles for each venue replaced by D212; refined by D221 (a whole bill is paid on the guests' own table; an empty, paid bill is closed) |
| [D123](decisions/D123.md) | Operational screens are designed before they are coded (the screen plan, the admin map, the pattern list); what enters from Anthropic's design skills as lines, where, and what stays out; the manager's phone is supported | firm; refines D106, D107; closes D109's open question; refined by D146 |
| [D124](decisions/D124.md) | Fitting any POS: an optional bar, never yesterday's bill, a fallback when a waiter's bill is closed to outside apps, card holds for paying, training mode only on a test installation, the POS's stock replaces the owner's sold-out switch | firm; refines D112, D115, D122 |
| [D125](decisions/D125.md) | How a venue connects Stripe, and how Restro uses it | firm; refines D98, D126, D41 and D110; supersedes D19; closes D98's open line |
| [D126](decisions/D126.md) | Stripe is the first payment provider; the pretend till stays for tables and bills | firm; refines D98 and D122; refined by D125 and D148 |
| [D127](decisions/D127.md) | How the guest page pays: the commands, the route with its failure rules, Stripe's notices, tips only on the same receipt, the smallest card payment, the bank's check on every payment, where each call runs | firm; refines D98, D121, D122 and D125; its order (close, then capture; 3.1, with 3.5, 3.10 and 3.14) is reversed by D202: the money is taken first, the receipt after; refined by D221 (a whole bill takes no payment table) |
| [D128](decisions/D128.md) | One renderer draws every guest menu from one option list; a Style is a preset of it | firm; supersedes D69 in part and D105's "how a template is made"; revises D92's "no presets" |
| [D129](decisions/D129.md) | The Studio: one design per venue, Simple and Advanced, Done saves the whole design | firm; refines D128; revises D92; refines D122; refined by D159; refined by D217 |
| [D130](decisions/D130.md) | The design option set: 48 options on 14 pages, and the never-list | firm; refines D128 and D129; refined by D159 |
| [D131](decisions/D131.md) | Sold-out and unavailable items are hidden; scheduled items are out of scope | firm; supersedes D22 |
| [D132](decisions/D132.md) | Three wordings settled: a stamped new bill is never resent, a payment's return address, refunds are read and never made | firm; refines D112, D116 and D127 |
| [D133](decisions/D133.md) | The model follows the job, not the session; Opus checks the heavy zone, Sonnet builds and keeps the books, sessions stay short | firm; refines D58, D104 and D108 |
| [D134](decisions/D134.md) | The floor plan: spots a venue owns rather than Tables, its own kinds and shapes, who may edit it, and that reservations never touch the POS | firm; refines D101, D95 and D107 |
| [D135](decisions/D135.md) | A reservation and its life: the seven statuses, who may work another hostess's booking, the read-only past, the turn time, and the pay rule a reservation carries | firm; refines D101, D122 and D107; refined by D176 |
| [D136](decisions/D136.md) | Booking online, and money on a reservation: the hosted booking page and what guests may do on it, the email of every change, the prepayment held on the venue's own Stripe, and the fiscal receipt behind it | firm; refines D38, D101, D98, D125, D126 and D127; refined by D148, D175, D177 and D178 |
| [D137](decisions/D137.md) | The night on the plan: one-tap arrivals that open the table, walk-ins, the waiting list, one Change tables screen, the bill move, and blocks as reservations | firm; refines D122, D107 and D110 |
| [D138](decisions/D138.md) | Ending the night: the closing hour that closes every code, the admin's early end with its open-bills warning, no bulk undo, and the three moments named apart | firm; refines D122, D45 and D107 |
| [D139](decisions/D139.md) | Linked groups: one party across several tables, cumulated inside Restro with no lead table and no common POS bill | firm; refines D117 and D122 |
| [D140](decisions/D140.md) | Guests and regulars: the venue's own list, what is kept and what erasing clears, and why the visit counts are for audits and never for accounting | firm; refines D83 |
| [D141](decisions/D141.md) | Who may do what in reservations, where the PIN falls on a shared device, sessions on remembered devices, and one Log for the night | firm; refines D122 and D123; refined by D157; extended by D158; refined by D212 |
| [D142](decisions/D142.md) | The event model: the minimal key set of what a night can be measured by, with no personal data anywhere in it | firm; refines D122; serves #321 and #323 |
| [D143](decisions/D143.md) | The database backup connects as its own read-only role with BYPASSRLS, the second approved exception to the never-list | firm; refines D83 and D103 |
| [D144](decisions/D144.md) | What the analytics answer: the measurement is already complete, the night writes its own numbers down, and Restro is never a second answer to the till | firm; refines D142 |
| [D145](decisions/D145.md) | The guest's card form offers no Link account and asks the guest to save nothing | firm; refines D127 |
| [D146](decisions/D146.md) | Screens are reviewed in rounds by an explorer and an independent reviewer, with Anthropic's design-critique, accessibility-review and ux-copy vendored whole; the design plugins switched off in Restro | firm; refines D106, D109, D123; contradicts D123 on vendoring |
| [D147](decisions/D147.md) | Staff mark an item sold out, and it is sold out for the whole club that night | firm; narrows D124 |
| [D148](decisions/D148.md) | If a payment went through Restro and staff mark the line undeliverable, Restro sends the money back | firm (Martin 11-18: the guard narrowed to one step; "No, never block": nothing stops a confirmed refund); refined by #503 (Martin 11-28: the IP lock is set but not relied on; only Restro's team switches the route back on); refines D112, D122 §8, D124 §4, D125 3.5, D126, D127 4.4 and 6.1, D132 and D136 |
| [D149](decisions/D149.md) | Prices are kept right by asking the POS often, and a till-only happy hour waits | firm; what a guest sees when a price changes answered by D222 |
| [D150](decisions/D150.md) | No POS is connected without first being tested in a test environment | firm |
| [D151](decisions/D151.md) | Carrying a printed receipt to the guest is not Restro's work | firm |
| [D152](decisions/D152.md) | Restro never puts a badge on a menu item by itself | firm |
| [D153](decisions/D153.md) | A bar tablet is paired with a one-time code, not with an account | firm; refines D141; refined by D212 (the code becomes the only way) |
| [D154](decisions/D154.md) | A bill move between tables is the staff’s, at the POS, and a close carries our reference and nothing about the guest | §1 withdrawn by Martin 11-24; §2 firm on the lead’s side; refines D122 and D127; §1’s “settling on its own” refined by D160 |
| [D155](decisions/D155.md) | Ordering, reservations and song requests are modules, switched on per venue | firm; who switches them: D210 |
| [D156](decisions/D156.md) | Each module has its own Settings | firm; refines D97; refined by D217 |
| [D157](decisions/D157.md) | A person opens only what their role at that venue works | firm; refines D141 and D97 |
| [D158](decisions/D158.md) | Restro opens inside the venue | firm; extends D141 |
| [D159](decisions/D159.md) | The Design panel opens on a list of parts, and an option's picture draws the part alone | firm; refines D129 and D130 |
| [D160](decisions/D160.md) | A party’s tables can be paid in one payment, and guests can share a bill by amount, settling together | firm; refines D139 (13.13), D154 §1 and D127; part payment waits on Mistral; 2.1 and 2.9/2.14 reversed by D202: every hold is captured before the one close; refined by D221 (linked tables keep one payment table; each emptied bill is then closed) |
| [D161](decisions/D161.md) | The admin is organised around the open venue | firm; supersedes D74; refines D97; refined by D217 |
| [D162](decisions/D162.md) | A song request has one price the venue sets, and no amounts are shown to anyone | firm; supersedes D99's bidding model (ordering by amount, visible amounts, backers, boosts, the minimum paid request) |
| [D163](decisions/D163.md) | The guest's money is held when he asks and taken only when the DJ marks the song played | firm; supersedes D99's capture on accept and its night-end-only release |
| [D164](decisions/D164.md) | One timestamped queue, and the few in front of the DJ have no order among them | firm; supersedes D99's lock window |
| [D165](decisions/D165.md) | A guest is told his place, and never a time Restro has not measured | firm; supersedes D99's “every guest sees the whole queue” |
| [D166](decisions/D166.md) | A second guest asking for the same song pays the same price and moves it up: popularity, not bidding | firm; supersedes D99's boosts and its ordering by total amount |
| [D167](decisions/D167.md) | The DJ refuses a request with one tap from a short fixed list, and his eyes are release 1's only screening | firm; refines D99 |
| [D168](decisions/D168.md) | The DJ opens and closes the door to new requests, there is no automatic cap, and the same song cannot be asked again at once | firm; refines D99; refined by D209 (the pause is never shorter than the DJ's undo) |
| [D169](decisions/D169.md) | Paid greetings come in two kinds, are approved or refused with no revision loop, and settle on their song's marker | firm |
| [D170](decisions/D170.md) | A song request carries no table, and the way in is the venue's own menu | firm; refines D100; closes D99's and D100's deferral of the entry point (T81) |
| [D171](decisions/D171.md) | The venue's settings for song requests, and the defaults an owner never has to think about | firm; supersedes D99's venue settings; refined by D209 (a same-song pause of 0 still waits one minute) |
| [D172](decisions/D172.md) | Staging runs on Coolify on Martin's own server; production's host stays open | firm; refines D43 and D103 for staging only; refined by D179; refined by D216 |
| [D173](decisions/D173.md) | A cache of an outside system's own objects is written by one narrow writer beside the two write paths | firm; refines rule 1 and D122 §9 by naming the third kind of data; replaces the lead's provisional ruling of 11-25 on #520 |
| [D174](decisions/D174.md) | A song row is kept only while something refers to it and refreshed by its id before its thirty days are up | firm; settles #522's retention and source, replacing "keeps songs permanently"; the imported catalogue becomes #567 |
| [D175](decisions/D175.md) | A prepayment's receipt is due when the money is taken: the POS issues it, emailed where it can, and the till to-do is the fallback | firm (Martin 11-28); refines D136; refined by D181 (the one advance discount at an in-app close) |
| [D176](decisions/D176.md) | An online booking always asks for a phone; the switch that makes it optional covers only bookings staff enter | firm; refines D135 |
| [D177](decisions/D177.md) | A hostess may confirm an online request without giving it a spot; the spot can be set later | firm; refines D136 |
| [D178](decisions/D178.md) | Until the club has its own website, only the address configuration names may frame the booking page | firm; refines D136 |
| [D179](decisions/D179.md) | Three branch lines: dev branches into `staging`, which Martin walks and promotes to `main`, which is production | firm; refines D172 (staging builds from `staging`) |
| [D180](decisions/D180.md) | A prepaid party's credit is reserved: the app never lets the party pay away the part already paid | firm (Martin 11-28); refines D127 and D137 |
| [D181](decisions/D181.md) | Where the venue chooses and its POS can, the app takes a party's prepayment off the bill | firm (Martin 11-28); refines D175, D127 3.2 and D148; needs D180 |
| [D182](decisions/D182.md) | The music search is its own layer: a server-side call in one folder of the web app, its key a server secret, and the provider named to guests because its licence says so | firm; answers open question 1 of #520; shaped on D127; needs D173 and D174 |
| [D183](decisions/D183.md) | Staging keeps the address Coolify generates; the move to a subdomain of Martin's domain is dropped | firm (Martin 11-30); refines D172 (its Address point); whether the address survives a redeploy is unknown; address superseded by D184 |
| [D184](decisions/D184.md) | Staging's address is https://restro.leventdev.com | firm (Martin 11-30); supersedes D183's address; refines D172 (Address) |
| [D185](decisions/D185.md) | D169's edges: a refused greeting may be sent again only while its song still waits, once, and the played mark cannot stand in for the DJ's answer | firm (Martin 12-02); narrows D169 at three edges; needs D164; parts 1 and 3 built by #734, part 2 by #527 |
| [D186](decisions/D186.md) | An archived staff member's name comes off the bookings they took 18 months after the archiving | firm (Martin 12-03); built by #788; an update through the service write path, never a delete; the booking stays until the venue purge (D83) |
| [D187](decisions/D187.md) | The provider's mark stays on the song screen in a nightclub: the screen asks for songs, not drinks | firm (Martin 12-03); closes a gap D182 left open; needed before song requests reach a guest |
| [D188](decisions/D188.md) | The GitHub board is the one register of open items; `open-items.md` is a pointer and `tracker.md` frozen history | firm (Martin's OK on #377's wording, 12-04); Owner values corrected 12-04 |
| [D189](decisions/D189.md) | A song request's payment confirmation is the provider's own receipt, sent to an email the guest may leave | firm (Martin 12-04); refines D125 3.7 for song payments only; the fiscal duty it does not satisfy stays with the lawyer (#52) |
| [D190](decisions/D190.md) | Test catalogues load by operator upload, never through git | firm (Martin 12-04); built by #893, #894, #895; a real venue's menu, prices and pictures never enter the repository; amended 12-04: pictures and descriptions are added in the composer, not uploaded; refined by D208 |
| [D191](decisions/D191.md) | A complete menu read is adopted, and a big change raises a notification instead of a hold | firm (Martin 12-05); amends D96 and D21 (the >30% hold on an automatic publish) and the absence hold of a menu read (T62); rule 6 and the floor's 30% rule unchanged; built by #922 |
| [D192](decisions/D192.md) | A quiet POS connection is checked about once a minute during service hours | firm (Martin 12-05); amends D120 ("No checks during the night"); the pre-opening check and the breaker's rules unchanged; built by #925 |
| [D193](decisions/D193.md) | What limits a single guest's song requests, and what orders the queue | firm (Martin 12-06); adds the eleventh setting to D171 and extends D163's release to free requests; amends D162 and D166: the queue is ordered by the total amount paid, the earlier ask breaking a tie; the code change is #946 |
| [D194](decisions/D194.md) | The Table manager: each POS table is tagged Not assigned, Guest or Payment, and a complete floor read is adopted | firm (Martin 12-06); amends D95, D191 §5, D122 §7, D125 2.3; staff's part-bill tables stay Not assigned; only Guest tables count for paying, Tonight and the table picker; amended by D219 (no scanning to relink a table) |
| [D195](decisions/D195.md) | A table gone from the POS is kept in the background, then archived | firm (Martin 12-06); amends D194 points 10–11: a gone table counts nowhere and is hidden, comes back if listed again, Remove now from one grouped notification, archived after 7 days and 3 complete reads |
| [D196](decisions/D196.md) | The venue's price decides, and a free request is a door the venue opens | firm (Martin 12-07); completes D162 and D171 for the venue with no price; builds D162's free-request setting and D169's greeting switches rather than amending them; overturns the guard that refused turning requests on with no price; D193's limits and the two queue blocks unchanged; #982 and its three follow-on tickets; its open question — whether the free door may be used on a song that already has a live paid request — was answered in #992 on 12-07, "Yes to both", and D199 holds the record |
| [D197](decisions/D197.md) | A join takes tonight's price | firm (Martin 12-09); restores D166's one price to the price D162 set; D162 point 4 and D196's "already waiting keep the price they were asked at" are untouched, since both govern the first asker; fixes the queue line and the decide line, which named the venue's price while the charge was the row's; no per-row amount published; #1012, #992 |
| [D198](decisions/D198.md) | A POS zone with no table left is archived | firm (Martin 12-09); extends D195 to zones: a POS zone with no live table is archived with its last table or at the next complete read, and comes back with its hall; #1015 |
| [D199](decisions/D199.md) | Paying for a song somebody asked for free moves it to the paid queue | firm (Martin 12-09); amends D196's "a join takes the kind of the request it joins", which now holds for a free join only, and D197's fourth point; the paid block's tie goes to the first standing payment, a moved song that ends up holding nothing goes back to free, and a song already with the DJ is not paid for again but offered a greeting; its open question — whether that covers every song with the DJ or only one asked for free — was answered "Every song with DJ" (Martin 12-10) and D200 holds the record; #1022 |
| [D200](decisions/D200.md) | Once the DJ has a song, backing it takes no money | firm (Martin 12-10); amends D166 on what a backer pays once a song is with the DJ, and closes D199's open question: every song in the DJ's awaiting-play set, however it was asked for; the tap takes nothing for the song, is recorded as a free backing and offers a greeting at the venue's tied price instead (D169, with D196's free option), while payments already on the song still capture when it plays (D163); migration 0082 gives a backer's own greeting its words, state and money on `song_supports`, and each greeting decides its own hold alone; the branching manager's call makes a greeting paid for on this path restart the release window from that payment, read from the payment rows for every path (#1024); the words are stage 2; #1022, #1025 |
| [D201](decisions/D201.md) | Restro charges a venue a fixed monthly fee, and nothing else | firm (Martin 12-11, "A, fixed fee only"); decides D98's open charging model (Q77) and confirms D122 §9 for every module: no share of card payments, now or after the pilot; invoiced monthly, never taken inside a payment, Restro never holds the venue's money; the amount is open, for Martin to set; #882 |
| [D202](decisions/D202.md) | Restro takes the money first, and the receipt prints only after | firm (Martin 12-11, "we always take the money first and then we print the receipt"); reverses D127 3.1 (close, then capture) with 3.5, 3.10 and 3.14, and D160 2.1 and 2.9/2.14, for every card payment on a bill; a bill on the POS only: a booking's prepayment and a song request's payment are unchanged ("we dont expect the pos to answer about the reservation money", "they are seperate"); a refused capture stops the payment before the close; a group keeps the other cards held while one guest pays with another card; the lead's calls for a close that fails after the capture; a group payment's line refund goes back to every card that paid, in proportion (D160 2.15 confirmed, Martin 12-11); money taken but not closed on the POS is never refunded automatically and stays on the owner's end-of-night list (Martin 12-11, "what is important is that stripe collected the money"); open: the fiscal research on the short group window; refined by D214 (a group payment the provider stops halfway); #987; refined by D221 (a whole bill closes on the guests' own table; the order stays) |
| [D203](decisions/D203.md) | A greeting is its own order, read with one of the guest's own songs or on its own | firm (Martin 12-11, "he can send as many greetings as he wants, since its something seperate"); supersedes D185 in full, D169's two kinds of greeting and its settlement rule, and the greeting parts of D199 and D200; a greeting gets its own row, price and hold, is optionally attached to one of the guest's own unplayed songs, and its money is taken only when the DJ marks that greeting said; a refused greeting is ordered again, with no limit; D167's condition and D163's three releases unchanged; the lead's calls cap unanswered greetings at three per guest, run the hold window from the greeting's own payment, fold approval into the said-mark and refuse an order whose chosen song has gone; its open question -- whether the venue keeps one greeting price or two -- was answered "Yes, one price" (Martin 12-11) and D204 holds the record; #1077, #520 |
| [D204](decisions/D204.md) | A venue sets one greeting price, and one switch gives greetings away | firm (Martin 12-11, "Yes, one price"); closes the question D203 left open; one price carrying the value of today's price for a greeting read with a song, and one give-away switch in place of two, so a venue sets one price and two booleans; D169's two prices and the four switches end here, and D196's free option now covers one kind of greeting; the lead's call keeps each venue's own values through the migration by renaming rather than dropping and adding, proved by a test that seeds a non-default value before it and reads it after; open: the amount, which is the venue's, and the owner-facing labels (D105); #1089 |

## Not repeated here
`CLAUDE.md` holds the nine rules, the import boundaries, the testing rules and the report format; `docs/agents/lead.md` the lead workflow; the board (https://github.com/users/MartinKostadinov04/projects/1) the open questions and tasks (D188). Proposals (P…), engineering notes, research facts and acceptance runs stay in `docs/tracker.md`, frozen as history on 2026-12-03.
| [D205](decisions/D205.md) | Opus runs in parallel where the job is in the heavy zone; Sonnet builds the rest; sessions compact at set sizes | firm (Martin 12-11, "look, they have to be coded anyway, if opus is the model to do them so be it but if they are not opus specific we can downgrade"); refines D133: its line "One Opus agent at a time" is replaced, with no cap on parallel agents; Opus only where D104 and D133 say; every agent still names its model; Opus compacts at 200k and Sonnet at 300k |
| [D206](decisions/D206.md) | A ticket goes to Opus only with a one-line reason of its own; without one it goes to Sonnet | firm; the lead's call, not Martin's; applies Martin's "if they are not opus specific we can downgrade" (D205): whoever marks a ticket Opus carries a ticket-specific reason, an unreasoned Opus mark is read as Sonnet; refines D205 and D133 |
| [D207](decisions/D207.md) | A paid song or greeting reaches the DJ only once the guest's card is confirmed | firm (Martin 12-22, "Yes, after confirm"); replaces the line in issue 747 that an unpaid request stays in the queue, and moves the D199 change of block from the tap to the confirmed card; the closing of a request nobody stands behind is the lead's call |
| [D208](decisions/D208.md) | A menu's texts and pictures can be filled in from a file, for items that already exist | firm (Martin 12-22, "Yes, build it"); amended the same day by Martin's answers; replaces D65 for existing items only and refines D190: a list, pictures or both; Restro suggests what is what and the person moves it, chooses the items and saves as in the Design tab; one Undo; never creates, deletes, moves or prices, and allergens never come from a file |
| [D209](decisions/D209.md) | A song just marked played takes no new request while the DJ can still undo the mark | firm (Martin 12-22, "yes"); refines D168 and D171: the pause between two requests for one song is never shorter than the undo's one minute, so 0 means one minute; the one clock, the undo overtaken at the last instant and the undone mark that leaves no pause are the lead's calls |
| [D210](decisions/D210.md) | Restro's team gives a venue access to a module, and its owner switches it on and off | firm (Martin 12-22, "we open them end he can turn them on and off"); answers what D155 left open; a module without access cannot be switched on, and access is not removed while the module is on; needs D211; the word "access" and the refusals are the lead's calls |
| [D211](decisions/D211.md) | Restro's admin team has a role in every club that holds every permission | firm (Martin 12-22, "there is a full permission restro-admin role in every account that allows full permission set"); widens D122 §7 from its few rights to the whole list, with no asking the owner; the Log line, two-step sign-in and the security review are the lead's calls |
| [D212](decisions/D212.md) | Fine permissions for the whole product, in roles that belong to the organisation | firm (Martin 12-23, "do it now"); replaces the roles part of D122 §7: one person may have several roles, every permission is visible in groups with search, and the check sits inside the write; refines D141 and D153; needs D211; the passkey on phones and the order of the build are the lead's calls |
| [D213](decisions/D213.md) | How a payment ends when a club removes Restro at Stripe | firm (Martin 12-23, "stopped by restro not by the people inside"); refines D127 and D181: it closes by itself with a trace in the Log, and by hand only where Stripe's message never came, by Restro's team; the two endings, when the bill's items go free and the account rule are the payments area's calls; refined by D214 (a booking's prepayment with no answer ends at once too) |
| [D214](decisions/D214.md) | What happens to a payment when the provider can't be reached, or nobody knows how it ended | firm (Martin 12-24, "Yes, start"); refines D213 and D202: a booking's prepayment nobody knows the outcome of is never asked for again, and nine more choices, most not built yet; number 10 of the spec is not approved |
| [D215](decisions/D215.md) | Prefer free tools until the first production | firm as a preference, not a rule (Martin 12-24, "not strict rule but a preference if only situation allows it"); refines D43 and D103: the free option first, a paid one where the situation does not allow it; Supabase stays on the free plan for now, and Pro before money flows is unchanged; refined by D216 (staging leaves Supabase) |
| [D216](decisions/D216.md) | Staging's database is our own Postgres, on staging's server | firm (Martin 12-24, "yes and copy the data"); refines D43, D54, D172 and D215 for staging only: a private database service, its updates run in every deploy, the data copied once; production is not part of it |
| [D217](decisions/D217.md) | The Studio's Structure shows what guests see, with Tags beside it and one Settings entry in the side menu | firm (Martin 12-26, "Approve the draft"); refines D129 (a third view, Tags, holds the guests' filter), D156 and D161 (one Settings entry in the side menu) and D77 (the owner may add and remove languages); refined by D218 |
| [D218](decisions/D218.md) | The venue chooses which languages guests see, and staff translations stay | firm (Martin 12-26, "Build it this way"); refines D217 (its line on the menu's languages), D77 (the coverage rule decides once, then a person does) and D24 (a translation typed by staff wins over a later one from the POS) |
| [D219](decisions/D219.md) | One database schema, with every table's area in a list; and no scanning to relink a table | firm (Martin 12-27, "go on with everything"); amends D103 (the split into separate Postgres schemas is no longer planned) and D194 point 9 (a table is relinked from the list, not by scanning its code) |
| [D220](decisions/D220.md) | A file fills in every kind of information Restro adds to an item, and a column can become a new attribute | firm (Martin 12-28, "Approve the plan" and Martin's answers); amends D208 (allergens may come from a file, which fields a file fills in, who may do it) and refines D218 (a tag is hidden in a language it has no name in) |
| [D221](decisions/D221.md) | A whole bill is paid on the guests' own table, and an empty, paid bill is closed | firm (Martin 12-29, "a solid rule that allows you once a bill is empty and the money have been paid to close a bill"); amends D122 §8, and D127 3.1, D160 §2 and D202 where they rest on it; an item added after the money is taken, and the two facts each POS declares, are the lead's calls |
| [D222](decisions/D222.md) | A guest who has not ordered yet confirms a changed price; an order keeps its price | firm (Martin 12-28, "only after a popup that lets them know"); replaces the changed-price lines of D116 and D117; refines D111, D59 and D82; answers what D149 left open; how it is noticed and what happens when a read fails are the lead's calls |
