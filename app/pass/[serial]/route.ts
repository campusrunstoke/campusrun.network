import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { passes, walletCampaigns } from "@/lib/db/schema";
import { authTokenDerivable, isSerial, passAuthToken, testPassExpired } from "@/lib/wallet/ids";
import { buildPass } from "@/lib/wallet/pass";
import { walletConfigured } from "@/lib/wallet/config";
import { siteUrl } from "@/lib/campaigns";
import { passBuildInputs } from "@/lib/wallet/updates";
import { warmPassLinks } from "@/lib/wallet/link-cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /pass/{serial} — the .pkpass for a pass that already exists. Used by the loading
 * page after a tap (the tap itself was logged by /c), and by its "Add to Apple Wallet"
 * retry button. Never logs a tap. Anything it can't sign falls back to the web pass.
 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ serial: string }> }) {
  const { serial } = await ctx.params;
  if (!isSerial(serial)) return new NextResponse("not found", { status: 404 });
  const webPass = NextResponse.redirect(`${siteUrl()}/coupon/${serial}`, { status: 307 });

  const [pass] = await db.select().from(passes).where(eq(passes.serial, serial)).limit(1);
  if (!pass) return new NextResponse("not found", { status: 404 });
  if (testPassExpired(pass)) {
    return new NextResponse("This test pass has expired. Make a new one from the ops console.", {
      status: 410,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const [campaign] = await db.select().from(walletCampaigns).where(eq(walletCampaigns.id, pass.campaignId)).limit(1);
  // A paused campaign hands people the web version. An operator's test pass is still
  // built, so a pass can be checked on a phone before its campaign is switched on.
  if (!campaign || (!campaign.active && !pass.isTest) || !walletConfigured || !authTokenDerivable()) return webPass;

  // While the pass is built: remember what its links need, so the holder's first tap on a
  // button is answered from the cache. Not for a test pass — those are never cached.
  const warmed = pass.isTest ? null : warmPassLinks(serial);
  try {
    const inputs = await passBuildInputs(pass, campaign);
    const buffer = await buildPass({ serial, cardId: pass.cardId }, inputs.campaign, passAuthToken(serial), inputs.links, {
      update: inputs.update,
    });
    await warmed;
    return new Response(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/vnd.apple.pkpass",
        "Content-Disposition": `attachment; filename="campusrun-${pass.cardId}.pkpass"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[wallet] /pass build failed, serving web pass:", err);
    return webPass;
  }
}
