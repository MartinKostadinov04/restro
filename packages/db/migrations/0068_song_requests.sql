CREATE TABLE "restro"."song_awaiting" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"service_date" date NOT NULL,
	"song_request_id" text NOT NULL,
	"entered_no" integer NOT NULL,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"left_at" timestamp with time zone,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "song_awaiting_pkey" PRIMARY KEY("tenant_id","song_request_id"),
	CONSTRAINT "song_awaiting_entered_no_unique" UNIQUE("tenant_id","venue_id","service_date","entered_no"),
	CONSTRAINT "song_awaiting_request_id_format" CHECK ("restro"."song_awaiting"."song_request_id" ~ '^sq_[0-9A-Za-z]+$'),
	CONSTRAINT "song_awaiting_entered_no" CHECK ("restro"."song_awaiting"."entered_no" >= 1),
	CONSTRAINT "song_awaiting_left_after_entered" CHECK ("restro"."song_awaiting"."left_at" is null or "restro"."song_awaiting"."left_at" >= "restro"."song_awaiting"."entered_at"),
	CONSTRAINT "song_awaiting_source" CHECK ("restro"."song_awaiting"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_awaiting_actor" CHECK ("restro"."song_awaiting"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_awaiting_job_id" CHECK ("restro"."song_awaiting"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_cooldowns" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"service_date" date NOT NULL,
	"song_id" text NOT NULL,
	"last_played_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_request_id" text NOT NULL,
	"played_count" integer DEFAULT 1 NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "song_cooldowns_pkey" PRIMARY KEY("tenant_id","venue_id","service_date","song_id"),
	CONSTRAINT "song_cooldowns_song_id_format" CHECK ("restro"."song_cooldowns"."song_id" ~ '^sg_[0-9A-Za-z]+$'),
	CONSTRAINT "song_cooldowns_request_id_format" CHECK ("restro"."song_cooldowns"."last_request_id" ~ '^sq_[0-9A-Za-z]+$'),
	CONSTRAINT "song_cooldowns_played_count" CHECK ("restro"."song_cooldowns"."played_count" >= 1),
	CONSTRAINT "song_cooldowns_source" CHECK ("restro"."song_cooldowns"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_cooldowns_actor" CHECK ("restro"."song_cooldowns"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_cooldowns_job_id" CHECK ("restro"."song_cooldowns"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_nights" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"service_date" date NOT NULL,
	"requests_open" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone,
	"door_by" text,
	"closed_at" timestamp with time zone,
	"auto_stopped_at" timestamp with time zone,
	"swept_at" timestamp with time zone,
	"swept_count" integer,
	"awaiting_entered" integer DEFAULT 0 NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "song_nights_pkey" PRIMARY KEY("tenant_id","venue_id","service_date"),
	CONSTRAINT "song_nights_door_by" CHECK ("restro"."song_nights"."door_by" is null or "restro"."song_nights"."door_by" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_nights_open_pair" CHECK (not "restro"."song_nights"."requests_open" or "restro"."song_nights"."opened_at" is not null),
	CONSTRAINT "song_nights_swept_pair" CHECK (("restro"."song_nights"."swept_count" is null) = ("restro"."song_nights"."swept_at" is null)),
	CONSTRAINT "song_nights_swept_count" CHECK ("restro"."song_nights"."swept_count" is null or "restro"."song_nights"."swept_count" >= 0),
	CONSTRAINT "song_nights_awaiting_entered" CHECK ("restro"."song_nights"."awaiting_entered" >= 0),
	CONSTRAINT "song_nights_source" CHECK ("restro"."song_nights"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_nights_actor" CHECK ("restro"."song_nights"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_nights_job_id" CHECK ("restro"."song_nights"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_prices" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"request_minor" bigint NOT NULL,
	"tied_greeting_minor" bigint,
	"free_greeting_minor" bigint,
	"currency" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "song_prices_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "song_prices_id_format" CHECK ("restro"."song_prices"."id" ~ '^pl_[0-9A-Za-z]+$'),
	CONSTRAINT "song_prices_currency" CHECK ("restro"."song_prices"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "song_prices_request_minor" CHECK ("restro"."song_prices"."request_minor" > 0),
	CONSTRAINT "song_prices_greeting_minor" CHECK (("restro"."song_prices"."tied_greeting_minor" is null or "restro"."song_prices"."tied_greeting_minor" > 0) and ("restro"."song_prices"."free_greeting_minor" is null or "restro"."song_prices"."free_greeting_minor" > 0)),
	CONSTRAINT "song_prices_ended_after_started" CHECK ("restro"."song_prices"."ended_at" is null or "restro"."song_prices"."ended_at" >= "restro"."song_prices"."started_at"),
	CONSTRAINT "song_prices_source" CHECK ("restro"."song_prices"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_prices_actor" CHECK ("restro"."song_prices"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_prices_job_id" CHECK ("restro"."song_prices"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"service_date" date NOT NULL,
	"kind" text NOT NULL,
	"song_id" text,
	"guest_session_hash" text NOT NULL,
	"guest_name" text,
	"greeting_text" text,
	"greeting_state" text,
	"greeting_by" text,
	"greeting_at" timestamp with time zone,
	"status" text DEFAULT 'waiting' NOT NULL,
	"action_id" text,
	"is_free" boolean DEFAULT false NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"price_id" text,
	"supporters" integer DEFAULT 1 NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"release_by" timestamp with time zone,
	"marked_at" timestamp with time zone,
	"marked_by" text,
	"reason" text,
	"settled_at" timestamp with time zone,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "song_requests_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "song_requests_tenant_id_action_id_unique" UNIQUE("tenant_id","action_id"),
	CONSTRAINT "song_requests_id_format" CHECK ("restro"."song_requests"."id" ~ '^sq_[0-9A-Za-z]+$'),
	CONSTRAINT "song_requests_song_id_format" CHECK ("restro"."song_requests"."song_id" is null or "restro"."song_requests"."song_id" ~ '^sg_[0-9A-Za-z]+$'),
	CONSTRAINT "song_requests_price_id_format" CHECK ("restro"."song_requests"."price_id" is null or "restro"."song_requests"."price_id" ~ '^pl_[0-9A-Za-z]+$'),
	CONSTRAINT "song_requests_kind" CHECK ("restro"."song_requests"."kind" in ('song', 'greeting')),
	CONSTRAINT "song_requests_status" CHECK ("restro"."song_requests"."status" in ('waiting', 'with_dj', 'played', 'not_played', 'withdrawn', 'refused', 'released', 'swept')),
	CONSTRAINT "song_requests_song_or_greeting" CHECK (case when "restro"."song_requests"."kind" = 'song' then "restro"."song_requests"."song_id" is not null else "restro"."song_requests"."song_id" is null and "restro"."song_requests"."greeting_text" is not null end),
	CONSTRAINT "song_requests_greeting_state" CHECK (("restro"."song_requests"."greeting_text" is null) = ("restro"."song_requests"."greeting_state" is null) and ("restro"."song_requests"."greeting_state" is null or "restro"."song_requests"."greeting_state" in ('waiting', 'approved', 'refused'))),
	CONSTRAINT "song_requests_greeting_text" CHECK ("restro"."song_requests"."greeting_text" is null or length(btrim("restro"."song_requests"."greeting_text")) between 1 and 200),
	CONSTRAINT "song_requests_greeting_answered" CHECK (("restro"."song_requests"."greeting_at" is null) = ("restro"."song_requests"."greeting_by" is null) and ("restro"."song_requests"."greeting_state" is null or "restro"."song_requests"."greeting_state" = 'waiting' or "restro"."song_requests"."greeting_at" is not null)),
	CONSTRAINT "song_requests_greeting_by" CHECK ("restro"."song_requests"."greeting_by" is null or "restro"."song_requests"."greeting_by" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_requests_guest_name" CHECK ("restro"."song_requests"."guest_name" is null or length(btrim("restro"."song_requests"."guest_name")) between 1 and 40),
	CONSTRAINT "song_requests_guest_session_hash" CHECK ("restro"."song_requests"."guest_session_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "song_requests_action_id" CHECK ("restro"."song_requests"."action_id" is null or "restro"."song_requests"."action_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
	CONSTRAINT "song_requests_currency" CHECK ("restro"."song_requests"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "song_requests_amount" CHECK (case when "restro"."song_requests"."is_free" then "restro"."song_requests"."amount_minor" = 0 and "restro"."song_requests"."price_id" is null else "restro"."song_requests"."amount_minor" > 0 and "restro"."song_requests"."price_id" is not null end),
	CONSTRAINT "song_requests_supporters" CHECK ("restro"."song_requests"."supporters" >= 1),
	CONSTRAINT "song_requests_marked_pair" CHECK (("restro"."song_requests"."marked_at" is null) = ("restro"."song_requests"."marked_by" is null) and ("restro"."song_requests"."status" not in ('played', 'not_played') or "restro"."song_requests"."marked_at" is not null)),
	CONSTRAINT "song_requests_marked_by" CHECK ("restro"."song_requests"."marked_by" is null or "restro"."song_requests"."marked_by" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_requests_reason" CHECK ("restro"."song_requests"."reason" is null or "restro"."song_requests"."reason" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
	CONSTRAINT "song_requests_played_has_no_reason" CHECK ("restro"."song_requests"."status" <> 'played' or "restro"."song_requests"."reason" is null),
	CONSTRAINT "song_requests_settled" CHECK (("restro"."song_requests"."settled_at" is not null) = ("restro"."song_requests"."status" in ('played', 'not_played', 'withdrawn', 'refused', 'released', 'swept'))),
	CONSTRAINT "song_requests_source" CHECK ("restro"."song_requests"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_requests_actor" CHECK ("restro"."song_requests"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_requests_job_id" CHECK ("restro"."song_requests"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_settings" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"requests_on" boolean DEFAULT false NOT NULL,
	"free_requests_on" boolean DEFAULT false NOT NULL,
	"awaiting_set_size" integer DEFAULT 3 NOT NULL,
	"auto_stop_minutes" integer DEFAULT 30 NOT NULL,
	"same_song_minutes" integer DEFAULT 30 NOT NULL,
	"release_minutes" integer DEFAULT 90 NOT NULL,
	"tied_greetings_on" boolean DEFAULT false NOT NULL,
	"free_standing_greetings_on" boolean DEFAULT false NOT NULL,
	"show_guest_names" boolean DEFAULT true NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "song_settings_pkey" PRIMARY KEY("tenant_id","venue_id"),
	CONSTRAINT "song_settings_awaiting_set_size" CHECK ("restro"."song_settings"."awaiting_set_size" between 1 and 20),
	CONSTRAINT "song_settings_auto_stop_minutes" CHECK ("restro"."song_settings"."auto_stop_minutes" between 0 and 240),
	CONSTRAINT "song_settings_same_song_minutes" CHECK ("restro"."song_settings"."same_song_minutes" between 0 and 1440),
	CONSTRAINT "song_settings_release_minutes" CHECK ("restro"."song_settings"."release_minutes" between 5 and 720),
	CONSTRAINT "song_settings_source" CHECK ("restro"."song_settings"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_settings_actor" CHECK ("restro"."song_settings"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_settings_job_id" CHECK ("restro"."song_settings"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."song_supports" (
	"tenant_id" text NOT NULL,
	"venue_id" text NOT NULL,
	"song_request_id" text NOT NULL,
	"guest_session_hash" text NOT NULL,
	"guest_name" text,
	"payment_id" text,
	"is_free" boolean DEFAULT false NOT NULL,
	"amount_minor" bigint NOT NULL,
	"greeting_minor" bigint DEFAULT 0 NOT NULL,
	"supported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "song_supports_pkey" PRIMARY KEY("tenant_id","song_request_id","guest_session_hash"),
	CONSTRAINT "song_supports_request_id_format" CHECK ("restro"."song_supports"."song_request_id" ~ '^sq_[0-9A-Za-z]+$'),
	CONSTRAINT "song_supports_payment_id_format" CHECK ("restro"."song_supports"."payment_id" is null or "restro"."song_supports"."payment_id" ~ '^py_[0-9A-Za-z]+$'),
	CONSTRAINT "song_supports_guest_session_hash" CHECK ("restro"."song_supports"."guest_session_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "song_supports_guest_name" CHECK ("restro"."song_supports"."guest_name" is null or length(btrim("restro"."song_supports"."guest_name")) between 1 and 40),
	CONSTRAINT "song_supports_payment" CHECK (case when "restro"."song_supports"."is_free" then "restro"."song_supports"."payment_id" is null and "restro"."song_supports"."amount_minor" = 0 else "restro"."song_supports"."payment_id" is not null and "restro"."song_supports"."amount_minor" > 0 end),
	CONSTRAINT "song_supports_greeting_minor" CHECK ("restro"."song_supports"."greeting_minor" >= 0 and "restro"."song_supports"."greeting_minor" <= "restro"."song_supports"."amount_minor"),
	CONSTRAINT "song_supports_withdrawn_after_supported" CHECK ("restro"."song_supports"."withdrawn_at" is null or "restro"."song_supports"."withdrawn_at" >= "restro"."song_supports"."supported_at"),
	CONSTRAINT "song_supports_source" CHECK ("restro"."song_supports"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "song_supports_actor" CHECK ("restro"."song_supports"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "song_supports_job_id" CHECK ("restro"."song_supports"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
CREATE TABLE "restro"."songs" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_kind" text NOT NULL,
	"provider_ref" text NOT NULL,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"album_title" text,
	"duration_ms" integer,
	"artwork_url" text,
	"preview_url" text,
	"isrc" text,
	"explicit" boolean,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refreshed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "songs_provider_ref_unique" UNIQUE("provider_kind","provider_ref"),
	CONSTRAINT "songs_id_format" CHECK ("restro"."songs"."id" ~ '^sg_[0-9A-Za-z]+$'),
	CONSTRAINT "songs_provider_kind" CHECK ("restro"."songs"."provider_kind" ~ '^[a-z][a-z0-9-]{0,31}$'),
	CONSTRAINT "songs_provider_ref" CHECK ("restro"."songs"."provider_ref" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$'),
	CONSTRAINT "songs_title" CHECK (length(btrim("restro"."songs"."title")) between 1 and 300),
	CONSTRAINT "songs_artist" CHECK (length(btrim("restro"."songs"."artist")) between 1 and 300),
	CONSTRAINT "songs_album_title" CHECK ("restro"."songs"."album_title" is null or length(btrim("restro"."songs"."album_title")) between 1 and 300),
	CONSTRAINT "songs_duration_ms" CHECK ("restro"."songs"."duration_ms" is null or "restro"."songs"."duration_ms" between 1 and 86400000),
	CONSTRAINT "songs_urls" CHECK (("restro"."songs"."artwork_url" is null or "restro"."songs"."artwork_url" ~ '^https://[^[:space:]]{3,2000}$') and ("restro"."songs"."preview_url" is null or "restro"."songs"."preview_url" ~ '^https://[^[:space:]]{3,2000}$')),
	CONSTRAINT "songs_isrc" CHECK ("restro"."songs"."isrc" is null or "restro"."songs"."isrc" ~ '^[A-Z]{2}[0-9A-Z]{3}[0-9]{7}$'),
	CONSTRAINT "songs_source" CHECK ("restro"."songs"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "songs_actor" CHECK ("restro"."songs"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "songs_job_id" CHECK ("restro"."songs"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
--> statement-breakpoint
ALTER TABLE "restro"."log_entries" DROP CONSTRAINT "log_entries_ids";--> statement-breakpoint
ALTER TABLE "restro"."payments" DROP CONSTRAINT "payments_kind";--> statement-breakpoint
ALTER TABLE "restro"."payments" DROP CONSTRAINT "payments_table_or_reservation";--> statement-breakpoint
ALTER TABLE "restro"."log_entries" ADD COLUMN "song_request_id" text;--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD COLUMN "song_request_id" text;--> statement-breakpoint
ALTER TABLE "restro"."song_awaiting" ADD CONSTRAINT "song_awaiting_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_awaiting" ADD CONSTRAINT "song_awaiting_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_awaiting" ADD CONSTRAINT "song_awaiting_request_fk" FOREIGN KEY ("tenant_id","song_request_id") REFERENCES "restro"."song_requests"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_cooldowns" ADD CONSTRAINT "song_cooldowns_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_cooldowns" ADD CONSTRAINT "song_cooldowns_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_cooldowns" ADD CONSTRAINT "song_cooldowns_song_fk" FOREIGN KEY ("song_id") REFERENCES "restro"."songs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_cooldowns" ADD CONSTRAINT "song_cooldowns_request_fk" FOREIGN KEY ("tenant_id","last_request_id") REFERENCES "restro"."song_requests"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_nights" ADD CONSTRAINT "song_nights_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_nights" ADD CONSTRAINT "song_nights_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_prices" ADD CONSTRAINT "song_prices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_prices" ADD CONSTRAINT "song_prices_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_requests" ADD CONSTRAINT "song_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_requests" ADD CONSTRAINT "song_requests_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_requests" ADD CONSTRAINT "song_requests_song_fk" FOREIGN KEY ("song_id") REFERENCES "restro"."songs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_requests" ADD CONSTRAINT "song_requests_price_fk" FOREIGN KEY ("tenant_id","price_id") REFERENCES "restro"."song_prices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_settings" ADD CONSTRAINT "song_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_settings" ADD CONSTRAINT "song_settings_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_request_fk" FOREIGN KEY ("tenant_id","song_request_id") REFERENCES "restro"."song_requests"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_payment_fk" FOREIGN KEY ("tenant_id","payment_id") REFERENCES "restro"."payments"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "song_awaiting_open_idx" ON "restro"."song_awaiting" USING btree ("venue_id","service_date") WHERE "restro"."song_awaiting"."left_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "song_prices_current_unique" ON "restro"."song_prices" USING btree ("tenant_id","venue_id") WHERE "restro"."song_prices"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "song_prices_venue_started_idx" ON "restro"."song_prices" USING btree ("venue_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "song_requests_live_song_unique" ON "restro"."song_requests" USING btree ("tenant_id","venue_id","service_date","song_id") WHERE "restro"."song_requests"."song_id" is not null and "restro"."song_requests"."settled_at" is null;--> statement-breakpoint
CREATE INDEX "song_requests_night_idx" ON "restro"."song_requests" USING btree ("venue_id","service_date","asked_at");--> statement-breakpoint
CREATE INDEX "song_requests_session_idx" ON "restro"."song_requests" USING btree ("tenant_id","guest_session_hash","asked_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "song_requests_release_by_idx" ON "restro"."song_requests" USING btree ("release_by") WHERE "restro"."song_requests"."release_by" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "song_supports_payment_unique" ON "restro"."song_supports" USING btree ("tenant_id","payment_id") WHERE "restro"."song_supports"."payment_id" is not null;--> statement-breakpoint
CREATE INDEX "song_supports_session_idx" ON "restro"."song_supports" USING btree ("tenant_id","guest_session_hash","supported_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "songs_refreshed_at_idx" ON "restro"."songs" USING btree ("refreshed_at");--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_song_request_fk" FOREIGN KEY ("tenant_id","song_request_id") REFERENCES "restro"."song_requests"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "log_entries_song_request_id_idx" ON "restro"."log_entries" USING btree ("song_request_id","seq") WHERE "restro"."log_entries"."song_request_id" is not null;--> statement-breakpoint
CREATE INDEX "payments_song_request_id_idx" ON "restro"."payments" USING btree ("song_request_id") WHERE "restro"."payments"."song_request_id" is not null;--> statement-breakpoint
ALTER TABLE "restro"."log_entries" ADD CONSTRAINT "log_entries_ids" CHECK (("restro"."log_entries"."sent_order_id" is null or "restro"."log_entries"."sent_order_id" ~ '^so_[0-9A-Za-z]+$') and ("restro"."log_entries"."payment_id" is null or "restro"."log_entries"."payment_id" ~ '^py_[0-9A-Za-z]+$') and ("restro"."log_entries"."table_id" is null or "restro"."log_entries"."table_id" ~ '^tb_[0-9A-Za-z]+$') and ("restro"."log_entries"."sitting_id" is null or "restro"."log_entries"."sitting_id" ~ '^st_[0-9A-Za-z]+$') and ("restro"."log_entries"."reservation_id" is null or "restro"."log_entries"."reservation_id" ~ '^rv_[0-9A-Za-z]+$') and ("restro"."log_entries"."guest_id" is null or "restro"."log_entries"."guest_id" ~ '^gu_[0-9A-Za-z]+$') and ("restro"."log_entries"."song_request_id" is null or "restro"."log_entries"."song_request_id" ~ '^sq_[0-9A-Za-z]+$'));--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_song_request_id_format" CHECK ("restro"."payments"."song_request_id" is null or "restro"."payments"."song_request_id" ~ '^sq_[0-9A-Za-z]+$');--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_kind" CHECK ("restro"."payments"."kind" in ('on_bill', 'pay_first', 'prepayment', 'song_request'));--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_table_or_reservation" CHECK (case when "restro"."payments"."kind" = 'prepayment' then "restro"."payments"."reservation_id" is not null and "restro"."payments"."song_request_id" is null and "restro"."payments"."table_id" is null and "restro"."payments"."sitting_id" is null when "restro"."payments"."kind" = 'song_request' then "restro"."payments"."song_request_id" is not null and "restro"."payments"."reservation_id" is null and "restro"."payments"."table_id" is null and "restro"."payments"."sitting_id" is null else "restro"."payments"."reservation_id" is null and "restro"."payments"."song_request_id" is null and "restro"."payments"."table_id" is not null and "restro"."payments"."sitting_id" is not null end);
--> statement-breakpoint
-- Row-level security (ticket #521; see src/table-access.ts): tenant isolation with FORCE on every
-- song-request table, like every other tenant table. The app role holds SELECT, INSERT and UPDATE
-- and never DELETE: a withdrawal, a refusal, the ninety-minute release and the night's sweep are
-- all statuses on the request, and a price is ended rather than removed (D83, CLAUDE.md's
-- never-list), so only the purge role removes a row.
--
-- `restro.songs` is not here and never will be: it holds no tenant's data (D173), so it is declared
-- `system` in src/table-access.ts and has no tenant_id to isolate on, exactly as
-- `restro.provider_notices` is.
SELECT restro.enable_tenant_rls('restro.song_prices');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_settings');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_nights');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_requests');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_supports');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_awaiting');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.song_cooldowns');
