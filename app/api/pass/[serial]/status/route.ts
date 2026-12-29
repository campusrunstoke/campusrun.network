import { NextRequest, NextResponse } from "next/server";
import { and, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes } from "@/lib/db/schema";
import { isSerial } from "@/lib/wallet/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `?since=` is the loading page's opening time, in epoch milliseconds. */
const parseSince = (v: string | null): Date | null => (v && /^\d{10,15}$/.test(v) ? new Date(Number(v)) : null);

/**
 * Has this pass been added to a Wallet since the loading page opened? Apple registers the
 * pass with our server the moment it's added, so the page polls this with the time it
 * opened and switches to "Added" when a registration newer than that exists.
 *
 * "Since" is the point: a pass that was already in a Wallet — this phone's from an earlier
 * tap, or another person's on a one-per-card campaign — must not read as added to someone
 * who has only just opened the page and not yet touched Apple's Add button.
 *
 * Without `since` (a loading page loaded before this existed) it answers as it used to:
 * whether the pass is in any Wallet at all.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ serial: string }> }) {
  const { serial } = await ctx.params;
  if (!isSerial(serial)) return NextResponse.json({ added: false }, { status: 404 });
  const noStore = { headers: { "Cache-Control": "no-store" } };

  const since = parseSince(req.nextUrl.searchParams.get("since"));
  if (!since) {
    const [p] = await db.select({ status: passes.status }).from(passes).where(eq(passes.serial, serial)).limit(1);
    return NextResponse.json({ added: p?.status === "added" }, noStore);
  }

  const [registered] = await db
    .select({ id: passRegistrations.id })
    .from(passRegistrations)
    .where(and(eq(passRegistrations.passSerial, serial), gt(passRegistrations.createdAt, since)))
    .limit(1);
  return NextResponse.json({ added: Boolean(registered) }, noStore);
}
