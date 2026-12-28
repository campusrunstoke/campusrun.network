import { NextRequest, NextResponse } from "next/server";
import { updateEditSchema } from "@/lib/validation";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { editUpdate } from "@/lib/wallet/updates";

export const runtime = "nodejs";

/**
 * Save a draft's name, banner message, placement and quick link swap. Saving stores what
 * a later test or push would carry — it reaches no phone and changes nothing live.
 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });

  const parsed = updateEditSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: parsed.error.issues[0]?.message ?? "invalid" }, { status: 422 });
  }
  try {
    const update = await editUpdate(id, updateId, parsed.data);
    return NextResponse.json({ ok: true, revision: update.revision });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
