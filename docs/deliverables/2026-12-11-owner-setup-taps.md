# How the owner sets up ordering and paying, and in how many taps (#61, 12-11)

Made by the Menu design lead (Opus), 12-11, for #61, at the branching manager's ask: measure the current path on staging, count the taps, propose the cuts. A Sonnet reader counted from staging's code at `53215473` (nothing run). The lead checked every finding that changes a recommendation against the code. Two of the reader's claims did not hold and are corrected in place: the Telegram count, and the size of the "open on Ordering" cut.

**What #61 asked, and what this answers.** #61 (10-26) asked for screen plans for settings that had none. Nearly all of them have been built since, so this file measures what exists. It does not write the screen plans: Martin confirms the stories and their target taps, and build tickets follow from Martin's picks.

## The answer in short

- **An owner who has just made a POS venue needs 27 taps to take orders onto the bill and card payments tonight** (two bars, wide screen, counted from the Studio). With the night's "Open all" it is 29, and about 37 on a phone. The provider's own form and the POS's screens come on top; they are outside Restro.
- **Ten steps on four screens** (section 4): Venue settings, Ordering settings (two tabs), the Table manager, Publish. Every default can stay for the first night: hours (nothing is gated until a day is opened), the guard box, pay first, staff and alerts.
- **Two traps in the order:**
  - Connect must come before the two owner ticks (#1129).
  - The payment table must be tagged before "Tick all → Guest", or it is lost to Guest.
- **Two defects, filed:**
  - The minimum card payment drops what was typed unless Enter is pressed (#1128).
  - The ticks are drawn before an account exists, and are refused with a generic error (#1129).
- **Not built as settings:** limits per phone (fixed in code), and a bar's own pay-first choice (only areas and tables have one). Neither is proposed here.

## Recommendation

Build first, as one small Sonnet ticket each:
1. **#1128 and #1129,** the two defects. They sit on the first-time path and cost a lost value or a refused tap.
2. **Ordering settings opens on the Ordering section while no day is open.** Hours are optional but come first today, so every first-time visit pays a tap. This saves one tap per visit, and the first screen the owner sees is the one tonight needs.
3. **A table's Pay first as a Select on its card,** as the area header has it (PF5: 4 → 2 taps from the Table manager).

Then, if Martin wants them:
4. **"All days" beside "Same hours on"** in Hours: a full week goes from 12 taps to 7.
5. **The guard box's "More" open by default, and the radius as a segmented control** (pattern row 10 says two to five options). The radius goes from 5 taps to 3, the rest from 5 to 4. These are rare settings, so the gain is small.

Not recommended:
- "Guest for all the rest" after a payment table: one tap per bar, once per venue ever.
- Moving the Modules card: it saves a scroll, not a tap.

**One question for Martin, not a cut.** The first-time path crosses four screens, in an order with two traps. A "Set up ordering" checklist would remove the wandering, though not taps: each step a link, ticked as it passes, as Settings › Paying's "What is still needed" already does for paying. It is a new feature, so it is Martin's call. The lead's recommendation: wait until the first venue has set up without help, and decide on what they got stuck on.

`docs/guides/admin-map.md` is corrected in the same change:
- the settings files' paths;
- the retired "open tables only";
- PF5's count;
- a new row for switching the Ordering module on.

---

## The measurements

Read from `origin/staging` (fetched 2026-12-11), code reading only; nothing run. File:line are staging's. Paths below abbreviate `apps/web/src/` as `src/` and `apps/web/app/(admin)/venues/[venueId]/` as `app/`.

### 0. How the counts work

- **Start point.** An owner or admin has no staff landing (`src/server/tonight/landing.ts:22`), so they land on the venues list (`app/../venues/page.tsx`, no redirect for them). "Open" on a card is tap 1; a venue just made opens on its Studio (`new-venue-dialog.tsx:654`). All counts below start **on the Studio** (the venue's own screen, sidebar visible), on a wide screen. From the venues list add 1 (Open).
- **Counted:** each navigation tap, each section/tab/collapsible/dialog opening, each field or switch the code requires, and the save (or "saves at once"). A typed field is one tap.
- **Phone (390 px):** the sidebar is behind the bottom bar's "More", so +1 for any path through the sidebar; the section row becomes a dropdown below 1024 px, so +1 for any section but the first of a Settings screen (`admin-map.md:6`).
- **Password again:** every owner-settings command is `freshSignIn: true` (`packages/core/src/service/commands.ts:578`). A last sign-in older than 15 minutes shows a password dialog (`src/service/use-settings-run.tsx:125-129`): +2 once (type, confirm), then fresh. Not counted below; it hits the first settings write of a long-open session and "Connect", which can take longer than 15 minutes at the provider.
- **Fact that changes the whole path:** a venue made now starts with **every module off** (`packages/core/src/modules.ts:43`, `NEW_VENUE_MODULES`). The Ordering group (Tonight, Ordering settings) is not in the sidebar until Ordering is switched on (`src/components/admin/venue-nav-defs.ts:122-125`). Ordering cannot be switched on at a hand-made venue (`packages/core/src/apply/modules.ts:148`, `no_bill`; `modules-card.tsx:77`). So ordering and paying exist only at a venue with a POS that takes orders onto a bill.
- **Fact 2:** guest-service switches reach guests "after the next publish" (`guest-features-card.tsx:5-9`, `messages/en.json:3533`). A publish is +2 (Publish, confirm; `admin-map.md:46`).

Roles in one line: an organisation owner or admin holds every venue permission (`packages/core/src/service/grants.ts:63,177`); a Manager holds none of `settings.guards`, `settings.connect_payments`, `settings.roles`, `settings.alerts` by default (`packages/core/src/service/permissions.ts:195-204`, `DEFAULT_ROLE_PERMISSIONS`). So every row below is, in practice, an owner/admin job.

### 1. Setting by setting

Pattern numbers are the table rows of `docs/guides/operational-screens.md` → Patterns, counting from 1 at "A single reversible write": 1 single write (saves at once, Undo); 6 Add a thing (dialog up to 3 fields, or a form in a card with Save for more); 10 Pick one of a few; 14 many groups of settings (the Design list; not used here); 17 edits not saved yet (Save + "Unsaved" + leave warning); 11 "…" menu.

### 1.1 Prerequisite, not on #61's list: switch the Ordering module on

| | |
|---|---|
| Exists | Yes. |
| Where | Venue settings › General › Modules card (last card before the danger zone). Route `app/settings/page.tsx` (venue's own Settings); card `src/components/admin/modules-card.tsx:79-118`, placed at `src/components/admin/venue-settings-general.tsx:69-77`. |
| Taps | Settings under Venue (1) › Ordering switch (2). Saves at once, Undo toast. The card is below Menus and Menu source, so a scroll but no tap. |
| Phone | +1 (More). |
| Pattern | 1. |
| Who | Organisation **owner only** (`canSwitchModules`, `src/server/roles.ts:43`; admin sees it read-only). Refused at a hand-made venue (`no_bill`). |
| Map | `admin-map.md` has no story for this; it never says a new venue starts with the Ordering group missing. |

### 1.2 Service hours (D122 §4)

| | |
|---|---|
| Exists | Yes. |
| Where | Ordering settings › Hours (the first section, so it opens by itself). Route `app/ordering/settings/page.tsx`; `src/components/admin/venue-settings-screen.tsx:126-141`; `src/ordering/settings/hours-panel.tsx:92-153` (list), `:172-305` (day dialog). |
| Taps | Ordering settings (1) › the day's switch (2; a never-opened day has no kept times, so the dialog opens, `:78-87`) › opens (3) › last orders (4) › closes (5) › Save (6). One day: **6**. "Same hours on" is one checkbox per other day (`:279-292`): Fri+Sat **7**; all seven days **12** (6 + 6 ticks). Switching a day off, or on again with kept times: switch only, saves at once with Undo (**2**). Editing an open day's times: row (2) › 3 fields › Save = 6. |
| Phone | +1 (More); Hours is first, no dropdown. |
| Pattern | On/off: 1. Times: 6 (dialog of 3 fields + a day picker) with Save; the toast still carries Undo (`:70-75`). |
| Who | `settings.guards` (`commands.ts:583`); the screen reads `held.includes('settings.guards')` (`venue-settings-screen.tsx:133`), the controls are drawn only when `view.canChange` (`hours-panel.tsx:112,123`). |
| Default | Every day closed (`packages/core/src/ordering-settings.ts:125`) **and a venue with no day opened gates nothing**: `hoursConfigured` is false, so guests read "open" (`packages/core/src/service-hours.ts:84,220`). Hours are optional for tonight. |
| Map | `admin-map.md:134` says "6 + typing (section, switch, three times, Save)" counted from the Hours screen; staging is 5 from the Hours screen, 6 from the Studio. Consistent. |

### 1.3 The pre-opening check (D122 §4)

| | |
|---|---|
| Exists | Yes, only at a venue with a POS and with Ordering on (`hours-panel.tsx:141-142`). |
| Where | Same Hours section, under the day list. `hours-panel.tsx:343-459`. |
| Taps | Ordering settings (1) › Change (2) › each of the three selects is open + pick = 2 (`MinutesSelect`, `:462-493`) › Save. One value changed: **1+1+2+1 = 5**; all three: **9**. The defaults (2 h before, every 10 min, alert at 30) need **0** taps (`ordering-settings.ts:45`). |
| Pattern | 6 (dialog with Save; toast with Undo). The three Selects are 6 to 9 choices each (`src/service/hours.ts:82-84`), so Select is right under row 10. |
| Who | `settings.guards`; the Change button only when `view.canChange` (`:381`). |

### 1.4 The guard box: location radius, pass, limits per phone, pace

| | |
|---|---|
| Exists | Radius, pass, pace, the location check, the venue's spot, the cap per sent order and the waiter-call lapse: yes. **Limits per phone: not built as a setting.** They are fixed in code (`packages/core/src/service/guest.ts:1272-1281`, `locationTries`, `additions`, `sendGap`, `sends`); `OrderingSettingsSchema` (`ordering-settings.ts:84-112`) has no key for them. The pace is per table per 15 minutes, not per phone. |
| Where | Ordering settings › Ordering. `src/ordering/settings/ordering-panel.tsx`: cap `:159-224`, spot `:226-250`, the "More" collapsible `:252-362` (location check `:258`, radius `:301`, pass `:312`, pace `:327`, call lapse `:341`). Section element `ordering-section.tsx`. |
| Taps (Studio, wide) | Ordering settings (1) › Ordering tab (2) then: **cap** edit: pencil (3) › type (4) › Enter (5); cap off/on: switch (3). **Spot:** button "I'm at the venue – use this spot" (3), plus the browser's location prompt (an extra tap outside our code, count unknown) and the owner must be physically at the venue (`:119-143`, accuracy over 100 m is refused, `hours.ts:88`). **Radius / pass / pace / call lapse:** More (3) › the Select (4) › the value (5) = **5** each (the later ones 2 each once More is open). **Location check** switch: More (3) › switch (4). |
| Phone | +1 (More) +1 (section dropdown, Ordering is not first) = **+2**. |
| Pattern | 1 (every control saves at once, Undo toast). Radius has five choices (`hours.ts:78`): row 10 says a segmented control for two to five options, so a Select is a divergence there. |
| Who | `settings.guards`, same as hours (`ordering-panel.tsx:61`). |
| Default | Check on, radius 150 m, pass 2 h, pace 6 per 15 min, cap €150 (`ordering-settings.ts:118-131`). **The spot is empty and the check is on, so a guest's first order is refused `location_failed`** (by design: the check fails closed, and the screen says so in red under the spot, `ordering-panel.tsx`, `st_spot_unset`) (`location-check.ts:69` gives `cant_check` for no spot; `guest.ts:1522`). The owner must set the spot or switch the check off, or nobody orders. |
| Map | `admin-map.md:38` lists "open tables only" in this section; that key is retired (`ordering-settings.ts:175-183`, RR-35) and no control exists. |

### 1.5 Pay first: venue, group, table, and an item's payment mode (D113, D122 §5)

Default today: items "On the bill", pay first allowed everywhere (`packages/core/src/pay-first-settings.ts:46-51`), so **0 taps** unless the owner wants pay first. All the controls appear only once card payments are on **and** a POS of the venue can open a bill for the first items (`paying-view.ts:165-171`, `service/pay-first.ts:112-119`). Before that the card is simply absent.

| Level | Where | Taps (from the Studio) | Pattern | Who |
|---|---|---|---|---|
| Venue: item default (On the bill / Pay first) | Ordering settings › Paying › "Pay first" card, radio cards `src/ordering/settings/paying-pay-first.tsx:84-112` | sidebar (1) › Paying tab (2) › the radio card (3) = **3** | 1 (saves at once, Undo, `:51-61`) | `settings.connect_payments` (`packages/core/src/service/pay-first-settings.ts:56-58`) |
| Venue: "Pay first at every table" | same card, switch `:114-141` | **3** | 1 | same |
| Group (an area; a bar's own value has no screen, `pay-first-settings.ts:33` comment) | Table manager › "Areas" section, a Select under each area's menu picker, `src/tables/area-section.tsx:287-297`, `pay-first-picker.tsx` | Table manager (1) › area Select (2) › option (3) = **3** (the Areas section is below the bars: a scroll) | 1 | `settings.payment_tables` (`pay-first-settings.ts:57`; `canSet`, `pay-first-picker.tsx:48`) |
| Table | Table manager › a Guest table card › "…" › "Pay first" › dialog with the same Select, `src/tables/table-card.tsx:163-171,366-372`, `:128` | Table manager (1) › "…" (2) › Pay first (3) › Select (4) › option (5) = **5**. Only Guest tables have a card; a Payment table never shows it. | 11 for the entry, then 1 | `settings.payment_tables` |
| Item's payment mode | Studio › the item's sheet › Details › "Payment mode" radio cards, `src/composer/item-sheet-payment-mode.tsx:87-121`, drawn at `item-sheet-details-tab.tsx:186-196` only where pay first can take effect | item name (1) › card (2) = **2** from the Studio; several items: tick, "Payment mode…", mode = 3 (`admin-map.md:82`) | 1 (saves at once, Undo) | `canEditMenu` = owner/admin (`src/composer/payment-mode-actions.ts:36`) |

Phone: venue level +1 (More) +1 (dropdown); table-manager levels +1; item +0 (Studio is on the bar).
Item and table choices reach guests at the next Publish (+2).
**Map differs:** `admin-map.md:110` (PF5) says a table is 2 taps from the Table manager; staging needs 4 (the "…" menu opens a dialog, `table-card.tsx:358-372`). The same map's Table manager row (`:21`) describes the "…" path, so the map contradicts itself.

### 1.6 Payment tables per bar (D122 §7, D194)

| | |
|---|---|
| Exists | Yes, as a three-way tag per table: Not assigned / Guest / Payment (`src/tables/tag-control.tsx`). |
| Where | Table manager, per bar section. `src/tables/table-manager.tsx:190-377`; compact row `:583-641`; tick-all `:284-299`; tagging buttons `:313-325`. Route `app/tables/page.tsx`. |
| Taps | Table manager (1) › "Payment" on one row of the bar (2). **One extra tap per bar.** The Not assigned group is open by default when any table is New (`:278`), true for a fresh POS venue. Then the rest of the bar's tables go Guest: "Tick all" (1) › "Guest" (1). Per bar: **3** (Payment first, so tick-all does not take that table). Two bars from the Studio: 1 + 3 + 3 = **7**. A table tagged Guest then Payment asks first (its printed code stops working); from Not assigned it does not. |
| Phone | +1 (More). |
| Pattern | Saves at once, but with a plain success toast and **no Undo** (`use-table-tags.tsx:69-73`): a divergence from row 1. A segmented control (row 10) is right for the three choices. |
| Who | `settings.payment_tables` (`tag-control.tsx:33`, read-only badge without it); the tag command also needs a fresh sign-in (`use-table-tags.tsx:3-6`). |
| Card payments need it | "Mark a payment table for each bar" is one of the checks; paying stays off until each bar with Guest tables has one (`packages/core/src/payment-connection.ts:171-176`). |

### 1.7 The card payment type in the POS's list (D122 §8)

| | |
|---|---|
| Exists | As an **owner tick**, not a picker: "I chose the card payment type in {POS}". Restro cannot read the POS's list (`payment-connection.ts:10-12`). |
| Where | Ordering settings › Paying › "What is still needed" list, a checkbox. `src/ordering/settings/paying-panel.tsx:310-385` (item `:323-342`, `MissingTick` `:567-616`). Route `app/ordering/settings/page.tsx?section=paying`. |
| Taps | sidebar (1) › Paying tab (2) › tick (3) = **3**, saves at once with Undo. The real work (choose the type in the POS's own screen) is outside Restro; its taps cannot be counted here. |
| Trap (#1129) | The tick is refused `account_missing` until the owner has pressed Connect once (`packages/core/src/service/payment-connection.ts:523`), yet the checkbox is drawn before that (`paying-panel.tsx:185,310`) and `account_missing` has no sentence of its own in `use-settings-run.tsx:51-88`, so the error toast is the generic one. Order for the owner: Connect first, then tick. |
| Pattern | 1. |
| Who | `settings.connect_payments` (`payment-connection.ts:60`, `paying-panel.tsx:86`); the same tick for "provider's receipt emails are off" sits beside it (**3**). |

### 1.8 The minimum card payment (D112)

| | |
|---|---|
| Exists | Yes. |
| Where | Paying section, first card. `paying-panel.tsx:413-490`. |
| Taps | sidebar (1) › Paying (2) › pencil (3) › type (4) › Enter (5) = **5**. Default is the provider's own minimum, so **0** if left. "Reset" is 1 tap (`:478-489`). |
| Defect (#1128) | Leaving the field (blur) discards what was typed (`:436-438`, `setEditingMin(false)` with no save); only Enter saves. The cap field in the Ordering panel saves on blur (`ordering-panel.tsx:88-99`). On a phone the keyboard's Done may not send Enter in all browsers; I could not check. |
| Pattern | 1 (pencil in place, Enter saves; row "Rename"-like). |
| Who | `settings.connect_payments`. |

### 1.9 Staff roles and the PIN (D122 §7; permissions from #55)

| | |
|---|---|
| Exists | Yes. |
| Where | Venue settings › Staff and roles. `src/venue-settings/staff-panel.tsx` (People, Roles, Shared devices, where the PIN falls); add `staff-people.tsx:370-451`; PIN result `:453-483`; role sheet `staff-roles.tsx:123-345`; shared device `:489-540`. Section listed only with `settings.roles` (`venue-settings-screen.tsx:223`). |
| Taps | Add a person with a PIN: Settings under Venue (1) › Staff and roles tab (2) › Add person (3) › name (4) › Add (5) › Done on the PIN dialog (6) = **6**. The role Select defaults to Staff (`:386`); picking Manager is +2. Showing a PIN later: eye (1) (`:238-248`, 30 s). Change what a role may do: role row (3) › a tick each (4+), saves at once with Undo (`staff-roles.tsx:329-340`); the sheet lists the Staff/Manager defaults, the Owner role is fixed. A bar tablet's shared device: "Add a device" in the same section (`:489`; the one-time code steps were not traced). |
| Phone | +1 (More) +1 (tab dropdown, Staff is the second venue section) = +2. |
| Pattern | 6 (dialog, two fields) and, for ticks, 1. |
| Who | `settings.roles` (`packages/core/src/service/commands.ts:271-283`); a PIN on a shared device never reaches settings (`permissions.ts:~85`, `isSettingsPermission`). |

### 1.10 Alert linking (Telegram; D122 §7)

| | |
|---|---|
| Exists | Yes. |
| Where | Ordering settings › Alerts. `src/ordering/settings/alerts-panel.tsx` (phones `:87-132`, Telegram `:145-264`, "who may press Done" `:266-`). Listed only with `settings.alerts` (`venue-settings-screen.tsx:207`). |
| Taps | sidebar (1) › Alerts tab (2) › "Link the group" (3) › pick the group in Telegram (outside; the bot joins and Restro notices by itself, polling every 3 s, `:47,50-63`) = **3 taps in Restro**; optional "Send a test" (4). Phones that ring: a switch per person who has an account (**3**). Each person's "Done in Telegram" is a QR scan per person (`:266-`). |
| Map | `admin-map.md` counts the taps inside Telegram too (pick the group, Add); Restro itself needs none after the button. Both are right; the map is unchanged. |
| Phone | +1 (More) +1 (dropdown, Alerts is last) = +2. |
| Pattern | Switches 1; the link is "a choice that is also the action" with an external step. |
| Who | `settings.alerts` (`commands.ts:596`); unlinking a person also `settings.roles` (`venue-settings-screen.tsx:215`). |

### 1.11 Connecting the payment provider (#49)

| | |
|---|---|
| Exists | Yes. |
| Where | Ordering settings › Paying. `paying-panel.tsx:236-252` (Connect), `:254-275` (Continue), `:206-228` (Reconnect), `:277-308` (Disconnect behind "…"). Listed only where a POS of the venue can take card payments (`src/server/settings/paying-offer.ts:10`), never at a hand-made venue. |
| Taps | sidebar (1) › Paying (2) › "Connect {provider}" (3) = **3**, then the provider's own hosted form (outside; a range, its length is not in our code). The return lands back on the section and reads the account itself, no tap (`:110-123`). If the form is left half-done, "Continue" (1). Disconnect: "…" › Disconnect… › Disconnect (3 more, refused while a guest is paying). |
| Pattern | A button that leaves the app (no row). |
| Who | `settings.connect_payments` and a sign-in under 15 minutes (`paying-actions.ts:5`). |
| After it | Paying stays off until four checks pass and the legal details are filled: the provider allows cards, the card type ticked, a payment table per bar, the receipt-emails tick, and the venue's four legal fields (`payment-connection.ts:165-186`). |

### 1.12 "Call a waiter" and its kinds (D71)

| | |
|---|---|
| Exists | Yes. |
| Where | Ordering settings › Ordering › "For guests" card, the first card under the lede. `src/ordering/settings/guest-features-card.tsx:152-177`; mounted at `ordering-panel.tsx:156`. |
| Taps | sidebar (1) › Ordering tab (2) › Call a waiter switch (3) = **3**, saves at once with Undo; switching on ticks every kind but the card terminal (`:100-112`). The kinds sit open under the switch (no collapsible): each kind +1 (`:160-176`); "Call the waiter" cannot be unticked. Guests see it after the next Publish (+2 = 5). |
| Phone | +2. |
| Pattern | 1. |
| Who | Owner or admin (`canManageIntegration`, `src/server/composer/guest-features-actions.ts:39`; UI `venue-settings-screen.tsx:151`). Not `settings.guards`: a different check from the rows above. |

### 2. Settings the code has that the list misses

| Setting | Where and taps (Studio, wide) | Who |
|---|---|---|
| **Ordering module on** (see 1.1) | **2** | owner only |
| **The "For guests" switches Ordering, Bill, Pay** (`guest-features-card.tsx:178-218`) | sidebar (1) › Ordering tab (2) › switch (3) each; one tap each after that. Ordering is **disabled until the venue has a privacy notice link on file** (`:194-196`) and shows a line pointing to the legal form. Guests see them after Publish (+2). | owner/admin |
| **Legal details and privacy notice link** (name, EIK, address, link; `src/ordering/settings/legal-details-card.tsx`) | The same four-field form is on Ordering and on Paying (`ordering-panel.tsx:363`, `paying-panel.tsx:506`). Ordering tab (2) › 4 fields (3-6) › Save (7) = **7**. Pattern 17: Save disabled until a change, "Unsaved" badge, leave warning (`:93-96,162,205`). Needed before Ordering can be switched on **and** before card payments. | `settings.connect_payments` |
| **Cap per sent order** | in 1.4 (pencil, type, Enter = 5; default €150) | `settings.guards` |
| **Waiter-call lapse** (minutes before an unanswered call lapses) | in 1.4 (5) | `settings.guards` |
| **Tips** | read-only line, nothing to set (`paying-panel.tsx:492-499`) | n/a |
| **Print the QR codes** | Table manager › Print sheet (1; opens a browser tab; the print dialog is outside). | owner/admin |
| **Publish** | Publish (1) › confirm (2) = 2 (`admin-map.md:46`). The menu itself must be live. | owner/admin (`canPublishMenu`) |
| **Open the night's tables** | Tonight (1) › "Open all" (2). A guest cannot order at a table that is not open (`guest.ts:1534`, `table_not_open`). A nightly step, not a setting. | `tables.open_close` |

### 3. Where taps could be cut

Only rearrangements of what exists; no new features. Expected counts are from the Studio on a wide screen.

| Setting | Cut | Before → after |
|---|---|---|
| Modules | None in taps. The switch sits at the bottom of General under two longer cards: moving it to the top of General on a venue with no module on saves a scroll (a phone's two screens), not a tap. | 2 → 2 |
| Hours | A single "All days" checkbox beside "Same hours on" (the new venue has seven closed days to fill). | all week 12 → 7; one day unchanged at 6 |
| Hours | Nothing needs to be set tonight (no day opened gates nothing). Say so in the lede; no code change. | 6 → 0 for tonight |
| Pre-opening check | Defaults need 0 taps; no cut. If edited: the three Selects open and pick = 2 each; the start choice of 7 and the others stay Selects. | 9 stays |
| Guard box | "More" is collapsed and holds 5 of the 8 controls. Open it by default, or move "Check guests are in the venue" and the radius above the fold. −1 per setting. | radius/pass/pace/lapse 5 → 4 |
| Guard box | Radius has five choices: a segmented control (row 10) instead of a Select. −1. | radius 5 → 3 with More open by default |
| Spot | One tap already; no cut. The browser prompt is outside. | 3 |
| Pay first, table | The table path is "…" › Pay first › Select › option (4 from the Table manager). Show the Select row on the Guest card as the area header does, under the menu line. −2. | 5 → 3 |
| Pay first, venue | Both controls are one tap once on Paying; the real cost is reaching Paying (2). Nothing to cut. | 3 |
| Payment tables | Already 1 per bar. The only waste: "Tick all" then "Guest" per bar. A single "Guest for all the rest" button after the payment table is placed would be −1 per bar. | 3/bar → 2/bar |
| Card type tick | Draw the ticks only after Connect, so the owner is not refused `account_missing`; no tap change, one failed tap gone. Same for the emails tick. | 3 → 3 |
| Minimum card payment | Save on blur like the cap field (`ordering-panel.tsx:88-99`): a lost value, not a tap. Default is fine. | 5 → 5 (0 by default) |
| Staff + PIN | The tab is the second of Venue settings; none to cut. The final "Done" on the PIN dialog is needed to read the PIN. | 6 |
| Alerts | Already 1 action tap. | 3 |
| Provider | Already 1 action tap; the cost is outside. | 3 |
| Call a waiter | First card, kinds already visible. No cut. | 3 |
| Section reach | Ordering settings opens on Hours, which is optional; the first useful section for tonight is Ordering. Open Ordering settings on Ordering until the venue has any open day (or put the legal and For guests cards first). | −1 per visit to Ordering settings while no day is open |
| Phone | The section dropdown on a phone costs a tap per section switch; with Hours skipped a first-time phone owner saves a dropdown use (same cut as above). | −1 to −2 |

Comparison with other admins. Toast: online ordering hours default to the restaurant's operating hours and are set in Toast Web under Takeout & delivery > Online ordering hours, with a one-tap Open/Closed toggle and "Add override" for exceptions ([Toast: Configuring online ordering hours](https://doc.toasttab.com/doc/platformguide/adminConfigureOnlineOrderingHoursOverview.html), [Toast support](https://support.toasttab.com/article/Setup-Restaurant-Hours-and-Services); I read search summaries of these, not the full pages): hours need no setup by default, which matches the "gates nothing" point above. Square: QR ordering is a two-step setup, create the ordering page, then generate and print a code per table ([Square QR code ordering](https://squareup.com/us/en/online-ordering/qr-code-ordering), a marketing page, no Dashboard click path). No comparison read for: the guard box, pay first, payment tables, the provider connection, staff PINs, alert linking, call a waiter.

### 4. The whole first-time path

Assumptions: a **POS** venue (the sim-pos venue qualifies; a hand-made venue cannot do this), already made and its menu live; the owner is on the Studio, signed in within 15 minutes; wide screen; two bars; they want guests to order onto the bill and pay by card tonight. Minimum, in order. Settings they can leave at their defaults are named at the end.

| # | Setting | Taps |
|---|---|---|
| 1 | Ordering module: Settings under Venue (1), Ordering switch (2) | 2 |
| 2 | Ordering settings opens on Hours (0 more; hours skipped) then Ordering tab | 2 |
| 3 | Legal details and privacy link: four fields (4), Save (1) | 5 |
| 4 | For guests: Ordering, Bill, Pay switches | 3 |
| 5 | The venue's spot ("I'm at the venue", owner on site) | 1 |
| 6 | Paying tab (1), Connect (1), the provider's hosted form (outside, not counted) | 2 |
| 7 | The two ticks: card type in the POS, provider receipt emails off (after doing them outside) | 2 |
| 8 | Table manager (1); per bar: Payment on one table, Tick all, Guest = 3 each, two bars = 6 | 7 |
| 9 | Print sheet (opens the browser print; the print itself is outside) | 1 |
| 10 | Publish, confirm | 2 |
| | **Setting up** | **27** |
| 11 | Tonight, Open all (the night's own step) | 2 |
| | **Up and taking orders** | **29** |

With one bar: 24 and 26. On a phone: add +1 (More) at steps 1, 2, 6, 8 and +1 (dropdown) at steps 2 (Ordering) and 6 (Paying); about +8, so about 37. Add +2 once if the last sign-in is older than 15 minutes (a visit to the provider's form can make it so), and a few taps if the location prompt appears.

Left at defaults on purpose (0 taps): service hours (nothing gated until a day is opened; a night's real hours add 6 for one day, 12 for all seven today), pre-opening check, cap €150, pace 6/15 min, radius 150 m, pass 2 h, call a waiter (off; +1 to turn on, kinds pre-ticked), minimum card payment (provider's), pay first (everything on the bill), staff and PINs (the owner works on their own sign-in; a bar tablet's PIN is +6), Telegram alerts (+3 and an outside step).

The order has two traps: the Connect tap must come before the two ticks (they are refused until an account exists), and Payment must be tagged before "Tick all → Guest" or the payment table is lost to Guest.

### 5. Where staging differs from `docs/guides/admin-map.md`

- It says the settings live under `src/settings/…`; they are `src/ordering/settings/…` and `src/venue-settings/…`.
- PF5 (a table's pay first, 2 taps) is 4 from the Table manager on staging (`table-card.tsx:358-372`); the map's own screen row describes the longer path.
- "Open tables only" is listed in Settings › Ordering (`admin-map.md:38`); the key is gone (`ordering-settings.ts:175-183`).
- No story for the Ordering module switch, though a new venue has no Ordering group until it is on (`modules.ts:43`).
- Counts start from the venues list in the map; here from the Studio (map minus 1).

### 6. Not found / not built

- **Limits per phone** as an owner setting: not built (fixed in `guest.ts:1272`).
- A bar's own pay-first choice: no screen (comment at `packages/core/src/pay-first-settings.ts` and `service/pay-first-settings.ts:42`); only areas and tables.
- The provider's hosted form, the POS's card-payment-type screen, the provider's receipt-email setting, the Telegram group pick and the shared device's one-time code steps: outside or not traced; their taps are not counted.
