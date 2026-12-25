import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentAdmin } from "@/lib/auth/session";
import { WalletNotConfiguredError } from "@/lib/wallet/config";
import { resetTestPass, sendTestUpdate, UpdateError } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const maxDuration = 30;

const bodySchema = z.object({
  serial: z.string().regex(/^[0-9a-f]{32}$/),
  action: z.enum(["send", "reset"]),
});

/**
 * "Send to my phone first". Puts the campaign's unsent update on ONE test pass (or takes
 * it back off) and tells Apple that pass changed. It can only ever reach a pass flagged
 * as a test pass of this campaign — there is no path from here to a real pass holder.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  if (!(await getCurrentAdmin())) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid" }, { status: 422 });

  try {
    const outcome =
      parsed.data.action === "send" ? await sendTestUpdate(id, parsed.data.serial) : await resetTestPass(id, parsed.data.serial);
    return NextResponse.json({ ok: true, result: outcome });
  } catch (err) {
    if (err instanceof UpdateError) return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    if (err instanceof WalletNotConfiguredError) {
      return NextResponse.json({ ok: false, error: "Apple Wallet signing isn't configured on this server." }, { status: 503 });
    }
    console.error("[wallet] test update failed:", err);
    return NextResponse.json({ ok: false, error: "Couldn't reach Apple. Nothing was sent." }, { status: 502 });
  }
}
