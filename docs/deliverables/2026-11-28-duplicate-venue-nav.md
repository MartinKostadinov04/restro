# Why the venue nav is in the page twice on a full load (#620)

Diagnosis by an agent session, 2026-11-28, on `main` at b8c09efe. Nothing here is a decision. It answers
#620, "a strict-mode violation on a tab switch", and corrects its premise: **it is not a tab switch, and
the nav is not mounted twice.**

**Verdict in one line: on every full page load of a venue's page, the server sends the nav twice (React's
visible fallback, and the finished copy waiting in a hidden box), and React swaps them from a timer a few
hundred milliseconds later; `admin.spec.ts` asserts in that gap, and Playwright does not retry a
strict-mode violation. A person sees one nav, but for that moment it marks the wrong screen as open.**

## What the evidence was

| Claim | Evidence |
|---|---|
| The failing step is not a tab switch | The first attempt's error context (CI run 45848653429, shard 1, artifact `playwright-blob-1`) marks line 85 of the older spec, `expect(...[data-nav="settings-venue"]).toHaveAttribute('aria-current','page')`, directly after `await page.reload()`. A reload is a full document load: server render, then hydration. |
| The retry's trace does not hold the duplicate | The retry (the only attempt with a trace) failed differently, at sign-in (`/venues` expected, `/login` received); its trace never reaches a venue. Only the first attempt's page snapshot and error text exist. |
| The two elements are the fallback and the streamed copy | Same error, reproduced (below): element 1 has `data-active="false"` and no `aria-current`; element 2 has `data-active="true"` and `aria-current="page"`; identical to the CI text. In the DOM, element 1 sits in the sidebar; element 2 sits in `div#S:0[hidden]` directly under `<body>`, measured 0×0, `checkVisibility()` false. |
| It is in the server's HTML, not a double mount | Fetching the page as raw HTTP, the first 62 KB chunk already holds the `<template id="B:0">` fallback slot with a `data-nav` link, then `<div hidden id="S:0">` with a second one, then `$RC("B:0","S:0")`. Nothing mounts twice; `VenueNav` wraps `VenueGroupsWithSearch` (which calls `useSearchParams`) in a `<Suspense>` whose fallback is a second `VenueGroups` (`venue-nav.tsx:401-405`), and on a full load this Next version suspends there. |
| Why a gap exists | React's inline runtime in that response queues the swap and runs it from `setTimeout($RV, $RT+300-now)` after the first frame (or `requestAnimationFrame` before it). A busy main thread stretches it. |
| Tab switches do not do this | 0 duplicates in 50 client-side tab switches (Tables and QR, then back), at 1× and 4× CPU slowdown. On a client navigation `useSearchParams` resolves at once. |
| Playwright does not retry the violation | On a static page where a second copy is removed after 300 ms, 1.5 s or 6.5 s, `toHaveAttribute` failed with the CI message in 4 to 32 ms every time, whatever the delay. |
| The test fails at a rate set by timing | Reload then the test's own assertion, no instrumentation in the page, 100 reloads: 4× CPU slowdown **20 and 24 failures** in two runs (the rest passed); 1× and 10× slowdown: **0**. It is a race between the swap timer and the `load` event, which is why one CI run in many saw it. |

## What a person sees

One nav, never two: the finished copy is `display:none` inside a `hidden` box. But until the swap, the
visible nav is the fallback copy, which is drawn with no `?tab=`, and `isVenueEntryOpen` reads that as the
Studio (`venue-nav-defs.ts`, `tab ?? 'studio'`). I held React's reveal timer for 4 s (a simulation of a
busy device, not a captured frame) and looked: on the Venue settings screen the sidebar highlighted
**Studio** while the page showed Settings, and corrected itself when the timer fired. On a normal load
that is a few hundred milliseconds; on a slow phone it lasts as long as the main thread is busy. That is a
fault in the screen, not only in the test. Whether it changes D107's screens is the lead's call.

## Options, and what was chosen

The lead's answer (11-28): options 1 and 2 together, not 3.

1. **Screen: stop the fallback saying "Studio". Done.** Every entry of a venue shares one path and only
   `?tab=` tells them apart, so path alone is never unambiguous here; the fallback now marks **no** entry
   open (`queryUnknown` on `VenueGroups`, `venue-nav.tsx`). The finished nav marks exactly as before. A
   component test (`app-sidebar.test.tsx`, "marks no entry open while the address's query is still
   loading") makes `useSearchParams` suspend on the Venue settings address and fails without the change.
   Checked on the real build with React's reveal held 4 s: the pending sidebar lights nothing.
2. **Test: wait out the swap, then assert. Done.** `await expect(nav).toHaveCount(1)` before the
   `aria-current` check, at the six places below. A nav that stays doubled still fails it, and with option 1
   the swap moment no longer shows a wrong highlight, so nothing is hidden. On the repro (100 reloads, 4×
   slowdown): 24 failures before; with the wait 0 of 100, although 28 of the 100 had the duplicate right
   after load.
3. **Screen: remove the boundary's wait** (give the nav the tab and section without `useSearchParams`).
   Not done: a bigger change to a screen D107 and D161 govern.

## The audit

Specs that assert on a strict `[data-nav="…"]` locator straight after a full document load (`goto` or
`reload`), where the same race applies, and got the same wait:

- `admin.spec.ts` (after `reload`; the failing one)
- `integration.spec.ts` ("an old ?tab=integration link…", after `goto`)
- `owner-paying.spec.ts` ("connect leaves for the provider's form…", after `goto`)
- `reservations.spec.ts` ("the screen has its own module…", `openReservations` is a `goto`)
- `tonight.spec.ts` ("a staff-only sign-in lands…", after `goto('/venues')`; its later click on
  `[data-nav="tonight"]` is covered by the same wait, the swap happening once per load)
- `navigation.spec.ts` ("open a venue from the sidebar…", the old `?tab=publishing` link, after `goto`)

Left alone: assertions after a click (a client navigation; 0 duplicates in 50 tab switches, and the
documented behaviour of `useSearchParams` there), and `toHaveText([...])` on a list of `[data-nav]` entries
(`design.spec.ts`, `reservations.spec.ts`, `navigation.spec.ts`), which retries and is not strict. Not
measured: a client navigation that mounts the venue nav fresh (from the venues list into a venue).

## To reproduce

Production build, the e2e seeds, then, in a Playwright script: sign in, open the venue's Settings, set CDP
`Emulation.setCPUThrottlingRate` to 4, loop `page.reload({ waitUntil: 'load' })`, and after each run
`expect(page.locator('[data-nav="settings-venue"]')).toHaveAttribute('aria-current','page')`. About one
reload in four fails with the strict-mode message.

## Not shown

I did not reproduce a duplicate lasting the 5 s the CI error's timeout line suggests; that line is the
configured timeout, and a strict-mode violation fails at the first poll (above), so no 5 s window is
needed. Other locators on the sidebar (by role or by text) are doubled in the same window too; the audit
above covers `[data-nav]` only, and I did not look at those.
