-- Two endings for a payment whose venue removed Restro at the provider (D213, #1290): `not_charged`
-- and `outcome_unknown`. Nothing writes them yet. Generated from the schema, then by hand the
-- trigger at the end:
--   1. both states, in `payments` and `payment_holds`, both final;
--   2. `payments.lines_back_at`: when the bill's items were proven back on the guests' table;
--   3. a party's advance goes free for `not_charged` once that is set, never for `outcome_unknown`;
--   4. `payment_holds.provider_account_ref`, as `payments.provider_account_ref` (0091): null for good on
--      older rows;
--   5. `payments_close_lines` keeps 0043's rule word for word, and also frees a `not_charged`
--      payment's lines once `lines_back_at` is set, whichever of the two is written last. The
--      function it runs is 0032's.
ALTER TABLE "restro"."payment_holds" DROP CONSTRAINT "payment_holds_state";--> statement-breakpoint
ALTER TABLE "restro"."payment_holds" DROP CONSTRAINT "payment_holds_settled";--> statement-breakpoint
ALTER TABLE "restro"."payments" DROP CONSTRAINT "payments_state";--> statement-breakpoint
ALTER TABLE "restro"."payments" DROP CONSTRAINT "payments_settled";--> statement-breakpoint
DROP INDEX "restro"."payments_advance_reservation_unique";--> statement-breakpoint
ALTER TABLE "restro"."payment_holds" ADD COLUMN "provider_account_ref" text;--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD COLUMN "lines_back_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_advance_reservation_unique" ON "restro"."payments" USING btree ("advance_reservation_id") WHERE "restro"."payments"."advance_reservation_id" is not null and "restro"."payments"."state" not in ('released', 'stranded') and not ("restro"."payments"."state" = 'not_charged' and "restro"."payments"."lines_back_at" is not null);--> statement-breakpoint
ALTER TABLE "restro"."payment_holds" ADD CONSTRAINT "payment_holds_provider_account_ref" CHECK ("restro"."payment_holds"."provider_account_ref" is null or "restro"."payment_holds"."provider_account_ref" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$');--> statement-breakpoint
ALTER TABLE "restro"."payment_holds" ADD CONSTRAINT "payment_holds_state" CHECK ("restro"."payment_holds"."state" in ('requested', 'awaiting_guest', 'held', 'releasing', 'released', 'captured', 'capture_failed', 'not_charged', 'outcome_unknown'));--> statement-breakpoint
ALTER TABLE "restro"."payment_holds" ADD CONSTRAINT "payment_holds_settled" CHECK (("restro"."payment_holds"."settled_at" is not null) = ("restro"."payment_holds"."state" in ('released', 'captured', 'capture_failed', 'not_charged', 'outcome_unknown')));--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_lines_back" CHECK ("restro"."payments"."lines_back_at" is null or "restro"."payments"."kind" in ('on_bill', 'pay_first'));--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_state" CHECK ("restro"."payments"."state" in ('requested', 'priced', 'awaiting_guest', 'held', 'queued', 'isolated', 'entered', 'checked', 'closed', 'cancelling', 'captured', 'released', 'unconfirmed', 'stranded', 'capture_failed', 'not_charged', 'outcome_unknown'));--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_settled" CHECK (("restro"."payments"."settled_at" is not null) = ("restro"."payments"."state" in ('captured', 'released', 'unconfirmed', 'stranded', 'capture_failed', 'not_charged', 'outcome_unknown')));--> statement-breakpoint

DROP TRIGGER "payments_close_lines" ON "restro"."payments";--> statement-breakpoint
CREATE TRIGGER "payments_close_lines" AFTER UPDATE OF "state", "lines_back_at" ON "restro"."payments"
  FOR EACH ROW WHEN (
    (OLD."state" IS DISTINCT FROM NEW."state"
      AND NEW."state" IN ('captured', 'released', 'stranded', 'capture_failed'))
    OR (NEW."state" = 'not_charged' AND NEW."lines_back_at" IS NOT NULL
      AND (OLD."state" IS DISTINCT FROM NEW."state" OR OLD."lines_back_at" IS NULL)))
  EXECUTE FUNCTION restro.close_payment_lines();
