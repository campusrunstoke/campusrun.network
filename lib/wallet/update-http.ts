import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns, type Admin, type WalletCampaign } from "@/lib/db/schema";
import { getCurrentAdmin } from "@/lib/auth/session";
import { WalletNotConfiguredError } from "./config";
import { UpdateError, updateErrorStatus } from "./updates";

/** Shared plumbing for the Send update admin routes: who is asking, and for which campaign. */
export async function adminAndCampaign(
  campaignId: string,
): Promise<{ admin: Admin; campaign: WalletCampaign } | { error: NextResponse }> {
  const admin = await getCurrentAdmin();
  if (!admin) return { error: NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 }) };
  const [campaign] = await db.select().from(walletCampaigns).where(eq(walletCampaigns.id, campaignId)).limit(1);
  if (!campaign) return { error: NextResponse.json({ ok: false, error: "not found" }, { status: 404 }) };
  return { admin, campaign };
}

/** Turn a thrown error into the response the console shows. Unknown errors are re-thrown. */
export function updateErrorResponse(err: unknown): NextResponse {
  if (err instanceof UpdateError) {
    return NextResponse.json({ ok: false, error: err.message, code: err.code }, { status: updateErrorStatus(err.code) });
  }
  if (err instanceof WalletNotConfiguredError) {
    return NextResponse.json({ ok: false, error: "Apple Wallet signing isn't configured on this server." }, { status: 503 });
  }
  throw err;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
