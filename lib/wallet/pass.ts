import { PKPass, PassType } from "passkit-generator";
import { organizationNameFor, walletConfig, walletConfigured, WalletNotConfiguredError } from "./config";
import { passAssets } from "./assets";
import { siteUrl } from "@/lib/campaigns";
import { SMS_DISCLOSURE } from "@/lib/sms";
import { featuredLinks, FEATURED_ORDER } from "./featured";

// Labels and terms are typed in the designer, and Wallet renders attributedValue as HTML.
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
import type { Pass, WalletCampaign, WalletLink } from "@/lib/db/schema";
import type { LinkAction } from "./types";

/** A campaign link, plus the optional Apple Featured Action overrides. */
export type FeaturedLink = Pick<WalletLink, "action" | "label"> & {
  featuredType?: string | null;
  featuredDirect?: boolean | null;
  destination?: string | null;
};

/** An update's message as it is written onto a pass. */
export type PassUpdateContent = { message: string; placement: "back" | "front" };

/**
 * Wallet shows a lock-screen banner only when a field's value changes AND that field
 * carries a changeMessage. "%@" is replaced by the new value, so the banner reads as
 * exactly the message. Only ever one field per pass carries it — two would mean two banners.
 */
const UPDATE_CHANGE_MESSAGE = "%@";

/**
 * The message that is live on a campaign's passes: the one from the last update that was
 * pushed. Null until an update has been pushed — so until then every pass is built
 * exactly as it was before Send update existed.
 */
export function campaignUpdateContent(
  campaign: Pick<WalletCampaign, "updateMessage" | "updatePlacement">,
): PassUpdateContent | null {
  const message = campaign.updateMessage?.trim();
  if (!message) return null;
  return { message, placement: campaign.updatePlacement === "front" ? "front" : "back" };
}

/** Placement "back": the message as its own row at the top of the back of the pass. */
export function updateBackRow(update: PassUpdateContent | null | undefined) {
  const message = update?.message.trim();
  if (!update || update.placement !== "back" || !message) return null;
  return { key: "update", label: "LATEST", value: message, changeMessage: UPDATE_CHANGE_MESSAGE };
}

/** Placement "front": the message replaces the footer line. Same field key, new value. */
export function footerWithUpdate<T extends { value: string }>(footer: T, update: PassUpdateContent | null | undefined): T {
  const message = update?.message.trim();
  if (!update || update.placement !== "front" || !message) return footer;
  return { ...footer, value: message, changeMessage: UPDATE_CHANGE_MESSAGE };
}

/** The footer line a pass carries when the campaign hasn't set one. */
const DEFAULT_FOOTER = "Tap for the map";

/**
 * The two fields a banner can ride on, as a pass carries them: the "LATEST" row on the
 * back (key `update`, absent until a back-placed message exists) and the footer line
 * (key `where`). `carrier` is the one holding the changeMessage, if either does.
 */
export type BannerState = { carrier: "update" | "where" | null; update: string | null; where: string };

/**
 * What a pass built from this campaign and this update content says in those two fields.
 * Uses the very functions the pass builder uses, so it can't disagree with a real pass.
 * `given` follows buildPass: left out, the campaign's own live message applies.
 */
export function bannerState(
  campaign: Pick<WalletCampaign, "secondaryValue" | "updateMessage" | "updatePlacement">,
  given?: PassUpdateContent | null,
): BannerState {
  const update = given !== undefined ? given : campaignUpdateContent(campaign);
  const row = updateBackRow(update);
  const footer = footerWithUpdate({ value: campaign.secondaryValue || DEFAULT_FOOTER }, update);
  return { carrier: row ? "update" : "changeMessage" in footer ? "where" : null, update: row?.value ?? null, where: footer.value };
}

/**
 * Will a phone holding the `before` pass show a lock-screen banner when it receives the
 * `after` pass? Only if the field carrying the changeMessage now reads differently from
 * what that phone already has — Wallet stays silent when the text is the same.
 */
export function bannerWillShow(before: BannerState, after: BannerState): boolean {
  if (!after.carrier) return false;
  return before[after.carrier] !== after[after.carrier];
}

/**
 * Builds a signed .pkpass buffer for one card's pass. Per-pass values (serial,
 * authenticationToken, webServiceURL) are injected here so a tap and a later
 * redemption resolve back to the same card (§4).
 *
 * This is a placeholder coupon template — real design/art/copy swap in from KC's
 * pass.json + assets without touching the tap→serve→register plumbing around it.
 */
const LINK_LABELS: Record<LinkAction, string> = {
  map: "WHERE TO BUY",
  website: "WEBSITE",
  video: "WATCH",
  shop: "OFFER",
  giveaway: "GIVEAWAY",
};

/**
 * Back-of-pass rows, shared by every style so the poster and its legacy fallback carry
 * identical content. Each link is a pass-through URL on our domain (§4): Wallet renders
 * the anchor as tappable, and we count the click before bouncing to the real destination.
 */
function buildBackFields(
  serial: string,
  base: string,
  terms: string | null,
  links: FeaturedLink[],
  cardId: string,
  linkUrl: (l: FeaturedLink) => string,
  coupon: boolean,
) {
  // Same priority as the front buttons, so the main action is first on the back too.
  const ordered = [...links].sort((a, b) => FEATURED_ORDER.indexOf(a.action) - FEATURED_ORDER.indexOf(b.action));
  const rows = ordered.map((l) => ({
    key: `link-${l.action}`,
    label: LINK_LABELS[l.action],
    value: linkUrl(l),
    attributedValue: `<a href="${linkUrl(l)}">${escapeHtml(l.label || LINK_LABELS[l.action])}</a>`,
  }));
  // Any link that opens a pre-filled text carries the carrier-required SMS disclosure.
  if (links.some((l) => l.destination?.toLowerCase().startsWith("sms:"))) {
    rows.push({ key: "sms", label: "BY TEXT", value: SMS_DISCLOSURE, attributedValue: SMS_DISCLOSURE });
  }
  if (terms) rows.push({ key: "terms", label: "TERMS", value: terms, attributedValue: escapeHtml(terms) });
  // "Bought it? Tell us where" is purchase tracking for coupon campaigns; it's off-topic
  // elsewhere.
  if (coupon) rows.push({
    key: "receipt",
    label: "BOUGHT IT?",
    value: `${base}/receipt/${serial}`,
    attributedValue: `<a href="${base}/receipt/${serial}">Tell us where you bought it</a>`,
  });
  rows.push({ key: "card", label: "CARD", value: cardId, attributedValue: cardId });
  return rows;
}

/**
 * The image files a pass carries, by their name in the bundle.
 *
 * A campaign's own artwork falls back to the Campus Run placeholders, so a campaign with
 * no design set still produces a valid, installable pass.
 *
 * Two poster boards, two file sets:
 *   legacy — exactly the files these passes have always had, in the same order, so a pass
 *            on the legacy board is byte-for-byte what it was.
 *   exact  — the poster at Apple's own size in @1x/@2x/@3x, only when the pass has a
 *            poster layout; the poster's logo (primaryLogo) when it is switched on; and no
 *            background.png, which neither posterGeneric nor the coupon fallback reads.
 * logo.png stays in both: it is what the older-iPhone coupon layout shows.
 */
export function passImages(
  campaign: Pick<
    WalletCampaign,
    | "passStyle" | "posterBoard" | "posterLogo"
    | "logoPng" | "iconPng" | "stripPng" | "backgroundPng"
    | "artwork2xPng" | "artwork1xPng"
    | "primaryLogoPng" | "primaryLogo2xPng" | "primaryLogo1xPng"
  >,
): Record<string, Buffer> {
  const png = (b64: string | null) => (b64 ? Buffer.from(b64, "base64") : null);
  const logo = png(campaign.logoPng);
  const icon = png(campaign.iconPng);
  const strip = png(campaign.stripPng);
  const background = png(campaign.backgroundPng);
  const art: Record<string, Buffer> = { ...passAssets };
  if (icon) { art["icon.png"] = icon; art["icon@2x.png"] = icon; }
  if (logo) { art["logo.png"] = logo; art["logo@2x.png"] = logo; }
  if (strip) { art["strip.png"] = strip; art["strip@2x.png"] = strip; }

  if (campaign.posterBoard !== "exact") {
    if (background) {
      // Poster event tickets read artwork.png and render it crisp and full-bleed.
      // background.png is the legacy eventTicket asset, which iOS blurs and darkens —
      // supplying both means the poster style looks right and older layouts still work.
      art["background.png"] = background;
      art["background@2x.png"] = background;
      art["artwork.png"] = background;
      art["artwork@2x.png"] = background;
    }
    return art;
  }

  if (campaign.passStyle !== "poster") return art;
  if (background) {
    const x2 = png(campaign.artwork2xPng), x1 = png(campaign.artwork1xPng);
    if (x1) art["artwork.png"] = x1;
    if (x2) art["artwork@2x.png"] = x2;
    art["artwork@3x.png"] = background;
  }
  if (campaign.posterLogo) {
    const x3 = png(campaign.primaryLogoPng), x2 = png(campaign.primaryLogo2xPng), x1 = png(campaign.primaryLogo1xPng);
    if (x1) art["primaryLogo.png"] = x1;
    if (x2) art["primaryLogo@2x.png"] = x2;
    if (x3) art["primaryLogo@3x.png"] = x3;
  }
  return art;
}

/**
 * `update` is a Send update's message for this pass. Left out, the pass carries the
 * campaign's live message (the last update that was pushed), and when there has never
 * been one it is built exactly as it always was — the same fields, in the same order.
 * A test pass passes its own unsent update here instead.
 */
export async function buildPass(
  pass: Pick<Pass, "serial" | "cardId">,
  campaign: WalletCampaign,
  authToken: string | null,
  links: FeaturedLink[] = [],
  { update: given }: { update?: PassUpdateContent | null } = {},
): Promise<Buffer> {
  if (!walletConfigured) throw new WalletNotConfiguredError();
  const update = given !== undefined ? given : campaignUpdateContent(campaign);

  const passTypeIdentifier = campaign.passTypeIdentifier || walletConfig.passTypeIdentifier!;
  const base = siteUrl();
  // "{pass}" in a destination is this pass's serial (our own pages, e.g. /offer/{pass}).
  const linkUrl = (l: FeaturedLink) =>
    l.featuredDirect && l.destination
      ? l.destination.replaceAll("{pass}", pass.serial)
      : `${base}/r/${pass.serial}/${l.action}`;

  const art = passImages(campaign);

  // Decide style before constructing: `semantics` is a constructor prop (pk.props is a
  // read-only getter), and Apple requires the full set or the poster layout falls back.
  const isPoster = campaign.passStyle === "poster";
  const pk = new PKPass(
    art,
    {
      wwdr: walletConfig.wwdr!,
      signerCert: walletConfig.signerCert!,
      signerKey: walletConfig.signerKey!,
      signerKeyPassphrase: walletConfig.signerKeyPassphrase,
    },
    {
      passTypeIdentifier,
      teamIdentifier: walletConfig.teamIdentifier!,
      organizationName: organizationNameFor(campaign.organizationName),
      description: `${campaign.brand} — ${campaign.name}`,
      serialNumber: pass.serial,
      // Per-pass secret Apple echoes back on every web-service call (register/get/unregister),
      // and the base for that web service (Apple appends /v1/…).
      ...(authToken ? { authenticationToken: authToken, webServiceURL: `${base}/api/wallet` } : {}),
      foregroundColor: campaign.fgColor || "rgb(0, 59, 92)",
      backgroundColor: campaign.bgColor || "rgb(255, 255, 255)",
      labelColor: campaign.labelColor || "rgb(110, 110, 115)",
      ...(campaign.suppressHeaderDarkening ? { suppressHeaderDarkening: true } : {}),
    },
  );

  const ALIGN = {
    left: "PKTextAlignmentLeft",
    center: "PKTextAlignmentCenter",
    right: "PKTextAlignmentRight",
  } as const;
  const textAlignment = ALIGN[campaign.textAlign as keyof typeof ALIGN] ?? ALIGN.left;

  const header = { key: "brand", label: "", value: campaign.headerText || campaign.brand };
  const offer = {
    key: "offer",
    label: campaign.offerLabel || "COUPON",
    value: campaign.offerValue || "Your reward",
    textAlignment,
  };
  const where = footerWithUpdate(
    {
      key: "where",
      label: campaign.secondaryLabel || "WHERE TO BUY",
      value: campaign.secondaryValue || DEFAULT_FOOTER,
      textAlignment,
    },
    update,
  );
  const updateRow = updateBackRow(update);
  const backFields = [
    ...(updateRow ? [updateRow] : []),
    ...buildBackFields(pass.serial, base, campaign.terms, links, pass.cardId, linkUrl, campaign.showBarcode),
  ];

  if (isPoster) {
    // posterGeneric (iOS 27) is the full-bleed poster layout built for coupons and
    // memberships: crisp artwork, no event semantics to satisfy, it still allows a
    // barcode, and — the part that matters here — it supports Featured Actions, the
    // only way Apple gives us tappable buttons on the FRONT of a pass.
    const poster = new PassType("posterGeneric");
    if (!campaign.hideHeaderText) poster.headerFields.push(header);
    // One field per row. Two side by side in primaryFields is what crammed the offer
    // against the second line; the poster layout has a footer slot built for it.
    poster.primaryFields.push(offer);
    poster.footerFields.push(where);
    poster.backFields.push(...backFields);

    // Shipping a legacy style alongside it means pre-iOS-27 devices still get a usable
    // pass instead of nothing. Wallet prefers posterGeneric wherever it's supported.
    const legacy = new PassType("coupon");
    if (!campaign.hideHeaderText) legacy.headerFields.push(header);
    legacy.primaryFields.push(offer);
    legacy.secondaryFields.push(where);
    legacy.backFields.push(...backFields);

    pk.types.push(poster, legacy);

    // Up to two Featured Actions, rendered as cards under the pass. These are our
    // tracked pass-through URLs, so a front-of-pass tap is counted like any other click.
    // Which links qualify, and their Apple type, comes from lib/wallet/featured — the
    // same rule the designer previews. We choose the type; Apple writes the words.
    pk.featuredActions = featuredLinks(links).map(({ link, type }) => ({
      identifier: link.action,
      type: type as never,
      // Everything goes through our tracker so the tap is counted. Only a link
      // explicitly marked direct bypasses it, for action types that won't render
      // otherwise — that trade is opt-in, never the default.
      url: linkUrl(link),
    }));
  } else {
    pk.type = "coupon";
    if (!campaign.hideHeaderText) pk.headerFields.push(header);
    pk.primaryFields.push(offer);
    pk.secondaryFields.push(where);
    pk.backFields.push(...backFields);
  }
  // Store coordinates drive Apple's "place" Featured Action and the lock-screen
  // suggestion when someone is near the store. A map URL alone isn't enough — Wallet
  // silently drops a "place" button on a pass that has no location.
  if (campaign.placeLat && campaign.placeLon) {
    pk.setLocations({
      latitude: Number(campaign.placeLat),
      longitude: Number(campaign.placeLon),
      relevantText: campaign.placeLabel || campaign.secondaryValue || campaign.brand,
    });
  }

  // The barcode is the redeem URL for this exact pass: a cashier scans it with any phone
  // camera and lands on /redeem/{serial} (§5 option A). Giveaway campaigns switch it off
  // — flipping showBarcode back on restores the scan-to-redeem flow with no code change.
  if (campaign.showBarcode) {
    pk.setBarcodes({
      message: `${base}/redeem/${pass.serial}`,
      format: "PKBarcodeFormatQR",
      messageEncoding: "iso-8859-1",
      altText: pass.cardId,
    });
  }

  return pk.getAsBuffer();
}
