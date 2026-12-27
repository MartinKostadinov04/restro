-- What a payment provider's message caused, kept as a stored link (#1290): a Log entry and a
-- payment's stop record name the entry they came from (`cause_seq`), the venue's payment account
-- names the entry of its pause (`paying_paused_seq`), and a provider's notice keeps the provider's
-- own time, what handling it came to and when Restro's team was told of it. Every column is empty
-- on the stored rows and none is changed. The links have no foreign key: a Log entry is erased by
-- age, and the rows that point at it stay.
ALTER TABLE "restro"."log_entries" ADD COLUMN "cause_seq" bigint;--> statement-breakpoint
ALTER TABLE "restro"."payment_accounts" ADD COLUMN "paying_paused_seq" bigint;--> statement-breakpoint
ALTER TABLE "restro"."payment_steps" ADD COLUMN "cause_seq" bigint;--> statement-breakpoint
ALTER TABLE "restro"."provider_notices" ADD COLUMN "provider_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restro"."provider_notices" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "restro"."provider_notices" ADD COLUMN "team_told_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "log_entries_cause_seq_idx" ON "restro"."log_entries" USING btree ("cause_seq","seq") WHERE "restro"."log_entries"."cause_seq" is not null;--> statement-breakpoint
CREATE INDEX "payment_steps_cause_seq_idx" ON "restro"."payment_steps" USING btree ("cause_seq","seq") WHERE "restro"."payment_steps"."cause_seq" is not null;--> statement-breakpoint
CREATE INDEX "provider_notices_untold_idx" ON "restro"."provider_notices" USING btree ("seq") WHERE "restro"."provider_notices"."team_told_at" is null and "restro"."provider_notices"."kind" = 'access_lost' and "restro"."provider_notices"."outcome" = 'unknown_account';--> statement-breakpoint
ALTER TABLE "restro"."provider_notices" ADD CONSTRAINT "provider_notices_outcome" CHECK ("restro"."provider_notices"."outcome" is null or ("restro"."provider_notices"."handled_at" is not null and "restro"."provider_notices"."outcome" in ('recorded', 'queued', 'connection', 'unchanged', 'no_handler', 'unknown_account', 'not_ours', 'refused')));