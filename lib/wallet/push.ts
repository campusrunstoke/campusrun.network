import http2 from "node:http2";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { passRegistrations, passes, walletCampaigns } from "@/lib/db/schema";
import { walletConfig, WalletNotConfiguredError } from "./config";

/**
 * Telling Apple a pass has changed.
 *
 * A pass update is an empty push to each device that holds the pass; the device then asks
 * our web service what changed and downloads the new pass. The push carries no text.
 * It is authenticated with the same certificate that signs the passes, and Apple only
 * accepts pass pushes on its production service.
 *
 * SAFETY: `sendApns` is the only code in this app that talks to Apple's push service, and
 * the only thing that calls it is `pushToTestPass`, whose query can return nothing but
 * registrations of a pass flagged is_test. There is no way from here to reach a pass a
 * real person holds. (tests/unit/wallet-push.test.ts fails if another caller appears.)
 */

const APNS_PRODUCTION = "https://api.push.apple.com";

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
 * serial belonging to a real person's pass matches nothing and nothing is sent.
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
