import { createHash } from "node:crypto";
import type { WalletCampaign, WalletLink, WalletUpdatePass } from "@/lib/db/schema";
import { designSaveSchema, type DesignSave } from "@/lib/validation";

/**
 * A staged pass is a full copy of everything the pass designer controls, held on an
 * update instead of on the campaign. These helpers move between the two shapes; none of
 * them reads or writes the database.
 */

export type StagedFields = DesignSave["fields"];
export type StagedLinks = DesignSave["links"];

/** The designer's wording/colour fields as the live campaign has them now. */
export function campaignDesignFields(campaign: WalletCampaign): StagedFields {
  return {
    passStyle: campaign.passStyle === "poster" ? "poster" : "coupon",
    headerText: campaign.headerText,
    organizationName: campaign.organizationName,
    hideHeaderText: campaign.hideHeaderText,
    offerLabel: campaign.offerLabel,
    offerValue: campaign.offerValue,
    secondaryLabel: campaign.secondaryLabel,
    secondaryValue: campaign.secondaryValue,
    terms: campaign.terms,
    textAlign: (["left", "center", "right"].includes(campaign.textAlign) ? campaign.textAlign : "left") as StagedFields["textAlign"],
    fgColor: campaign.fgColor || "rgb(255, 255, 255)",
    bgColor: campaign.bgColor || "rgb(0, 59, 92)",
    labelColor: campaign.labelColor || "rgb(200, 220, 235)",
    suppressHeaderDarkening: campaign.suppressHeaderDarkening,
    showBarcode: campaign.showBarcode,
    posterLogo: campaign.posterLogo,
  };
}

/**
 * A campaign whose live poster is on the legacy board stays there: the designer's own
 * save may not move it to the iOS 27 board. That move is made inside an update, where it
 * can be tested on a phone first and reaches the live pass only when the update is pushed.
 * A campaign with no poster yet, or already on the exact board, isn't held back.
 */
export function posterBoardLocked(campaign: Pick<WalletCampaign, "posterBoard" | "backgroundPng">): boolean {
  return Boolean(campaign.backgroundPng) && campaign.posterBoard !== "exact";
}
export const POSTER_BOARD_LOCKED_MESSAGE =
  "This pass is on the older poster size. Move it to the iOS 27 size inside an update — the live pass isn't changed from here.";

/** The campaign's live links in the designer's shape. */
export function campaignDesignLinks(links: Pick<WalletLink, "action" | "label" | "destination" | "featuredType">[]): StagedLinks {
  return links.map((l) => ({
    action: l.action,
    label: l.label,
    destination: l.destination,
    featuredType: (l.featuredType ?? "auto") as StagedLinks[number]["featuredType"],
  }));
}

const fieldsSchema = designSaveSchema.shape.fields;
const linksSchema = designSaveSchema.shape.links;

/** A staged pass's fields, or null if what's stored can't be read (then it's ignored). */
export function stagedFields(staged: Pick<WalletUpdatePass, "fields">): StagedFields | null {
  const parsed = fieldsSchema.safeParse(staged.fields);
  return parsed.success ? parsed.data : null;
}

/** A staged pass's links, in the shape the pass builder and the redirect use. */
export function stagedLinkRows(staged: Pick<WalletUpdatePass, "links">) {
  const parsed = linksSchema.safeParse(staged.links);
  if (!parsed.success) return null;
  return parsed.data.map((l) => ({
    action: l.action,
    label: l.label,
    destination: l.destination,
    featuredType: l.featuredType === "auto" ? null : l.featuredType,
    featuredDirect: false,
  }));
}

/** The campaign columns a staged pass sets — the same ones the designer's own save sets. */
export function stagedCampaignColumns(staged: WalletUpdatePass) {
  const fields = stagedFields(staged);
  if (!fields) return null;
  return {
    ...fields,
    design: staged.design,
    backgroundPng: staged.backgroundPng,
    stripPng: staged.stripPng,
    logoPng: staged.logoPng,
    iconPng: staged.iconPng,
    posterBoard: staged.posterBoard,
    artwork2xPng: staged.artwork2xPng,
    artwork1xPng: staged.artwork1xPng,
    primaryLogoPng: staged.primaryLogoPng,
    primaryLogo2xPng: staged.primaryLogo2xPng,
    primaryLogo1xPng: staged.primaryLogo1xPng,
  };
}

/**
 * The campaign as it would be with a staged pass applied — for building a test pass.
 * Returns a new object; the campaign passed in (and the database) are not changed.
 */
export function applyStagedPass(campaign: WalletCampaign, staged: WalletUpdatePass | null): WalletCampaign {
  const columns = staged ? stagedCampaignColumns(staged) : null;
  return columns ? { ...campaign, ...columns } : campaign;
}

/** JSON with object keys in a fixed order, so equal content always hashes the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha = (s: string | null | undefined) => (s ? createHash("sha256").update(s).digest("hex") : "");

/**
 * A short fingerprint of a pass design (wording, colours, links, layers, artwork). Two
 * designs with the same fingerprint build the same pass. Used to notice that the live
 * pass has changed since an update's copy of it was taken.
 */
export function designFingerprint(d: {
  fields: StagedFields;
  links: StagedLinks;
  design: unknown;
  backgroundPng: string | null;
  stripPng: string | null;
  logoPng: string | null;
}): string {
  const links = [...d.links].sort((a, b) => a.action.localeCompare(b.action));
  // posterLogo arrived after fingerprints were already stored on updates. Left at its
  // default (on) it is kept out of the hash, so those stored fingerprints still match a
  // pass that hasn't changed. The extra poster renditions are made from the images below.
  const { posterLogo, ...rest } = d.fields;
  const fields = posterLogo === false ? d.fields : rest;
  return createHash("sha256")
    .update(stable([fields, links, d.design ?? null, sha(d.backgroundPng), sha(d.stripPng), sha(d.logoPng)]))
    .digest("hex")
    .slice(0, 32);
}

/** The live campaign's fingerprint right now. */
export function liveFingerprint(
  campaign: WalletCampaign,
  links: Pick<WalletLink, "action" | "label" | "destination" | "featuredType">[],
): string {
  return designFingerprint({
    fields: campaignDesignFields(campaign),
    links: campaignDesignLinks(links),
    design: campaign.design,
    backgroundPng: campaign.backgroundPng,
    stripPng: campaign.stripPng,
    logoPng: campaign.logoPng,
  });
}
