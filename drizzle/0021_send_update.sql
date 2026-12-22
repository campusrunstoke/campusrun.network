CREATE TYPE "public"."wallet_update_status" AS ENUM('draft', 'ready', 'sending', 'sent', 'discarded');--> statement-breakpoint
ALTER TYPE "public"."wallet_event_type" ADD VALUE 'update_sent';--> statement-breakpoint
CREATE TABLE "wallet_update_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"update_id" uuid NOT NULL,
	"pass_serial" text NOT NULL,
	"device_library_id" text NOT NULL,
	"apns_status" smallint,
	"apns_reason" text
);
--> statement-breakpoint
CREATE TABLE "wallet_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"status" "wallet_update_status" DEFAULT 'draft' NOT NULL,
	"message" text,
	"link_action" "link_action",
	"link_destination" text,
	"link_previous_destination" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"tested_revision" integer,
	"tested_at" timestamp with time zone,
	"created_by" uuid,
	"sent_at" timestamp with time zone,
	"sent_by" uuid,
	"audience_at_send" integer,
	"devices_targeted" integer,
	"push_ok" integer,
	"push_failed" integer,
	"push_gone" integer
);
--> statement-breakpoint
ALTER TABLE "pass_registrations" ADD COLUMN "push_dead_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "is_test" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "content_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "test_update_id" uuid;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "organization_name" text;--> statement-breakpoint
ALTER TABLE "wallet_update_deliveries" ADD CONSTRAINT "wallet_update_deliveries_update_id_wallet_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."wallet_updates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_updates" ADD CONSTRAINT "wallet_updates_campaign_id_wallet_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."wallet_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_updates" ADD CONSTRAINT "wallet_updates_created_by_admins_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_updates" ADD CONSTRAINT "wallet_updates_sent_by_admins_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_update_deliveries_uq" ON "wallet_update_deliveries" USING btree ("update_id","pass_serial","device_library_id");--> statement-breakpoint
CREATE INDEX "wallet_update_deliveries_pass_idx" ON "wallet_update_deliveries" USING btree ("pass_serial");--> statement-breakpoint
CREATE INDEX "wallet_updates_campaign_created_idx" ON "wallet_updates" USING btree ("campaign_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_updates_one_open_per_campaign_uq" ON "wallet_updates" USING btree ("campaign_id") WHERE "wallet_updates"."status" in ('draft', 'ready', 'sending');--> statement-breakpoint
ALTER TABLE "passes" ADD CONSTRAINT "passes_test_update_id_wallet_updates_id_fk" FOREIGN KEY ("test_update_id") REFERENCES "public"."wallet_updates"("id") ON DELETE set null ON UPDATE no action;