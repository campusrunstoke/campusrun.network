import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http2 from "node:http2";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { isPushToken, sendApns, summarizePush } from "@/lib/wallet/push";
import { footerWithUpdate, updateBackRow } from "@/lib/wallet/pass";
import { isPhoneTested } from "@/lib/wallet/updates";
import { updateDraftSchema, UPDATE_MESSAGE_MAX } from "@/lib/validation";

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
 * The safety rail for this stage of the build: pushes can only be aimed at a test pass.
 * If someone adds another way to reach Apple, or a second caller of the sender, this
 * fails and the change has to be made on purpose.
 */
describe("push safety rail", () => {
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

  it("only lib/wallet/push.ts knows Apple's push service or calls the sender", () => {
    const offenders = sources.filter((p) => p !== pushFile && /push\.apple\.com|sendApns\s*\(|node:http2/.test(read(p)));
    expect(offenders.map((p) => p.replace(root, ""))).toEqual([]);
  });

  it("the only function that pushes selects test passes and nothing else", () => {
    const src = read(pushFile);
    const exported = [...src.matchAll(/export (?:async )?function (\w+)/g)].map((m) => m[1]);
    expect(exported.sort()).toEqual(["pushToTestPass", "sendApns", "summarizePush"]);
    const body = src.slice(src.indexOf("export async function pushToTestPass"));
    expect(body).toContain("eq(passes.isTest, true)");
    // Outside comments the sender appears twice: where it is defined, and as the default
    // sender of pushToTestPass. A third mention is a second caller.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code.match(/\bsendApns\b/g)?.length).toBe(2);
  });

  it("no route can send an update to real pass holders yet", () => {
    const routes = sources.filter((p) => p.includes("/app/api/")).map((p) => p.replace(root, ""));
    const updateRoutes = routes.filter((p) => p.includes("/update/") || p.includes("/test-pass/"));
    expect(updateRoutes.sort()).toEqual([
      "/app/api/admin/wallet/campaigns/[id]/test-pass/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/update/route.ts",
      "/app/api/admin/wallet/campaigns/[id]/update/test/route.ts",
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

describe("updateDraftSchema", () => {
  const ok = (v: unknown) => updateDraftSchema.safeParse(v);

  it("takes a message alone, on one line, defaulting to the back of the pass", () => {
    const r = ok({ message: "  Pocari is\n in  your wallet " });
    expect(r.success && r.data).toEqual({ message: "Pocari is in your wallet", placement: "back", linkAction: null, linkDestination: null });
  });

  it("needs a message, and caps its length", () => {
    expect(ok({ message: "   " }).success).toBe(false);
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

describe("isPhoneTested", () => {
  it("holds only for the exact wording that was sent to a test phone", () => {
    expect(isPhoneTested({ revision: 1, testedRevision: null })).toBe(false);
    expect(isPhoneTested({ revision: 3, testedRevision: 3 })).toBe(true);
    expect(isPhoneTested({ revision: 4, testedRevision: 3 })).toBe(false); // edited since
  });
});
