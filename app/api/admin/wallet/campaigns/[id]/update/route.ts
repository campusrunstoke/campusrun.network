import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns } from "@/lib/db/schema";
import { getCurrentAdmin } from "@/lib/auth/session";
import { updateDraftSchema } from "@/lib/validation";
import { saveUpdateDraft, UpdateError } from "@/lib/wallet/updates";

export const runtime = "nodejs";

/**
 * Save the campaign's unsent update (message, where it sits on the pass, optional link
 * swap). Saving reaches no phone — it only stores what a later test or send would carry.
 */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const admin = await getCurrentAdmin();
  if (!admin) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;

  const parsed = updateDraftSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: parsed.error.issues[0]?.message ?? "invalid" }, { status: 422 });
  }
  const [campaign] = await db.select({ id: walletCampaigns.id }).from(walletCampaigns).where(eq(walletCampaigns.id, id)).limit(1);
  if (!campaign) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });

  try {
    const update = await saveUpdateDraft(id, admin.id, parsed.data);
    return NextResponse.json({ ok: true, revision: update.revision });
  } catch (err) {
    if (err instanceof UpdateError) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    throw err;
  }
}
