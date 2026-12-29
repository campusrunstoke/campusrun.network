import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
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
 *
 * allowNoBanner is the one thing the caller can say: "push it even though its message
 * is already what the live pass says, so no banner will show". Without it such a push
 * is refused with code "no_banner" and nothing changes.
 */
const bodySchema = z.object({ allowNoBanner: z.boolean().optional() });

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });

  try {
    const body = bodySchema.safeParse(await req.json().catch(() => ({})));
    const result = await pushStandbyUpdate(id, updateId, who.admin.id, { allowNoBanner: body.success && body.data.allowNoBanner === true });
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
