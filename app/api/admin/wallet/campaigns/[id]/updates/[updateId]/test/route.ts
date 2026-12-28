import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { resetTestPass, sendTestUpdate } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const maxDuration = 30;

const bodySchema = z.object({
  serial: z.string().regex(/^[0-9a-f]{32}$/),
  action: z.enum(["send", "reset"]),
});

/**
 * "Send to my phone". Puts this update — its staged pass design, links and banner — on
 * ONE test pass (or takes whatever is on that pass back off) and tells Apple that pass
 * changed. It can only ever reach a pass flagged as a test pass of this campaign.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid" }, { status: 422 });

  try {
    const result =
      parsed.data.action === "send"
        ? await sendTestUpdate(id, updateId, parsed.data.serial)
        : await resetTestPass(id, parsed.data.serial);
    return NextResponse.json({ ok: true, result });
  } catch (err) {
    try {
      return updateErrorResponse(err);
    } catch (unknown) {
      console.error("[wallet] test update failed:", unknown);
      return NextResponse.json({ ok: false, error: "Couldn't reach Apple. Nothing was sent." }, { status: 502 });
    }
  }
}
