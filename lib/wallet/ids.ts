import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { DeviceType } from "./types";

/**
 * Serial numbers are random and non-guessable so the public routes that key off them
 * (/r/{serial}, /redeem/{serial}, the Apple pass endpoints) can't be enumerated.
 * 16 bytes = 128 bits of entropy.
 */
export const newSerial = (): string => randomBytes(16).toString("hex"); // 32 chars

/**
 * An operator's test pass carries this prefix, so one is recognisable at a glance in a
 * link, a log line or a database row. The prefix is a label, not the rule: what makes a
 * pass a test pass everywhere in the code is its is_test flag.
 */
export const TEST_SERIAL_PREFIX = "TEST-";
export const newTestSerial = (): string => `${TEST_SERIAL_PREFIX}${newSerial()}`;

/** The shape of every serial we mint: 32 hex characters, with the test prefix or without. */
export const isSerial = (value: string): boolean => /^(?:TEST-)?[0-9a-f]{32}$/.test(value);

/**
 * A test pass is good for this long after it is made. After that it can't be downloaded,
 * refreshed or pushed to, and a new one has to be made.
 */
export const TEST_PASS_TTL_DAYS = 14;
const TEST_PASS_TTL_MS = TEST_PASS_TTL_DAYS * 24 * 3600 * 1000;

/** Test passes made before this moment have expired. */
export const testPassCutoff = (now = Date.now()): Date => new Date(now - TEST_PASS_TTL_MS);

/** True for a test pass past its time. Never true for a pass a person holds. */
export const testPassExpired = (pass: { isTest: boolean; createdAt: Date }, now = Date.now()): boolean =>
  pass.isTest && pass.createdAt.getTime() < now - TEST_PASS_TTL_MS;

/** Days a test pass has left, rounded up: 14 when new, 1 on its last day, 0 once expired. */
export const testPassDaysLeft = (createdAt: Date, now = Date.now()): number =>
  Math.max(0, Math.ceil((createdAt.getTime() + TEST_PASS_TTL_MS - now) / (24 * 3600 * 1000)));

/**
 * The per-pass authenticationToken Apple echoes back on every web-service call.
 * Derived as HMAC(secret, serial) rather than stored, so a RE-TAP can rebuild and
 * re-sign the identical pass (a festival double-tap must still hand over the pass),
 * while nobody can forge a token without the server secret. We still persist a hash
 * so validation is a plain compare. Falls back to a random token if no secret is
 * configured (then re-taps serve the web coupon instead).
 */
export function passAuthToken(serial: string): string {
  const secret = process.env.WALLET_TOKEN_SECRET;
  if (!secret) return randomBytes(24).toString("base64url");
  return createHmac("sha256", secret).update(serial).digest("base64url");
}

export const authTokenDerivable = (): boolean => Boolean(process.env.WALLET_TOKEN_SECRET);

export const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** Constant-time compare of two short strings (store PINs). Length-safe. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Constant-time compare of a presented token against a stored hash (Apple auth). */
export function tokenMatchesHash(token: string, storedHash: string): boolean {
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Coarse device bucket from the User-Agent — enough for the iOS/Android funnel split
 * and to decide .pkpass vs web-coupon fallback. UA sniffing is imperfect by nature;
 * the fallback path is always safe, so a misclassification never loses a tap.
 */
export function detectDevice(userAgent: string | null | undefined): DeviceType {
  const ua = (userAgent ?? "").toLowerCase();
  if (/iphone|ipad|ipod/.test(ua) || (/macintosh/.test(ua) && /mobile/.test(ua))) return "ios";
  if (/android/.test(ua)) return "android";
  return "other";
}

/**
 * Link-preview robots and crawlers. When someone pastes a card or pass link into iMessage,
 * Instagram, Slack etc., the app's robot fetches it to draw the preview — that's not a
 * person, so it must never mint a pass or count as a tap or click. (iMessage's robot
 * calls itself "facebookexternalhit … Twitterbot".)
 */
const BOT_UA =
  /facebookexternalhit|facebot|twitterbot|slackbot|discordbot|whatsapp|telegrambot|linkedinbot|skypeuripreview|pinterest|redditbot|snapchat.*preview|googlebot|bingbot|applebot|yandex|duckduckbot|baiduspider|embedly|iframely|vkshare|bot\b|crawler|spider|headlesschrome|curl\/|wget\/|python-requests|go-http-client|node-fetch|axios\//i;
export const isBot = (userAgent: string | null | undefined) => !userAgent || BOT_UA.test(userAgent);
