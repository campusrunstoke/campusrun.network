ALTER TABLE "wallet_campaigns" ADD COLUMN "poster_board" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "artwork_2x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "artwork_1x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "primary_logo_png" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "primary_logo_2x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "primary_logo_1x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_campaigns" ADD COLUMN "poster_logo" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "poster_board" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "artwork_2x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "artwork_1x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "primary_logo_png" text;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "primary_logo_2x_png" text;--> statement-breakpoint
ALTER TABLE "wallet_update_passes" ADD COLUMN "primary_logo_1x_png" text;