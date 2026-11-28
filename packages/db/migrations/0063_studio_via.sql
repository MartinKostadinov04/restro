ALTER TABLE "restro"."alerts" DROP CONSTRAINT "alerts_via";--> statement-breakpoint
ALTER TABLE "restro"."log_entries" DROP CONSTRAINT "log_entries_via";--> statement-breakpoint
ALTER TABLE "restro"."waiter_calls" DROP CONSTRAINT "waiter_calls_via";--> statement-breakpoint
ALTER TABLE "restro"."alerts" ADD CONSTRAINT "alerts_via" CHECK ("restro"."alerts"."via" is null or "restro"."alerts"."via" in ('guest_page', 'tonight', 'telegram', 'worker', 'provider', 'studio'));--> statement-breakpoint
ALTER TABLE "restro"."log_entries" ADD CONSTRAINT "log_entries_via" CHECK ("restro"."log_entries"."via" is null or "restro"."log_entries"."via" in ('guest_page', 'tonight', 'telegram', 'worker', 'provider', 'studio'));--> statement-breakpoint
ALTER TABLE "restro"."waiter_calls" ADD CONSTRAINT "waiter_calls_via" CHECK ("restro"."waiter_calls"."via" is null or "restro"."waiter_calls"."via" in ('guest_page', 'tonight', 'telegram', 'worker', 'provider', 'studio'));