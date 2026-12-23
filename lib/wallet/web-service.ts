import { and, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes, walletCampaigns, type Pass } from "@/lib/db/schema";
import { walletConfig } from "./config";

/**
 * The "has this pass changed?" half of Apple's PassKit web service.
 *
 * One rule runs through all of it: a pass has changed only when an update was sent to it
 * (passes.content_updated_at is set). Until then a device asking what's new is told
 * "nothing", and a device re-downloading its pass is told "not modified" — so a pass
 * already in a Wallet keeps exactly what it was issued with, whatever has been edited in
 * the designer since.
 */

/**
 * The update tag we give Apple and get back as ?passesUpdatedSince=: epoch milliseconds
 * as a string. Anything else (absent, or not ours) means "no tag".
 */
export function parseUpdatedSince(tag: string | null | undefined): number | null {
  if (!tag || !/^\d{1,15}$/.test(tag)) return null;
  return Number(tag);
}

/** When a pass's content last changed: its last sent update, else when it was issued. */
export function passLastModified(pass: Pick<Pass, "contentUpdatedAt" | "addedAt" | "createdAt">): Date {
  return pass.contentUpdatedAt ?? pass.addedAt ?? pass.createdAt;
}

/**
 * True when the copy a device already has (If-Modified-Since) is current. HTTP dates
 * carry whole seconds, so both sides are compared at that precision. No header, or one
 * we can't read, is never "not modified".
 */
export function notModifiedSince(ifModifiedSince: string | null | undefined, lastModified: Date): boolean {
  if (!ifModifiedSince) return false;
  const since = Date.parse(ifModifiedSince);
  if (Number.isNaN(since)) return false;
  return Math.floor(lastModified.getTime() / 1000) <= Math.floor(since / 1000);
}

/**
 * The passes on one device that have had an update sent since `since` (or ever, with no
 * tag), and the tag to hand back. Null when there is nothing to refresh.
 *
 * Compared in whole milliseconds on both sides: the tag is milliseconds, the column is
 * microseconds, and without that a pass would be listed again after the device had
 * already fetched it.
 */
export async function updatedSerialsForDevice(
  deviceLibraryId: string,
  passTypeId: string,
  since: number | null,
): Promise<{ serialNumbers: string[]; lastUpdated: string } | null> {
  const updatedMs = sql<string>`floor(extract(epoch from ${passes.contentUpdatedAt}) * 1000)::bigint`;
  const rows = await db
    .select({ serial: passes.serial, updatedMs })
    .from(passRegistrations)
    .innerJoin(passes, eq(passes.serial, passRegistrations.passSerial))
    .innerJoin(walletCampaigns, eq(walletCampaigns.id, passes.campaignId))
    .where(
      and(
        eq(passRegistrations.deviceLibraryId, deviceLibraryId),
        isNotNull(passes.contentUpdatedAt),
        // Apple asks per pass type; a campaign may override the site-wide one.
        sql`coalesce(${walletCampaigns.passTypeIdentifier}, ${walletConfig.passTypeIdentifier ?? ""}) = ${passTypeId}`,
        since === null ? undefined : sql`${updatedMs} > ${since}`,
      ),
    );
  if (rows.length === 0) return null;
  const latest = rows.reduce((max, r) => Math.max(max, Number(r.updatedMs)), 0);
  return { serialNumbers: rows.map((r) => r.serial), lastUpdated: String(latest) };
}
