import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes, walletLinks, walletUpdates, type Pass, type WalletUpdate } from "@/lib/db/schema";
import { walletConfigured } from "./config";
import { authTokenDerivable, hashToken, newSerial, passAuthToken } from "./ids";
import type { PassUpdateContent } from "./pass";
import { pushToTestPass, type TestPushOutcome } from "./push";
import type { LinkAction } from "./types";

/**
 * Who a Send update would reach right now, for one campaign. Read-only: counting never
 * touches a pass, a registration or Apple.
 *
 * A pass is in the audience when at least one device still has it registered with a push
 * token we can use — that is Apple's own condition for delivering an update. Test passes
 * are never in it. Android and web-version users have no pass, so they can't be either.
 */
export type UpdateAudience = {
  passes: number; // people: passes with at least one usable registration
  devices: number; // distinct push tokens behind those passes (one person, two iPhones = 2)
  inWallet: number; // passes Apple last told us are in a Wallet ("Still in Wallet")
  unreachable: number; // in a Wallet, but with no usable push token on file
};

export async function updateAudience(campaignId: string): Promise<UpdateAudience> {
  // Only registrations we could actually push to: a token on file, not marked dead (410).
  const usable = and(
    eq(passRegistrations.passSerial, passes.serial),
    ne(passRegistrations.pushToken, ""),
    isNull(passRegistrations.pushDeadAt),
  );
  const [row] = await db
    .select({
      passes: sql<number>`count(distinct ${passes.serial}) filter (where ${passRegistrations.id} is not null)::int`,
      devices: sql<number>`count(distinct ${passRegistrations.pushToken})::int`,
      inWallet: sql<number>`count(distinct ${passes.serial}) filter (where ${passes.status} = 'added')::int`,
      unreachable: sql<number>`count(distinct ${passes.serial}) filter (where ${passes.status} = 'added' and ${passRegistrations.id} is null)::int`,
    })
    .from(passes)
    .leftJoin(passRegistrations, usable)
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, false)));
  return row;
}

/* -------------------------------------------------------------------------------
 * Writing an update, and trying it on the operator's own phone.
 * ----------------------------------------------------------------------------- */

/** What the back of a test pass shows as its card id — it belongs to no physical card. */
export const TEST_CARD_ID = "TEST PASS";

export class UpdateError extends Error {
  constructor(
    public code: "sending" | "unknown_link" | "no_update" | "no_message" | "not_test_pass" | "no_device" | "not_configured",
    message: string,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

const placementOf = (value: string): "back" | "front" => (value === "front" ? "front" : "back");

async function updateById(id: string): Promise<WalletUpdate | null> {
  const [u] = await db.select().from(walletUpdates).where(eq(walletUpdates.id, id)).limit(1);
  return u ?? null;
}

/**
 * The update message a pass should carry right now.
 *
 * Only an operator's test pass can carry one today: it shows the unsent update it was
 * last sent as a test. For every pass a real person holds this returns null without
 * touching the database — sending to real passes is a later, separate step.
 */
export async function passUpdateContent(pass: Pick<Pass, "isTest" | "testUpdateId">): Promise<PassUpdateContent | null> {
  if (!pass.isTest || !pass.testUpdateId) return null;
  const update = await updateById(pass.testUpdateId);
  if (!update || update.status === "discarded" || !update.message?.trim()) return null;
  return { message: update.message, placement: placementOf(update.placement) };
}

/** Where a test pass's link goes when its unsent update re-points that link; else null. */
export async function testPassLinkDestination(
  pass: Pick<Pass, "isTest" | "testUpdateId">,
  action: LinkAction,
): Promise<string | null> {
  if (!pass.isTest || !pass.testUpdateId) return null;
  const update = await updateById(pass.testUpdateId);
  if (!update || update.status === "discarded") return null;
  return update.linkAction === action && update.linkDestination ? update.linkDestination : null;
}

/** The campaign's one unsent update (being written, ready, or on its way out), if any. */
export async function openUpdate(campaignId: string): Promise<WalletUpdate | null> {
  const [u] = await db
    .select()
    .from(walletUpdates)
    .where(and(eq(walletUpdates.campaignId, campaignId), inArray(walletUpdates.status, ["draft", "ready", "sending"])))
    .limit(1);
  return u ?? null;
}

export type UpdateDraftInput = {
  message: string;
  placement: "back" | "front";
  linkAction: LinkAction | null;
  linkDestination: string | null;
};

/**
 * Save the campaign's unsent update. Any change to what would go out bumps the revision,
 * which is what clears the "tested on a phone" mark. Saving reaches no phone.
 */
export async function saveUpdateDraft(campaignId: string, adminId: string, input: UpdateDraftInput): Promise<WalletUpdate> {
  if (input.linkAction) {
    const [link] = await db
      .select({ id: walletLinks.id })
      .from(walletLinks)
      .where(and(eq(walletLinks.campaignId, campaignId), eq(walletLinks.action, input.linkAction)))
      .limit(1);
    if (!link) throw new UpdateError("unknown_link", "That link isn't on this campaign's pass.");
  }

  const existing = await openUpdate(campaignId);
  if (existing?.status === "sending") throw new UpdateError("sending", "This update is being sent and can't be edited.");

  if (existing) {
    const changed =
      existing.message !== input.message ||
      placementOf(existing.placement) !== input.placement ||
      existing.linkAction !== input.linkAction ||
      existing.linkDestination !== input.linkDestination;
    if (!changed) return existing;
    const [saved] = await db
      .update(walletUpdates)
      .set({ ...input, revision: existing.revision + 1, updatedAt: new Date() })
      .where(eq(walletUpdates.id, existing.id))
      .returning();
    return saved;
  }

  const [created] = await db
    .insert(walletUpdates)
    .values({ campaignId, createdBy: adminId, ...input })
    .returning();
  return created;
}

/** True while the update has been sent to a test phone in exactly its current wording. */
export const isPhoneTested = (u: Pick<WalletUpdate, "revision" | "testedRevision">): boolean =>
  u.testedRevision !== null && u.testedRevision === u.revision;

/**
 * Mint an operator's test pass: a real pass with the web service on, built from the
 * campaign exactly like a pass handed out at a table, but flagged so it is never counted
 * and never part of an audience. The returned serial is its download link's secret.
 */
export async function createTestPass(campaignId: string): Promise<string> {
  if (!walletConfigured || !authTokenDerivable()) {
    throw new UpdateError("not_configured", "Apple Wallet signing isn't configured on this server, so it can't build a test pass.");
  }
  const serial = newSerial();
  await db.insert(passes).values({
    serial,
    cardId: TEST_CARD_ID,
    campaignId,
    authTokenHash: hashToken(passAuthToken(serial)),
    shared: true, // not the "one pass per card" kind — any number of test passes may exist
    isTest: true,
  });
  return serial;
}

export type TestPassRow = {
  serial: string;
  createdAt: Date;
  status: "created" | "added" | "removed";
  devices: number; // phones holding it that we can push to
  showingUpdate: boolean; // an unsent update is currently on it
};

/** The campaign's most recent test passes, newest first. */
export async function testPasses(campaignId: string, limit = 5): Promise<TestPassRow[]> {
  return db
    .select({
      serial: passes.serial,
      createdAt: passes.createdAt,
      status: passes.status,
      devices: sql<number>`count(${passRegistrations.id})::int`,
      showingUpdate: sql<boolean>`${passes.testUpdateId} is not null`,
    })
    .from(passes)
    .leftJoin(
      passRegistrations,
      and(
        eq(passRegistrations.passSerial, passes.serial),
        ne(passRegistrations.pushToken, ""),
        isNull(passRegistrations.pushDeadAt),
      ),
    )
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, true)))
    .groupBy(passes.serial)
    .orderBy(desc(passes.createdAt))
    .limit(limit);
}

async function testPassOf(campaignId: string, serial: string): Promise<Pass> {
  const [pass] = await db
    .select()
    .from(passes)
    .where(and(eq(passes.serial, serial), eq(passes.campaignId, campaignId), eq(passes.isTest, true)))
    .limit(1);
  if (!pass) throw new UpdateError("not_test_pass", "That isn't a test pass of this campaign.");
  return pass;
}

export type TestSendOutcome = TestPushOutcome & {
  // The phone already had exactly this wording: Apple only shows a banner when the text
  // changes, so this send updates nothing visible.
  repeat: boolean;
};

/**
 * "Send to my phone first": put the unsent update on ONE test pass and tell Apple that
 * pass changed. Nothing about any other pass is read or written.
 */
export async function sendTestUpdate(campaignId: string, serial: string): Promise<TestSendOutcome> {
  const update = await openUpdate(campaignId);
  if (!update) throw new UpdateError("no_update", "Write and save an update first.");
  if (update.status === "sending") throw new UpdateError("sending", "This update is being sent.");
  if (!update.message?.trim()) throw new UpdateError("no_message", "The update needs a message.");
  const pass = await testPassOf(campaignId, serial);

  const repeat = pass.testUpdateId === update.id && isPhoneTested(update);
  await db
    .update(passes)
    .set({ testUpdateId: update.id, contentUpdatedAt: new Date() })
    .where(and(eq(passes.serial, pass.serial), eq(passes.isTest, true)));

  const outcome = await pushToTestPass(pass.serial);
  if (outcome.devices.length === 0) {
    throw new UpdateError("no_device", "No phone has this test pass yet. Add it to Wallet first, then send.");
  }
  if (outcome.ok > 0) {
    await db
      .update(walletUpdates)
      .set({ testedRevision: update.revision, testedAt: new Date() })
      .where(eq(walletUpdates.id, update.id));
  }
  return { ...outcome, repeat };
}

/**
 * Take the unsent update back off a test pass, so the same wording can be tried again
 * (Apple shows a banner only when the text changes). Removing it shows no banner.
 */
export async function resetTestPass(campaignId: string, serial: string): Promise<TestPushOutcome> {
  const pass = await testPassOf(campaignId, serial);
  await db
    .update(passes)
    .set({ testUpdateId: null, contentUpdatedAt: new Date() })
    .where(and(eq(passes.serial, pass.serial), eq(passes.isTest, true)));
  return pushToTestPass(pass.serial);
}
