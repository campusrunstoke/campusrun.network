import http2 from "node:http2";
import { and, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes, walletCampaigns, walletUpdateDeliveries } from "@/lib/db/schema";
import { walletConfig, WalletNotConfiguredError } from "./config";
import { testPassCutoff } from "./ids";

/**
 * Telling Apple a pass has changed.
 *
 * A pass update is an empty push to each device that holds the pass; the device then asks
 * our web service what changed and downloads the new pass. The push carries no text.
 * It is authenticated with the same certificate that signs the passes, and Apple only
 * accepts pass pushes on its production service.
 *
 * SAFETY: `sendApns` is the only code in this app that talks to Apple's push service. It
 * has two callers and no others (tests/unit/wallet-push.test.ts fails if one appears):
 *   • `pushToTestPass` — its query can return nothing but registrations of a pass flagged
 *     is_test. This is "Send to my phone".
 *   • `pushToUpdateAudience` — the real audience of a pushed update. It refuses to run
 *     unless live sending is on (LIVE_SENDING below). It has one caller, pushStandbyUpdate,
 *     which only ever pushes an update that was tested on a phone and locked in Standby,
 *     once, on an operator's confirmed press.
 */

const APNS_PRODUCTION = "https://api.push.apple.com";

/**
 * THE SWITCH for sending updates to real pass holders.
 *
 * true  — live: an update that has been tested on a phone and locked into Standby can be
 *         pushed to everyone holding the campaign's pass. Nothing is sent by a deploy, by
 *         saving, or by locking: only by the Push button, after its confirmation.
 * false — Test mode: updates can still be written, staged, tested on a test pass and
 *         locked into Standby, but pushing one is refused before anything is changed or
 *         sent.
 *
 * Changing this is a deliberate, reviewed code change — not a setting.
 * Switched on 2026-12-28 at the operator's request, for the first push to pass holders.
 */
export const LIVE_SENDING = true;

/**
 * Whether pushing to pass holders is allowed right now. In production this is exactly
 * LIVE_SENDING. Outside production a developer can also rehearse the push path against a
 * local stand-in for Apple; production ignores that variable.
 *
 * Always called with no argument. The parameter exists only so the tests can show what
 * the switch being off does while it happens to be on.
 */
export function liveSendingEnabled(switchOn: boolean = LIVE_SENDING): boolean {
  if (switchOn) return true;
  return process.env.NODE_ENV !== "production" && process.env.WALLET_LIVE_SENDING_DEV === "1";
}

export class LiveSendingOffError extends Error {
  constructor() {
    super("Sending to pass holders isn't switched on");
    this.name = "LiveSendingOffError";
  }
}

export type ApnsResult = {
  status: number | null; // Apple's HTTP status; null = we never got an answer
  reason: string | null; // Apple's reason on failure (e.g. "Unregistered"), or ours
};

export type ApnsOptions = {
  host?: string;
  ca?: Buffer;
  cert?: Buffer | null;
  key?: Buffer | null;
  passphrase?: string;
  timeoutMs?: number;
};

/** Device tokens are hex. Checked before one is ever put in a request path. */
export const isPushToken = (token: string): boolean => /^[0-9a-f]{32,200}$/i.test(token);

/** A local stand-in for Apple, for development only. Production always talks to Apple. */
function developmentHost(): { host: string; ca?: Buffer } | null {
  if (process.env.NODE_ENV === "production") return null;
  const host = process.env.WALLET_APNS_HOST?.trim();
  if (!host) return null;
  const ca = process.env.WALLET_APNS_CA_B64?.trim();
  return { host, ca: ca ? Buffer.from(ca, "base64") : undefined };
}

function apnsReason(body: string): string | null {
  try {
    const reason = (JSON.parse(body) as { reason?: unknown }).reason;
    return typeof reason === "string" ? reason.slice(0, 120) : null;
  } catch {
    return null;
  }
}

/**
 * Send one empty pass-update push per token, over a single connection. Never throws for a
 * failed push: every token gets a result, in order, so one bad device can't stop the rest.
 */
export async function sendApns(tokens: string[], topic: string, opts: ApnsOptions = {}): Promise<ApnsResult[]> {
  const cert = opts.cert ?? walletConfig.signerCert;
  const key = opts.key ?? walletConfig.signerKey;
  if (!cert || !key) throw new WalletNotConfiguredError();
  if (tokens.length === 0) return [];

  const dev = opts.host ? null : developmentHost();
  const host = opts.host ?? dev?.host ?? APNS_PRODUCTION;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const session = http2.connect(host, {
    cert,
    key,
    passphrase: opts.passphrase ?? walletConfig.signerKeyPassphrase,
    ca: opts.ca ?? dev?.ca,
  });
  // A connection-level failure surfaces on each request below; this only stops Node
  // treating it as an unhandled error.
  session.on("error", () => {});

  const one = (token: string) =>
    new Promise<ApnsResult>((resolve) => {
      if (!isPushToken(token)) return resolve({ status: null, reason: "InvalidTokenFormat" });
      let settled = false;
      const finish = (r: ApnsResult) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      try {
        const req = session.request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          "apns-topic": topic,
          "content-type": "application/json",
        });
        let status: number | null = null;
        let body = "";
        req.setEncoding("utf8");
        req.on("response", (headers) => {
          status = Number(headers[":status"]) || null;
        });
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => finish({ status, reason: status === 200 ? null : apnsReason(body) }));
        req.on("error", (err: Error) => finish({ status: null, reason: err.message.slice(0, 120) }));
        req.setTimeout(timeoutMs, () => {
          req.close(http2.constants.NGHTTP2_CANCEL);
          finish({ status: null, reason: "Timeout" });
        });
        req.end("{}"); // Apple: "an empty JSON dictionary for the payload"
      } catch (err) {
        finish({ status: null, reason: err instanceof Error ? err.message.slice(0, 120) : "RequestFailed" });
      }
    });

  try {
    return await Promise.all(tokens.map(one));
  } finally {
    session.close();
  }
}

export type PushSummary = {
  ok: number; // Apple accepted the push
  gone: number; // Apple said the token is no longer valid (410)
  failed: number; // anything else, including no answer
};

export function summarizePush(results: ApnsResult[]): PushSummary {
  return {
    ok: results.filter((r) => r.status === 200).length,
    gone: results.filter((r) => r.status === 410).length,
    failed: results.filter((r) => r.status !== 200 && r.status !== 410).length,
  };
}

export type TestPushOutcome = PushSummary & {
  devices: { device: string; status: number | null; reason: string | null }[];
};

/**
 * Push to the devices holding ONE test pass. The query joins on is_test = true, so a
 * serial belonging to a real person's pass matches nothing and nothing is sent. A test
 * pass past its time matches nothing either.
 */
export async function pushToTestPass(
  serial: string,
  send: (tokens: string[], topic: string) => Promise<ApnsResult[]> = sendApns,
): Promise<TestPushOutcome> {
  const rows = await db
    .select({
      id: passRegistrations.id,
      deviceLibraryId: passRegistrations.deviceLibraryId,
      token: passRegistrations.pushToken,
      topic: walletCampaigns.passTypeIdentifier,
    })
    .from(passRegistrations)
    .innerJoin(passes, eq(passes.serial, passRegistrations.passSerial))
    .innerJoin(walletCampaigns, eq(walletCampaigns.id, passes.campaignId))
    .where(
      and(
        eq(passes.serial, serial),
        eq(passes.isTest, true),
        gt(passes.createdAt, testPassCutoff()),
        ne(passRegistrations.pushToken, ""),
        isNull(passRegistrations.pushDeadAt),
      ),
    );
  if (rows.length === 0) return { ok: 0, gone: 0, failed: 0, devices: [] };

  // The push topic is the pass type the pass was signed with.
  const topic = rows[0].topic || walletConfig.passTypeIdentifier;
  if (!topic) throw new WalletNotConfiguredError();

  const results = await send(rows.map((r) => r.token), topic);

  // 410: Apple says this token is dead. Stop using it; a fresh registration revives it.
  const dead = rows.filter((_, i) => results[i]?.status === 410).map((r) => r.id);
  if (dead.length) {
    await db.update(passRegistrations).set({ pushDeadAt: new Date() }).where(inArray(passRegistrations.id, dead));
  }

  return {
    ...summarizePush(results),
    devices: rows.map((r, i) => ({
      device: r.deviceLibraryId.slice(-6),
      status: results[i]?.status ?? null,
      reason: results[i]?.reason ?? null,
    })),
  };
}

/** Apple accepts many pushes on one connection; this keeps each batch comfortably small. */
const PUSH_BATCH = 200;

/**
 * Push a PUSHED update to its audience: every device recorded for it at the moment of
 * pushing (wallet_update_deliveries) that hasn't been answered yet. Records Apple's
 * answer per device, marks dead tokens, and never stops halfway because one device failed.
 *
 * Refuses to run unless live sending is on — checked here as well as by the caller, so
 * no other path can reach a real pass holder while the app is in Test mode.
 */
export async function pushToUpdateAudience(
  updateId: string,
  send: (tokens: string[], topic: string) => Promise<ApnsResult[]> = sendApns,
): Promise<PushSummary> {
  if (!liveSendingEnabled()) throw new LiveSendingOffError();

  const rows = await db
    .select({
      deliveryId: walletUpdateDeliveries.id,
      registrationId: passRegistrations.id,
      token: passRegistrations.pushToken,
      topic: walletCampaigns.passTypeIdentifier,
    })
    .from(walletUpdateDeliveries)
    .innerJoin(passes, eq(passes.serial, walletUpdateDeliveries.passSerial))
    .innerJoin(
      passRegistrations,
      and(
        eq(passRegistrations.passSerial, walletUpdateDeliveries.passSerial),
        eq(passRegistrations.deviceLibraryId, walletUpdateDeliveries.deviceLibraryId),
      ),
    )
    .innerJoin(walletCampaigns, eq(walletCampaigns.id, passes.campaignId))
    .where(
      and(
        eq(walletUpdateDeliveries.updateId, updateId),
        isNull(walletUpdateDeliveries.apnsStatus),
        eq(passes.isTest, false), // a test pass is never part of an audience
        ne(passRegistrations.pushToken, ""),
        isNull(passRegistrations.pushDeadAt),
      ),
    );
  if (rows.length === 0) return { ok: 0, gone: 0, failed: 0 };

  const topic = rows[0].topic || walletConfig.passTypeIdentifier;
  if (!topic) throw new WalletNotConfiguredError();

  // One push per device token, even when a device holds more than one of the passes.
  const tokens = [...new Set(rows.map((r) => r.token))];
  const answer = new Map<string, ApnsResult>();
  for (let i = 0; i < tokens.length; i += PUSH_BATCH) {
    const batch = tokens.slice(i, i + PUSH_BATCH);
    let results: ApnsResult[];
    try {
      results = await send(batch, topic);
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : "SendFailed";
      results = batch.map(() => ({ status: null, reason }));
    }
    batch.forEach((token, j) => answer.set(token, results[j] ?? { status: null, reason: "NoAnswer" }));
  }

  // Record Apple's answer on each delivery. 0 = we tried and got no answer.
  const outcomes = new Map<string, { status: number; reason: string | null; ids: string[] }>();
  for (const row of rows) {
    const r = answer.get(row.token)!;
    const key = `${r.status ?? 0}|${r.reason ?? ""}`;
    const group = outcomes.get(key) ?? { status: r.status ?? 0, reason: r.reason, ids: [] };
    group.ids.push(row.deliveryId);
    outcomes.set(key, group);
  }
  for (const group of outcomes.values()) {
    await db
      .update(walletUpdateDeliveries)
      .set({ apnsStatus: group.status, apnsReason: group.reason })
      .where(inArray(walletUpdateDeliveries.id, group.ids));
  }

  const dead = rows.filter((r) => answer.get(r.token)?.status === 410).map((r) => r.registrationId);
  if (dead.length) {
    await db.update(passRegistrations).set({ pushDeadAt: new Date() }).where(inArray(passRegistrations.id, dead));
  }

  return summarizePush(rows.map((r) => answer.get(r.token)!));
}
