ALTER TABLE "restro"."reservations" ADD COLUMN "prepay_method" text;--> statement-breakpoint
ALTER TABLE "restro"."reservations" ADD COLUMN "prepay_return" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."reservations" ADD CONSTRAINT "reservations_prepay_method" CHECK ("restro"."reservations"."prepay_method" is null or ("restro"."reservations"."prepay_method" in ('cash', 'card', 'bank_transfer', 'online') and "restro"."reservations"."prepay_minor" is not null));--> statement-breakpoint
ALTER TABLE "restro"."reservations" ADD CONSTRAINT "reservations_prepay_return" CHECK ("restro"."reservations"."prepay_return" in ('none', 'kept', 'to_give_back', 'given_back') and ("restro"."reservations"."prepay_return" = 'none' or "restro"."reservations"."prepay_minor" is not null));--> statement-breakpoint
ALTER TABLE "restro"."reservations" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "restro"."reservations" SET "prepay_method" = 'online' WHERE "prepay_state" = 'taken' AND "prepay_payment_id" IS NOT NULL AND "prepay_minor" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."reservations" FORCE ROW LEVEL SECURITY;
