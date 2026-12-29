import { NextRequest, NextResponse, after } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { passes, walletLinks } from "@/lib/db/schema";
import { logEvent } from "@/lib/wallet/events";
import { detectDevice, isBot, isSerial, TEST_SERIAL_PREFIX } from "@/lib/wallet/ids";
import { resolvePassLinks, type PassRoute } from "@/lib/wallet/link-cache";
import { LINK_ACTIONS, type LinkAction } from "@/lib/wallet/types";
import { siteUrl } from "@/lib/campaigns";
import { withEntryCode } from "@/lib/sms";
import { testPassLinkDestination } from "@/lib/wallet/updates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = Promise<{ serial: string; action: string }>;
type Target = { pass: PassRoute; destination: string | undefined };

/**
 * An operator's test pass: always read from the database, never the cache. It follows the
 * link its unsent update would set, so the swap can be checked on a phone before anyone
 * else's link changes — and that changes as the operator edits and sends.
 */
async function testPassTarget(serial: string, action: LinkAction): Promise<Target | null> {
  const [pass] = await db.select().from(passes).where(eq(passes.serial, serial)).limit(1);
  if (!pass) return null;
  const staged = await testPassLinkDestination(pass, action);
  if (staged) return { pass, destination: staged };
  const [link] = await db
    .select({ destination: walletLinks.destination })
    .from(walletLinks)
    .where(and(eq(walletLinks.campaignId, pass.campaignId), eq(walletLinks.action, action)))
    .limit(1);
  return { pass, destination: link?.destination };
}

/** Where this pass's link goes: the live link for a pass a person holds, from the cache. */
async function linkTarget(serial: string, action: LinkAction): Promise<Target | null> {
  if (!isSerial(serial)) return null;
  if (serial.startsWith(TEST_SERIAL_PREFIX)) return testPassTarget(serial, action);
  const found = await resolvePassLinks(serial);
  if (!found) return null;
  // Test passes minted before they had their own serial prefix are told apart by the flag.
  if (found.pass.isTest) return testPassTarget(serial, action);
  return { pass: found.pass, destination: found.links[action] };
}

/**
 * Pass-through link (§4): every link on the pass points here. We log the click, then
 * 302 to the destination — which is looked up server-side per (campaign, action) and is
 * NEVER taken from the URL, so this can't be turned into an open redirect.
 * GET /r/{serial}/{action}
 *
 * The lookup comes from the data cache where it can (lib/wallet/link-cache), so most taps
 * redirect without waiting on the database. The click is still written to the database,
 * after the response has gone.
 */
export async function GET(req: NextRequest, ctx: { params: Params }) {
  const { serial, action: rawAction } = await ctx.params;
  const fallback = siteUrl();

  if (!LINK_ACTIONS.includes(rawAction as LinkAction)) {
    return NextResponse.redirect(fallback, { status: 302 });
  }
  const action = rawAction as LinkAction;

  const found = await linkTarget(serial, action);
  if (!found) return NextResponse.redirect(fallback, { status: 302 });
  const { pass } = found;

  // A text-to-enter link carries this pass's entry code ("POCARI #7A2F9C"), so the entry
  // that comes back by text is tied to this exact pass, card and campaign.
  // "{pass}" marks our own per-pass pages (e.g. /offer/{pass}): fill in this pass.
  const destination = found.destination ? withEntryCode(found.destination.replaceAll("{pass}", serial), serial) : fallback;
  const userAgent = req.headers.get("user-agent");

  // Link-preview robots still get forwarded (so previews work) but are never counted —
  // and neither is a test pass.
  if (!isBot(userAgent) && !pass.isTest) after(() =>
    logEvent({
      type: "click",
      campaignId: pass.campaignId,
      cardId: pass.cardId,
      passSerial: serial,
      action,
      destination,
      deviceType: detectDevice(userAgent),
      userAgent: userAgent?.slice(0, 512) ?? null,
    }),
  );

  return NextResponse.redirect(destination, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}
