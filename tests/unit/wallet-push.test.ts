import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http2 from "node:http2";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { isPushToken, LIVE_SENDING, liveSendingEnabled, sendApns, summarizePush } from "@/lib/wallet/push";
import { bannerState, bannerWillShow, campaignUpdateContent, footerWithUpdate, updateBackRow } from "@/lib/wallet/pass";
import { isSerial, newTestSerial, TEST_PASS_TTL_DAYS, testPassCutoff, testPassDaysLeft, testPassExpired } from "@/lib/wallet/ids";
import { bannerWouldBeSilent, hasContent, isPhoneTested, updateBannerState, updateErrorStatus } from "@/lib/wallet/updates";
import { updateEditSchema, UPDATE_MESSAGE_MAX } from "@/lib/validation";

const TOKEN_OK = "a".repeat(64);
const TOKEN_GONE = "b".repeat(64);
const TOKEN_BAD = "c".repeat(64);
const TOKEN_SILENT = "d".repeat(64);

describe("isPushToken", () => {
  it("accepts hex device tokens only", () => {
    expect(isPushToken(TOKEN_OK)).toBe(true);
    expect(isPushToken("ABCDEF0123456789".repeat(4))).toBe(true);
    for (const bad of ["", "tokA", "a".repeat(31), `${"a".repeat(64)}/../x`, "g".repeat(64), `${"a".repeat(63)} `]) {
      expect(isPushToken(bad)).toBe(false);
    }
  });
});

describe("summarizePush", () => {
  it("counts accepted, gone and everything else", () => {
    expect(
      summarizePush([
        { status: 200, reason: null },
        { status: 200, reason: null },
        { status: 410, reason: "Unregistered" },
        { status: 400, reason: "BadDeviceToken" },
        { status: null, reason: "Timeout" },
      ]),
    ).toEqual({ ok: 2, gone: 1, failed: 2 });
  });
});

/**
 * The real sender, against a local HTTP/2 server standing in for Apple. A throwaway
 * self-signed certificate is made for the run; nothing leaves this machine.
 */
describe("sendApns", () => {
  let dir: string;
  let cert: Buffer;
  let key: Buffer;
  let server: http2.Http2SecureServer;
  let host: string;
  const seen: { path: string; method: string; topic: string; body: string; clientCert: boolean }[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "apns-test-"));
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
      { cwd: dir, stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "c.pem"));
    key = readFileSync(join(dir, "k.pem"));

    server = http2.createSecureServer({ cert, key, requestCert: true, rejectUnauthorized: false });
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => (body += c));
      stream.on("end", () => {
        const path = String(headers[":path"]);
        const peer = (stream.session?.socket as TLSSocket | undefined)?.getPeerCertificate();
        seen.push({
          path,
          method: String(headers[":method"]),
          topic: String(headers["apns-topic"]),
          body,
          clientCert: Boolean(peer && Object.keys(peer).length > 0),
        });
        const token = path.split("/").pop();
        if (token === TOKEN_SILENT) return; // never answers
        if (token === TOKEN_GONE) {
          stream.respond({ ":status": 410, "content-type": "application/json" });
          return stream.end(JSON.stringify({ reason: "Unregistered", timestamp: 1 }));
        }
        if (token === TOKEN_BAD) {
          stream.respond({ ":status": 400, "content-type": "application/json" });
          return stream.end(JSON.stringify({ reason: "BadDeviceToken" }));
        }
        stream.respond({ ":status": 200 });
        stream.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    const address = server.address();
    host = `https://localhost:${typeof address === "object" && address ? address.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends one empty push per token and reports Apple's answer for each, in order", async () => {
    seen.length = 0;
    const results = await sendApns([TOKEN_OK, TOKEN_GONE, "not-a-token", TOKEN_BAD], "pass.test.example", { host, ca: cert, cert, key });
    expect(results).toEqual([
      { status: 200, reason: null },
      { status: 410, reason: "Unregistered" },
      { status: null, reason: "InvalidTokenFormat" },
      { status: 400, reason: "BadDeviceToken" },
    ]);
    // The malformed token never left the process.
    expect(seen.map((s) => s.path).sort()).toEqual([`/3/device/${TOKEN_OK}`, `/3/device/${TOKEN_GONE}`, `/3/device/${TOKEN_BAD}`].sort());
    for (const s of seen) {
      expect(s.method).toBe("POST");
      expect(s.topic).toBe("pass.test.example"); // the pass type, as Apple requires
      expect(s.body).toBe("{}"); // an empty JSON dictionary — the push carries no text
      expect(s.clientCert).toBe(true); // authenticated with the signing certificate
    }
  });

  it("gives up on a device that never answers without holding up the others", async () => {
    const results = await sendApns([TOKEN_SILENT, TOKEN_OK], "pass.test.example", { host, ca: cert, cert, key, timeoutMs: 200 });
    expect(results).toEqual([
      { status: null, reason: "Timeout" },
      { status: 200, reason: null },
    ]);
  });

  it("reports a failure for every token when Apple can't be reached, and doesn't throw", async () => {
    const results = await sendApns([TOKEN_OK, TOKEN_GONE], "pass.test.example", { host: "https://localhost:1", ca: cert, cert, key, timeoutMs: 500 });
    expect(results.map((r) => r.status)).toEqual([null, null]);
    expect(results.every((r) => typeof r.reason === "string" && r.reason.length > 0)).toBe(true);
  });

  it("sends nothing for an empty list, and refuses without a signing certificate", async () => {
    seen.length = 0;
    expect(await sendApns([], "pass.test.example", { host, ca: cert, cert, key })).toEqual([]);
    expect(seen).toEqual([]);
    await expect(sendApns([TOKEN_OK], "pass.test.example", { host, cert: null, key: null })).rejects.toThrow(/not configured/i);
  });
});

/**
 * The safety rails. Pushes reach Apple from one function with exactly two callers: the
 * test-pass push, and the audience push — which is switched off. If someone adds another
 * way to reach Apple, another caller, or flips the switch, these fail and the change has
 * to be made on purpose.
 */
describe("push safety rails", () => {
  const root = join(__dirname, "../..");
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name)) sources.push(path);
    }
  };
  walk(join(root, "app"));
  walk(join(root, "lib"));
  const pushFile = join(root, "lib/wallet/push.ts");
  const read = (p: string) => readFileSync(p, "utf8");
  const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const rel = (p: string) => p.replace(root, "");

  it("live sending is ON, by the one switch in the code", () => {
    expect(LIVE_SENDING).toBe(true);
    expect(liveSendingEnabled()).toBe(true);
    // One definition, nothing else assigning it, and nothing reading an environment
    // variable to decide it in production.
    const all = sources.map((p) => code(read(p))).join("\n");
    expect(all.match(/\bLIVE_SENDING\s*=\s*\w+/g)).toEqual(["LIVE_SENDING = true"]);
    expect(code(read(pushFile))).toContain("export const LIVE_SENDING = true;");
  });

  it("what turning the switch off again would do: nothing in production can override it", () => {
    const env = process.env as Record<string, string | undefined>;
    const before = { node: env.NODE_ENV, dev: env.WALLET_LIVE_SENDING_DEV };
    try {
      env.NODE_ENV = "production";
      env.WALLET_LIVE_SENDING_DEV = "1";
      expect(liveSendingEnabled(false)).toBe(false);
      env.NODE_ENV = "development";
      expect(liveSendingEnabled(false)).toBe(true); // a developer's local rehearsal only
      delete env.WALLET_LIVE_SENDING_DEV;
      expect(liveSendingEnabled(false)).toBe(false);
    } finally {
      env.NODE_ENV = before.node;
      if (before.dev === undefined) delete env.WALLET_LIVE_SENDING_DEV;
      else env.WALLET_LIVE_SENDING_DEV = before.dev;
    }
    // The argument is for this test alone: the app always asks with none, so no caller
    // can claim the switch is on.
    const calls = sources.flatMap((p) => code(read(p)).match(/\bliveSendingEnabled\(([^)]*)\)/g) ?? []);
    expect(calls.sort()).toEqual([
      "liveSendingEnabled()", // the campaign page, to show the Push button
      "liveSendingEnabled()", // pushToUpdateAudience
      "liveSendingEnabled()", // pushStandbyUpdate
      "liveSendingEnabled(switchOn: boolean = LIVE_SENDING)", // its definition
    ]);
    expect(updateErrorStatus("live_off")).toBe(403);
  });

  it("with live sending on, a push still needs: Standby, tested on a phone, never twice, and a confirmed press", () => {
    const src = code(read(join(root, "lib/wallet/updates.ts")));
    const push = src.slice(src.indexOf("export async function pushStandbyUpdate"));
    // Claimed in one statement: only an update that is in Standby right now moves to
    // "sending" — so a second press, or a draft, finds nothing to claim.
    expect(push).toMatch(/\.set\(\{ status: "sending"[^}]*\}\)\s*\.where\(and\([^;]*eq\(walletUpdates\.status, "standby"\)\)\)/);
    expect(push).toContain('if (!update) throw new UpdateError("not_standby"');
    expect(push).toContain('if (!isPhoneTested(update)) throw new UpdateError("not_tested"');
    // Those checks come before the campaign, its links or any pass is written…
    const firstWrite = Math.min(...[".update(walletCampaigns)", ".delete(walletLinks)", ".update(passes)"].map((w) => push.indexOf(w)).filter((i) => i > -1));
    expect(push.indexOf('"not_tested"')).toBeLessThan(firstWrite);
    // …and Apple is only told after that transaction has committed.
    expect(push.indexOf("pushToUpdateAudience(updateId)")).toBeGreaterThan(firstWrite);
    // Only one update per campaign can be going out at a time.
    expect(push).toContain('eq(walletUpdates.status, "sending")');

    // In the console the Push button opens a confirmation that states how many people
    // will be notified; only its Send button calls the push.
    const ui = read(join(root, "app/admin/wallet/[id]/SendUpdate.tsx"));
    const confirm = ui.slice(ui.indexOf("function PushConfirm"), ui.indexOf("/** Editing one draft"));
    expect(confirm).toContain("onClick={() => setConfirming(true)}");
    expect(confirm).toContain("This will notify ${audience}");
    expect(confirm).toContain("It can&apos;t be undone or sent twice.");
    expect(confirm.match(/onPush\(/g)).toHaveLength(1);
    expect(ui.match(/<PushConfirm /g)).toHaveLength(1);
    expect(ui).toContain('{selected.status === "standby" && (');
  });

  it("only lib/wallet/push.ts knows Apple's push service or calls the sender", () => {
    const offenders = sources.filter((p) => p !== pushFile && /push\.apple\.com|sendApns\s*\(|node:http2/.test(read(p)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("the sender has exactly two callers: the test-pass push and the gated audience push", () => {
    const src = read(pushFile);
    const exported = [...src.matchAll(/export (?:async )?function (\w+)/g)].map((m) => m[1]);
    expect(exported.sort()).toEqual(["liveSendingEnabled", "pushToTestPass", "pushToUpdateAudience", "sendApns", "summarizePush"]);
    // Outside comments: its definition, plus being the default sender of the two push functions.
    expect(code(src).match(/\bsendApns\b/g)?.length).toBe(3);

    const testPush = src.slice(src.indexOf("export async function pushToTestPass"), src.indexOf("const PUSH_BATCH"));
    expect(testPush).toContain("eq(passes.isTest, true)");

    const audiencePush = code(src.slice(src.indexOf("export async function pushToUpdateAudience")));
    // The gate is the first statement, before any query or send.
    expect(audiencePush.indexOf("if (!liveSendingEnabled()) throw new LiveSendingOffError();")).toBeGreaterThan(-1);
    expect(audiencePush.indexOf("if (!liveSendingEnabled())")).toBeLessThan(audiencePush.indexOf("await db"));
    expect(audiencePush).toContain("eq(passes.isTest, false)");
  });

  it("the audience push and the promote-to-live step are reachable from one route only", () => {
    const callers = (pattern: RegExp, home: string) => sources.filter((p) => !p.endsWith(home) && pattern.test(code(read(p)))).map(rel);
    expect(callers(/\bpushToUpdateAudience\s*\(/, "lib/wallet/push.ts")).toEqual(["/lib/wallet/updates.ts"]);
    expect(callers(/\bpushStandbyUpdate\s*\(/, "lib/wallet/updates.ts")).toEqual([
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/push/route.ts",
    ]);
    // …and that route gives it no way around the switch: campaign, update, who pressed
    // it, and the one thing a caller may say — "send it even though no banner will show".
    const route = code(read(join(root, "app/api/admin/wallet/campaigns/[id]/updates/[updateId]/push/route.ts")));
    expect(route).toContain(
      "pushStandbyUpdate(id, updateId, who.admin.id, { allowNoBanner: body.success && body.data.allowNoBanner === true })",
    );
    expect(route).toContain("const bodySchema = z.object({ allowNoBanner: z.boolean().optional() });");

    const push = code(read(join(root, "lib/wallet/updates.ts")));
    const body = push.slice(push.indexOf("export async function pushStandbyUpdate"));
    expect(body.indexOf("if (!liveSendingEnabled())")).toBeGreaterThan(-1);
    expect(body.indexOf("if (!liveSendingEnabled())")).toBeLessThan(body.indexOf("db.transaction"));
  });

  it("the live campaign and its links are written by an update only inside the push", () => {
    const src = code(read(join(root, "lib/wallet/updates.ts")));
    const beforePush = src.slice(0, src.indexOf("export async function pushStandbyUpdate"));
    // Drafts, staged passes, tests, Standby: none of it may write the campaign or its links.
    expect(beforePush).not.toMatch(/\.update\(walletCampaigns\)|\.insert\(walletLinks\)|\.update\(walletLinks\)|\.delete\(walletLinks\)/);
    // Nor may any staged-update route.
    const stagedRoutes = sources.filter((p) => p.includes("/updates/") && p.includes("/app/"));
    expect(stagedRoutes.length).toBeGreaterThan(5);
    for (const p of stagedRoutes) {
      expect(code(read(p)), rel(p)).not.toMatch(/\.(update|insert|delete)\((walletCampaigns|walletLinks)\)/);
    }
  });

  it("a test push can only ever reach test passes", () => {
    const callers = (pattern: RegExp, home: string) => sources.filter((p) => !p.endsWith(home) && pattern.test(code(read(p)))).map(rel);
    // One module calls the test push, and only through functions that first prove the
    // pass is a test pass of the campaign (testPassOf).
    expect(callers(/\bpushToTestPass\s*\(/, "lib/wallet/push.ts")).toEqual(["/lib/wallet/updates.ts"]);
    const src = code(read(join(root, "lib/wallet/updates.ts")));
    const beforePush = src.slice(0, src.indexOf("export async function pushStandbyUpdate"));
    expect(beforePush.match(/\bpushToTestPass\s*\(/g)?.length).toBe(2);
    // Every write to a pass outside the real push names is_test = true…
    const passWrites = beforePush.match(/\.update\(passes\)[\s\S]*?\.where\([^;]*;/g) ?? [];
    expect(passWrites.length).toBe(2);
    for (const w of passWrites) expect(w).toContain("eq(passes.isTest, true)");
    // …and the only registrations ever deleted here belong to expired test passes.
    const regDeletes = src.match(/\.delete\(passRegistrations\)[^;]*;/g) ?? [];
    expect(regDeletes).toEqual([".delete(passRegistrations).where(inArray(passRegistrations.passSerial, expired));"]);
    const housekeeping = src.slice(src.indexOf("async function forgetExpiredTestPasses"), src.indexOf("export type TestPassRow"));
    expect(housekeeping).toContain("eq(passes.isTest, true)");
    expect(housekeeping).toContain("lte(passes.createdAt, testPassCutoff())");

    // The test push itself: test passes only, and not ones past their time.
    const testPush = code(read(pushFile));
    const fn = testPush.slice(testPush.indexOf("export async function pushToTestPass"), testPush.indexOf("const PUSH_BATCH"));
    expect(fn).toContain("eq(passes.isTest, true)");
    expect(fn).toContain("gt(passes.createdAt, testPassCutoff())");
  });

  it("test passes are minted in one place, flagged and prefixed", () => {
    const minters = sources.filter((p) => /\bnewTestSerial\s*\(/.test(code(read(p))) && !p.endsWith("lib/wallet/ids.ts")).map(rel);
    expect(minters).toEqual(["/lib/wallet/updates.ts"]);
    const src = code(read(join(root, "lib/wallet/updates.ts")));
    const mint = src.slice(src.indexOf("export async function createTestPass"), src.indexOf("async function forgetExpiredTestPasses"));
    expect(mint).toContain("const serial = newTestSerial();");
    expect(mint).toContain("isTest: true");
    // No pass is built without the web service any more: the old designer preview is gone.
    expect(sources.filter((p) => /preview:\s*true|signPreviewToken|verifyPreviewToken/.test(read(p))).map(rel)).toEqual([]);
    expect(sources.map(rel)).not.toContain("/app/p/[token]/route.ts");
  });

  it("a test pass writes nothing that is counted, and every count leaves test passes out", () => {
    // Write side: the places a pass can record something refuse a test pass first.
    const guard = (path: string, before: string) => {
      const src = code(read(join(root, path)));
      const at = src.search(/if \(!?pass\.isTest\)|!pass\.isTest\b/);
      expect(at, path).toBeGreaterThan(-1);
      expect(at, path).toBeLessThan(src.indexOf(before));
    };
    guard("app/api/offer/[serial]/route.ts", ".insert(offerClaims)");
    guard("app/api/wallet/redeem/route.ts", ".update(passes)");
    guard("app/r/[serial]/[action]/route.ts", "logEvent(");
    expect(code(read(join(root, "lib/sms-inbound.ts")))).toContain("eq(passes.isTest, false)");

    // Read side: every event query in the stats module goes through the test-pass filter.
    const stats = code(read(join(root, "lib/wallet/stats.ts")));
    expect(stats.match(/eq\(walletEvents\.campaignId/g)?.length).toBe(1); // only inside eventsOf
    expect(stats).toContain("const eventsOf = (campaignId: string) => and(eq(walletEvents.campaignId, campaignId), notFromTestPass(walletEvents.passSerial));");
    const froms = stats.match(/\.from\(walletEvents\)\s*\.where\(([^\n]*)/g) ?? [];
    expect(froms.length).toBe(stats.match(/\.from\(walletEvents\)/g)?.length);
    for (const f of froms) expect(f).toMatch(/eventsOf\(|notFromTestPass\(|\bwhere\)/);
    expect(stats).toMatch(/\.from\(offerClaims\)\s*\.where\(and\(eq\(offerClaims\.campaignId, campaignId\), notFromTestPass\(offerClaims\.passSerial\)\)\)/);
    // The audience and install counts name is_test = false.
    expect(stats).toContain("eq(passes.isTest, false)");
    for (const path of ["app/api/export/route.ts", "app/admin/wallet/[id]/people/page.tsx"]) {
      expect(code(read(join(root, path))), path).toContain("notFromTestPass(");
    }
  });

  it("the update routes are exactly the ones we expect", () => {
    const routes = sources.filter((p) => p.includes("/app/api/")).map(rel);
    const updateRoutes = routes.filter((p) => /\/updates?\//.test(p) || p.includes("/test-pass/"));
    expect(updateRoutes.sort()).toEqual([
      "/app/api/admin/wallet/campaigns/[id]/test-pass/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/artwork/[slot]/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/design/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/push/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/state/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/test/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/updates/route.ts",
    ]);
  });
});

describe("the update message on a pass", () => {
  const footer = { key: "where", label: "ON CAMPUS", value: "Tap below for Pocari updates", textAlignment: "PKTextAlignmentLeft" };

  it("without an update, nothing is added and the footer is the same object", () => {
    expect(updateBackRow(null)).toBeNull();
    expect(updateBackRow(undefined)).toBeNull();
    expect(footerWithUpdate(footer, null)).toBe(footer);
    expect(updateBackRow({ message: "   ", placement: "back" })).toBeNull();
    expect(footerWithUpdate(footer, { message: "  ", placement: "front" })).toBe(footer);
  });

  it("back: one new row whose change message is the message itself", () => {
    const update = { message: "Pocari is in your wallet", placement: "back" } as const;
    expect(updateBackRow(update)).toEqual({ key: "update", label: "LATEST", value: "Pocari is in your wallet", changeMessage: "%@" });
    expect(footerWithUpdate(footer, update)).toBe(footer); // the front is untouched
  });

  it("front: the footer keeps its key and label, takes the message, and nothing is added to the back", () => {
    const update = { message: "Pocari is in your wallet", placement: "front" } as const;
    expect(footerWithUpdate(footer, update)).toEqual({ ...footer, value: "Pocari is in your wallet", changeMessage: "%@" });
    expect(updateBackRow(update)).toBeNull();
  });
});

describe("the campaign's live message", () => {
  it("is nothing until an update has been pushed", () => {
    expect(campaignUpdateContent({ updateMessage: null, updatePlacement: null })).toBeNull();
    expect(campaignUpdateContent({ updateMessage: "   ", updatePlacement: "front" })).toBeNull();
  });

  it("is the pushed message, on the back unless it was placed on the front", () => {
    expect(campaignUpdateContent({ updateMessage: " Pocari is in your wallet ", updatePlacement: null })).toEqual({
      message: "Pocari is in your wallet",
      placement: "back",
    });
    expect(campaignUpdateContent({ updateMessage: "Hi", updatePlacement: "front" })).toEqual({ message: "Hi", placement: "front" });
  });

  it("only ever puts a change message on one field, so a push shows one banner", () => {
    const footer = { key: "where", label: "", value: "x" };
    for (const placement of ["back", "front"] as const) {
      const update = { message: "Hi", placement };
      const marked = [updateBackRow(update), footerWithUpdate(footer, update)].filter((f) => f && "changeMessage" in f);
      expect(marked).toHaveLength(1);
    }
  });
});

describe("updateEditSchema", () => {
  const ok = (v: unknown) => updateEditSchema.safeParse(v);

  it("takes a message on one line, defaulting to the back of the pass", () => {
    const r = ok({ label: " Instagram post ", message: "  Pocari is\n in  your wallet " });
    expect(r.success && r.data).toEqual({ label: "Instagram post", message: "Pocari is in your wallet", placement: "back", linkAction: null, linkDestination: null });
  });

  it("allows no message at all (a silent, pass-only update) and caps its length", () => {
    const silent = ok({ label: "Design refresh", message: "   " });
    expect(silent.success && silent.data.message).toBeNull();
    expect(ok({ message: "x".repeat(UPDATE_MESSAGE_MAX) }).success).toBe(true);
    expect(ok({ message: "x".repeat(UPDATE_MESSAGE_MAX + 1) }).success).toBe(false);
  });

  it("a link swap needs both the link and a secure address", () => {
    const base = { message: "Hi", placement: "front" };
    expect(ok({ ...base, linkAction: "website", linkDestination: "https://www.instagram.com/p/abc" }).success).toBe(true);
    expect(ok({ ...base, linkAction: "website", linkDestination: "" }).success).toBe(false);
    expect(ok({ ...base, linkAction: null, linkDestination: "https://example.com" }).success).toBe(false);
    expect(ok({ ...base, linkAction: "website", linkDestination: "http://example.com" }).success).toBe(false);
    expect(ok({ ...base, linkAction: "website", linkDestination: "sms:+15551234567" }).success).toBe(false);
    expect(ok({ ...base, linkAction: "nope", linkDestination: "https://example.com" }).success).toBe(false);
  });
});

describe("hasContent", () => {
  const none = { message: null, linkAction: null, linkDestination: null };
  it("is false for an update that would change nothing", () => {
    expect(hasContent(none, false)).toBe(false);
    expect(hasContent({ ...none, message: "  " }, false)).toBe(false);
    expect(hasContent({ ...none, linkAction: "website" }, false)).toBe(false);
  });
  it("is true for a banner, a staged pass or a complete link swap", () => {
    expect(hasContent({ ...none, message: "Hi" }, false)).toBe(true);
    expect(hasContent(none, true)).toBe(true);
    expect(hasContent({ ...none, linkAction: "website", linkDestination: "https://example.com" }, false)).toBe(true);
  });
});

describe("isPhoneTested", () => {
  it("holds only for the exact version that was sent to a test phone", () => {
    expect(isPhoneTested({ revision: 1, testedRevision: null })).toBe(false);
    expect(isPhoneTested({ revision: 3, testedRevision: 3 })).toBe(true);
    expect(isPhoneTested({ revision: 4, testedRevision: 3 })).toBe(false); // edited since
  });
});

describe("will a banner show?", () => {
  const live = { secondaryValue: "Tap below for Pocari updates", updateMessage: null, updatePlacement: null };
  const pushed = (message: string, placement: "back" | "front") => ({ ...live, updateMessage: message, updatePlacement: placement });

  it("reads the two banner fields exactly as the pass builder writes them", () => {
    expect(bannerState(live)).toEqual({ carrier: null, update: null, where: "Tap below for Pocari updates" });
    expect(bannerState({ ...live, secondaryValue: null })).toEqual({ carrier: null, update: null, where: "Tap for the map" });
    expect(bannerState(pushed("Hello", "back"))).toEqual({ carrier: "update", update: "Hello", where: "Tap below for Pocari updates" });
    expect(bannerState(pushed("Hello", "front"))).toEqual({ carrier: "where", update: null, where: "Hello" });
    // A test pass's own update wins over the campaign's live message.
    expect(bannerState(pushed("Old", "back"), { message: "New", placement: "front" })).toEqual({ carrier: "where", update: null, where: "New" });
  });

  it("a first message shows; the same message again in the same place does not", () => {
    const first = { message: "Pocari is in your wallet", placement: "back" };
    expect(bannerWouldBeSilent(live, first, null)).toBe(false);
    expect(bannerWouldBeSilent(pushed("Pocari is in your wallet", "back"), first, null)).toBe(true);
    expect(bannerWouldBeSilent(pushed("Pocari is in your wallet", "back"), { ...first, message: "  Pocari is in your wallet " }, null)).toBe(true);
    expect(bannerWouldBeSilent(pushed("Pocari is in your wallet", "back"), { ...first, message: "Pocari is in your Wallet" }, null)).toBe(false);
    // Same words, other side of the pass: a different field changes, so it shows.
    expect(bannerWouldBeSilent(pushed("Pocari is in your wallet", "back"), { ...first, placement: "front" }, null)).toBe(false);
    expect(bannerWouldBeSilent(pushed("Pocari is in your wallet", "front"), { ...first, placement: "front" }, null)).toBe(true);
  });

  it("a front message that repeats the footer line already on the pass is silent", () => {
    expect(bannerWouldBeSilent(live, { message: "Tap below for Pocari updates", placement: "front" }, null)).toBe(true);
    expect(bannerWouldBeSilent(live, { message: "Tap below for Pocari updates", placement: "back" }, null)).toBe(false);
    expect(bannerWouldBeSilent({ ...live, secondaryValue: null }, { message: "Tap for the map", placement: "front" }, null)).toBe(true);
  });

  it("an update with no message is silent on purpose and is never flagged", () => {
    expect(bannerWouldBeSilent(live, { message: null, placement: "back" }, null)).toBe(false);
    expect(bannerWouldBeSilent(pushed("Hello", "front"), { message: "   ", placement: "front" }, null)).toBe(false);
    // …and it leaves the live message where it is.
    expect(updateBannerState(pushed("Hello", "front"), { message: null, placement: "back" }, null)).toEqual(bannerState(pushed("Hello", "front")));
  });

  it("compares what one phone has with what it is about to get", () => {
    const a = updateBannerState(live, { message: "Same words", placement: "back" }, null);
    const b = updateBannerState(live, { message: "Same words", placement: "back" }, null);
    const c = updateBannerState(live, { message: "Other words", placement: "back" }, null);
    expect(bannerWillShow(bannerState(live), a)).toBe(true); // live pass → update A
    expect(bannerWillShow(a, b)).toBe(false); // update A → a different update with the same words
    expect(bannerWillShow(a, c)).toBe(true);
    expect(bannerWillShow(a, bannerState(live))).toBe(false); // taking it back off never announces
  });

  it("a blocked push is a 409 the console can tell apart", () => {
    expect(updateErrorStatus("no_banner")).toBe(409);
  });
});

describe("test pass serials and expiry", () => {
  it("a test serial is prefixed, and both kinds are recognised", () => {
    const test = newTestSerial();
    expect(test).toMatch(/^TEST-[0-9a-f]{32}$/);
    expect(isSerial(test)).toBe(true);
    expect(isSerial("a".repeat(32))).toBe(true);
    for (const bad of ["", "TEST-", "test-" + "a".repeat(32), "TEST-" + "a".repeat(31), "A".repeat(32), `${"a".repeat(32)}/x`, "preview-abc123"]) {
      expect(isSerial(bad), bad).toBe(false);
    }
  });

  it("a test pass runs out after the set number of days; a real pass never does", () => {
    const now = Date.UTC(2027, 0, 20);
    const day = 24 * 3600 * 1000;
    const made = (daysAgo: number) => new Date(now - daysAgo * day);
    expect(TEST_PASS_TTL_DAYS).toBe(14);
    expect(testPassExpired({ isTest: true, createdAt: made(13.9) }, now)).toBe(false);
    expect(testPassExpired({ isTest: true, createdAt: made(14.1) }, now)).toBe(true);
    expect(testPassExpired({ isTest: false, createdAt: made(400) }, now)).toBe(false);
    expect(testPassCutoff(now).getTime()).toBe(now - 14 * day);
    expect(testPassDaysLeft(made(0), now)).toBe(14);
    expect(testPassDaysLeft(made(13.5), now)).toBe(1);
    expect(testPassDaysLeft(made(20), now)).toBe(0);
  });
});
