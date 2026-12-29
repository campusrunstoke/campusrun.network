import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { passes, walletCampaigns, walletLinks } from "@/lib/db/schema";
import { offerPageSchema } from "@/lib/offer";
import { isSerial } from "@/lib/wallet/ids";
import PassLoader from "./PassLoader";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your pass · Campus Run" };
export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

/**
 * GET /get/{serial} — what an iPhone sees right after tapping a card (when the campaign's
 * loading page is on): "your pass is loading", then Apple's Add sheet opens over it, then
 * "Added — open Wallet" once a phone registers the pass AFTER this page was opened. The
 * tap was already logged by /c before redirecting here.
 */
export default async function GetPassPage({ params }: { params: Promise<{ serial: string }> }) {
  const { serial } = await params;
  if (!isSerial(serial)) notFound();
  const [pass] = await db
    .select({
      campaignId: passes.campaignId,
      status: passes.status,
      // The database's own clock, the same one that stamps a registration: "added" below
      // means a phone registered this pass after this moment, on that clock.
      openedAt: sql<string>`ceil(extract(epoch from now()) * 1000)::bigint`,
    })
    .from(passes)
    .where(eq(passes.serial, serial))
    .limit(1);
  if (!pass) notFound();
  const [[c], links] = await Promise.all([
    db
      .select({ brand: walletCampaigns.brand, bg: walletCampaigns.bgColor, fg: walletCampaigns.fgColor, label: walletCampaigns.labelColor, offerPage: walletCampaigns.offerPage })
      .from(walletCampaigns)
      .where(eq(walletCampaigns.id, pass.campaignId))
      .limit(1),
    // Send the follow-up button through the pass's own tracked link, so it counts as a tap.
    db.select({ action: walletLinks.action, destination: walletLinks.destination }).from(walletLinks).where(eq(walletLinks.campaignId, pass.campaignId)),
  ]);
  if (!c) notFound();
  const offer = offerPageSchema.safeParse(c.offerPage);
  const offerLink = links.find((l) => l.destination.includes("/offer/{pass}"));

  return (
    <PassLoader
      serial={serial}
      openedAt={Number(pass.openedAt)}
      // In a Wallet already — this phone's from an earlier tap, or (on a one-per-card
      // campaign) someone else's. Never shown as "Added": only a new registration is.
      already={pass.status === "added"}
      brand={c.brand}
      colors={{ bg: c.bg || "rgb(0, 59, 92)", fg: c.fg || "#ffffff", label: c.label || "rgba(255,255,255,.75)" }}
      // After adding, point people at the brand's page (e.g. "Keep me posted") if there is one.
      next={offer.success && offerLink ? { href: `/r/${serial}/${offerLink.action}`, label: offer.data.buttonLabel || "Get updates" } : null}
    />
  );
}
