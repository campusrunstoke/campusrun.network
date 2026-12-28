import { NextRequest, NextResponse } from "next/server";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { pushStandbyUpdate } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Push a Standby update to everyone who still has the campaign's pass: its staged pass
 * becomes the live pass, and Apple is told.
 *
 * While the app is in Test mode this answers 403 and changes nothing: pushStandbyUpdate
 * refuses before it reads or writes anything unless live sending is switched on in code
 * (LIVE_SENDING in lib/wallet/push.ts). This route has no way to override that.
 */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });

  try {
    const result = await pushStandbyUpdate(id, updateId, who.admin.id);
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
