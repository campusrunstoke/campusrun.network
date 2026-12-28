import sharp from "sharp";
import { ARTBOARDS } from "./design";

export const ARTWORK_SLOTS = ["poster", "banner", "logo"] as const;
export type ArtworkSlot = (typeof ARTWORK_SLOTS)[number];
export const ARTWORK_MAX_BYTES = 4_000_000;

/** Which stored image each designer slot is. The same names on a campaign and on a staged pass. */
export const ARTWORK_COLUMN = { poster: "backgroundPng", banner: "stripPng", logo: "logoPng" } as const;

export type ArtworkColumns = Partial<Record<"backgroundPng" | "stripPng" | "logoPng" | "iconPng", string>>;

/**
 * Turn the designer's raw export for a slot into the stored images, as base64 PNG.
 * Normalised here so a pass is always built from correctly sized PNGs, whatever the
 * browser sent: poster/banner to their exact artboard size, the logo trimmed and fitted
 * into Apple's 480×150 logo box — and the notification icon derived from the logo.
 * Throws if the image can't be read.
 */
export async function normalizeArtwork(slot: ArtworkSlot, body: Buffer, bgColor: string | null): Promise<ArtworkColumns> {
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
    return { logoPng: logo.toString("base64"), iconPng: icon.toString("base64") };
  }
  const { w, h } = ARTBOARDS[slot];
  const png = await sharp(body).resize(w, h, { fit: "cover" }).png({ compressionLevel: 9 }).toBuffer();
  return { [ARTWORK_COLUMN[slot]]: png.toString("base64") };
}
