import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns } from "@/lib/db/schema";
import { getCurrentAdmin } from "@/lib/auth/session";
import { createTestPass, UpdateError } from "@/lib/wallet/updates";

export const runtime = "nodejs";

/**
 * Mint a test pass for the operator's own phone. Unlike the designer's preview pass this
 * one registers with our web service, so it can receive an update — and it is flagged so
 * it never shows up in the campaign's results or in an update's audience.
 */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  if (!(await getCurrentAdmin())) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;

  const [campaign] = await db.select({ active: walletCampaigns.active }).from(walletCampaigns).where(eq(walletCampaigns.id, id)).limit(1);
  if (!campaign) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
  if (!campaign.active) {
    return NextResponse.json({ ok: false, error: "This campaign is paused, and paused campaigns hand out the web page instead of a pass. Turn it on to make a test pass." }, { status: 409 });
  }

  try {
    const serial = await createTestPass(id);
    return NextResponse.json({ ok: true, serial });
  } catch (err) {
    if (err instanceof UpdateError) return NextResponse.json({ ok: false, error: err.message }, { status: 503 });
    throw err;
  }
}
