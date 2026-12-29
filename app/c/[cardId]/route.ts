import { NextRequest, NextResponse, after } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCards, walletCampaigns } from "@/lib/db/schema";
import { authTokenDerivable, detectDevice, isBot } from "@/lib/wallet/ids";
import { campaignLinks, getOrCreatePass, getOrCreateSharedPass, logEvent } from "@/lib/wallet/events";
import { buildPass } from "@/lib/wallet/pass";
import { walletConfigured } from "@/lib/wallet/config";
import { siteUrl } from "@/lib/campaigns";
import { warmPassLinks } from "@/lib/wallet/link-cache";

// postgres.js + pass signing need the Node runtime.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * NFC tap / QR scan landing (§3). Logs the tap, mints the card's pass, then serves:
 *   • iOS + signing configured → the signed .pkpass (Add to Apple Wallet)
 *   • everything else          → the tracked web-coupon fallback (§4 Android note)
 *
 * The tap is logged via after() so a slow DB never delays the pass download, and the
 * pass is always served even if logging fails — a tap must never be lost.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ cardId: string }> }) {
  const { cardId } = await ctx.params;
  const userAgent = req.headers.get("user-agent");
  const deviceType = detectDevice(userAgent);

  // A link-preview robot (someone pasted the card link into a chat): send it to the
  // homepage without minting a pass or counting a tap.
  if (isBot(userAgent)) return NextResponse.redirect(siteUrl(), { status: 307 });

  // Resolve the campaign for this card, with the few campaign settings a tap needs — in
  // one query, and without the campaign's artwork: that is megabytes, and it is only read
  // further down if this tap actually builds a pass. Unknown/inactive card → log the tap
  // anyway (null campaign) and bounce to the site so a mis-encoded card is never a dead end.
  const [card] = await db
    .select({
      campaignId: walletCards.campaignId,
      active: walletCards.active,
      campaignActive: walletCampaigns.active,
      cardMode: walletCampaigns.cardMode,
      tapPage: walletCampaigns.tapPage,
    })
    .from(walletCards)
    .leftJoin(walletCampaigns, eq(walletCampaigns.id, walletCards.campaignId))
    .where(eq(walletCards.id, cardId))
    .limit(1);

  if (!card || !card.active) {
    after(() =>
      logEvent({ type: "tap", cardId, deviceType, userAgent: userAgent?.slice(0, 512) ?? null }),
    );
    return NextResponse.redirect(siteUrl(), { status: 307 });
  }

  // Paused campaigns still track the tap, but hand out the web page instead of a pass.
  const live = card.campaignActive === true;
  const campaignId = card.campaignId;

  // Shared cards: one pass per phone, recognised by a cookie from its first scan.
  // Personal cards: the card's one pass. authToken is non-null only on first mint.
  const shared = card.cardMode === "shared";
  const cookieName = `cr_pass_${campaignId}`;
  const { serial, authToken } = shared
    ? await getOrCreateSharedPass(campaignId, cardId, req.cookies.get(cookieName)?.value ?? null)
    : await getOrCreatePass(campaignId, cardId);
  // Remember this phone's pass for the rest of the campaign (first-party, not readable by
  // scripts). Set on every response below, including the pass download itself.
  const remember = <T extends Response>(res: T): T => {
    if (shared) {
      res.headers.append(
        "Set-Cookie",
        `${cookieName}=${serial}; Path=/; Max-Age=${180 * 86400}; HttpOnly; Secure; SameSite=Lax`,
      );
    }
    return res;
  };

  after(() =>
    logEvent({
      type: "tap",
      campaignId,
      cardId,
      passSerial: serial,
      deviceType,
      userAgent: userAgent?.slice(0, 512) ?? null,
    }),
  );

  const canServePkpass = deviceType === "ios" && walletConfigured && live;

  // Campaigns with the loading page on: show "your pass is loading" first, which then
  // opens the pass itself (/pass/{serial}). Turning tap_page off restores the direct
  // download below instantly — no deploy.
  if (canServePkpass && card.tapPage && authTokenDerivable()) {
    return remember(NextResponse.redirect(`${siteUrl()}/get/${serial}`, { status: 307 }));
  }

  if (canServePkpass) {
    try {
      // With WALLET_TOKEN_SECRET set the token is derivable, so a re-tap re-signs the
      // same pass (double-taps still get the Wallet pass). Without it, only the first
      // tap can sign; later taps fall back to the web coupon — same tracking either way.
      if (!authToken) return remember(webCoupon(serial));
      // Only now is the whole campaign read, artwork included: this tap builds the pass.
      // Alongside it, remember what this pass's links need, so its holder's first tap on
      // a button is answered from the cache.
      const [[campaign], links] = await Promise.all([
        db.select().from(walletCampaigns).where(eq(walletCampaigns.id, campaignId)).limit(1),
        campaignLinks(campaignId),
        warmPassLinks(serial),
      ]);
      if (!campaign) return remember(webCoupon(serial));
      const buffer = await buildPass({ serial, cardId }, campaign, authToken, links);
      return remember(new Response(new Uint8Array(buffer), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.apple.pkpass",
          "Content-Disposition": `attachment; filename="campusrun-${cardId}.pkpass"`,
          "Cache-Control": "no-store",
        },
      }));
    } catch (err) {
      console.error("[wallet] pass build failed, serving web coupon:", err);
      return remember(webCoupon(serial));
    }
  }

  return remember(webCoupon(serial));
}

/** Redirect to the tracked web-coupon page (Android + any case we can't serve a .pkpass). */
function webCoupon(serial: string) {
  return NextResponse.redirect(`${siteUrl()}/coupon/${serial}`, { status: 307 });
}
