import { NextRequest, NextResponse } from "next/server";
import { ARTWORK_COLUMN, ARTWORK_MAX_BYTES, ARTWORK_SLOTS, missingPrimaryLogo, normalizeArtwork, type ArtworkSlot } from "@/lib/wallet/artwork";
import { isPosterBoard } from "@/lib/wallet/design";
import { stagedFields } from "@/lib/wallet/staged";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { saveStagedArtwork, stagedPassOf } from "@/lib/wallet/updates";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string; updateId: string; slot: string }> };

async function guard(ctx: Ctx) {
  const { id, updateId, slot } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who;
  if (!UUID.test(updateId) || !ARTWORK_SLOTS.includes(slot as ArtworkSlot)) {
    return { error: NextResponse.json({ ok: false, error: "not found" }, { status: 404 }) };
  }
  return { ...who, updateId, slot: slot as ArtworkSlot };
}

/** A slot's artwork as this update has it staged — or the live artwork if it hasn't changed it. */
export async function GET(_req: NextRequest, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const staged = await stagedPassOf(g.updateId);
  const data = (staged ?? g.campaign)[ARTWORK_COLUMN[g.slot]];
  if (!data) return new NextResponse("none", { status: 404 });
  return new NextResponse(new Uint8Array(Buffer.from(data, "base64")), {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}

/**
 * The designer's artwork export, stored on the update's STAGED pass. The live campaign's
 * artwork is not written.
 */
export async function PUT(req: NextRequest, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;

  const body = Buffer.from(await req.arrayBuffer());
  if (body.length === 0 || body.length > ARTWORK_MAX_BYTES) {
    return NextResponse.json({ ok: false, error: "image missing or too large" }, { status: 413 });
  }
  // The icon's background follows the staged colours when the update has changed them.
  const staged = await stagedPassOf(g.updateId);
  const bgColor = (staged && stagedFields(staged)?.bgColor) || g.campaign.bgColor;

  // `?board=exact`: the poster was drawn on the iOS 27 board. Allowed here on any pass —
  // an update is where a legacy poster is moved over, and nothing is live until it's pushed.
  const asked = req.nextUrl.searchParams.get("board");
  let columns;
  try {
    columns = await normalizeArtwork(g.slot, body, bgColor, isPosterBoard(asked) ? asked : "legacy");
    // A logo stored before posters had their own logo image gets one now.
    if (columns.posterBoard === "exact") columns = { ...columns, ...(await missingPrimaryLogo(staged ?? g.campaign)) };
  } catch {
    return NextResponse.json({ ok: false, error: "couldn't read that image" }, { status: 422 });
  }
  try {
    await saveStagedArtwork(g.campaign, g.updateId, columns);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
