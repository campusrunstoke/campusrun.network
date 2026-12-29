import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type { WalletCampaign } from "@/lib/db/schema";
import { designSaveSchema, designSchema } from "@/lib/validation";
import { missingPrimaryLogo, normalizeArtwork } from "@/lib/wallet/artwork";
import {
  POSTER_BOARDS,
  boardSize,
  convertPosterToExact,
  designBoard,
  emptyDesign,
  type Design,
  type ImageLayer,
  type TextLayer,
  type GlowLayer,
} from "@/lib/wallet/design";
import { passImages } from "@/lib/wallet/pass";
import { campaignDesignFields, designFingerprint, posterBoardLocked, stagedCampaignColumns } from "@/lib/wallet/staged";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/** A campaign as it is today: poster layout, artwork on the legacy board. */
const legacy = {
  passStyle: "poster",
  posterBoard: "legacy",
  posterLogo: true,
  logoPng: b64("LOGO"),
  iconPng: b64("ICON"),
  stripPng: b64("STRIP"),
  backgroundPng: b64("POSTER"),
  artwork2xPng: null,
  artwork1xPng: null,
  primaryLogoPng: null,
  primaryLogo2xPng: null,
  primaryLogo1xPng: null,
} as unknown as WalletCampaign;

/** The same campaign after its poster was moved to the exact board. */
const exact = {
  ...legacy,
  posterBoard: "exact",
  backgroundPng: b64("POSTER@3x"),
  artwork2xPng: b64("POSTER@2x"),
  artwork1xPng: b64("POSTER@1x"),
  primaryLogoPng: b64("PLOGO@3x"),
  primaryLogo2xPng: b64("PLOGO@2x"),
  primaryLogo1xPng: b64("PLOGO@1x"),
} as unknown as WalletCampaign;

const names = (c: WalletCampaign) => Object.keys(passImages(c));
const text = (c: WalletCampaign, file: string) => passImages(c)[file]?.toString();

describe("the image files in a pass", () => {
  it("a legacy-board pass carries exactly the files it always has, in the same order", () => {
    expect(names(legacy)).toEqual([
      "icon.png", "icon@2x.png", "logo.png", "logo@2x.png", "strip.png", "strip@2x.png",
      "background.png", "background@2x.png", "artwork.png", "artwork@2x.png",
    ]);
    for (const f of ["background.png", "background@2x.png", "artwork.png", "artwork@2x.png"]) expect(text(legacy, f)).toBe("POSTER");
  });

  it("nothing new reaches a legacy-board pass, whatever else is stored on the campaign", () => {
    // Poster-logo images are derived on every logo upload, and the switch can be off —
    // neither may change a pass that is still on the legacy board.
    const withExtras = { ...legacy, posterLogo: false, primaryLogoPng: b64("X"), primaryLogo2xPng: b64("X"), primaryLogo1xPng: b64("X"), artwork2xPng: b64("X"), artwork1xPng: b64("X") } as WalletCampaign;
    expect(names(withExtras)).toEqual(names(legacy));
    expect(names({ ...withExtras, passStyle: "coupon" } as WalletCampaign)).toEqual(names(legacy));
    const a = passImages(withExtras), b = passImages(legacy);
    for (const f of Object.keys(b)) expect(a[f].equals(b[f])).toBe(true);
  });

  it("an exact-board poster pass carries the poster once per scale, the poster's logo, and no background", () => {
    expect(names(exact)).toEqual([
      "icon.png", "icon@2x.png", "logo.png", "logo@2x.png", "strip.png", "strip@2x.png",
      "artwork.png", "artwork@2x.png", "artwork@3x.png",
      "primaryLogo.png", "primaryLogo@2x.png", "primaryLogo@3x.png",
    ]);
    expect(text(exact, "artwork.png")).toBe("POSTER@1x");
    expect(text(exact, "artwork@2x.png")).toBe("POSTER@2x");
    expect(text(exact, "artwork@3x.png")).toBe("POSTER@3x");
    expect(text(exact, "primaryLogo@3x.png")).toBe("PLOGO@3x");
    // The older-iPhone coupon layout still gets the logo it always had.
    expect(text(exact, "logo.png")).toBe("LOGO");
  });

  it("switching the logo off the poster removes only the poster's logo", () => {
    const off = names({ ...exact, posterLogo: false } as WalletCampaign);
    expect(off.filter((n) => n.startsWith("primaryLogo"))).toEqual([]);
    expect(off).toContain("logo.png");
    expect(off).toContain("artwork@3x.png");
  });

  it("an exact-board pass with the classic layout carries no poster files at all", () => {
    expect(names({ ...exact, passStyle: "coupon" } as WalletCampaign)).toEqual([
      "icon.png", "icon@2x.png", "logo.png", "logo@2x.png", "strip.png", "strip@2x.png",
    ]);
  });

  it("the pass builder never sets logoText and always uses the barcodes array", () => {
    const src = read("lib/wallet/pass.ts");
    expect(src).not.toContain("logoText");
    expect(src).toContain("pk.setBarcodes(");
    expect(src).toContain('new PassType("posterGeneric")');
    expect(src).toContain('new PassType("coupon")');
  });
});

describe("stored artwork", () => {
  const art = () =>
    sharp({ create: { width: 1074, height: 1344, channels: 3, background: "#0054ac" } })
      .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><text x="10" y="150" font-size="140" fill="#fff">POCARI</text></svg>`), left: 100, top: 500 }])
      .png()
      .toBuffer();
  const size = async (b: string | null | undefined) => {
    const m = await sharp(Buffer.from(b ?? "", "base64")).metadata();
    return [m.width, m.height, m.format];
  };

  it("an exact-board poster is stored at Apple's size in all three scales, as PNG", async () => {
    const c = await normalizeArtwork("poster", await art(), null, "exact");
    expect(c.posterBoard).toBe("exact");
    expect(await size(c.backgroundPng)).toEqual([1074, 1344, "png"]);
    expect(await size(c.artwork2xPng)).toEqual([716, 896, "png"]);
    expect(await size(c.artwork1xPng)).toEqual([358, 448, "png"]);
  });

  it("the stored @3x poster is pixel-for-pixel what the designer drew (no lossy step)", async () => {
    const drawn = await art();
    const c = await normalizeArtwork("poster", drawn, null, "exact");
    const a = await sharp(drawn).raw().toBuffer();
    const b = await sharp(Buffer.from(c.backgroundPng!, "base64")).raw().toBuffer();
    expect(b.equals(a)).toBe(true);
  });

  it("a legacy-board poster is stored exactly as before, and clears the exact renditions", async () => {
    const body = await sharp({ create: { width: 1125, height: 1755, channels: 3, background: "#123456" } }).png().toBuffer();
    const c = await normalizeArtwork("poster", body, null);
    const before = (await sharp(body).resize(1125, 1755, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer()).toString("base64");
    expect(c).toEqual({ backgroundPng: before, posterBoard: "legacy", artwork2xPng: null, artwork1xPng: null });
  });

  it("the banner is untouched by the board", async () => {
    const body = await sharp({ create: { width: 1125, height: 432, channels: 3, background: "#123456" } }).png().toBuffer();
    const before = (await sharp(body).resize(1125, 432, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer()).toString("base64");
    expect(await normalizeArtwork("banner", body, null, "exact")).toEqual({ stripPng: before });
  });

  it("a logo upload also makes the poster's logo, inside 126×30pt at each scale and never stretched", async () => {
    // A 4:1 wordmark on a transparent canvas with empty margins around it.
    const logo = await sharp({ create: { width: 1000, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await sharp({ create: { width: 800, height: 200, channels: 4, background: "#ffffff" } }).png().toBuffer(), left: 100, top: 200 }])
      .png()
      .toBuffer();
    const c = await normalizeArtwork("logo", logo, "rgb(0, 84, 172)");
    expect(await size(c.logoPng)).toEqual([480, 120, "png"]); // unchanged behaviour
    expect(await size(c.primaryLogoPng)).toEqual([360, 90, "png"]);
    expect(await size(c.primaryLogo2xPng)).toEqual([240, 60, "png"]);
    expect(await size(c.primaryLogo1xPng)).toEqual([120, 30, "png"]);
    expect(c.iconPng).toBeTruthy();
  });

  it("a very wide logo is limited by width instead", async () => {
    const wide = await sharp({ create: { width: 1200, height: 100, channels: 4, background: "#ffffff" } }).png().toBuffer();
    const c = await normalizeArtwork("logo", wide, null);
    const [w, h] = await size(c.primaryLogoPng);
    expect(w).toBe(378);
    expect(h).toBeLessThanOrEqual(90);
  });

  it("a logo stored before posters had their own gets one when the pass moves to the exact board", async () => {
    const stored = (await sharp({ create: { width: 480, height: 120, channels: 4, background: "#ffffff" } }).png().toBuffer()).toString("base64");
    const made = await missingPrimaryLogo({ logoPng: stored, primaryLogoPng: null });
    expect(await size(made?.primaryLogoPng)).toEqual([360, 90, "png"]);
    expect(await missingPrimaryLogo({ logoPng: stored, primaryLogoPng: "already" })).toBeNull();
    expect(await missingPrimaryLogo({ logoPng: null, primaryLogoPng: null })).toBeNull();
  });
});

describe("moving a design to the exact board", () => {
  const image: ImageLayer = { id: "a", type: "image", assetId: "x", x: 0, y: 0, w: 1125, h: 1755, opacity: 1 };
  const photo: ImageLayer = { id: "b", type: "image", assetId: "y", x: 200, y: 900, w: 600, h: 400, opacity: 0.9, hidden: true, name: "Bottle" };
  const headline: TextLayer = {
    id: "c", type: "text", text: "Hydrate.\nStay cool.", font: "Helvetica Neue", size: 120, weight: 700, color: "#ffffff",
    align: "center", x: 562, y: 300, lineHeight: 1.05, letterSpacing: 4, glow: { color: "#73E8FF", blur: 30 }, opacity: 1,
  };
  const spark: GlowLayer = { id: "d", type: "glow", x: 900, y: 351, r: 500, inner: "#ffffff", mid: "#73E8FF", opacity: 1 };
  const design: Design = {
    version: 1,
    poster: { background: { type: "linear", from: "#0057B8", to: "#001142", angle: 180 }, layers: [image, photo, headline, spark] },
    banner: { background: { type: "solid", color: "#0057B8" }, layers: [{ ...image, id: "e", w: 1125, h: 432 }] },
    logoAssetId: "logo-asset",
    fonts: [{ assetId: "f", name: "Brand" }],
  };
  const s = 1344 / 1755; // the one factor everything is scaled by
  const ox = (1074 - 1125 * s) / 2;
  const moved = convertPosterToExact(design);
  const [mImage, mPhoto, mText, mGlow] = moved.poster.layers as [ImageLayer, ImageLayer, TextLayer, GlowLayer];

  it("a design with no board named is on the legacy board; converting names the exact one", () => {
    expect(designBoard(design)).toBe("legacy");
    expect(designBoard(null)).toBe("legacy");
    expect(designBoard(moved)).toBe("exact");
    expect(boardSize("poster", "legacy")).toEqual({ w: 1125, h: 1755 });
    expect(boardSize("poster", "exact")).toEqual({ w: 1074, h: 1344 });
    expect(boardSize("banner", "exact")).toEqual(boardSize("banner", "legacy"));
  });

  it("the old full-bleed canvas ends up whole, centred, and full height on the new one", () => {
    expect(mImage.h).toBe(1344);
    expect(mImage.y).toBe(0);
    expect(mImage.w).toBe(Math.round(1125 * s));
    // Centred: the same gap left and right (to the pixel).
    expect(Math.abs(mImage.x - (1074 - mImage.x - mImage.w))).toBeLessThanOrEqual(1);
    expect(mImage.x).toBeGreaterThan(0);
    expect(mImage.x + mImage.w).toBeLessThanOrEqual(POSTER_BOARDS.exact.w);
  });

  it("never stretches: every image keeps its proportions", () => {
    for (const [before, after] of [[image, mImage], [photo, mPhoto]] as const) {
      expect(Math.abs(after.w / after.h - before.w / before.h)).toBeLessThan(0.005);
      expect(after.w / before.w).toBeCloseTo(s, 2);
    }
  });

  it("every layer keeps its place relative to the others", () => {
    expect(mPhoto.x).toBe(Math.round(200 * s + ox));
    expect(mPhoto.y).toBe(Math.round(900 * s));
    expect(mText.x).toBe(Math.round(562 * s + ox));
    expect(mGlow.x).toBe(Math.round(900 * s + ox));
    expect(mGlow.r).toBe(Math.round(500 * s));
  });

  it("text is scaled as a whole: size, spacing and glow, with wording and line height kept", () => {
    expect(mText.size).toBe(Math.round(120 * s));
    expect(mText.letterSpacing).toBeCloseTo(4 * s, 2);
    expect(mText.glow).toEqual({ color: "#73E8FF", blur: Math.round(30 * s) });
    expect(mText.text).toBe(headline.text);
    expect(mText.lineHeight).toBe(headline.lineHeight);
    expect(mText.align).toBe("center");
  });

  it("changes nothing but the poster layers' geometry", () => {
    expect(moved.banner).toEqual(design.banner);
    expect(moved.poster.background).toEqual(design.poster.background);
    expect(moved.logoAssetId).toBe("logo-asset");
    expect(moved.fonts).toEqual(design.fonts);
    expect(mPhoto).toMatchObject({ id: "b", assetId: "y", opacity: 0.9, hidden: true, name: "Bottle" });
    // The original is not modified, and a second conversion is a no-op.
    expect(design.poster.layers[0]).toEqual(image);
    expect(design.posterBoard).toBeUndefined();
    expect(convertPosterToExact(moved)).toBe(moved);
  });

  it("the converted design is one the server accepts", () => {
    expect(designSchema.safeParse(moved).success).toBe(true);
    expect(designSchema.safeParse(emptyDesign("#003B5C", "exact")).success).toBe(true);
    expect(emptyDesign()).not.toHaveProperty("posterBoard");
  });
});

describe("what was saved before this existed still works", () => {
  const fields = campaignDesignFields({
    ...legacy,
    headerText: null, organizationName: null, hideHeaderText: true,
    offerLabel: "POCARI SWEAT", offerValue: "Hydrate. Stay cool.", secondaryLabel: "ON CAMPUS", secondaryValue: "Tap below", terms: null,
    textAlign: "left", fgColor: null, bgColor: null, labelColor: null,
    suppressHeaderDarkening: false, showBarcode: false,
  } as unknown as WalletCampaign);

  it("the fixture is a pass the designer could have saved", () => {
    expect(designSaveSchema.shape.fields.safeParse(fields).success).toBe(true);
    expect(fields.posterLogo).toBe(true);
  });

  it("a staged pass saved without the logo switch reads as switched on", () => {
    const { posterLogo: _dropped, ...old } = fields;
    void _dropped;
    const parsed = designSaveSchema.shape.fields.safeParse(old);
    expect(parsed.success && parsed.data.posterLogo).toBe(true);
  });

  it("a design saved without a board is still valid, and stays legacy", () => {
    const old = { version: 1, poster: { background: { type: "solid", color: "#000000" }, layers: [] }, banner: { background: { type: "solid", color: "#000000" }, layers: [] }, logoAssetId: null, fonts: [] };
    const parsed = designSchema.safeParse(old);
    expect(parsed.success).toBe(true);
    expect(parsed.success && designBoard(parsed.data)).toBe("legacy");
  });

  it("fingerprints stored on updates before the logo switch existed still match", () => {
    const at = (f: Record<string, unknown>) =>
      designFingerprint({ fields: f as never, links: [], design: null, backgroundPng: "a", stripPng: null, logoPng: null });
    const { posterLogo: _dropped, ...old } = fields;
    void _dropped;
    expect(at({ ...old, posterLogo: true })).toBe(at(old)); // what the old code hashed
    expect(at({ ...old, posterLogo: false })).not.toBe(at(old)); // a real change still shows
  });

  it("pushing a staged pass carries the board and every rendition onto the campaign together", () => {
    const columns = stagedCampaignColumns({
      fields: { ...fields, posterLogo: false },
      design: { version: 1, posterBoard: "exact" },
      backgroundPng: "3x", stripPng: "s", logoPng: "l", iconPng: "i",
      posterBoard: "exact", artwork2xPng: "2x", artwork1xPng: "1x",
      primaryLogoPng: "p3", primaryLogo2xPng: "p2", primaryLogo1xPng: "p1",
    } as never);
    expect(columns).toMatchObject({
      posterBoard: "exact", backgroundPng: "3x", artwork2xPng: "2x", artwork1xPng: "1x",
      primaryLogoPng: "p3", primaryLogo2xPng: "p2", primaryLogo1xPng: "p1", posterLogo: false,
    });
  });
});

describe("a live legacy poster is only moved inside an update", () => {
  it("is held on the legacy board once it has a poster; a new or exact pass is not", () => {
    expect(posterBoardLocked({ posterBoard: "legacy", backgroundPng: "x" })).toBe(true);
    expect(posterBoardLocked({ posterBoard: "legacy", backgroundPng: null })).toBe(false);
    expect(posterBoardLocked({ posterBoard: "exact", backgroundPng: "x" })).toBe(false);
  });

  it("both live save routes refuse the move; the update's routes don't apply the lock", () => {
    const liveArt = read("app/api/admin/wallet/campaigns/[id]/artwork/[slot]/route.ts");
    const liveDesign = read("app/api/admin/wallet/campaigns/[id]/design/route.ts");
    expect(liveArt).toContain('board === "exact" && posterBoardLocked(campaign)');
    expect(liveDesign).toContain('design.posterBoard === "exact"');
    expect(liveDesign).toContain("posterBoardLocked(current)");
    for (const src of [liveArt, liveDesign]) expect(src).toContain("status: 409");
    expect(read("app/api/admin/wallet/campaigns/[id]/updates/[updateId]/artwork/[slot]/route.ts")).not.toContain("posterBoardLocked");
  });

  it("the designer only offers the move inside an update, or before a poster exists", () => {
    const src = read("app/admin/wallet/[id]/design/DesignStudio.tsx");
    expect(src).toContain("const canConvert = Boolean(staging) || !existing.poster;");
  });

  it("live sending is still off", () => {
    expect(read("lib/wallet/push.ts")).toContain("export const LIVE_SENDING = false;");
  });
});
