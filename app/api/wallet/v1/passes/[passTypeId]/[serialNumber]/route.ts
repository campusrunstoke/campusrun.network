import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns } from "@/lib/db/schema";
import { authenticatePass } from "@/lib/wallet/apple-auth";
import { buildPass } from "@/lib/wallet/pass";
import { walletConfigured } from "@/lib/wallet/config";
import { notModifiedSince, passLastModified } from "@/lib/wallet/web-service";
import { passBuildInputs } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = Promise<{ passTypeId: string; serialNumber: string }>;

/**
 * Return the latest version of a pass (Apple fetches this after a push, and to re-download).
 * GET /v1/passes/{passTypeId}/{serialNumber}
 *
 * The Authorization header carries the pass's own token, so we can both authenticate AND
 * re-sign with it (we never persist the plaintext token). This is what makes future push
 * updates possible without storing secrets.
 *
 * A device that already has the current version (If-Modified-Since) gets 304 and keeps
 * its pass untouched: nothing is re-signed unless an update was sent since it last asked.
 */
export async function GET(req: NextRequest, ctx: { params: Params }) {
  const { serialNumber } = await ctx.params;

  const authorization = req.headers.get("authorization");
  const pass = await authenticatePass(authorization, serialNumber);
  if (!pass) return new NextResponse(null, { status: 401 });

  const lastModified = passLastModified(pass);
  if (notModifiedSince(req.headers.get("if-modified-since"), lastModified)) {
    return new NextResponse(null, {
      status: 304,
      headers: { "Last-Modified": lastModified.toUTCString(), "Cache-Control": "no-store" },
    });
  }
  if (!walletConfigured) return new NextResponse(null, { status: 501 });

  const token = /^ApplePass\s+(.+)$/i.exec(authorization!.trim())![1];

  const [campaign] = await db
    .select()
    .from(walletCampaigns)
    .where(eq(walletCampaigns.id, pass.campaignId))
    .limit(1);
  if (!campaign) return new NextResponse(null, { status: 404 });

  try {
    // A pass a person holds is built from the live campaign. Only an operator's test
    // pass is built from the update it was sent as a test.
    const inputs = await passBuildInputs(pass, campaign);
    const buffer = await buildPass(pass, inputs.campaign, token, inputs.links, { update: inputs.update });
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.pkpass",
        "Last-Modified": lastModified.toUTCString(),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[wallet] latest-pass build failed:", err);
    return new NextResponse(null, { status: 500 });
  }
}
