# Idle POS connection check during service hours (review, 12-05)

Independent Opus review, asked by Martin 12-05 ("ask an opus agent if that is the most optimal way and state of the art architecture"). Martin's answer 12-05: "Yes, add the check". Builds on `docs/deliverables/2026-10-20-breaker-and-alerting-practice.md` and `2026-12-05-pos-connection-checking-review.md` (item 6).

## Verdict: adopt idle checks
D120's "No checks during the night" (line 18) rests on "only the venue's admin can change Restro's cash desk, and nobody does so mid-service", which concerns POS settings, not reachability (venue internet, the POS vendor's servers, our network). Verified by the branching manager on origin/staging 12-05: `FLOOR_KINDS` (`apps/worker/src/jobs/floor.ts:69`) and `READING_KINDS` (`readings.ts:66`) are `['sim']`, so for barsy no POS call happens between opening and the first Send.

## Design
- **When:** from the venue's opening to closing hour, only venues with Ordering on and a POS source (picks up where the pre-opening check stops).
- **Interval:** 60 s per connection, ±20 % jitter (the breaker's own); skipped when any call to that POS succeeded in the last 60 s.
- **Call:** the connector's existing read-only probe (barsy: `Misc_ping_user`, per the code comment: API reachable and login valid). Through the same per-connection budget as orders; no turn → dropped, nothing recorded, never delays an order.
- **Load:** ≤ 1 call/min, ~0.3 % of Restro's own 5 calls/s; a good probe writes nothing to the database.
- **On failure:** no new thresholds. A refusal (wrong login, training mode, fiscal device) pauses at once as today; after one failed answer the next probes come 15–20 s apart, so the existing "no success for 60 s with ≥ 3 attempts" rule pauses after ~60 s. One failed probe never pauses.
- **Never:** write to the POS; run outside service hours; probe an already paused connection (the breaker's probes do that); send its own alert (only the existing pause alerts); run against `sim` in production.

## Why (vs. today)
First guest on a dead POS waits ~32 s (~42 s with stock check) before Not sent; the pause comes only on a POS call ≥ 60 s after the first failure, so several guests can fail first and staff hear nothing until then. With idle checks guests see "Please order from a waiter" before filling a bag, staff are warned first. Even once table reads are wired for barsy, one or two open tables read once a minute never reach 3 attempts in 60 s (Resilience4j has the same minimum-calls blind spot and a timer-driven switch for it).

## State of the art (sources)
- Toast (documented): webhook plus 10-minute polling safety net; online ordering pauses after ~5 min of lost link. https://doc.toasttab.com/doc/devguide/apiGettingRxOnlineOrderingAvailability.html · https://support.toasttab.com/en/article/Outages-and-Disruptions-Toast-Online-Ordering
- DoorDash (search summary only): tablet heartbeat pauses a store after 5+ min. https://help.doordash.com/en-us/merchants/article/how-do-i-troubleshoot-my-tablet
- Uber Eats (summary): automatic pauses, no published threshold. Wolt: venue status optional, no interval. https://developer.wolt.com/docs/venueguide
- These rely on a venue-side push; Restro has no venue device and takes no POS webhooks (D41), so polling is its equivalent, hence a shorter interval than Toast's backup.
- AWS ALB checks every 30 s by default regardless of traffic: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/target-group-health-checks.html · Envoy: active + passive, a no-traffic interval (default 60 s), jitter: https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/core/v3/health_check.proto · Resilience4j minimum calls: https://resilience4j.readme.io/docs/circuitbreaker

## Risks and containment
False pauses (existing 60 s / 3-attempt rule and third-pause hold); green probe while orders fail (Unconfirmed orders, write timeouts, post-lift watch still catch it); many venues probing a down POS (jitter, skip-on-success, #920's grouped alert); unknown rate limits (≤ 1/min, ask barsy: `docs/connector-questions.md` C26); a "paused" push in a quiet hour (intended; existing grouping applies).

## Unknowns
barsy rate limits; whether `Misc_ping_user` reflects venue devices or only barsy's servers (inferred: servers only); Mistral's probe and limits; real drop frequency at the pilot; Uber's threshold, DoorDash's exact wording; Olo, Otter, Square, Deliverect not documented.
