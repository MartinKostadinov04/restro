# Open questions and tasks
For the lead: every open question and open task, one line each, grouped by owner. `docs/tracker.md` holds the full text (`Q<n>`, `T<n>.`) and wins on any difference; decisions are in `docs/decisions.md`.

## Open questions
Owner is the group heading. None blocks the current stages unless a brief says so.

**Payment provider and the lawyer, for song requests and deposits (T80)**
- Q74 lawyer: does an in-venue card payment through the app need the venue's fiscal device, or the Н-18 alternative regime; its conditions. Prepared in `docs/deliverables/2026-10-17-fiscal-rules-in-app-payments.md` (questions L1–L4, L7, L9, L11, L12); re-read 12-03 against Stripe holds and the payment table in `docs/research/2026-12-03-fiscal-rules-in-app-payments.md` (questions L30, L35, L36).
- Q75 lawyer: deposits and paid song requests: document, VAT timing, who issues. Prepared in `docs/deliverables/2026-10-17-fiscal-rules-in-app-payments.md` (questions L4–L8, L10); re-read 12-03 in `docs/research/2026-12-03-fiscal-rules-in-app-payments.md` (questions L30–L34, L36: song requests have no receipt route today; card refunds may need no storno).
- Q76 Martin → myPOS, parked: Stripe is the first provider (D126), so ask only if myPOS comes back (Restro writes through myPOS's contact form): holds in the embedded form or only on myPOS's page, hold length, partial completion, how a platform connects and limits its key, notification retries, sandbox, payer receipts, the Zamboo link, venue onboarding.
- Q82 Lukanet: seven open points from the signed-in API reading (part payment on an open bill, refusing a row, our id on a bill, approval in the status, offline docs); send with Q79.
- Q79 Lukanet: is barsy NRA-listed sales software; can it take Restro's orders as an Annex 42 import before acceptance (fiscal research 10-17, L11); with Q8 and Q24.
- Q84 Martin → each POS provider (Mistral for the pilot, barsy): can the POS issue a sale as an electronic receipt from the venue's fiscal device (is it NRA-listed sales software under any name), can its API mark the sale electronic and take the guest's email, and does it send the receipt or return the file? Restro is built for it either way (Martin 10-28, D127, #186).
- Q80 Martin, after the lawyer: a paper fiscal receipt per song-request capture with no guest email (D99); weigh the options.
- Q81 Martin, after the lawyer: the bill screen as a "document" under Н-18 чл. 7а; until then no template screen resembles a receipt or says "фискален".

**Lukanet / pilot owners (T9, T13)**
- Q47: `Accounts_place` with payment and close: exactly one fiscal receipt, and bar printing of the rows?
- Q55: can an unpaid bill be kept from printing and "For confirmation" until paid, and auto-cancelled?
- Q58: payment link: provider, Apple/Google Pay, several payers, capture, refunds, webhook, tips, fees, one receipt.
- Q49 / Q38: popup or sound for "For confirmation" accounts; can confirmation be off or auto-accepted?
- Q48: does `Messages_create` reach the hall team's tablet?
- Q52: what prints on the bar ticket (`account_alias`, `description`)?
- Q56: look up an account by our `uuid`?
- Q57: barsy's price for a cart without creating an account?
- Q59: what `Poses_register` affects; can it disturb the venue's own POS?
- Q60: are `last_update` times venue-local without offset (DST ends 25 Oct 2026)?
- Q71: checksum parameter on `Categories_getalltree`?
- Q21: one barsy account per paid order, or rounds on one table account (P41)?
- Q40: order-level dedup for later rounds.
- Q26: test installation with a test fiscal printer (D33, T39).
- Q41 / Q28: is the "software resource" the registered POS; does read-only API access need it?
- Q25 (pilot owner, T13): monthly price of the "software resource".
- Q24: partial refund via API with a fiscal storno receipt?
- Q29: resource price vs barsy's own QR ordering add-on.
- Q46: write translations into barsy (`ml_data`); rights and cost (D26)?
- Q53: which sales/report data the API returns ("Справки"); cost (D31)?
- Q6-remainder / Q3-fallback: contract limits on integrators; plan if the price kills the pilot or Lukanet declines.

**Lawyer / accountant (T33)**
- Q8: fiscal receipt for online-paid orders via barsy; electronic delivery.
- Q62: who issues the fiscal receipt on each payment route, and when (Н-18)?
- Q63: does Restro count as sales software under Н-18?
- Q64: paper receipt required, or is an electronic one enough?
- Q65: does dual BGN/EUR display still apply (we read: ended 8 Aug 2026)?
- Q67: GDPR roles (venue vs Restro), data processing agreement, retention, privacy notice and terms.
- Q42: allergen rules for food and drinks in catering and online menus; do pilots hold allergens in barsy?
- Q10: accounting treatment of online tips.
- Q70: may a Bulgarian fiscal receipt carry English item names (`lang_id`)? Default: always `bg_BG`.
- Q83: the location check before on-the-bill orders and Turnstile under ePrivacy (D118). Six questions, prepared in `docs/deliverables/2026-10-19-location-check-eprivacy.md` ("Narrowest questions for the lawyer"): the "strictly necessary" exemption (Directive Art. 5(3), Art. 4а ЗЕТ); whether Restro's line plus the phone's prompt is valid consent; whether a refusal may block on-the-bill orders (GDPR Art. 7(4)); Turnstile without pre-clearance; controller (venue, Restro or both) and whether a DPIA is needed; who enforces Art. 4а ЗЕТ (КЗП or КЗЛД). Until answered, the build follows D118's consent design. Martin 10-20: move on without a lawyer for now; an Opus deep-research agent gave the working answers on 10-20 (`docs/deliverables/2026-10-20-location-check-law-deep-research.md`): build on consent, КЗП enforces Art. 4а ЗЕТ. Five narrow questions stay for the lawyer, listed in that file under "For the lawyer later". Martin decided its proposed changes on 10-20 (D119).

**Pilot venues (T3)**
- Q43: time-based price lists (happy hour)? Q45: EN names in barsy? Q54: which stats do owners want (after T21)?
- Q68: how do staff mark items sold out today, and where?
- Q69: who on the venue side answers an alert at night?
- Q12: Wi-Fi and mobile signal on the floor.
- Q73: which pilot venue goes first, and who is its barsy admin?

**Product design (Martin)**
- #60 Martin: the admin's pattern divergences (D123's Patterns table): pick which become `change.md` tickets, in order; the rest wait for their screen's next redesign.
- Q78: the DJ request queue in templates: slot, contract, and whether every template draws it; now ticket #524 of spec #520 (the entry comes from the menu's navigation, row 1.24).
- Q22: barsy post retry window before voiding (only if Stripe holds).
- Q11: disputes ("drink never arrived", unauthorised use).
- Q15: effect of a fixed per-transaction fee on small tickets.

**Field (Martin)**
- Q1–Q4: why barsy clubs skip barsy's QR add-on; lost orders; owner and waiter appetite; table vs bar revenue share.

## Open tasks
Owner, then state. "Claude" is the lead agent and its subagents. Since 10-17 a new task is a GitHub issue (`#n`); the T-numbers stay until they close.
- #29 Claude + Martin: wayfinder map "Ordering from the menu" (Opus; D110, D122). The pilot runs the whole workflow, paying included, on Mistral; barsy, a simulated test POS and the provider's sandbox are the test beds. Open tickets: #48 Mistral's answers (Martin sends; replaces T69), #52 law and accounting (Martin), #53 guest payment commands (grilling), #55 service data, roles and retention (grilling), #47 read-back on barsy (needs test access), #61 the owner's setup screens (prototype). Spec part 1 is #64 and part 2 (paying) is #102. Start from `docs/deliverables/2026-10-21-ordering-handover-2.md` (the waves and the model per ticket).
- Follow-ups from closed #40, Claude: (1) the next field visit checks whether Safari on iPhone asks for location again within one night, which would show D121's consent screen and the phone's prompt more than once; (2) the privacy list (T31, with Q83's lawyer questions) gets how long order notes ("no ice") are kept on Restro's order record, which D121 left open.
- #64 Claude: spec, ordering from the menu part 1 (ordering onto the bill, and Tonight); #102 the same for part 2 (paying in the app).
- #168 Claude: spec, the menu designer (the Studio: one renderer, Styles, the 48 options; decisions D128-D131, decision log `docs/deliverables/2026-10-27-menu-designer-decision-log.md`); tickets #169 contract file and Styles, #170 design record, #239 ordering on the renderer, #171 the renderer, #172 browsing options, #173 screen options, #174 staged options, #175 Studio and Design in Simple, #176 Advanced, #177 My styles, #178 Soft, Classic and Club (closes T87); stage `st/foundation`, cut from `or/foundation` 10-30.
- #321 Claude: spec, reservations part 1 (staff tool: floor plan, the night, who may do what); tickets #324 permissions and PIN, #325 settings, #326 the night's list, #327 floor plan, #328 taking and changing a booking, #329 arrivals and seating, #330 waiting list, #331 change tables, #332 ending the night, #333 guests and regulars.
- #322 Martin: spec, reservations part 2 (booking online, money on a reservation); waiting; ticket #334 the pay rule a reservation carries (Claude).
- #539 Claude (the lead of this feature set): spec, paying a party's tables in one payment and sharing a bill by amount (D160), part of #102. Tickets: #319 linked groups and the group's bill on the phone; #540 linked groups in Tonight; #541 close with several card payments; #542 one payment over several tables; #543 the group payment engine; #544 its guest screens; #545 Tonight's "Cancel sharing"; #546 the refund split. Waits on Martin's approval of the tickets.
- #358, #359 Claude: the night's numbers, parts 1 (the phone's funnel and tip count) and 2 (what sold, one row per item per night); #360 part 3 (the door, the three definitions) waits, Martin.
- #361 Claude: a venue that has taken a booking cannot be erased (the nine reservation tables are in neither purge list).
- #364 Claude: the table-areas list lets a new table default to core, so D103's rule is checked only in part.
- #366 Claude: default roles are editable, a preselection rather than a fixed set.
- #311 Martin (triage): a staff-only account for the bar tablet.
- #320 Claude (upkeep): hourly database dumps to R2, 30-day retention, alert on failure; #340 the dumps get their own storage key and EU endpoint; #339 Martin: switch the database backups on (bucket, role, client tools, a first dump).
- #202 Claude (upkeep): security advisories (Next.js 16.4.1 and others) before the first deploy.
- #375 Claude (upkeep, reshaped 11-25 for Coolify, D172): the staging deploy configuration (one Dockerfile for web, worker and `sim-pos`, `docker-compose.staging.yml`, a CI image build, the worker's private host list); waits for Martin's OK on the ticket; blocks #117's checks 4 and 5. Nothing deploys from it.
- #117 Martin: the seven sandbox checks before the pilot (7, a group payment with several holds, added 11-25: runs after #543 and #546 merge). 1–3 passed 10-29; 6 (3-D Secure in the card form) runs 11-09. 4 and 5 wait on a staging deploy, planned step by step in `docs/deliverables/2026-11-09-staging-chain-for-stripe-checks.md`, with his clicks written out in `docs/runbooks/staging-deploy.md` (secrets, migration, Turnstile) and `docs/runbooks/staging-coolify.md` (the server, D172): his part is the acceptance walk, the five `staging` secrets, the migration run, a Turnstile widget, the Coolify project (the `sslip.io` address Coolify generates, D183), the variables, the deploy, and for 5 his own phone. `sim-pos` on staging: yes (11-25).
- #349 Martin: walk-through of st/foundation, pick from the low points.
- Martin: pick from the first `screen-review` round (D146, Tables & QR and the guest menu), `docs/reviews/2026-11-18-screens-trial/findings.md` → Fix plan: A and B are bugs (Before the pilot), filed 11-18 as #441 and #442, fixed 11-18 by #447 and #445; C reshapes Tables & QR on a phone (needs his yes), plus a Polish table; S8 joins #60 row 7. Next round: the re-check of the 11-10 walk rows after #410–#416 merge (Claude).
- #190, #42 Claude: flaky tests (composer Design subtab touch-targets e2e; tables route-picker under the full vitest run).
- T92 Claude: motion audit (review-animations) and worst-case pass (break-ui) vendored with overrides, then trialled on Editorial Market and the composer (D106); awaits Martin's OK.
- T91 Claude, then Martin: guest page `viewport-fit=cover`, a status-bar colour from the venue's `background` roles and `interactive-widget=resizes-content` (D109); the templates' safe-area padding is inert without it; iPhone check by Martin; after T90.
- T90 Claude: contract markers for the audits (add to bag, open dish, pay controls, language switch); small; before T87.
- T89 Claude: screenshot matrix for any template (contract markers, `FACES_VISUAL_FACE`); blocks T87; Sonnet.
- T88 Claude: four admin defects from the design-skills trial, plus the admin's global reduced-motion rule and the Toaster defaults (D109) (Sonnet); six ordering-sheet findings wait for ordering (D79).
- T87 Claude: first template through the pipeline, a dark club-night face (D105); after T86; Martin accepts on a local preview.
- T86 Claude: template pipeline (D105–D107): functionality file and guardrail, template-design and template-review skills, pinned audit rules, template flow; ticket next.
- T85 Claude: portability groundwork (D103): containers, storage module, schema split with a no-join check, restore drill; before T82.
- T84 Martin + Claude: analytics questions and the guest event model (D103), before the prototypes are ported.
- T83 Martin, then Claude: port the reservations prototype (D101), after ordering from the menu.
- #520 Claude (spec, Opus): song requests — a guest asks the DJ for a song and pays only if it plays. Written 11-24 from the ingestion of the Club Biad MVP: research (#509), a cross-review by a different model (#510), a catalogue probe, and the grilling of 11-22 to 11-24 whose rows 1.1–1.25 in `docs/deliverables/2026-11-22-song-requests-decision-log.md` are the spec's citations and now each name their decision in the last column. Closes T82 and T81 (table-less access: row 1.24, the menu's navigation carries the link; no table is written onto a request). Ten tickets, #521–#530, linked as sub-issues with dependencies set: #521 the service rows and the one write path (Opus, lead, migration) first and alone; then #522 search and our growing catalogue, #523 holding money and capturing it late, #525 the queue the guests read, #529 the venue's settings; #526 the DJ's screen, #527 greetings and #528 popularity wait on #523; #524 the guest's flow last. They stay at `task`, not `ready-for-agent`, until three gates are settled: which writer owns our song table (spec open question 2), the stage branch `sq/foundation` cut from `or/foundation` while acceptance runs (Martin), and the two jobs in #526's screen plan that have no pattern in `docs/guides/operational-screens.md` (the waiting-against-played counter, and a set whose members are deliberately unordered). The prefix is `sq/`, not `sr/`: `sr/foundation` is the screen-round and design stage branch, already merged into `or/foundation` and still taking pull requests (#535, #532, #456). Decision files come later, on a branch carrying the full set, and the number is read off the base branch at the moment of writing, never assumed: `or/foundation` stood at 154 on 11-24 at midday and at 160 by the evening. **Numbers held on 11-24 and not yet on any trunk:** 155–158 by #456 (the venue's sidebar by module, waiting for Martin) and 159 by #532 and #535 (the Design panel). #456 had written its own 154 before `or/foundation` used that number for the bill move, which would have forced one of the two decisions to be dropped at the merge; it was renumbered to 161 on 11-24 (commit `3ad55303`), so the sequence closes at 1–161 once both land and the next free number is 162. **Taken on 11-25: 162 to 171**, the song-request decisions, read off `main` while it carried 1 to 161 with no gap and no branch in the repository carried anything above 161 (`git ls-tree` over every remote branch, 11-25); they are in the pull request that renames the grilling answers to `docs/deliverables/2026-11-22-song-requests-decision-log.md`, and the next free number is **172** once it lands. D99 is superseded in part by that set and D100 refined by D170. A lane that waits for an answer re-reads the highest number on its base before it merges, not when it wrote. **Taken on 11-25, after that set: 172** by the staging-host decision (pull request #556, branch `docs/staging-coolify`, cut from the same `main` tip) and **173** by the song-table write-path decision (D173, this ticket), which read 172 off `git ls-tree` over every remote branch rather than off `main` alone and so skipped it. **174** is taken as well, in the same pull request as D173, by the song-table retention decision (D174), and **175** by the prepayment-receipt decision (pull request #574, branch `docs/d175-prepayment-receipt`), claimed while this ticket worked. The next free number is **176** once all four land; 172 returns to the pool only if #556 is abandoned. **From 11-25 the lead allocates the number and a lane asks for it before it writes the file** (the lead, 11-25). Two lanes ran the `git ls-tree` sweep over every remote branch minutes apart on this one day, each honestly found its number free, and only the order in which they pushed kept 174 and 175 apart. The sweep is still worth running before a direct docs commit, but it cannot see a number another lane is about to take; the lead is the one session that sees every lane, so it keeps the single list.
- #567 Martin, then Claude (research, then a build): import the open music catalogue and run our own search over it, instead of the provider's search. After release 1 of song requests. Waits for Martin's go-ahead, because it changes the source row 1.23 fixed (D174 point 6); the Bulgarian long tail and the catalogue's licence tier are measured and settled first.
- T82 Martin, then Claude: closed by #520 (the ingestion ran 11-22 to 11-24; D99, D100 held).
- T81 Martin + Claude: closed by #520 (row 1.24).
- #8 Claude (research, Opus): Bulgarian fiscal rules for card payments through the app, deposits and paid song requests; prepares the lawyer's Q74 and Q75; waits for Martin's go.
- #26 Claude: dev seed with a real till venue, so audits cover the till-venue rules; Sonnet.
- #25 Martin: eight small awkward points from the acceptance walk, pick which become change tickets.
- T45 Claude: deploy pipeline re-runs the freeze-window check; at the Stage 3 deploy.
- T44 Martin: review Bulgarian wording in `apps/web/messages/bg.json` (S3 namespaces listed in the tracker).
- T47 Claude: "dismissed link" marker so sync does not re-link or re-place after unlink or unplace; before the unlink UI.
- T48 Claude: record a demo article with allergen text; confirm `order_by` `cat_weight_deep`.
- T49 Claude: map `portion` and `cat_picture`; Stage 3.
- T51 Claude: "acknowledge" op for the D24 translation review; with the review queue.
- T52 Claude: refuse stale saves (expected revision); before two managers edit at once.
- T53 Claude: worker job to clean abandoned uploads.
- T54 Martin: decide on dragging a section into another (needs `@dnd-kit`) after trying the composer.
- T55 Claude: `next dev` evaluates packages more than once; font loading fails in worktrees; watch.
- T60 Claude: photo variants: EXIF width/height, `variants:backfill --force`, CORS on the real CDN.
- T62 Claude: catalogue-root safety (warn on root or venue change, hold above 30% missing); sync side partly in CF-02; before the pilot.
- T67 Claude: read `Places_getlist` once a barsy venue is mapped; with T66 (CF-10).
- T68 Claude: built 10-11 (CF-09a, CF-16, CF-09b merged into `sh/foundation`); left: Martin's acceptance.
- T78 Claude: D75 built (CF-17 merged 10-11); (a) answered by D91 (names typed for POS items go to the dictionary/override); open: sections can't be renamed in the composer, no warning for a public name in a language the installation lacks.
- T77 Claude: rename and delete venues (D76) built by CF-18, merged 10-11; open: re-withdraw guest files when the queue was down at the delete.
- T76 Claude: the rollback pause (`publish.auto_paused`) moves from the integration to the venue, like `after_sync`.
- T70 Claude: connector foundation; merged CF-01, 02, 03, 08a, 12, 14; remaining CF-04 to 07, rest of 08, 09, 10, 11, 13; staging migration 0014 needs Martin's OK.
- T74 Claude: Editorial Market template (D69–D72), plan approved 10-11; SH-01 to SH-08 all merged into `sh/foundation` on 10-11; left: acceptance with Martin, then the PRs; open points per step in the tracker.
- T73 Claude: one role rule for composer writes (recommend owner/admin); with CF-09.
- T71 Claude: barsy shares items by catalogue; follow it (sync unit = catalogue); decides CF-05/CF-07 (Opus).
- T69 Martin: ask Mistral (office@mistral.bg) for API docs, a test installation and terms; second till. 11-06: the documentation is in hand (`Zamboo api v1`, OpenAPI, no login) and reviewed in `docs/deliverables/2026-11-06-zamboo-api-review.md`; what is left is the ten questions A1–A10 there, on #48 — above all whether a table-service interface exists beside the documented delivery API, the чл. 52з, ал. 5 authorisation, and a sandbox.
- T63 Claude: tag colour and order to the face; colour required at `menu-snapshot/2`.
- T65 Claude (Haiku): `/t/<token>` keeps `lang` on redirect.
- T66 Claude (CF-10): Tables tab by `salon_id`; per-venue place types; hide place 0; no code for non-public places.
- T50 Claude: one section per barsy category per integration; job key and absence check per venue; when a second venue joins.
- T57 Claude: photos on non-barsy hosts are refused; recommended `BARSY_PHOTO_HOSTS` allowlist, anonymous fetch; after checking real data.
- T58 Claude: worker housekeeping (README env table, start-up sweep, `places.state_changed_at`, AWS SDK, date-fns vs `Intl`).
- T59 Claude: verify on the demo `files_get` auth and multi-calls; photos done 10-10.
- T40 Claude: architecture doc updates (Core rules, scope, polling, Supabase, Stage plan tab).
- T39 Martin: send Lukanet the test-environment request (draft by Claude; Q41, Q60, Q71); before T9.
- T25 Martin: platform accounts by stage (Railway, domain, Cloudflare, Sentry, Resend, Telegram, Supabase prod); guide from Claude. Sandbox checks 4 and 5 need only a Turnstile widget from it, and no domain: staging runs on Coolify at its generated address (D172, D183), set up in `docs/runbooks/staging-coolify.md` with `docs/runbooks/staging-deploy.md`; Sentry, Resend, Telegram, the public bucket and anything production are deliberately left out of it.
- T9 Martin: send Lukanet the consolidated questions, after T39.
- T13 Martin: ask a pilot owner for the "software resource" price (Q25, Q29, Q41).
- T33 Martin: send the lawyer/accountant questions.
- T29 Claude: orders and payments spec; the ordering half now runs as map #29; payments after it, details after T9 and T33.
- T31 Martin + lawyer: privacy notice, terms, data processing agreement; before the first guest. For the location check and Turnstile (D119): an agent drafts the notice items, a short DPIA, the records of processing and the venue-terms clause (Art. 26 / Art. 28), without a lawyer for now.
- T17 Martin: remaining decisions P41–P43, P46, P48–P50, P52, P53, P10; veto window on D50.
- T20 Claude: read the 2021 food-information ordinance, or ask the lawyer (Q42).
- T21 Claude + Martin: research what data barsy gives for venue stats.
- T23 Claude: research writing translations into barsy (D26, Q46); with T21.
- T24: `Accounts_place` note fields found; what prints on bar tickets is open (P37, Q52).
- T3 Martin: pilot-club interviews.
- T34 Martin: visual design for the guest flow and admin (guest templates: D105, D69; admin: D107).
- T27: monthly restore drill; once live.
- T4: test barsy's QR menu and one other BG QR app live.
- T6: accountant check; folded into T33.
- T10: group checkout and split flow, inside T29 after P42.
- T12 Martin: delete the 3 superseded v1 FigJam boards.
- T2 (marked `[~]`, partly done): Lukanet contact; next T39, then T9.
