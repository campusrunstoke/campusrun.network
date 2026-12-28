ALTER TYPE "public"."wallet_update_status" ADD VALUE 'standby';--> statement-breakpoint
CREATE TABLE "wallet_update_passes" (
	"update_id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"design" jsonb,
	"fields" jsonb NOT NULL,
	"links" jsonb NOT NULL,
	"background_png" text,
	"strip_png" text,
	"logo_png" text,
	"icon_png" text,
	"base_fingerprint" text
);
--> statement-breakpoint
DROP INDEX "wallet_updates_one_open_per_campaign_uq";--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "update_message" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "update_placement" text;--> statement-breakpoint
ALTER TABLE "wallet_updates" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD CONSTRAINT "wallet_update_passes_update_id_wallet_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."wallet_updates"("id") ON DELETE cascade ON UPDATE no action;