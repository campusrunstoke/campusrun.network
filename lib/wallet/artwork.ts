import sharp from "sharp";
import { BANNER_BOARD, POSTER_BOARDS, POSTER_EXACT_1X, POSTER_EXACT_2X, type PosterBoard } from "./design";

export const ARTWORK_SLOTS = ["poster", "banner", "logo"] as const;
export type ArtworkSlot = (typeof ARTWORK_SLOTS)[number];
export const ARTWORK_MAX_BYTES = 4_000_000;

/** Which stored image each designer slot is. The same names on a campaign and on a staged pass. */
export const ARTWORK_COLUMN = { poster: "backgroundPng", banner: "stripPng", logo: "logoPng" } as const;

/**
 * The columns one artwork save writes — the same names on a campaign and on a staged pass.
 * A poster save always carries its board and (set or cleared) its smaller renditions, so
 * the flag can never describe images other than the ones stored beside it.
 */
export type ArtworkColumns = {
  backgroundPng?: string;
  stripPng?: string;
  logoPng?: string;
  iconPng?: string;
  posterBoard?: PosterBoard;
  artwork2xPng?: string | null;
  artwork1xPng?: string | null;
  primaryLogoPng?: string;
  primaryLogo2xPng?: string;
  primaryLogo1xPng?: string;
};

/** Apple's primaryLogo box, 126×30pt, at each scale. */
const PRIMARY_LOGO = [
  ["primaryLogoPng", 378, 90],
  ["primaryLogo2xPng", 252, 60],
  ["primaryLogo1xPng", 126, 30],
] as const;

/**
 * The logo as a poster shows it: fitted inside Apple's 126×30pt primaryLogo box at @3x,
 * @2x and @1x. Never stretched — a squarer logo just comes out narrower than the box.
 */
export async function primaryLogoColumns(
  logo: Buffer,
): Promise<Pick<Required<ArtworkColumns>, "primaryLogoPng" | "primaryLogo2xPng" | "primaryLogo1xPng">> {
  const out = {} as Record<(typeof PRIMARY_LOGO)[number][0], string>;
  for (const [column, width, height] of PRIMARY_LOGO) {
    const png = await sharp(logo).resize({ width, height, fit: "inside", withoutEnlargement: false }).png().toBuffer();
    out[column] = png.toString("base64");
  }
  return out;
}

// Lossless either way; adaptive filtering only picks a better filter per row, which is
// what makes photographs noticeably smaller. Used on the exact board only, so images on
// the legacy board come out exactly as they always have.
const EXACT_PNG = { compressionLevel: 9, adaptiveFiltering: true, palette: false } as const;

/**
 * Turn the designer's raw export for a slot into the stored images, as base64 PNG.
 * Normalised here so a pass is always built from correctly sized PNGs, whatever the
 * browser sent: poster/banner to their exact artboard size, the logo trimmed and fitted
 * into Apple's 480×150 logo box — and the notification icon derived from the logo.
 * `posterBoard` is the size the poster was drawn at; it only matters for the poster slot.
 * Throws if the image can't be read.
 */
export async function normalizeArtwork(
  slot: ArtworkSlot,
  body: Buffer,
  bgColor: string | null,
  posterBoard: PosterBoard = "legacy",
): Promise<ArtworkColumns> {
  if (slot === "logo") {
    const trimmed = await sharp(body).trim().toBuffer().catch(() => body); // trim fails on a blank image
    const logo = await sharp(trimmed)
      .resize({ width: 480, height: 150, fit: "inside", withoutEnlargement: false })
      .png()
      .toBuffer();
    const mark = await sharp(trimmed).resize({ width: 74, height: 74, fit: "inside" }).png().toBuffer();
    const icon = await sharp({
      create: { width: 87, height: 87, channels: 4, background: bgColor || "#003B5C" },
    })
      .composite([{ input: mark, gravity: "center" }])
      .png()
      .toBuffer();
    return { logoPng: logo.toString("base64"), iconPng: icon.toString("base64"), ...(await primaryLogoColumns(trimmed)) };
  }

  if (slot === "poster" && posterBoard === "exact") {
    const at = async ({ w, h }: { w: number; h: number }) =>
      (await sharp(body).resize(w, h, { fit: "cover" }).png(EXACT_PNG).toBuffer()).toString("base64");
    return {
      backgroundPng: await at(POSTER_BOARDS.exact),
      artwork2xPng: await at(POSTER_EXACT_2X),
      artwork1xPng: await at(POSTER_EXACT_1X),
      posterBoard: "exact",
    };
  }

  const { w, h } = slot === "poster" ? POSTER_BOARDS.legacy : BANNER_BOARD;
  const png = await sharp(body).resize(w, h, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer();
  if (slot === "banner") return { stripPng: png.toString("base64") };
  return { backgroundPng: png.toString("base64"), posterBoard: "legacy", artwork2xPng: null, artwork1xPng: null };
}

/**
 * A pass moved onto the exact board keeps the logo it already had, which was stored
 * before posters had their own logo image. Make that image from the stored logo.
 * Null when there is no logo, or the poster's logo is already there.
 */
export async function missingPrimaryLogo(current: {
  logoPng: string | null;
  primaryLogoPng: string | null;
}): Promise<Awaited<ReturnType<typeof primaryLogoColumns>> | null> {
  if (!current.logoPng || current.primaryLogoPng) return null;
  return primaryLogoColumns(Buffer.from(current.logoPng, "base64"));
}
