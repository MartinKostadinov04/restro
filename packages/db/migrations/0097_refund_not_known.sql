-- A refund whose result nobody knows (#1290): when Restro recorded it (`unknown_at`), what a person
-- found out about it (`answer`, `answered_at`, `answered_by`), and that no receipt was printed for the
-- money given back (`no_receipt_at`, `no_receipt_by`). Every column is empty on the stored rows and none
-- is changed: a refund already recorded as failed stays failed. The new checks only bind the new
-- columns, and no existing check is touched.
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "unknown_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "answer" text;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "answered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "answered_by" text;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "no_receipt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD COLUMN "no_receipt_by" text;--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD CONSTRAINT "payment_refunds_unknown" CHECK ("restro"."payment_refunds"."unknown_at" is null or "restro"."payment_refunds"."origin" in ('line', 'share_ended'));--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD CONSTRAINT "payment_refunds_answer" CHECK (("restro"."payment_refunds"."answer" is null) = ("restro"."payment_refunds"."answered_at" is null) and ("restro"."payment_refunds"."answer" is null) = ("restro"."payment_refunds"."answered_by" is null) and ("restro"."payment_refunds"."answer" is null or ("restro"."payment_refunds"."unknown_at" is not null and "restro"."payment_refunds"."answer" in ('refunded', 'not_refunded') and "restro"."payment_refunds"."answered_by" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$')) and ("restro"."payment_refunds"."answer" is distinct from 'not_refunded' or "restro"."payment_refunds"."failed_at" is not null or "restro"."payment_refunds"."provider_refund_ref" is not null));--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD CONSTRAINT "payment_refunds_no_receipt" CHECK (("restro"."payment_refunds"."no_receipt_at" is null) = ("restro"."payment_refunds"."no_receipt_by" is null) and ("restro"."payment_refunds"."no_receipt_by" is null or "restro"."payment_refunds"."no_receipt_by" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'));