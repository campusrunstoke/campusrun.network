import { and, desc, eq, type SQL } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { leads, offerClaims, smsEntries, smsPrograms, submissions, taps, walletCampaigns, walletEvents } from "@/lib/db/schema";
import { leadsToCsv, offerClaimsToCsv, smsEntriesToCsv, submissionsToCsv, tapsToCsv, walletEventsToCsv } from "@/lib/csv";
import { offerPageSchema } from "@/lib/offer";
import { getCurrentAdmin } from "@/lib/auth/session";
import { notFromTestPass } from "@/lib/wallet/stats";

// Node runtime for postgres.js. Gated by the admin session.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LEAD_STATUSES = ["new", "contacted", "qualified", "closed"] as const;
type LeadStatus = (typeof LEAD_STATUSES)[number];

const csvResponse = (csv: string, filename: string) =>
  new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });

// GET /api/export?type=ratings|taps|leads
//   ratings/taps → filter with &e=&b=&c=   ·   leads → filter with &status=
// No filters = everything.
export async function GET(req: NextRequest) {
  if (!(await getCurrentAdmin())) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const type = sp.get("type");

  // Wallet funnel events, scoped to one campaign (§8 "hand a brand their own slice").
  if (type === "wallet") {
    const campaign = sp.get("campaign")?.trim();
    if (!campaign || !/^[0-9a-f-]{36}$/i.test(campaign)) {
      return NextResponse.json({ ok: false, error: "campaign required" }, { status: 422 });
    }
    const rows = await db
      .select()
      .from(walletEvents)
      .where(and(eq(walletEvents.campaignId, campaign), notFromTestPass(walletEvents.passSerial)))
      .orderBy(desc(walletEvents.createdAt));
    return csvResponse(walletEventsToCsv(rows), `campusrun-wallet-${campaign.slice(0, 8)}.csv`);
  }

  // Offer page responses: mode=brand (no phone numbers) or mode=internal.
  if (type === "offer") {
    const campaign = sp.get("campaign")?.trim();
    if (!campaign || !/^[0-9a-f-]{36}$/i.test(campaign)) {
      return NextResponse.json({ ok: false, error: "campaign required" }, { status: 422 });
    }
    const mode = sp.get("mode") === "internal" ? "internal" : "brand";
    const [c] = await db.select({ offerPage: walletCampaigns.offerPage, brand: walletCampaigns.brand }).from(walletCampaigns).where(eq(walletCampaigns.id, campaign)).limit(1);
    if (!c) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    const page = offerPageSchema.safeParse(c.offerPage);
    const rows = await db.select().from(offerClaims).where(and(eq(offerClaims.campaignId, campaign), notFromTestPass(offerClaims.passSerial))).orderBy(offerClaims.createdAt);
    const slug = c.brand.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    return csvResponse(
      offerClaimsToCsv(rows, page.success ? page.data.question : null, mode),
      `${slug}-offer-responses${mode === "internal" ? "-INTERNAL-with-phones" : ""}.csv`,
    );
  }

  // Giveaway entries: mode=brand (no phone numbers — safe to send) or mode=internal.
  if (type === "sms") {
    const program = sp.get("program")?.trim();
    if (!program || !/^[0-9a-f-]{36}$/i.test(program)) {
      return NextResponse.json({ ok: false, error: "program required" }, { status: 422 });
    }
    const mode = sp.get("mode") === "internal" ? "internal" : "brand";
    const [p] = await db.select().from(smsPrograms).where(eq(smsPrograms.id, program)).limit(1);
    if (!p) return NextResponse.json({ ok: false, error: "not found" }, { status: 404 });
    const rows = await db.select().from(smsEntries).where(eq(smsEntries.programId, program)).orderBy(smsEntries.enteredAt);
    return csvResponse(
      smsEntriesToCsv(rows, p.question, mode),
      `${p.keyword.toLowerCase()}-entries${mode === "internal" ? "-INTERNAL-with-phones" : ""}.csv`,
    );
  }

  // Intake leads are their own shape (no e/b/c attribution) — handled separately.
  if (type === "leads") {
    const raw = sp.get("status")?.trim();
    const status = LEAD_STATUSES.includes(raw as LeadStatus) ? (raw as LeadStatus) : null;
    const rows = await db
      .select()
      .from(leads)
      .where(status ? eq(leads.status, status) : undefined)
      .orderBy(desc(leads.createdAt));
    return csvResponse(
      leadsToCsv(rows),
      status ? `campusrun-leads-${status}.csv` : "campusrun-leads.csv",
    );
  }

  const isTaps = type === "taps";
  const e = sp.get("e")?.trim() || null;
  const b = sp.get("b")?.trim() || null;
  const c = sp.get("c")?.trim() || null;

  const table = isTaps ? taps : submissions;
  const conditions: SQL[] = [];
  if (e) conditions.push(eq(table.eventId, e));
  if (b) conditions.push(eq(table.brand, b));
  if (c) conditions.push(eq(table.cardNumber, c));
  const where = conditions.length ? and(...conditions) : undefined;

  let csv: string;
  if (isTaps) {
    const rows = await db.select().from(taps).where(where).orderBy(desc(taps.createdAt));
    csv = tapsToCsv(rows);
  } else {
    const rows = await db
      .select()
      .from(submissions)
      .where(where)
      .orderBy(desc(submissions.createdAt));
    csv = submissionsToCsv(rows);
  }

  const label = [isTaps ? "taps" : null, b, e, c && `card-${c}`].filter(Boolean).join("-");
  const filename = label ? `campusrun-${label}.csv` : "campusrun-submissions.csv";

  return csvResponse(csv, filename);
}
