import { getTableColumns } from "drizzle-orm";
import { walletCampaigns, type WalletCampaign } from "@/lib/db/schema";

/**
 * A campaign row carries its artwork as base64 text — megabytes of it. Only building a
 * pass (and the designer) needs that. Everything else reads the campaign through these
 * columns instead: the same row, without the images and the designer's layer document.
 */
const HEAVY = [
  "backgroundPng",
  "stripPng",
  "logoPng",
  "iconPng",
  "artwork2xPng",
  "artwork1xPng",
  "primaryLogoPng",
  "primaryLogo2xPng",
  "primaryLogo1xPng",
  "design",
] as const satisfies readonly (keyof WalletCampaign)[];

export type CampaignWithoutArtwork = Omit<WalletCampaign, (typeof HEAVY)[number]>;

const all = getTableColumns(walletCampaigns);
type Columns = typeof all;

/** Pass to `db.select(...)` in place of selecting the whole campaign row. */
export const campaignWithoutArtwork = Object.fromEntries(
  Object.entries(all).filter(([name]) => !(HEAVY as readonly string[]).includes(name)),
) as Omit<Columns, (typeof HEAVY)[number]>;

export const HEAVY_CAMPAIGN_COLUMNS: readonly string[] = HEAVY;
