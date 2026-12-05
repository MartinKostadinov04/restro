# POS connection checking: how real products do it, and what Restro adopts (12-05)

Independent Opus review, asked by Martin 12-05 ("ask an independent opus 5.5 how is this communication and checking done in real apps and adopt whats optimal"). Read-only review of `packages/core/src/service/breaker.ts`, `apps/worker/src/jobs/connection.ts`, `apps/worker/src/jobs/breaker.ts`, D120, D122 §6, plus web research. Builds on `docs/deliverables/2026-10-20-breaker-and-alerting-practice.md`.

## 1. How real products do it ("documented" = vendor page read; "summary" = search summary only)
- **Toast** (documented): online ordering auto-pauses when the order-approving device loses its link for ~5 min, resumes by itself; partners get an availability webhook and should also poll every 10 min; each answer carries a `reasonKey` and a readable reason; back off exponentially during outages, check whether an order landed before resubmitting; status page. https://doc.toasttab.com/doc/devguide/apiGettingRxOnlineOrderingAvailability.html · https://doc.toasttab.com/doc/devguide/apiHandlingDowntimes.html · https://support.toasttab.com/en/article/Outages-and-Disruptions-Toast-Online-Ordering
- **Uber Eats** (documented): store status carries an offline reason (`PAUSED_BY_UBER` / `PAUSED_BY_RESTAURANT`); pause takes a `reason`; POS deny has coded reasons (`POS_OFFLINE`, `POS_NOT_READY`, …), and the tablet can still accept. Auto-pause thresholds unpublished. https://developer.uber.com/docs/eats/references/api/v1/get-eats-stores-storeid-status · https://developer.uber.com/docs/eats/references/api/v1/post-eats-order-orderid-denyposorder
- **Wolt** (documented): alert after 3 rejected orders in a row, a "recovered" event after the next good one; venue-offline events record who, from which system, why; venue status returns the 3 latest order statuses. https://developer.wolt.com/docs/webhook · https://developer.wolt.com/docs/venueguide
- **Deliveroo** (documented): the integration reports success/failure per order with a reason code; after 3 min with nothing, the tablet tells staff to check the till. https://api-docs.deliveroo.com/docs/listen-to-new-order-events-via-a-webhook
- **Deliverect** (documented): connect timeout 3 s, read 30 s, retries from 10 s doubling, 5 retries, then "POS Failed"; alerts once, then grouped every 10 min (whether they carry the error text is undocumented). https://developers.deliverect.com/page/pos-order-webhook-failover-flow · https://help.deliverect.com/en/articles/7979009-set-up-and-manage-alerts
- **storekit** (documented): failure email carries the specific error reason; order shows POS status; connected/disconnected indicator. https://storekit.com/docs/guides/integrations/pos/advanced/troubleshooting.md
- **Oracle Simphony** (summary): partner API connection-status check per revenue centre, "last known state". https://docs.oracle.com/en/industries/food-beverage/simphony/omsstsg2api/op-basepath-checks-connectionstatus-head.html

## 2. Restro compared
**As good or better:** pure breaker with injected clock; growing jittered probe gaps; lift only after 3 good probes and a minimum pause; 5-minute watch after a lift; flapping hold; state on the pause row (restart neither lifts nor doubles); probes share the per-connection rate budget, 3 s budget; a timed-out write is read back, never re-sent.
**Different:** pause after 60 s (Toast ~5 min). Faster is right when a waiter is the fallback.
**Wrong or missing (verified by the branching manager against origin/staging 12-05):**
- The staff banner is one text for every cause (`b_restro`: "…can't reach {source}… You don't need to do anything."), false for training mode, fiscal device fault, wrong login or closed day. `CAUSE_WORDS` (`apps/web/src/server/tonight/night-view.ts:343`) has words only for `pos_unreachable` and `unconfirmed_orders`; the paused/unstable alerts have empty bodies (`alert-text.ts`).
- The reason is thrown away: every bad probe is `cause: null` (`apps/worker/src/jobs/connection.ts` lines 106, 112, 147, 155, 158). Timeout, refused connection, 5xx, too slow, degraded, unparseable all become `pos_unreachable`; the error is only in the server log. Nothing records the last good call.
- The connection's Status card (`status-card.tsx`) shows menu sync, not the ordering pause.
- No idle check outside the post-lift watch (by design, D120).

## 3. Adopt, most valuable first (none weakens a guardrail except 6)
1. **Wording by cause** for staff, the Log and alerts (small): "can't reach" (nothing to do) apart from refusal causes (say what to fix). Guests keep the one calm line.
2. **Record a diagnosis on every failure** (medium): on the pause row's `details` (JSONB, no migration): last good call (when, how long); last failure (when, fixed class timeout/connect/http_5xx/http_4xx/refused+POS code/late/degraded/unparseable, HTTP status, duration); last few probe results. Fixed codes and numbers only, never raw response text. A column on the connection row instead is a schema change: stop and ask.
3. **Show it** on the Status card and in the Log (medium): "Paused since 22:14: no answer from <source> (timeout, 3 s). Last good answer 22:13. Next check 22:16." Owners get the sentence; Restro's team the class, code and probe history (D120 keeps POS calls team-only).
4. **"Unparseable" as its own cause, team alerted at once** (small): a changed POS response never recovers and the venue cannot fix it.
5. **Team view of paused connections across venues, grouped by POS** (medium): many venues on one POS failing together points to the vendor or our worker.
6. **Idle check during service hours** (medium): contradicts D120's "no checks during the night" → Martin's decision.

## 4. Unknowns
Olo, Otter, Square, Lightspeed not read for this (only the 10-20 research). Uber's thresholds and Deliverect's alert content unpublished. Toast's "~5 min" is from its help centre. Simphony from a search summary. Whether barsy's probe answer distinguishes timeout, refusal and degraded beyond what our connector reads: docs.lukanet.com, not checked.
