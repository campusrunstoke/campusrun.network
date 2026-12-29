import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

/**
 * The pass-link redirect (/r/{serial}/{action}) reads from Next's data cache so that most
 * taps need no database. These tests replace the cache with a small in-memory one that
 * behaves as Next's does for the calls made (a value is stored unless the lookup throws;
 * a tag clears its entries), and the database with one that answers from fixtures and
 * counts every query — so "how many queries did this tap cost?" is observable.
 */
const h = vi.hoisted(() => ({
  store: new Map<string, { value: unknown; tags: string[] }>(),
  cacheDown: false,
  revalidated: [] as [string, unknown][],
  queries: [] as string[],
  passes: new Map<string, { serial: string; campaignId: string; cardId: string; isTest: boolean; testUpdateId: string | null }>(),
  links: new Map<string, { action: string; destination: string }[]>(),
  logged: [] as Record<string, unknown>[],
  stagedDestination: null as string | null,
}));

vi.mock("next/cache", () => ({
  unstable_cache:
    (fn: () => Promise<unknown>, keyParts: string[], opts?: { tags?: string[] }) =>
    async () => {
      if (h.cacheDown) throw new Error("Invariant: incrementalCache missing in unstable_cache");
      const key = JSON.stringify(keyParts);
      const hit = h.store.get(key);
      if (hit) return hit.value;
      const value = await fn(); // a throw stores nothing
      h.store.set(key, { value: JSON.parse(JSON.stringify(value)), tags: opts?.tags ?? [] });
      return value;
    },
  revalidateTag: (tag: string, profile: unknown) => {
    h.revalidated.push([tag, profile]);
    for (const [key, entry] of h.store) if (entry.tags.includes(tag)) h.store.delete(key);
  },
}));

vi.mock("@/lib/db", async () => {
  // Tables are told apart by name, not identity: one test reloads the modules (a "cold
  // start"), after which the code under test holds a fresh copy of the schema.
  const { getTableName } = await import("drizzle-orm");
  // The values bound into a drizzle condition, in order.
  const params = (node: unknown, out: unknown[] = []): unknown[] => {
    if (!node || typeof node !== "object") return out;
    const n = node as { queryChunks?: unknown[]; value?: unknown; constructor: { name: string } };
    if (n.constructor.name === "Param") out.push(n.value);
    for (const c of n.queryChunks ?? []) params(c, out);
    return out;
  };
  const db = {
    select: () => {
      let table = "";
      let joined = false;
      const chain = {
        from: (t: unknown) => ((table = getTableName(t as never)), chain),
        leftJoin: () => ((joined = true), chain),
        where: (cond: unknown) => {
          const [first, second] = params(cond) as string[];
          let rows: unknown[] = [];
          if (table === "passes" && joined) {
            h.queries.push("pass+links");
            const p = h.passes.get(first);
            const ls = p ? (h.links.get(p.campaignId) ?? []) : [];
            rows = !p ? [] : ls.length ? ls.map((l) => ({ ...p, ...l })) : [{ ...p, action: null, destination: null }];
          } else if (table === "passes") {
            h.queries.push("pass");
            const p = h.passes.get(first);
            rows = p ? [p] : [];
          } else if (table === "wallet_links") {
            h.queries.push(second ? "link" : "links");
            rows = (h.links.get(first) ?? []).filter((l) => !second || l.action === second);
          }
          const result = Promise.resolve(rows);
          return Object.assign(result, { limit: () => result });
        },
      };
      return chain;
    },
  };
  return { db };
});
vi.mock("@/lib/wallet/events", () => ({
  logEvent: async (e: Record<string, unknown>) => {
    h.logged.push(e);
  },
}));
vi.mock("@/lib/wallet/updates", () => ({
  testPassLinkDestination: async () => h.stagedDestination,
}));
// after(): run the work straight away, as it would once the response has gone.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (work: () => unknown) => void work(),
}));

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const LIVE = "0123456789abcdef0123456789abcdef";
const OTHER = "e".repeat(32);
const TEST = `TEST-${"a".repeat(32)}`;
const OLD_TEST = "f".repeat(32); // a test pass minted before test serials had a prefix
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15";

beforeEach(() => {
  h.store.clear();
  h.cacheDown = false;
  h.revalidated.length = 0;
  h.queries.length = 0;
  h.logged.length = 0;
  h.stagedDestination = null;
  h.passes.clear();
  h.links.clear();
  h.passes.set(LIVE, { serial: LIVE, campaignId: C1, cardId: "pocari-0001", isTest: false, testUpdateId: null });
  h.passes.set(OTHER, { serial: OTHER, campaignId: C1, cardId: "pocari-0002", isTest: false, testUpdateId: null });
  h.passes.set(TEST, { serial: TEST, campaignId: C1, cardId: "TEST PASS", isTest: true, testUpdateId: "u1" });
  h.passes.set(OLD_TEST, { serial: OLD_TEST, campaignId: C1, cardId: "TEST PASS", isTest: true, testUpdateId: "u1" });
  h.links.set(C1, [
    { action: "website", destination: "https://www.instagram.com/pocarisweatusa" },
    { action: "shop", destination: "https://www.campusrun.network/offer/{pass}" },
  ]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const cost = async <T,>(run: () => Promise<T>): Promise<[T, string[]]> => {
  h.queries.length = 0;
  const out = await run();
  return [out, [...h.queries]];
};

describe("resolvePassLinks: at most one query, usually none", () => {
  it("first tap on a pass: one query for the pass and its links together", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual(["pass+links"]);
    expect(found).toEqual({
      pass: { campaignId: C1, cardId: "pocari-0001", isTest: false },
      links: { website: "https://www.instagram.com/pocarisweatusa", shop: "https://www.campusrun.network/offer/{pass}" },
      queried: true,
    });
  });

  it("second tap on the same pass: the pass is cached, one query for the campaign's links", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    await resolvePassLinks(LIVE);
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual(["links"]);
    expect(found?.links.website).toBe("https://www.instagram.com/pocarisweatusa");
  });

  it("from then on: no query at all — and none for another pass's links either", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    await resolvePassLinks(LIVE);
    await resolvePassLinks(LIVE);
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual([]);
    expect(found).toMatchObject({ pass: { campaignId: C1, cardId: "pocari-0001" }, queried: false });
    // A different holder's first tap: one query (their pass); their second: none.
    expect((await cost(() => resolvePassLinks(OTHER)))[1]).toEqual(["pass+links"]);
    expect((await cost(() => resolvePassLinks(OTHER)))[1]).toEqual([]);
  });

  it("a cold start changes nothing: what was cached is still there for a fresh copy of the code", async () => {
    const first = await import("@/lib/wallet/link-cache");
    await first.resolvePassLinks(LIVE);
    await first.resolvePassLinks(LIVE);
    vi.resetModules(); // a new function instance: module state gone, the data cache not
    const second = await import("@/lib/wallet/link-cache");
    const [found, queries] = await cost(() => second.resolvePassLinks(LIVE));
    expect(queries).toEqual([]);
    expect(found?.links.shop).toBe("https://www.campusrun.network/offer/{pass}");
  });

  it("the link cache holds no module-level state of its own", () => {
    const src = readFileSync(join(process.cwd(), "lib/wallet/link-cache.ts"), "utf8");
    expect(src).not.toMatch(/new Map\(|new WeakMap\(|globalThis/);
    expect(src).toContain('from "next/cache"');
  });

  it("an unknown serial is never stored, so it can't fill the cache", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    const missing = "9".repeat(32);
    expect(await resolvePassLinks(missing)).toBeNull();
    expect(h.store.size).toBe(0);
    // …and a pass minted later is found.
    h.passes.set(missing, { serial: missing, campaignId: C1, cardId: "pocari-0003", isTest: false, testUpdateId: null });
    expect((await resolvePassLinks(missing))?.pass.cardId).toBe("pocari-0003");
  });

  it("a campaign with no links still resolves, with nothing to follow", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    h.passes.set(LIVE, { serial: LIVE, campaignId: C2, cardId: "x-0001", isTest: false, testUpdateId: null });
    expect(await resolvePassLinks(LIVE)).toMatchObject({ pass: { campaignId: C2 }, links: {} });
    expect(await resolvePassLinks(LIVE)).toMatchObject({ links: {} });
  });

  it("if the cache itself is unavailable: the same single query, straight from the database", async () => {
    const { resolvePassLinks } = await import("@/lib/wallet/link-cache");
    h.cacheDown = true;
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual(["pass+links"]);
    expect(found?.links.website).toBe("https://www.instagram.com/pocarisweatusa");
    expect((await cost(() => resolvePassLinks("9".repeat(32))))[0]).toBeNull();
  });
});

describe("a pass handed to a phone is cached there and then", () => {
  it("after warming, the holder's very first tap needs no query", async () => {
    const { warmPassLinks, resolvePassLinks } = await import("@/lib/wallet/link-cache");
    const [, warming] = await cost(() => warmPassLinks(LIVE));
    expect(warming).toEqual(["pass+links", "links"]);
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual([]);
    expect(found?.links.website).toBe("https://www.instagram.com/pocarisweatusa");
    // Warming an already-warm pass costs nothing.
    expect((await cost(() => warmPassLinks(LIVE)))[1]).toEqual([]);
    // A second pass of the same campaign only needs its own row.
    expect((await cost(() => warmPassLinks(OTHER)))[1]).toEqual(["pass+links"]);
    expect((await cost(() => resolvePassLinks(OTHER)))[1]).toEqual([]);
  });

  it("warming never throws, and an unknown serial stores nothing", async () => {
    const { warmPassLinks } = await import("@/lib/wallet/link-cache");
    await expect(warmPassLinks("9".repeat(32))).resolves.toBeUndefined();
    expect(h.store.size).toBe(0);
    h.cacheDown = true;
    h.passes.clear();
    await expect(warmPassLinks(LIVE)).resolves.toBeUndefined();
  });

  it("both places that hand out a real pass warm it; a test pass is left out", () => {
    const root = process.cwd();
    const pass = readFileSync(join(root, "app/pass/[serial]/route.ts"), "utf8");
    expect(pass).toContain("pass.isTest ? null : warmPassLinks(serial)");
    expect(readFileSync(join(root, "app/c/[cardId]/route.ts"), "utf8")).toContain("warmPassLinks(serial),");
  });
});

describe("a changed link is followed from the very next tap", () => {
  it("forgetCampaignLinks drops that campaign's links at once, and only that campaign's", async () => {
    const { resolvePassLinks, forgetCampaignLinks, campaignLinksTag } = await import("@/lib/wallet/link-cache");
    await resolvePassLinks(LIVE);
    await resolvePassLinks(LIVE); // pass and links both cached now
    h.links.set(C1, [{ action: "website", destination: "https://www.instagram.com/p/GOFER/" }]);
    expect((await resolvePassLinks(LIVE))?.links.website).toBe("https://www.instagram.com/pocarisweatusa"); // still cached

    forgetCampaignLinks(C1);
    expect(h.revalidated).toEqual([[campaignLinksTag(C1), { expire: 0 }]]); // expire now, not "serve stale once more"
    const [found, queries] = await cost(() => resolvePassLinks(LIVE));
    expect(queries).toEqual(["links"]);
    expect(found?.links).toEqual({ website: "https://www.instagram.com/p/GOFER/" });
    expect(campaignLinksTag(C1)).not.toBe(campaignLinksTag(C2));
  });

  it("forgetCampaignLinks never throws, so a link save can't fail on it", async () => {
    const { forgetCampaignLinks } = await import("@/lib/wallet/link-cache");
    const cache = await import("next/cache");
    const spy = vi.spyOn(cache, "revalidateTag").mockImplementation(() => {
      throw new Error("Invariant: static generation store missing");
    });
    expect(() => forgetCampaignLinks(C1)).not.toThrow();
    spy.mockRestore();
  });

  it("everything that writes a live pass link clears the cache; the links also expire on their own", async () => {
    const root = process.cwd();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk(join(root, "app"));
    walk(join(root, "lib"));
    const writers = files
      .filter((p) => /\.(insert|update|delete)\(walletLinks\)/.test(readFileSync(p, "utf8")))
      .map((p) => p.slice(root.length + 1))
      .sort();
    // Creating a campaign also inserts links, but a campaign that didn't exist has nothing cached.
    expect(writers).toEqual([
      "app/api/admin/wallet/campaigns/[id]/design/route.ts",
      "app/api/admin/wallet/campaigns/route.ts",
      "lib/wallet/updates.ts",
    ]);
    for (const w of ["app/api/admin/wallet/campaigns/[id]/design/route.ts", "lib/wallet/updates.ts"]) {
      expect(readFileSync(join(root, w), "utf8"), w).toMatch(/forgetCampaignLinks\(\w+\);/);
    }
    const { LINKS_TTL_SECONDS } = await import("@/lib/wallet/link-cache");
    expect(LINKS_TTL_SECONDS).toBeLessThanOrEqual(600);
  });
});

describe("GET /r/{serial}/{action}", () => {
  const tap = async (serial: string, action: string, ua = IPHONE) => {
    const { GET } = await import("@/app/r/[serial]/[action]/route");
    const res = await GET(new NextRequest(`http://localhost/r/${serial}/${action}`, { headers: { "user-agent": ua } }), {
      params: Promise.resolve({ serial, action }),
    });
    await new Promise((r) => setTimeout(r, 0));
    return res;
  };
  const SITE = "https://www.campusrun.network";

  it("redirects to the campaign's link and counts the click", async () => {
    const res = await tap(LIVE, "website");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://www.instagram.com/pocarisweatusa");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(h.logged).toEqual([
      expect.objectContaining({ type: "click", campaignId: C1, cardId: "pocari-0001", passSerial: LIVE, action: "website", destination: "https://www.instagram.com/pocarisweatusa", deviceType: "ios" }),
    ]);
  });

  it("fills in this pass on our own per-pass pages", async () => {
    expect((await tap(LIVE, "shop")).headers.get("location")).toBe(`${SITE}/offer/${LIVE}`);
  });

  it("a warm tap redirects, and still counts, without reading the database", async () => {
    await tap(LIVE, "website");
    await tap(LIVE, "website");
    h.logged.length = 0;
    const [res, queries] = await cost(() => tap(LIVE, "shop"));
    expect(queries).toEqual([]);
    expect(res.headers.get("location")).toBe(`${SITE}/offer/${LIVE}`);
    expect(h.logged).toHaveLength(1); // the click is written afterwards; that write isn't a lookup
  });

  it("the destination never comes from the URL", async () => {
    const res = await tap(LIVE, "video"); // a link type this campaign doesn't have
    expect(res.headers.get("location")).toBe(`${SITE}/`);
  });

  it("anything that isn't a pass serial or a link type goes to the site without a lookup", async () => {
    for (const [serial, action] of [["abc", "website"], [`${LIVE}0`, "website"], [LIVE.toUpperCase(), "website"], ["../admin", "website"], [LIVE, "nope"], [LIVE, "https://evil.example"]]) {
      const [res, queries] = await cost(() => tap(serial, action));
      expect(res.status, `${serial}/${action}`).toBe(302);
      expect(res.headers.get("location"), `${serial}/${action}`).toBe(`${SITE}/`);
      expect(queries, `${serial}/${action}`).toEqual([]);
    }
    expect(h.logged).toEqual([]);
    expect(h.store.size).toBe(0);
  });

  it("an unknown pass goes to the site and nothing is counted", async () => {
    const res = await tap("9".repeat(32), "website");
    expect(res.headers.get("location")).toBe(`${SITE}/`);
    expect(h.logged).toEqual([]);
  });

  it("a link-preview robot is forwarded but not counted", async () => {
    const res = await tap(LIVE, "website", "facebookexternalhit/1.1");
    expect(res.headers.get("location")).toBe("https://www.instagram.com/pocarisweatusa");
    expect(h.logged).toEqual([]);
  });

  it("a test pass is never read from, or put in, the cache; it follows its update's link; it isn't counted", async () => {
    h.stagedDestination = "https://www.instagram.com/p/STAGED/";
    for (const serial of [TEST, TEST]) {
      const [res, queries] = await cost(() => tap(serial, "website"));
      expect(queries).toEqual(["pass"]); // read from the database every time
      expect(res.headers.get("location")).toBe("https://www.instagram.com/p/STAGED/");
    }
    expect(h.store.size).toBe(0);
    // With no staged link for that action it falls back to the live one, still uncached.
    h.stagedDestination = null;
    const [res, queries] = await cost(() => tap(TEST, "website"));
    expect(queries).toEqual(["pass", "link"]);
    expect(res.headers.get("location")).toBe("https://www.instagram.com/pocarisweatusa");
    expect(h.logged).toEqual([]);
  });

  it("an older test pass (no prefix) is recognised by its flag and treated the same", async () => {
    h.stagedDestination = "https://www.instagram.com/p/STAGED/";
    for (let i = 0; i < 2; i++) {
      const res = await tap(OLD_TEST, "website");
      expect(res.headers.get("location")).toBe("https://www.instagram.com/p/STAGED/");
    }
    expect(h.logged).toEqual([]);
  });

  it("a link changed and cleared is followed by a pass that was already cached", async () => {
    const { forgetCampaignLinks } = await import("@/lib/wallet/link-cache");
    await tap(LIVE, "website");
    await tap(LIVE, "website");
    h.links.set(C1, [{ action: "website", destination: "https://www.instagram.com/p/GOFER/" }]);
    forgetCampaignLinks(C1);
    expect((await tap(LIVE, "website")).headers.get("location")).toBe("https://www.instagram.com/p/GOFER/");
  });
});
