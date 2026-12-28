import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { adminAndCampaign, updateErrorResponse } from "@/lib/wallet/update-http";
import { createUpdate } from "@/lib/wallet/updates";

export const runtime = "nodejs";

const bodySchema = z.object({ label: z.string().trim().max(60).optional() });

/** Start a new, empty draft update for this campaign. Reaches no phone and no live data. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;
  const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid" }, { status: 422 });
  try {
    const update = await createUpdate(id, who.admin.id, parsed.data.label);
    return NextResponse.json({ ok: true, id: update.id });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
