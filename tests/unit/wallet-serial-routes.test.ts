import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

/**
 * Six routes check the shape of a pass serial before they look anything up. They used to
 * accept exactly 32 hex characters; they now also accept an operator's test serial
 * (TEST- + 32 hex). These tests run each route for real, with the database replaced by
 * one that records that it was asked and finds nothing — so "was the serial let through
 * to the lookup?" is observable:
 *
 *   • a live pass's serial (32 hex, no prefix) is let through, exactly as before;
 *   • a test serial is let through;
 *   • anything else is turned away before the database is touched.
 */
const h = vi.hoisted(() => ({ dbCalls: [] as string[] }));

vi.mock("@/lib/db", () => {
  // Every query builder call returns the same chain; awaiting it yields no rows.
  const rows = (): unknown => {
    const chain: unknown = new Proxy(() => {}, {
      get: (_t, prop) => (prop === "then" ? (resolve: (v: unknown[]) => void) => resolve([]) : () => chain),
    });
    return chain;
  };
  const db = new Proxy(
    {},
    {
      get: (_t, prop) => () => {
        h.dbCalls.push(String(prop));
        return rows();
      },
    },
  );
  return { db };
});
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
// The admin test route: signed in, campaign found. What is under test is its body check.
vi.mock("@/lib/wallet/update-http", async (original) => ({
  ...(await original<typeof import("@/lib/wallet/update-http")>()),
  adminAndCampaign: async () => ({ admin: { id: "00000000-0000-4000-8000-0000000000aa" }, campaign: {} }),
}));

const LIVE = "0123456789abcdef0123456789abcdef"; // a pass a person holds: 32 hex, no prefix
const LIVE_2 = "e".repeat(32);
const TEST = `TEST-${LIVE}`;
const BAD = [
  "abc",
  LIVE.slice(1), // 31
  `${LIVE}0`, // 33
  LIVE.toUpperCase(),
  `test-${LIVE}`,
  `TEST-${LIVE.slice(1)}`,
  `TEST_${LIVE}`,
  `XTEST-${LIVE}`,
  "preview-0a1b2c3d4e5f",
  `${LIVE}%2F..`,
];
const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) });
const get = (path: string) => new NextRequest(`http://localhost${path}`);
const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  h.dbCalls.length = 0;
});

describe("serial checks on the routes that changed", () => {
  it("GET /pass/{serial}", async () => {
    const { GET } = await import("@/app/pass/[serial]/route");
    for (const serial of [LIVE, LIVE_2, TEST]) {
      h.dbCalls.length = 0;
      const res = await GET(get(`/pass/${serial}`), params({ serial }));
      expect(h.dbCalls, serial).toEqual(["select"]); // looked up (and not found, in this fake)
      expect(res.status).toBe(404);
    }
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      const res = await GET(get("/pass/x"), params({ serial }));
      expect(res.status, serial).toBe(404);
      expect(h.dbCalls, serial).toEqual([]);
    }
  });

  it("GET /api/pass/{serial}/status", async () => {
    const { GET } = await import("@/app/api/pass/[serial]/status/route");
    for (const serial of [LIVE, LIVE_2, TEST]) {
      h.dbCalls.length = 0;
      const res = await GET(get(`/api/pass/${serial}/status`), params({ serial }));
      expect(h.dbCalls, serial).toEqual(["select"]);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ added: false });
    }
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      const res = await GET(get("/api/pass/x/status"), params({ serial }));
      expect(res.status, serial).toBe(404);
      expect(h.dbCalls, serial).toEqual([]);
    }
  });

  it("GET /get/{serial} (the loading page after a tap)", async () => {
    const { default: Page } = await import("@/app/get/[serial]/page");
    for (const serial of [LIVE, LIVE_2, TEST]) {
      h.dbCalls.length = 0;
      await expect(Page(params({ serial }))).rejects.toThrow("NOT_FOUND"); // no such pass in this fake…
      expect(h.dbCalls, serial).toEqual(["select"]); // …but it was looked up
    }
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      await expect(Page(params({ serial }))).rejects.toThrow("NOT_FOUND");
      expect(h.dbCalls, serial).toEqual([]);
    }
  });

  it("GET /offer/{serial}", async () => {
    const { default: Page } = await import("@/app/offer/[serial]/page");
    const open = (serial: string) => Page({ ...params({ serial }), searchParams: Promise.resolve({}) });
    for (const serial of [LIVE, LIVE_2, TEST]) {
      h.dbCalls.length = 0;
      await expect(open(serial)).rejects.toThrow("NOT_FOUND");
      expect(h.dbCalls, serial).toEqual(["select"]);
    }
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      await expect(open(serial)).rejects.toThrow("NOT_FOUND");
      expect(h.dbCalls, serial).toEqual([]);
    }
  });

  it("POST /api/offer/{serial}", async () => {
    const { POST } = await import("@/app/api/offer/[serial]/route");
    for (const serial of [LIVE, LIVE_2, TEST]) {
      h.dbCalls.length = 0;
      const res = await POST(post(`/api/offer/${serial}`, { answer: "Lemon" }), params({ serial }));
      expect(h.dbCalls, serial).toEqual(["select"]); // the pass lookup; nothing is inserted for an unknown pass
      expect(res.status).toBe(404);
    }
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      const res = await POST(post("/api/offer/x", { answer: "Lemon" }), params({ serial }));
      expect(res.status, serial).toBe(404);
      expect(h.dbCalls, serial).toEqual([]);
    }
  });

  it("POST …/updates/{id}/test (send to my phone)", async () => {
    const { POST } = await import("@/app/api/admin/wallet/campaigns/[id]/updates/[updateId]/test/route");
    const ids = { id: "00000000-0000-4000-8000-000000000001", updateId: "00000000-0000-4000-8000-000000000002" };
    const send = (body: unknown) => POST(post("/api/admin/x", body), params(ids));
    // A well-formed serial of either kind gets past the body check. (What it may then be
    // used for is decided by the database: only a pass flagged is_test of this campaign.)
    for (const serial of [LIVE, LIVE_2, TEST]) {
      for (const action of ["send", "reset"]) {
        h.dbCalls.length = 0;
        const res = await send({ serial, action });
        expect(res.status, `${action} ${serial}`).not.toBe(422);
        expect(h.dbCalls.length, `${action} ${serial}`).toBeGreaterThan(0);
      }
    }
    h.dbCalls.length = 0;
    expect((await send({ action: "send-all" })).status).not.toBe(422);
    for (const serial of BAD) {
      h.dbCalls.length = 0;
      expect((await send({ serial, action: "send" })).status, serial).toBe(422);
      expect(h.dbCalls, serial).toEqual([]);
    }
    expect((await send({ action: "send" })).status).toBe(422); // a single send needs a serial
    expect((await send({ serial: LIVE, action: "push" })).status).toBe(422);
  });

  it("no other serial check is left behind, and the tap cookie still means a real pass", () => {
    const root = join(__dirname, "../..");
    const read = (p: string) => readFileSync(join(root, p), "utf8");
    for (const p of [
      "app/pass/[serial]/route.ts",
      "app/api/pass/[serial]/status/route.ts",
      "app/get/[serial]/page.tsx",
      "app/offer/[serial]/page.tsx",
      "app/api/offer/[serial]/route.ts",
      "app/api/admin/wallet/campaigns/[id]/updates/[updateId]/test/route.ts",
    ]) {
      expect(read(p), p).not.toContain("[0-9a-f]{32}");
      expect(read(p), p).toMatch(/isSerial\b/);
    }
    // The serial a phone remembers from its first scan of a shared card is only ever a
    // real pass's: this check is deliberately NOT widened to test serials.
    expect(read("lib/wallet/events.ts")).toContain("rememberedSerial && /^[0-9a-f]{32}$/.test(rememberedSerial)");
  });
});
