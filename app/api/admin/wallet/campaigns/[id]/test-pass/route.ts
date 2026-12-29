import { NextRequest, NextResponse } from "next/server";
import QRCode from "qrcode";
import { siteUrl } from "@/lib/campaigns";
import { TEST_PASS_TTL_DAYS } from "@/lib/wallet/ids";
import { adminAndCampaign, updateErrorResponse } from "@/lib/wallet/update-http";
import { createTestPass } from "@/lib/wallet/updates";

export const runtime = "nodejs";

/**
 * Mint a test pass for the operator's own phone — from the designer's "Test on my phone"
 * and from Send update alike. It is a real pass: it registers with our web service, so
 * it can receive a test push, and its buttons go through the same tracked links. It is
 * flagged as a test pass, so it is never counted in results and never part of an update's
 * audience. A paused campaign can have one too, so a pass can be checked before launch.
 */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const who = await adminAndCampaign(id);
  if ("error" in who) return who.error;

  try {
    const serial = await createTestPass(id);
    const url = `${siteUrl()}/pass/${serial}`;
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 480, color: { dark: "#003B5C", light: "#FFFFFF" } });
    return NextResponse.json({ ok: true, serial, url, qr, days: TEST_PASS_TTL_DAYS });
  } catch (err) {
    return updateErrorResponse(err);
  }
}
