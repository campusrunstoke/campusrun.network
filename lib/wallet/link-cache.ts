import { revalidateTag, unstable_cache } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { passes, walletLinks } from "@/lib/db/schema";
import type { LinkAction } from "./types";

/**
 * What a tap on a pass link needs to know, kept in Next's data cache so the redirect
 * usually needs no database at all — and, because that cache outlives a function
 * instance, neither does the first tap after the site has sat idle (when the database
 * itself may be asleep and take seconds to wake).
 *
 * Two things are cached, on different terms:
 *   • which campaign and card a pass belongs to — fixed when the pass is minted, so it is
 *     kept for a long time;
 *   • a campaign's link destinations — these DO change (the designer, a pushed update),
 *     so every code path that writes them calls forgetCampaignLinks, and the entry also
 *     expires on its own after a few minutes in case one ever doesn't.
 *
 * Test passes are never served from here: they follow the links of whatever update they
 * are showing, which changes as the operator works. See the /r route.
 */

/** The parts of a pass that never change after it is minted. */
export type PassRoute = { campaignId: string; cardId: string; isTest: boolean };
export type LinkMap = Partial<Record<LinkAction, string>>;

const PASS_TTL_SECONDS = 30 * 86_400;
/** Safety net only — link changes clear the entry themselves. */
export const LINKS_TTL_SECONDS = 300;

export const campaignLinksTag = (campaignId: string) => `wallet-links:${campaignId}`;

/** Thrown inside the cached lookup so that "no such pass" is never stored. */
class NoSuchPass extends Error {}

function toLinkMap(rows: { action: LinkAction | null; destination: string | null }[]): LinkMap {
  const map: LinkMap = {};
  // First row wins if a campaign somehow has two links of one type, as the old lookup did.
  for (const r of rows) if (r.action && r.destination && !(r.action in map)) map[r.action] = r.destination;
  return map;
}

/** One query: the pass, and every link of its campaign. Null when there is no such pass. */
export async function passWithLinks(serial: string): Promise<{ pass: PassRoute; links: LinkMap } | null> {
  const rows = await db
    .select({
      campaignId: passes.campaignId,
      cardId: passes.cardId,
      isTest: passes.isTest,
      action: walletLinks.action,
      destination: walletLinks.destination,
    })
    .from(passes)
    .leftJoin(walletLinks, eq(walletLinks.campaignId, passes.campaignId))
    .where(eq(passes.serial, serial));
  if (rows.length === 0) return null;
  const { campaignId, cardId, isTest } = rows[0];
  return { pass: { campaignId, cardId, isTest }, links: toLinkMap(rows) };
}

async function linksOf(campaignId: string): Promise<LinkMap> {
  return toLinkMap(
    await db
      .select({ action: walletLinks.action, destination: walletLinks.destination })
      .from(walletLinks)
      .where(eq(walletLinks.campaignId, campaignId)),
  );
}

/**
 * The pass and its campaign's links for a redirect, from the cache where possible.
 *
 *   both cached           → no query
 *   pass cached, links not → one query (the links), which is then cached
 *   pass not cached        → one query (pass and links together); the pass part is cached
 *                            and the links are used as read, fresh from the database
 *   the cache itself fails → the same single query, nothing stored
 *
 * So a tap never costs more than one query. `queried` says whether this call ran one —
 * for tests and logs, not for behaviour.
 */
export async function resolvePassLinks(
  serial: string,
): Promise<{ pass: PassRoute; links: LinkMap; queried: boolean } | null> {
  let fresh: LinkMap | undefined;
  let pass: PassRoute;
  try {
    pass = await unstable_cache(
      async () => {
        const found = await passWithLinks(serial);
        if (!found) throw new NoSuchPass();
        fresh = found.links;
        return found.pass;
      },
      ["wallet-pass-route", serial],
      { revalidate: PASS_TTL_SECONDS },
    )();
  } catch (err) {
    if (err instanceof NoSuchPass) return null;
    console.error("[wallet] link cache unavailable, reading the database directly:", err);
    const found = await passWithLinks(serial);
    return found && { ...found, queried: true };
  }
  if (fresh) return { pass, links: fresh, queried: true };

  let queried = false;
  try {
    const links = await unstable_cache(
      async () => {
        queried = true;
        return linksOf(pass.campaignId);
      },
      ["wallet-campaign-links", pass.campaignId],
      { revalidate: LINKS_TTL_SECONDS, tags: [campaignLinksTag(pass.campaignId)] },
    )();
    return { pass, links, queried };
  } catch (err) {
    console.error("[wallet] link cache unavailable, reading the database directly:", err);
    return { pass, links: await linksOf(pass.campaignId), queried: true };
  }
}

/**
 * Called when a pass is handed to a phone: store what its links will need, so that even
 * the holder's FIRST tap on a button finds everything cached. The database is awake at
 * that moment anyway (it has just served the pass); it may not be when they tap.
 * Never throws — warming a cache must not cost anyone their pass.
 */
export async function warmPassLinks(serial: string): Promise<void> {
  try {
    const first = await resolvePassLinks(serial);
    // A first read caches the pass but uses the links as read; a second stores the links.
    if (first?.queried) await resolvePassLinks(serial);
  } catch (err) {
    console.error("[wallet] could not warm the link cache for a pass:", err);
  }
}

/**
 * A campaign's links were just written: drop what is cached for them, now, so the very
 * next tap reads the new destination. Called by everything that writes wallet_links.
 * Never throws — a link save must not fail because a cache could not be cleared (the
 * entry then simply runs out by itself within LINKS_TTL_SECONDS).
 */
export function forgetCampaignLinks(campaignId: string): void {
  try {
    revalidateTag(campaignLinksTag(campaignId), { expire: 0 });
  } catch (err) {
    console.error("[wallet] could not clear cached links for campaign", campaignId, err);
  }
}
