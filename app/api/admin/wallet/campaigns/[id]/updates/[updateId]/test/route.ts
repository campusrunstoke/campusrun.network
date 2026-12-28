import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { adminAndCampaign, updateErrorResponse, UUID } from "@/lib/wallet/update-http";
import { isSerial } from "@/lib/wallet/ids";
import { resetTestPass, sendTestUpdate, sendTestUpdateToAll } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const maxDuration = 30;

const bodySchema = z.union([
  z.object({ action: z.enum(["send", "reset"]), serial: z.string().refine(isSerial) }),
  z.object({ action: z.literal("send-all") }),
]);

/**
 * "Send to my phone" and "Send test push". Puts this update — its staged pass design,
 * links and banner — on ONE test pass (send), or on every test pass of this campaign
 * that is on a phone (send-all), or takes whatever is on a test pass back off (reset),
 * and tells Apple. It can only ever reach passes flagged as test passes of this campaign.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string; updateId: string }> }) {
  const { id, updateId } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  if (!UUID.test(updateId)) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid" }, { status: 422 });

  try {
    const body = parsed.data;
    const result =
      body.action === "send-all"
        ? await sendTestUpdateToAll(id, updateId)
        : body.action === "send"
          ? await sendTestUpdate(id, updateId, body.serial)
          : await resetTestPass(id, body.serial);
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
