import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { clearStagedPass, discardUpdate, lockUpdate, unlockUpdate } from "@/lib/wallet/updates";

export const runtime = "nodejs";

const bodySchema = z.object({
  action: z.enum(["lock", "unlock", "discard", "clear-pass"]),
  // lock only: "yes, lock it even though its banner would not show".
  allowNoBanner: z.boolean().optional(),
});

/**
 * Move an update through its queue states. None of these reaches a phone or changes
 * anything live:
 *   lock       draft → Standby (read-only, ready to push). Needs a phone test first, and
 *              is refused (code "no_banner") when its message is already what the live
 *              pass says, unless allowNoBanner is sent.
 *   unlock     Standby → draft. Clears the tested mark.
 *   discard    drop a draft or Standby update.
 *   clear-pass drop a draft's staged pass design, back to a banner-only update.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid" }, { status: 422 });

  try {
    if (parsed.data.action === "lock") await lockUpdate(id, updateId, { allowNoBanner: parsed.data.allowNoBanner === true });
    else if (parsed.data.action === "unlock") await unlockUpdate(id, updateId);
    else if (parsed.data.action === "discard") await discardUpdate(id, updateId);
    else await clearStagedPass(id, updateId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
