import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns } from "@/lib/db/schema";
import { getCurrentAdmin } from "@/lib/auth/session";
import { ARTWORK_COLUMN as COLUMN, ARTWORK_MAX_BYTES as MAX_BYTES, ARTWORK_SLOTS as SLOTS, normalizeArtwork, type ArtworkSlot as Slot } from "@/lib/wallet/artwork";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string; slot: string }> };

async function guard(ctx: Ctx) {
  if (!(await getCurrentAdmin())) return { error: NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 }) };
  const { id, slot } = await ctx.params;
  if (!SLOTS.includes(slot as Slot)) return { error: NextResponse.json({ ok: false, error: "unknown slot" }, { status: 404 }) };
  const [campaign] = await db.select().from(walletCampaigns).where(eq(walletCampaigns.id, id)).limit(1);
  if (!campaign) return { error: NextResponse.json({ ok: false, error: "not found" }, { status: 404 }) };
  return { campaign, slot: slot as Slot };
}

/** The campaign's current artwork for a slot — what the pass is built from right now. */
export async function GET(_req: NextRequest, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const data = g.campaign[COLUMN[g.slot]];
  if (!data) return new NextResponse("none", { status: 404 });
  return new NextResponse(new Uint8Array(Buffer.from(data, "base64")), {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}

/**
 * Replace a slot's artwork with the raw image in the body (the designer's export).
 * Normalised here so a pass is always built from correctly sized PNGs, whatever the
 * browser sent: poster/banner to their exact artboard size, the logo trimmed and fitted
 * into Apple's 480×150 logo box — and the notification icon derived from the logo.
 */
export async function PUT(req: NextRequest, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const { campaign, slot } = g;

  const body = Buffer.from(await req.arrayBuffer());
  if (body.length === 0 || body.length > MAX_BYTES) {
    return NextResponse.json({ ok: false, error: "image missing or too large" }, { status: 413 });
  }

  try {
    const columns = await normalizeArtwork(slot, body, campaign.bgColor);
    await db.update(walletCampaigns).set(columns).where(eq(walletCampaigns.id, campaign.id));
  } catch {
    return NextResponse.json({ ok: false, error: "couldn't read that image" }, { status: 422 });
  }
  return NextResponse.json({ ok: true });
}
