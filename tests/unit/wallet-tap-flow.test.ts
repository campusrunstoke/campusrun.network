import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getTableColumns, getTableName } from "drizzle-orm";
import { NextRequest } from "next/server";
import { walletCampaigns } from "@/lib/db/schema";
import { campaignWithoutArtwork, HEAVY_CAMPAIGN_COLUMNS } from "@/lib/wallet/campaign-columns";
import { FIRST_CHECK_MS, nextCheckIn, POLL_FOR_MS } from "@/app/get/[serial]/polling";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

/* ------------------------------ "Added to your Wallet!" ------------------------------ */

const h = vi.hoisted(() => ({
  asked: [] as { table: string; params: unknown[] }[],
  registrations: [] as { passSerial: string; createdAt: Date }[],
  status: "created" as string,
}));

vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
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
      const chain = {
        from: (t: unknown) => ((table = nameOf(t as never)), chain),
        where: (cond: unknown) => {
          const bound = params(cond);
          h.asked.push({ table, params: bound });
          let rows: unknown[] = [];
          if (table === "passes") rows = [{ status: h.status }];
          if (table === "pass_registrations") {
            const [serial, since] = bound as [string, Date | string];
            const after = new Date(since).getTime();
            rows = h.registrations.filter((r) => r.passSerial === serial && r.createdAt.getTime() > after).map(() => ({ id: "r" }));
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

const SERIAL = "0123456789abcdef0123456789abcdef";
const OPENED = Date.UTC(2026, 11, 28, 20, 0, 0); // when the loading page was opened
const status = async (query = "") => {
  const { GET } = await import("@/app/api/pass/[serial]/status/route");
  const res = await GET(new NextRequest(`http://localhost/api/pass/${SERIAL}/status${query}`), { params: Promise.resolve({ serial: SERIAL }) });
  return (await res.json()) as { added: boolean };
};

beforeEach(() => {
  h.asked.length = 0;
  h.registrations.length = 0;
  h.status = "created";
});

describe("has this pass been added since the loading page opened?", () => {
  it("a pass that was already in a Wallet is NOT 'added' for someone who has only just opened the page", async () => {
    h.status = "added"; // this phone's from an earlier tap, or another person's on a one-per-card campaign
    h.registrations.push({ passSerial: SERIAL, createdAt: new Date(OPENED - 86_400_000) });
    expect(await status(`?since=${OPENED}`)).toEqual({ added: false });
  });

  it("it flips once a phone registers the pass after the page opened", async () => {
    h.status = "added";
    h.registrations.push({ passSerial: SERIAL, createdAt: new Date(OPENED - 86_400_000) });
    h.registrations.push({ passSerial: SERIAL, createdAt: new Date(OPENED + 9_000) });
    expect(await status(`?since=${OPENED}`)).toEqual({ added: true });
  });

  it("a first-time add flips the same way", async () => {
    expect(await status(`?since=${OPENED}`)).toEqual({ added: false });
    h.registrations.push({ passSerial: SERIAL, createdAt: new Date(OPENED + 4_000) });
    expect(await status(`?since=${OPENED}`)).toEqual({ added: true });
  });

  it("a registration at the very instant the page opened does not count; another pass's never does", async () => {
    h.registrations.push({ passSerial: SERIAL, createdAt: new Date(OPENED) });
    h.registrations.push({ passSerial: "e".repeat(32), createdAt: new Date(OPENED + 5_000) });
    expect(await status(`?since=${OPENED}`)).toEqual({ added: false });
  });

  it("with `since` it asks about registrations, by this serial and that moment", async () => {
    await status(`?since=${OPENED}`);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].table).toBe("pass_registrations");
    expect(h.asked[0].params[0]).toBe(SERIAL);
    expect(new Date(h.asked[0].params[1] as string).getTime()).toBe(OPENED);
  });

  it("a loading page from before this change (no `since`) is answered as it used to be", async () => {
    h.status = "added";
    expect(await status()).toEqual({ added: true });
    expect(h.asked.map((a) => a.table)).toEqual(["passes"]);
    // …and a `since` that isn't a plain timestamp is treated as absent, not trusted.
    for (const bad of ["?since=abc", "?since=-5", "?since=1e9", "?since=", "?since=1798499999999%20or%201=1"]) {
      h.asked.length = 0;
      await status(bad);
      expect(h.asked.map((a) => a.table), bad).toEqual(["passes"]);
    }
  });

  it("the loading page takes its opening time from the database's clock and never treats 'already added' as added", () => {
    const page = read("app/get/[serial]/page.tsx");
    expect(page).toContain("extract(epoch from now())");
    expect(page).toContain("openedAt={Number(pass.openedAt)}");
    expect(page).toContain('already={pass.status === "added"}');
    const loader = read("app/get/[serial]/PassLoader.tsx");
    expect(loader).toContain("/status?since=${openedAt}");
    // The only way to the "Added" screen is a positive answer from that check.
    expect(loader.match(/setPhase\("added"\)/g)).toHaveLength(1);
    expect(loader).not.toMatch(/useState<Phase>\((already|"added")/);
  });
});

describe("the loading page stops asking", () => {
  it("checks quickly at first, slower after 30 seconds, and stops at three minutes", () => {
    expect(nextCheckIn(0)).toBe(1500);
    expect(nextCheckIn(29_999)).toBe(1500);
    expect(nextCheckIn(30_000)).toBe(3000);
    expect(nextCheckIn(POLL_FOR_MS - 1)).toBe(3000);
    expect(nextCheckIn(POLL_FOR_MS)).toBeNull();
    expect(nextCheckIn(24 * 3_600_000)).toBeNull();
  });

  it("a tab left open makes a bounded number of requests (it used to make one every 1.5s, forever)", () => {
    let age = FIRST_CHECK_MS, checks = 0;
    for (;;) {
      checks++;
      const wait = nextCheckIn(age);
      if (wait === null) break;
      age += wait;
    }
    expect(checks).toBeGreaterThan(40);
    expect(checks).toBeLessThanOrEqual(75);
  });

  it("coming back to the page checks again, and the timers are cleaned up", () => {
    const loader = read("app/get/[serial]/PassLoader.tsx");
    expect(loader).toContain('document.addEventListener("visibilitychange", onReturn)');
    expect(loader).toContain('document.removeEventListener("visibilitychange", onReturn)');
    expect(loader).toContain("clearTimeout(timer)");
    expect(loader).not.toMatch(/while\s*\(/);
  });
});

/* ------------------------------- lighter campaign reads ------------------------------- */

describe("campaign rows without their artwork", () => {
  it("leaves out exactly the images and the layer document, and keeps every other column", () => {
    const all = Object.keys(getTableColumns(walletCampaigns));
    const light = Object.keys(campaignWithoutArtwork);
    expect([...HEAVY_CAMPAIGN_COLUMNS].sort()).toEqual(
      ["artwork1xPng", "artwork2xPng", "backgroundPng", "design", "iconPng", "logoPng", "primaryLogo1xPng", "primaryLogo2xPng", "primaryLogoPng", "stripPng"].sort(),
    );
    expect(light.sort()).toEqual(all.filter((c) => !HEAVY_CAMPAIGN_COLUMNS.includes(c)).sort());
    for (const c of HEAVY_CAMPAIGN_COLUMNS) expect(all).toContain(c); // each name is a real column
    // Any base64 image column added later must be listed as heavy too.
    for (const c of all.filter((n) => /Png$/.test(n))) expect(HEAVY_CAMPAIGN_COLUMNS, c).toContain(c);
    expect(getTableName(walletCampaigns)).toBe("wallet_campaigns");
  });

  it("only code that builds a pass, edits its design, or pushes an update reads a whole campaign row", () => {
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
    const whole = files
      .filter((p) => /\.select\(\)\s*\.from\(walletCampaigns\)/.test(readFileSync(p, "utf8")))
      .map((p) => p.slice(root.length + 1))
      .sort();
    expect(whole).toEqual([
      "app/admin/wallet/[id]/design/page.tsx", // the designer
      "app/admin/wallet/[id]/page.tsx", // compares the live artwork with each update's copy
      "app/admin/wallet/[id]/report/page.tsx",
      "app/admin/wallet/[id]/updates/[updateId]/design/page.tsx", // the staged designer
      "app/api/admin/wallet/campaigns/[id]/artwork/[slot]/route.ts",
      "app/api/admin/wallet/campaigns/[id]/assets/route.ts",
      "app/api/wallet/v1/passes/[passTypeId]/[serialNumber]/route.ts", // builds the pass for Apple
      "app/c/[cardId]/route.ts", // builds the pass on a direct-download tap
      "app/pass/[serial]/route.ts", // builds the pass
      "lib/wallet/events.ts",
      "lib/wallet/update-http.ts", // admin update routes: test passes, staging, push
      "lib/wallet/updates.ts", // the push itself
    ]);
  });

  it("a tap reads the campaign's artwork only on the path that builds a pass", () => {
    const tap = read("app/c/[cardId]/route.ts");
    const firstFull = tap.indexOf(".select().from(walletCampaigns)");
    expect(firstFull).toBeGreaterThan(tap.indexOf("card.tapPage && authTokenDerivable()")); // after the loading-page redirect
    expect(firstFull).toBeGreaterThan(tap.indexOf("if (!authToken) return remember(webCoupon(serial));"));
    expect(tap.match(/\.select\(\)\s*\.from\(walletCampaigns\)/g)).toHaveLength(1);
  });
});

/* ------------------------------------ deployment ------------------------------------ */

describe("where the functions run", () => {
  it("is pinned to Portland, next to the database (Neon aws-us-west-2)", () => {
    expect(JSON.parse(read("vercel.json")).regions).toEqual(["pdx1"]);
  });

  it("no route has moved to the Edge runtime", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk(join(root, "app"));
    expect(files.filter((p) => /runtime\s*=\s*["']edge["']/.test(readFileSync(p, "utf8")))).toEqual([]);
  });

  it("live sending is still off", () => {
    expect(read("lib/wallet/push.ts")).toContain("export const LIVE_SENDING = false;");
  });
});
