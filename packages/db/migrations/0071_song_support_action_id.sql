-- A support's own action id (#751): the idempotency key moves onto the row whose repeat it
-- guarantees. Reaching a support through its payment's `action_id` worked for a paid tap and not
-- for a free one, which has no payment at all (D162), so a guest on a free night whose answer was
-- lost was refused `already_supporting` on the retry a paying guest is quietly told worked.
--
-- Nullable with `UNIQUE(tenant_id, action_id)`, which is what `sent_orders` (0028), `payments`
-- (0030), `payment_holds` (0058) and `song_requests` (0068) each declare. Nulls pass a unique
-- constraint, so the rows already written keep a null id and need no backfill: the lookup falls
-- back to the payment join for them.
ALTER TABLE "restro"."song_supports" ADD COLUMN "action_id" text;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_tenant_id_action_id_unique" UNIQUE("tenant_id","action_id");--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_action_id" CHECK ("restro"."song_supports"."action_id" is null or "restro"."song_supports"."action_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$');