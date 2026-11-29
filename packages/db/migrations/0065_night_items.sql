CREATE TABLE "restro"."night_items" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"service_date" date NOT NULL,
	"item_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"amount_minor" bigint NOT NULL,
	"sent_orders" integer NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "night_items_pk" PRIMARY KEY("tenant_id","venue_id","service_date","item_id"),
	CONSTRAINT "night_items_item_id" CHECK ("restro"."night_items"."item_id" ~ '^nd_[0-9A-Za-z]+$'),
	CONSTRAINT "night_items_quantity" CHECK ("restro"."night_items"."quantity" > 0),
	CONSTRAINT "night_items_amount_minor" CHECK ("restro"."night_items"."amount_minor" >= 0),
	CONSTRAINT "night_items_sent_orders" CHECK ("restro"."night_items"."sent_orders" > 0),
	CONSTRAINT "night_items_source" CHECK ("restro"."night_items"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "night_items_actor" CHECK ("restro"."night_items"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "night_items_job_id" CHECK ("restro"."night_items"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
ALTER TABLE "restro"."night_items" ADD CONSTRAINT "night_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."night_items" ADD CONSTRAINT "night_items_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.night_items');
