import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { walletCampaigns, walletCards, walletLinks, walletUpdates } from "@/lib/db/schema";
import { requireAdmin } from "@/lib/auth/session";
import { designSchema } from "@/lib/validation";
import { adoptExistingArtwork } from "@/lib/wallet/adopt";
import { walletConfig } from "@/lib/wallet/config";
import { campaignDesignFields, campaignDesignLinks, stagedFields } from "@/lib/wallet/staged";
import { UUID } from "@/lib/wallet/update-http";
import { stagedPassOf } from "@/lib/wallet/updates";
import AdminShell from "../../../../../AdminShell";
import DesignStudio from "../../../design/DesignStudio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Staged pass · Campus Run" };

/**
 * The pass designer, editing an update's STAGED pass. It opens on the update's own copy
 * of the pass if it has one, otherwise on the live pass as a starting point — and either
 * way every save goes to the update. Opening this page writes nothing to the campaign.
 */
export default async function StagedDesignPage({ params }: { params: Promise<{ id: string; updateId: string }> }) {
  const admin = await requireAdmin();
  const { id, updateId } = await params;
  if (!UUID.test(updateId)) notFound();

  const [campaign] = await db.select().from(walletCampaigns).where(eq(walletCampaigns.id, id)).limit(1);
  if (!campaign) notFound();
  const [update] = await db
    .select()
    .from(walletUpdates)
    .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.campaignId, id)))
    .limit(1);
  if (!update || update.status === "discarded") notFound();
  const label = update.label || "Untitled update";

  // Only a draft can be edited. Standby is read-only until it's unlocked.
  if (update.status !== "draft") {
    return (
      <AdminShell name={admin.name} role={admin.role}>
        <div className="mx-auto max-w-lg rounded-2xl border border-line bg-white p-6">
          <h1 className="font-display text-xl font-bold text-ink">{update.status === "standby" ? "This update is locked in Standby" : "This update has been sent"}</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            {update.status === "standby"
              ? `“${label}” is read-only while it waits to be pushed. Unlock it to edit its pass — it will need testing on a phone again.`
              : `“${label}” has gone out, so its pass can no longer be edited.`}
          </p>
          <Link href={`/admin/wallet/${id}?update=${updateId}`} className="mt-4 inline-block text-sm font-semibold text-ink underline underline-offset-4">
            ← Back to the update
          </Link>
        </div>
      </AdminShell>
    );
  }

  const [staged, liveLinks, [cardCount]] = await Promise.all([
    stagedPassOf(updateId),
    db.select().from(walletLinks).where(eq(walletLinks.campaignId, id)),
    db.select({ n: sql<number>`count(*)::int` }).from(walletCards).where(eq(walletCards.campaignId, id)),
  ]);

  // The starting point: the update's own copy, else the live pass (read, never written).
  const source = staged ?? campaign;
  const fields = (staged && stagedFields(staged)) || campaignDesignFields(campaign);
  const links = staged ? ((staged.links as ReturnType<typeof campaignDesignLinks>) ?? []) : campaignDesignLinks(liveLinks);
  // No editable layers yet (a pass designed by hand): build them from the artwork, without
  // saving anything onto the campaign.
  const design =
    source.design ??
    (await adoptExistingArtwork(
      { id, bgColor: fields.bgColor, backgroundPng: source.backgroundPng, stripPng: source.stripPng, logoPng: source.logoPng, posterBoard: source.posterBoard },
      { persist: false },
    ));
  const parsed = designSchema.safeParse(design);

  return (
    <AdminShell name={admin.name} role={admin.role}>
      <DesignStudio
        campaignId={id}
        brand={campaign.brand}
        name={campaign.name}
        initialDesign={parsed.success ? parsed.data : null}
        initialFields={fields}
        initialLinks={links}
        existing={{ poster: Boolean(source.backgroundPng), banner: Boolean(source.stripPng), logo: Boolean(source.logoPng) }}
        hasCards={cardCount.n > 0}
        defaultSender={walletConfig.organizationName}
        staging={{ updateId, label }}
      />
    </AdminShell>
  );
}
