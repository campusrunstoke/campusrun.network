import { NextRequest, NextResponse } from "next/server";
import { designSaveSchema } from "@/lib/validation";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { saveStagedDesign } from "@/lib/wallet/updates";

export const runtime = "nodejs";

/**
 * The pass designer's save, for an update's STAGED pass: layers, every pass field and
 * the links are stored on the update. The live campaign and its links are not written —
 * that only happens if and when this update is pushed.
 */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });

  const parsed = designSaveSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json({ ok: false, error: issue ? `${issue.path.join(".")}: ${issue.message}` : "invalid" }, { status: 422 });
  }
  try {
    await saveStagedDesign(who.campaign, updateId, parsed.data);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
