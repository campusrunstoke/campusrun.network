import { and, desc, eq, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  passRegistrations,
  passes,
  walletCampaigns,
  walletLinks,
  walletUpdateDeliveries,
  walletUpdatePasses,
  walletUpdates,
  type Pass,
  type WalletCampaign,
  type WalletUpdate,
  type WalletUpdatePass,
} from "@/lib/db/schema";
import type { DesignSave } from "@/lib/validation";
import { walletConfigured } from "./config";
import { campaignLinks, logEvent } from "./events";
import { forgetCampaignLinks } from "./link-cache";
import { authTokenDerivable, hashToken, newTestSerial, passAuthToken, testPassCutoff, testPassExpired } from "./ids";
import { bannerState, bannerWillShow, type BannerState, type FeaturedLink, type PassUpdateContent } from "./pass";
import {
  LiveSendingOffError,
  liveSendingEnabled,
  pushToTestPass,
  pushToUpdateAudience,
  type PushSummary,
  type TestPushOutcome,
} from "./push";
import {
  applyStagedPass,
  campaignDesignFields,
  campaignDesignLinks,
  liveFingerprint,
  stagedCampaignColumns,
  stagedFields,
  stagedLinkRows,
} from "./staged";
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
 * Updates: written, staged, tested, locked into Standby, pushed.
 *
 * The rule everything here keeps: a draft, a tested update and a Standby update exist
 * only in wallet_updates / wallet_update_passes. The live campaign row, its links and
 * every pass a person holds are read but never written — until an update is pushed.
 * ----------------------------------------------------------------------------- */

/** What the back of a test pass shows as its card id — it belongs to no physical card. */
export const TEST_CARD_ID = "TEST PASS";

export type UpdateErrorCode =
  | "not_found"
  | "locked" // not a draft, so it can't be edited
  | "unknown_link"
  | "links_in_staged_pass"
  | "nothing_to_send"
  | "not_tested"
  | "not_standby"
  | "busy"
  | "live_off"
  | "not_test_pass"
  | "no_device"
  | "no_banner"
  | "not_configured";

export class UpdateError extends Error {
  constructor(
    public code: UpdateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

/** The HTTP status an UpdateError should be reported with. */
export const updateErrorStatus = (code: UpdateErrorCode): number =>
  code === "not_found" ? 404 : code === "live_off" ? 403 : code === "not_configured" ? 503 : 409;

const placementOf = (value: string | null | undefined): "back" | "front" => (value === "front" ? "front" : "back");

/** True while the update has been sent to a test phone in exactly its current form. */
export const isPhoneTested = (u: Pick<WalletUpdate, "revision" | "testedRevision">): boolean =>
  u.testedRevision !== null && u.testedRevision === u.revision;

/** An update that would change nothing has nothing to test, lock or push. */
export const hasContent = (u: Pick<WalletUpdate, "message" | "linkAction" | "linkDestination">, staged: boolean): boolean =>
  Boolean(u.message?.trim()) || staged || Boolean(u.linkAction && u.linkDestination);

async function updateOf(campaignId: string, updateId: string): Promise<WalletUpdate> {
  const [u] = await db
    .select()
    .from(walletUpdates)
    .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.campaignId, campaignId)))
    .limit(1);
  if (!u || u.status === "discarded") throw new UpdateError("not_found", "That update doesn't exist on this campaign.");
  return u;
}

async function draftOf(campaignId: string, updateId: string): Promise<WalletUpdate> {
  const u = await updateOf(campaignId, updateId);
  if (u.status !== "draft") {
    throw new UpdateError(
      "locked",
      u.status === "standby" ? "This update is locked in Standby. Unlock it to edit." : "This update has been sent and can't be changed.",
    );
  }
  return u;
}

/** An update's staged pass, if it has one. Loads the artwork — use only when it's needed. */
export async function stagedPassOf(updateId: string): Promise<WalletUpdatePass | null> {
  const [row] = await db.select().from(walletUpdatePasses).where(eq(walletUpdatePasses.updateId, updateId)).limit(1);
  return row ?? null;
}

async function hasStagedPass(updateId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: walletUpdatePasses.updateId })
    .from(walletUpdatePasses)
    .where(eq(walletUpdatePasses.updateId, updateId))
    .limit(1);
  return Boolean(row);
}

export type UpdateRow = WalletUpdate & {
  staged: boolean; // carries its own copy of the pass design
  baseFingerprint: string | null; // the live pass's fingerprint when that copy was taken
  stagedFields: unknown; // the staged pass's wording, when it has one
};

/** A campaign's updates, newest first, without discarded ones and without any artwork. */
export async function listUpdates(campaignId: string): Promise<UpdateRow[]> {
  const rows = await db
    .select({
      update: walletUpdates,
      stagedId: walletUpdatePasses.updateId,
      baseFingerprint: walletUpdatePasses.baseFingerprint,
      stagedFields: walletUpdatePasses.fields,
    })
    .from(walletUpdates)
    .leftJoin(walletUpdatePasses, eq(walletUpdatePasses.updateId, walletUpdates.id))
    .where(and(eq(walletUpdates.campaignId, campaignId), ne(walletUpdates.status, "discarded")))
    .orderBy(desc(walletUpdates.createdAt));
  return rows.map((r) => ({
    ...r.update,
    staged: r.stagedId !== null,
    baseFingerprint: r.baseFingerprint,
    stagedFields: r.stagedId !== null ? r.stagedFields : null,
  }));
}

/* ------------------------------ will a banner show? ------------------------------ */

type BannerCampaign = Pick<WalletCampaign, "secondaryValue" | "updateMessage" | "updatePlacement">;
type BannerUpdate = Pick<WalletUpdate, "message" | "placement">;

/**
 * What a pass says in its banner fields once this update is on it. `fields` is the
 * update's staged wording when it has its own pass; the footer line comes from there.
 * An update with no message leaves whatever message is already live in place, exactly
 * as the pass builder does.
 */
export function updateBannerState(campaign: BannerCampaign, update: BannerUpdate, fields: unknown): BannerState {
  const staged = fields ? stagedFields({ fields }) : null;
  const message = update.message?.trim();
  return bannerState(
    staged ? { ...campaign, secondaryValue: staged.secondaryValue } : campaign,
    message ? { message, placement: placementOf(update.placement) } : undefined,
  );
}

/**
 * True when this update has a banner message that no pass holder would see as a banner:
 * the live pass already says exactly that, in the same place. Wallet only announces a
 * change, so pushing it would update passes silently. An update with no message is
 * silent on purpose and is never flagged.
 */
export function bannerWouldBeSilent(campaign: BannerCampaign, update: BannerUpdate, fields: unknown): boolean {
  if (!update.message?.trim()) return false;
  return !bannerWillShow(bannerState(campaign), updateBannerState(campaign, update, fields));
}

const NO_BANNER_MESSAGE =
  "The live pass already says exactly this, in the same place, so Apple won't show a banner for it. Change the wording, or confirm you want it to go out without a banner.";

async function stagedFieldsOf(updateId: string): Promise<unknown> {
  const [row] = await db.select({ fields: walletUpdatePasses.fields }).from(walletUpdatePasses).where(eq(walletUpdatePasses.updateId, updateId)).limit(1);
  return row?.fields ?? null;
}

async function bannerCampaign(campaignId: string): Promise<BannerCampaign> {
  const [campaign] = await db
    .select({ secondaryValue: walletCampaigns.secondaryValue, updateMessage: walletCampaigns.updateMessage, updatePlacement: walletCampaigns.updatePlacement })
    .from(walletCampaigns)
    .where(eq(walletCampaigns.id, campaignId))
    .limit(1);
  if (!campaign) throw new UpdateError("not_found", "That campaign doesn't exist.");
  return campaign;
}

/** Start a new, empty draft. A campaign can have any number. */
export async function createUpdate(campaignId: string, adminId: string, label?: string | null): Promise<WalletUpdate> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(walletUpdates)
    .where(eq(walletUpdates.campaignId, campaignId));
  const [created] = await db
    .insert(walletUpdates)
    .values({ campaignId, createdBy: adminId, label: label?.trim() || `Update ${n + 1}` })
    .returning();
  return created;
}

export type UpdateEdit = {
  label: string | null;
  message: string | null;
  placement: "back" | "front";
  linkAction: LinkAction | null;
  linkDestination: string | null;
};

/**
 * Edit a draft's banner, placement, name and quick link swap. Anything that changes what
 * would go out bumps the revision — which is what clears the "tested on a phone" mark.
 * Renaming doesn't. Reaches no phone and no live data.
 */
export async function editUpdate(campaignId: string, updateId: string, input: UpdateEdit): Promise<WalletUpdate> {
  const existing = await draftOf(campaignId, updateId);

  if (input.linkAction) {
    // Once an update carries its own copy of the pass, its links are edited there.
    if (await hasStagedPass(updateId)) {
      throw new UpdateError("links_in_staged_pass", "This update has its own pass design — change the link there.");
    }
    const [link] = await db
      .select({ id: walletLinks.id })
      .from(walletLinks)
      .where(and(eq(walletLinks.campaignId, campaignId), eq(walletLinks.action, input.linkAction)))
      .limit(1);
    if (!link) throw new UpdateError("unknown_link", "That link isn't on this campaign's pass.");
  }

  const changed =
    (existing.message ?? null) !== input.message ||
    placementOf(existing.placement) !== input.placement ||
    existing.linkAction !== input.linkAction ||
    existing.linkDestination !== input.linkDestination;
  const renamed = (existing.label ?? null) !== input.label;
  if (!changed && !renamed) return existing;

  const [saved] = await db
    .update(walletUpdates)
    .set({ ...input, revision: changed ? existing.revision + 1 : existing.revision, updatedAt: new Date() })
    .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.status, "draft")))
    .returning();
  if (!saved) throw new UpdateError("locked", "This update was locked while you were editing it.");
  return saved;
}

/**
 * Lock a tested draft into Standby: read-only, queued, ready to push on demand. Only an
 * update that was sent to a test phone in exactly its current form can be locked — and
 * one whose banner would never show only when the operator says that is intended.
 */
export async function lockUpdate(
  campaignId: string,
  updateId: string,
  { allowNoBanner = false }: { allowNoBanner?: boolean } = {},
): Promise<WalletUpdate> {
  const u = await draftOf(campaignId, updateId);
  if (!hasContent(u, await hasStagedPass(updateId))) {
    throw new UpdateError("nothing_to_send", "This update doesn't change anything yet.");
  }
  if (!isPhoneTested(u)) {
    throw new UpdateError("not_tested", "Send it to your phone first. Only an update tested in its current form can go to Standby.");
  }
  // A message identical to what the live pass already says would go out with no banner.
  if (!allowNoBanner && bannerWouldBeSilent(await bannerCampaign(campaignId), u, await stagedFieldsOf(updateId))) {
    throw new UpdateError("no_banner", NO_BANNER_MESSAGE);
  }
  const [locked] = await db
    .update(walletUpdates)
    .set({ status: "standby", updatedAt: new Date() })
    // The revision in the WHERE means an edit landing at the same moment can't slip an
    // untested version into Standby.
    .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.status, "draft"), eq(walletUpdates.revision, u.revision)))
    .returning();
  if (!locked) throw new UpdateError("locked", "This update changed while it was being locked. Check it and try again.");
  return locked;
}

/** Back to a draft. Unlocking clears the tested mark: it has to be re-tested to go back. */
export async function unlockUpdate(campaignId: string, updateId: string): Promise<WalletUpdate> {
  const [unlocked] = await db
    .update(walletUpdates)
    .set({ status: "draft", revision: sql`${walletUpdates.revision} + 1`, updatedAt: new Date() })
    .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.campaignId, campaignId), eq(walletUpdates.status, "standby")))
    .returning();
  if (!unlocked) throw new UpdateError("not_standby", "Only an update in Standby can be unlocked.");
  return unlocked;
}

/** Drop a draft or Standby update. A sent update is history and stays. */
export async function discardUpdate(campaignId: string, updateId: string): Promise<void> {
  const [gone] = await db
    .update(walletUpdates)
    .set({ status: "discarded", updatedAt: new Date() })
    .where(
      and(
        eq(walletUpdates.id, updateId),
        eq(walletUpdates.campaignId, campaignId),
        inArray(walletUpdates.status, ["draft", "ready", "standby"]),
      ),
    )
    .returning({ id: walletUpdates.id });
  if (!gone) throw new UpdateError("locked", "Only a draft or Standby update can be discarded.");
  await db.delete(walletUpdatePasses).where(eq(walletUpdatePasses.updateId, updateId));
}

/* ------------------------------ the staged pass ------------------------------ */

/**
 * Make sure a draft has its own copy of the pass, taking one from the live campaign the
 * first time. Copying reads the campaign; it never writes to it.
 */
async function ensureStagedPass(campaign: WalletCampaign, updateId: string): Promise<void> {
  if (await hasStagedPass(updateId)) return;
  const links = await db.select().from(walletLinks).where(eq(walletLinks.campaignId, campaign.id));
  await db
    .insert(walletUpdatePasses)
    .values({
      updateId,
      design: campaign.design,
      fields: campaignDesignFields(campaign),
      links: campaignDesignLinks(links),
      backgroundPng: campaign.backgroundPng,
      stripPng: campaign.stripPng,
      logoPng: campaign.logoPng,
      iconPng: campaign.iconPng,
      posterBoard: campaign.posterBoard,
      artwork2xPng: campaign.artwork2xPng,
      artwork1xPng: campaign.artwork1xPng,
      primaryLogoPng: campaign.primaryLogoPng,
      primaryLogo2xPng: campaign.primaryLogo2xPng,
      primaryLogo1xPng: campaign.primaryLogo1xPng,
      baseFingerprint: liveFingerprint(campaign, links),
    })
    .onConflictDoNothing();
}

async function bumpRevision(updateId: string): Promise<void> {
  await db
    .update(walletUpdates)
    .set({ revision: sql`${walletUpdates.revision} + 1`, updatedAt: new Date() })
    .where(eq(walletUpdates.id, updateId));
}

/** The designer's save, aimed at an update's staged pass instead of the live campaign. */
export async function saveStagedDesign(campaign: WalletCampaign, updateId: string, save: DesignSave): Promise<void> {
  const update = await draftOf(campaign.id, updateId);
  await ensureStagedPass(campaign, updateId);
  await db
    .update(walletUpdatePasses)
    .set({ design: save.design, fields: save.fields, links: save.links, updatedAt: new Date() })
    .where(eq(walletUpdatePasses.updateId, updateId));
  // The staged pass owns the links now, so a quick link swap no longer applies.
  if (update.linkAction || update.linkDestination) {
    await db.update(walletUpdates).set({ linkAction: null, linkDestination: null }).where(eq(walletUpdates.id, updateId));
  }
  await bumpRevision(updateId);
}

export type StagedArtwork = Partial<
  Pick<
    WalletUpdatePass,
    | "backgroundPng" | "stripPng" | "logoPng" | "iconPng"
    | "posterBoard" | "artwork2xPng" | "artwork1xPng"
    | "primaryLogoPng" | "primaryLogo2xPng" | "primaryLogo1xPng"
  >
>;

/** The designer's artwork export, aimed at an update's staged pass. */
export async function saveStagedArtwork(campaign: WalletCampaign, updateId: string, artwork: StagedArtwork): Promise<void> {
  await draftOf(campaign.id, updateId);
  await ensureStagedPass(campaign, updateId);
  await db
    .update(walletUpdatePasses)
    .set({ ...artwork, updatedAt: new Date() })
    .where(eq(walletUpdatePasses.updateId, updateId));
  await bumpRevision(updateId);
}

/** Drop a draft's copy of the pass: the update goes back to changing only the banner. */
export async function clearStagedPass(campaignId: string, updateId: string): Promise<void> {
  await draftOf(campaignId, updateId);
  const removed = await db
    .delete(walletUpdatePasses)
    .where(eq(walletUpdatePasses.updateId, updateId))
    .returning({ id: walletUpdatePasses.updateId });
  if (removed.length) await bumpRevision(updateId);
}

/* ------------------------- what a given pass is built from ------------------------- */

/** The update a test pass is showing, if it is showing one that still exists. */
async function testPassUpdate(pass: Pick<Pass, "isTest" | "testUpdateId">): Promise<WalletUpdate | null> {
  if (!pass.isTest || !pass.testUpdateId) return null;
  const [u] = await db.select().from(walletUpdates).where(eq(walletUpdates.id, pass.testUpdateId)).limit(1);
  return u && u.status !== "discarded" ? u : null;
}

export type PassBuildInputs = {
  campaign: WalletCampaign;
  links: FeaturedLink[];
  // undefined → the pass builder uses the campaign's live message.
  update: PassUpdateContent | undefined;
};

/**
 * Everything a pass is built from.
 *
 * A pass a person holds — and every new tap — is built from the live campaign and its
 * live links, full stop: drafts, tested and Standby updates are never consulted.
 *
 * Only an operator's test pass differs: it is built from the update it was last sent as a
 * test — that update's staged pass design, links and banner — so the exact result can be
 * checked on a phone before anything is pushed.
 */
export async function passBuildInputs(
  pass: Pick<Pass, "isTest" | "testUpdateId">,
  campaign: WalletCampaign,
): Promise<PassBuildInputs> {
  const update = await testPassUpdate(pass);
  if (!update) return { campaign, links: await campaignLinks(campaign.id), update: undefined };

  const staged = await stagedPassOf(update.id);
  const stagedLinks = staged ? stagedLinkRows(staged) : null;
  const message = update.message?.trim();
  return {
    campaign: applyStagedPass(campaign, staged),
    links: stagedLinks ?? (await campaignLinks(campaign.id)),
    update: message ? { message, placement: placementOf(update.placement) } : undefined,
  };
}

/**
 * Where a test pass's link goes under the update it is showing: the staged pass's link if
 * the update has one, else its quick link swap. Null = use the live link. Always null for
 * a pass a person holds.
 */
export async function testPassLinkDestination(
  pass: Pick<Pass, "isTest" | "testUpdateId">,
  action: LinkAction,
): Promise<string | null> {
  const update = await testPassUpdate(pass);
  if (!update) return null;
  const staged = await stagedPassOf(update.id);
  const stagedLinks = staged ? stagedLinkRows(staged) : null;
  if (stagedLinks) return stagedLinks.find((l) => l.action === action)?.destination ?? null;
  return update.linkAction === action && update.linkDestination ? update.linkDestination : null;
}

/* ---------------------------------- test passes ---------------------------------- */

/**
 * Mint an operator's test pass: a real pass with the web service on, built from the
 * campaign exactly like a pass handed out at a table, but flagged so it is never counted
 * and never part of an audience. The returned serial is its download link's secret.
 * It is good for TEST_PASS_TTL_DAYS; making one also clears out the ones that ran out.
 */
export async function createTestPass(campaignId: string): Promise<string> {
  if (!walletConfigured || !authTokenDerivable()) {
    throw new UpdateError("not_configured", "Apple Wallet signing isn't configured on this server, so it can't build a test pass.");
  }
  await forgetExpiredTestPasses(campaignId);
  const serial = newTestSerial();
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

/**
 * Housekeeping for test passes past their time: drop the phones registered to them, so
 * no push token is kept for a pass that can no longer be used. Touches test passes of
 * this campaign only; the pass rows stay, which keeps them recognisable as test passes.
 */
async function forgetExpiredTestPasses(campaignId: string): Promise<void> {
  const expired = db
    .select({ serial: passes.serial })
    .from(passes)
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, true), lte(passes.createdAt, testPassCutoff())));
  await db.delete(passRegistrations).where(inArray(passRegistrations.passSerial, expired));
}

export type TestPassRow = {
  serial: string;
  createdAt: Date;
  status: "created" | "added" | "removed";
  devices: number; // phones holding it that we can push to
  showing: string | null; // the update currently on it, if any
};

/** The campaign's most recent test passes that are still good, newest first. */
export async function testPasses(campaignId: string, limit = 5): Promise<TestPassRow[]> {
  return db
    .select({
      serial: passes.serial,
      createdAt: passes.createdAt,
      status: passes.status,
      devices: sql<number>`count(${passRegistrations.id})::int`,
      showing: passes.testUpdateId,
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
    .where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, true), gt(passes.createdAt, testPassCutoff())))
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
  if (testPassExpired(pass)) throw new UpdateError("not_test_pass", "That test pass has expired. Make a new one.");
  return pass;
}

export type TestSendOutcome = TestPushOutcome & {
  // The test pass already said exactly this, in the same place: Apple only shows a
  // banner when the text changes, so this send shows none.
  noBanner: boolean;
  passes: number; // test passes this send went to
};

/** What a test pass says in its banner fields right now: the update on it, else the live pass. */
async function testPassBannerState(campaign: BannerCampaign, pass: Pick<Pass, "isTest" | "testUpdateId">): Promise<BannerState> {
  const showing = await testPassUpdate(pass);
  return showing ? updateBannerState(campaign, showing, await stagedFieldsOf(showing.id)) : bannerState(campaign);
}

async function testableUpdate(campaignId: string, updateId: string): Promise<WalletUpdate> {
  const update = await updateOf(campaignId, updateId);
  if (update.status !== "draft" && update.status !== "standby") {
    throw new UpdateError("locked", "Only a draft or Standby update can be sent to a test phone.");
  }
  if (!hasContent(update, await hasStagedPass(updateId))) {
    throw new UpdateError("nothing_to_send", "This update doesn't change anything yet.");
  }
  return update;
}

/** Put one update on one test pass and tell Apple that pass changed. */
async function putOnTestPass(campaign: BannerCampaign, update: WalletUpdate, pass: Pass): Promise<TestSendOutcome> {
  const fields = await stagedFieldsOf(update.id);
  const noBanner =
    Boolean(update.message?.trim()) &&
    !bannerWillShow(await testPassBannerState(campaign, pass), updateBannerState(campaign, update, fields));
  await db
    .update(passes)
    .set({ testUpdateId: update.id, contentUpdatedAt: new Date() })
    .where(and(eq(passes.serial, pass.serial), eq(passes.isTest, true)));
  return { ...(await pushToTestPass(pass.serial)), noBanner, passes: 1 };
}

async function markTested(update: WalletUpdate): Promise<void> {
  await db
    .update(walletUpdates)
    .set({ testedRevision: update.revision, testedAt: new Date() })
    // Only if it wasn't edited while the push was in flight.
    .where(and(eq(walletUpdates.id, update.id), eq(walletUpdates.revision, update.revision)));
}

/**
 * "Send to my phone": put ONE update — a draft or one in Standby — on ONE test pass and
 * tell Apple that pass changed. The phone then downloads a pass built from that update's
 * staged design, links and banner. Nothing about any other pass, or the live campaign,
 * is read for writing or written.
 */
export async function sendTestUpdate(campaignId: string, updateId: string, serial: string): Promise<TestSendOutcome> {
  const update = await testableUpdate(campaignId, updateId);
  const pass = await testPassOf(campaignId, serial);
  const outcome = await putOnTestPass(await bannerCampaign(campaignId), update, pass);
  if (outcome.devices.length === 0) {
    throw new UpdateError("no_device", "No phone has this test pass yet. Add it to Wallet first, then send.");
  }
  if (outcome.ok > 0) await markTested(update);
  return outcome;
}

/**
 * "Send test push": the same, to EVERY test pass of this campaign that is on a phone —
 * yours and a teammate's, say. Still only test passes: each one goes through the same
 * test-only push as a single send.
 */
export async function sendTestUpdateToAll(campaignId: string, updateId: string): Promise<TestSendOutcome> {
  const update = await testableUpdate(campaignId, updateId);
  const onPhones = (await testPasses(campaignId, 25)).filter((p) => p.devices > 0);
  if (onPhones.length === 0) {
    throw new UpdateError("no_device", "No phone has a test pass yet. Add one to Wallet first, then send.");
  }
  const campaign = await bannerCampaign(campaignId);
  const total: TestSendOutcome = { ok: 0, gone: 0, failed: 0, devices: [], noBanner: true, passes: 0 };
  for (const row of onPhones) {
    const one = await putOnTestPass(campaign, update, await testPassOf(campaignId, row.serial));
    total.ok += one.ok;
    total.gone += one.gone;
    total.failed += one.failed;
    total.devices.push(...one.devices);
    total.noBanner = total.noBanner && one.noBanner; // flagged only if no phone will see one
    total.passes += 1;
  }
  if (total.ok > 0) await markTested(update);
  return total;
}

/**
 * Take whatever update is on a test pass back off, returning it to the live pass, so the
 * same update can be tried again (Apple shows a banner only when the message changes).
 */
export async function resetTestPass(campaignId: string, serial: string): Promise<TestPushOutcome> {
  const pass = await testPassOf(campaignId, serial);
  await db
    .update(passes)
    .set({ testUpdateId: null, contentUpdatedAt: new Date() })
    .where(and(eq(passes.serial, pass.serial), eq(passes.isTest, true)));
  return pushToTestPass(pass.serial);
}

/* ------------------------------- pushing an update ------------------------------- */

export type PushOutcome = PushSummary & {
  audience: number; // people (passes) the update went to
  devices: number; // device registrations pushed to
};

/**
 * Push a Standby update to everyone who still has the campaign's pass.
 *
 * THIS IS THE ONE PLACE the live campaign and real people's passes are changed by an
 * update. It refuses — before reading or writing anything — unless live sending is
 * switched on (see LIVE_SENDING in ./push). While the app is in Test mode it always
 * refuses.
 *
 * When it does run:
 *   1. In one transaction: the update is claimed (standby → sending, so it can only ever
 *      go once), its staged pass is copied onto the campaign and its links, its message
 *      becomes the campaign's live message, every real pass is marked changed, and the
 *      audience is recorded device by device.
 *   2. After that commits: Apple is told, device by device, and each answer is recorded.
 *   3. The update is marked sent and an "Update sent" event is logged.
 *
 * An update whose banner message is already what the live pass says would reach every
 * phone without a banner. That is refused unless `allowNoBanner` says it is intended.
 */
export async function pushStandbyUpdate(
  campaignId: string,
  updateId: string,
  adminId: string,
  { allowNoBanner = false }: { allowNoBanner?: boolean } = {},
): Promise<PushOutcome> {
  if (!liveSendingEnabled()) {
    throw new UpdateError("live_off", "Sending to pass holders isn't switched on yet. Nothing was changed and nothing was sent.");
  }

  const prepared = await db.transaction(async (tx) => {
    // Lock the campaign so two updates can't be promoted over each other.
    const [campaign] = await tx.select().from(walletCampaigns).where(eq(walletCampaigns.id, campaignId)).for("update");
    if (!campaign) throw new UpdateError("not_found", "That campaign doesn't exist.");
    const [inFlight] = await tx
      .select({ id: walletUpdates.id })
      .from(walletUpdates)
      .where(and(eq(walletUpdates.campaignId, campaignId), eq(walletUpdates.status, "sending")))
      .limit(1);
    if (inFlight) throw new UpdateError("busy", "Another update for this campaign is being sent. Wait for it to finish.");

    const now = new Date();
    const [update] = await tx
      .update(walletUpdates)
      .set({ status: "sending", sentBy: adminId, updatedAt: now })
      .where(and(eq(walletUpdates.id, updateId), eq(walletUpdates.campaignId, campaignId), eq(walletUpdates.status, "standby")))
      .returning();
    if (!update) throw new UpdateError("not_standby", "Only an update locked in Standby can be pushed, and only once.");
    if (!isPhoneTested(update)) throw new UpdateError("not_tested", "This update hasn't been tested on a phone in its current form.");

    const [staged] = await tx.select().from(walletUpdatePasses).where(eq(walletUpdatePasses.updateId, updateId)).limit(1);
    const columns = staged ? stagedCampaignColumns(staged) : null;
    const stagedLinks = staged ? stagedLinkRows(staged) : null;
    if (staged && (!columns || !stagedLinks)) throw new UpdateError("nothing_to_send", "This update's pass design can't be read. Unlock it and save the design again.");
    if (!hasContent(update, Boolean(staged))) throw new UpdateError("nothing_to_send", "This update doesn't change anything.");
    // Checked against the live pass as it is at this moment — it may have changed since
    // the update was locked. Throwing here undoes the claim: the update stays in Standby.
    if (!allowNoBanner && bannerWouldBeSilent(campaign, update, staged?.fields ?? null)) {
      throw new UpdateError("no_banner", NO_BANNER_MESSAGE);
    }

    // Promote: the staged pass and the message become the live campaign.
    const message = update.message?.trim();
    const live = {
      ...(columns ?? {}),
      ...(message ? { updateMessage: message, updatePlacement: placementOf(update.placement) } : {}),
    };
    if (Object.keys(live).length) await tx.update(walletCampaigns).set(live).where(eq(walletCampaigns.id, campaignId));

    let previousDestination: string | null = null;
    if (stagedLinks) {
      await tx.delete(walletLinks).where(eq(walletLinks.campaignId, campaignId));
      if (stagedLinks.length) {
        await tx.insert(walletLinks).values(
          stagedLinks.map((l) => ({ campaignId, action: l.action, label: l.label, destination: l.destination, featuredType: l.featuredType })),
        );
      }
    } else if (update.linkAction && update.linkDestination) {
      const [link] = await tx
        .select({ id: walletLinks.id, destination: walletLinks.destination })
        .from(walletLinks)
        .where(and(eq(walletLinks.campaignId, campaignId), eq(walletLinks.action, update.linkAction)))
        .limit(1);
      if (link) {
        previousDestination = link.destination;
        await tx.update(walletLinks).set({ destination: update.linkDestination }).where(eq(walletLinks.id, link.id));
      }
    }

    // Every real pass of the campaign has changed. Test passes are left as they are.
    await tx.update(passes).set({ contentUpdatedAt: now }).where(and(eq(passes.campaignId, campaignId), eq(passes.isTest, false)));

    // The audience, frozen at this moment: every device we can reach, per pass.
    const audience = await tx
      .select({ passSerial: passRegistrations.passSerial, deviceLibraryId: passRegistrations.deviceLibraryId })
      .from(passRegistrations)
      .innerJoin(passes, eq(passes.serial, passRegistrations.passSerial))
      .where(
        and(
          eq(passes.campaignId, campaignId),
          eq(passes.isTest, false),
          ne(passRegistrations.pushToken, ""),
          isNull(passRegistrations.pushDeadAt),
        ),
      );
    for (let i = 0; i < audience.length; i += 500) {
      await tx.insert(walletUpdateDeliveries).values(audience.slice(i, i + 500).map((a) => ({ updateId, ...a })));
    }
    const people = new Set(audience.map((a) => a.passSerial)).size;
    await tx
      .update(walletUpdates)
      .set({ audienceAtSend: people, devicesTargeted: audience.length, linkPreviousDestination: previousDestination })
      .where(eq(walletUpdates.id, updateId));

    return { update, people, devices: audience.length };
  });

  // The links may have changed with it: drop what the redirect has cached for them, so
  // the next tap on any pass follows the new destination.
  forgetCampaignLinks(campaignId);

  // The pass is live from here on. Telling Apple can fail without undoing that: devices
  // that weren't reached pick the new pass up the next time they check.
  let summary: PushSummary;
  try {
    summary = await pushToUpdateAudience(updateId);
  } catch (err) {
    if (!(err instanceof LiveSendingOffError)) console.error("[wallet] update push failed:", err);
    summary = { ok: 0, gone: 0, failed: prepared.devices };
  }

  await db
    .update(walletUpdates)
    .set({ status: "sent", sentAt: new Date(), pushOk: summary.ok, pushFailed: summary.failed, pushGone: summary.gone, updatedAt: new Date() })
    .where(eq(walletUpdates.id, updateId));
  await logEvent({
    type: "update_sent",
    campaignId,
    meta: {
      updateId,
      label: prepared.update.label,
      message: prepared.update.message,
      audience: prepared.people,
      devices: prepared.devices,
      ...summary,
    },
  });

  return { ...summary, audience: prepared.people, devices: prepared.devices };
}
