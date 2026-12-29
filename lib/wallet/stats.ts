import { and, desc, eq, gte, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/lib/db";
import { campaignWithoutArtwork } from "./campaign-columns";
import { offerClaims, passes, smsEntries, smsPrograms, walletCampaigns, walletCards, walletEvents } from "@/lib/db/schema";

/**
 * Every dashboard number (§6), computed straight off wallet_events so the dashboard
 * and the CSV can never disagree. All per-campaign — client logins later just scope
 * these same queries.
 */

/**
 * Anything written by an operator's test pass is never part of a campaign's numbers.
 * Test passes don't log events in the first place; this is the second lock on the same
 * door, and it also keeps out anything a test pass wrote before that rule existed.
 * `serial` is the row's pass serial; rows with no pass (a tap that got the web version,
 * an "update sent" entry) are kept.
 */
export const notFromTestPass = (serial: AnyColumn) =>
  sql`not exists (select 1 from passes tp where tp.serial = ${serial} and tp.is_test)`;

/** One campaign's events, without its test passes. */
const eventsOf = (campaignId: string) => and(eq(walletEvents.campaignId, campaignId), notFromTestPass(walletEvents.passSerial));

export type Funnel = {
  taps: number; // raw tap events (double-taps count)
  people: number; // distinct cards tapped = distinct people reached
  passesAdded: number;
  clicks: number; // raw click events
  clickers: number; // distinct passes that clicked at least once
  redemptions: number; // one per pass, guarded at write time
};

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);

/**
 * Conversion at each funnel step (§6). Every rate uses PEOPLE REACHED (distinct cards
 * tapped) as the denominator: a web-coupon user can click or redeem without ever
 * adding a pass, so "redemptions ÷ passes" could exceed 100% and mislead. Against
 * people, every step is an honest "% of everyone who tapped".
 */
export function conversions(f: Funnel) {
  return {
    tapToPass: pct(f.passesAdded, f.people),
    tapToClick: pct(f.clickers, f.people),
    tapToRedemption: pct(f.redemptions, f.people),
  };
}

/**
 * People are counted by PASS, not by card: on a shared table card every phone gets its
 * own pass, and on a personal card the card's one pass is the person — so the same
 * formula is right for both. "Added to Wallet" counts phones by Apple's device id, so
 * someone who somehow ends up with two passes still counts once.
 */
const funnelSelect = {
  taps: sql<number>`count(*) filter (where type = 'tap')::int`,
  people: sql<number>`count(distinct pass_serial) filter (where type = 'tap')::int`,
  passesAdded: sql<number>`count(distinct coalesce(device_library_id, pass_serial)) filter (where type = 'pass_added')::int`,
  clicks: sql<number>`count(*) filter (where type = 'click')::int`,
  clickers: sql<number>`count(distinct pass_serial) filter (where type = 'click')::int`,
  redemptions: sql<number>`count(*) filter (where type = 'redemption')::int`,
};

const EMPTY_FUNNEL: Funnel = { taps: 0, people: 0, passesAdded: 0, clicks: 0, clickers: 0, redemptions: 0 };

export async function campaignFunnel(campaignId: string, since?: Date): Promise<Funnel> {
  const where = since
    ? and(eventsOf(campaignId), gte(walletEvents.createdAt, since))
    : eventsOf(campaignId);
  const [row] = await db.select(funnelSelect).from(walletEvents).where(where);
  return row;
}

/** Cross-campaign list with headline numbers (§6 cross-campaign). */
export async function campaignHeadlines() {
  // A list of every campaign: never with their artwork, which is megabytes per row.
  const campaigns = await db.select(campaignWithoutArtwork).from(walletCampaigns).orderBy(desc(walletCampaigns.createdAt));
  const stats = await db
    .select({ campaignId: walletEvents.campaignId, ...funnelSelect })
    .from(walletEvents)
    .where(notFromTestPass(walletEvents.passSerial))
    .groupBy(walletEvents.campaignId);
  const cards = await db
    .select({ campaignId: walletCards.campaignId, count: sql<number>`count(*)::int` })
    .from(walletCards)
    .groupBy(walletCards.campaignId);

  const byId = new Map(stats.map((s) => [s.campaignId, s]));
  const cardsById = new Map(cards.map((c) => [c.campaignId, c.count]));
  return campaigns.map((c) => {
    const f: Funnel = byId.get(c.id) ?? EMPTY_FUNNEL;
    return { campaign: c, funnel: f, conv: conversions(f), cards: cardsById.get(c.id) ?? 0 };
  });
}

export async function deviceSplit(campaignId: string) {
  return db
    .select({ device: walletEvents.deviceType, count: sql<number>`count(*)::int` })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "tap")))
    .groupBy(walletEvents.deviceType);
}

/** Taps per link, plus how many different passes (people) tapped it — repeats inflate count, not people. */
export async function clicksByAction(campaignId: string) {
  return db
    .select({
      action: walletEvents.action,
      count: sql<number>`count(*)::int`,
      people: sql<number>`count(distinct pass_serial)::int`,
    })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "click")))
    .groupBy(walletEvents.action)
    .orderBy(desc(sql`count(*)`));
}

export async function redemptionsByStore(campaignId: string, since?: Date) {
  const where = since
    ? and(eventsOf(campaignId), eq(walletEvents.type, "redemption"), gte(walletEvents.createdAt, since))
    : and(eventsOf(campaignId), eq(walletEvents.type, "redemption"));
  return db
    .select({
      store: sql<string>`coalesce(store_name, '(unknown)')`,
      count: sql<number>`count(*)::int`,
      amount: sql<number>`coalesce(sum(amount), 0)::float`,
    })
    .from(walletEvents)
    .where(where)
    .groupBy(sql`coalesce(store_name, '(unknown)')`)
    .orderBy(desc(sql`count(*)`));
}

export async function redemptionsByMethod(campaignId: string) {
  return db
    .select({ method: walletEvents.method, count: sql<number>`count(*)::int` })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "redemption")))
    .groupBy(walletEvents.method);
}

/**
 * Every activation so far is in Southern California, so hour-of-day and day-of-week
 * read in Pacific time — "the booth peaked at 2pm", not "21:00 UTC". Inlined as a raw
 * literal (not a bind parameter) so SELECT and GROUP BY are the identical expression.
 */
export const REPORT_TZ = "America/Los_Angeles";
const local = sql.raw(`(created_at at time zone '${REPORT_TZ}')`);

/** Redemptions by hour of day (0–23) and day of week (0=Sun…6=Sat), in Pacific time. */
export async function redemptionsByHour(campaignId: string) {
  return db
    .select({ hour: sql<number>`extract(hour from ${local})::int`, count: sql<number>`count(*)::int` })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "redemption")))
    .groupBy(sql`extract(hour from ${local})`)
    .orderBy(sql`extract(hour from ${local})`);
}

export async function redemptionsByDow(campaignId: string) {
  return db
    .select({ dow: sql<number>`extract(dow from ${local})::int`, count: sql<number>`count(*)::int` })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "redemption")))
    .groupBy(sql`extract(dow from ${local})`)
    .orderBy(sql`extract(dow from ${local})`);
}

/** Passes still installed vs removed (§6) — from pass state, not events. */
export async function passInstallState(campaignId: string) {
  const [row] = await db
    .select({
      created: sql<number>`count(*) filter (where status = 'created')::int`,
      installed: sql<number>`count(*) filter (where status = 'added')::int`,
      removed: sql<number>`count(*) filter (where status = 'removed')::int`,
      redeemed: sql<number>`count(*) filter (where redeemed_at is not null)::int`,
    })
    .from(passes)
    // An operator's own test pass is never part of a campaign's numbers.
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, false)));
  return row;
}

/**
 * Taps per hour (§6 time-series, "so I can see the booth's peak"). Buckets by the hour
 * (whole-hour offsets, so UTC buckets line up with Pacific hours) over the campaign's whole tap history; the chart picks the window to show.
 */
export async function tapsByHour(campaignId: string) {
  return db
    .select({
      bucket: sql<string>`date_trunc('hour', created_at)`,
      count: sql<number>`count(*)::int`,
    })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "tap")))
    .groupBy(sql`date_trunc('hour', created_at)`)
    .orderBy(sql`date_trunc('hour', created_at)`);
}

export async function recentEvents(campaignId: string, limit = 200) {
  return db
    .select()
    .from(walletEvents)
    .where(eventsOf(campaignId))
    .orderBy(desc(walletEvents.createdAt))
    .limit(limit);
}

/** Scans and people per card — which spots on the table (or which handouts) worked best. */
export async function cardLeaderboard(campaignId: string) {
  return db
    .select({
      cardId: walletEvents.cardId,
      scans: sql<number>`count(*)::int`,
      people: sql<number>`count(distinct pass_serial)::int`,
    })
    .from(walletEvents)
    .where(and(eventsOf(campaignId), eq(walletEvents.type, "tap")))
    .groupBy(walletEvents.cardId)
    .orderBy(desc(sql`count(*)`));
}

/**
 * Text-giveaway results for a wallet campaign (any giveaway linked to it): entries,
 * answers, and how many entries carried a pass's code — so they tie back to the funnel.
 */
export async function giveawayStats(campaignId: string) {
  const [row] = await db
    .select({
      programs: sql<number>`count(distinct ${smsPrograms.id})::int`,
      entries: sql<number>`count(${smsEntries.id})::int`,
      answered: sql<number>`count(${smsEntries.answer})::int`,
      fromPass: sql<number>`count(${smsEntries.passSerial})::int`,
    })
    .from(smsPrograms)
    .leftJoin(smsEntries, eq(smsEntries.programId, smsPrograms.id))
    .where(eq(smsPrograms.walletCampaignId, campaignId));
  return row.programs > 0 ? row : null;
}

/** Offer page results: who answered the question, left a number, and opted in to texts. */
export async function offerStats(campaignId: string) {
  const [row] = await db
    .select({
      responses: sql<number>`count(*)::int`,
      answered: sql<number>`count(answer)::int`,
      phones: sql<number>`count(phone)::int`,
      optIns: sql<number>`count(*) filter (where sms_opt_in)::int`,
    })
    .from(offerClaims)
    .where(and(eq(offerClaims.campaignId, campaignId), notFromTestPass(offerClaims.passSerial)));
  return row;
}
