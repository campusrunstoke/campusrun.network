import { describe, it, expect } from "vitest";
import type { WalletCampaign, WalletUpdatePass } from "@/lib/db/schema";
import {
  applyStagedPass,
  campaignDesignFields,
  campaignDesignLinks,
  designFingerprint,
  liveFingerprint,
  stagedCampaignColumns,
  stagedFields,
  stagedLinkRows,
} from "@/lib/wallet/staged";

const campaign = {
  id: "11111111-1111-4111-8111-111111111111",
  brand: "Pocari Sweat",
  name: "LMU · Wed Oct 14",
  passStyle: "poster",
  headerText: null,
  organizationName: null,
  hideHeaderText: true,
  offerLabel: "POCARI SWEAT",
  offerValue: "Hydrate. Stay cool.",
  secondaryLabel: "ON CAMPUS",
  secondaryValue: "Tap below for Pocari updates",
  terms: null,
  textAlign: "left",
  fgColor: "rgb(255, 255, 255)",
  bgColor: "rgb(0, 84, 172)",
  labelColor: "rgb(190, 222, 255)",
  suppressHeaderDarkening: false,
  showBarcode: false,
  design: { version: 1 },
  backgroundPng: "QkFDS0dST1VORA==",
  stripPng: "U1RSSVA=",
  logoPng: "TE9HTw==",
  iconPng: "SUNPTg==",
  updateMessage: null,
  updatePlacement: null,
  placeLat: "33.970000",
} as unknown as WalletCampaign;

const liveLinks = [
  { action: "website" as const, label: "Pocari Sweat on Instagram", destination: "https://www.instagram.com/pocarisweatusa", featuredType: null },
  { action: "shop" as const, label: "Get Pocari updates", destination: "https://www.campusrun.network/offer/{pass}", featuredType: "viewOffersRewards" },
];

const staged = (over: Partial<WalletUpdatePass> = {}): WalletUpdatePass =>
  ({
    updateId: "22222222-2222-4222-8222-222222222222",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    design: { version: 1, staged: true },
    fields: { ...campaignDesignFields(campaign), offerValue: "Finals week. Stay cool.", terms: "While supplies last.", bgColor: "rgb(10, 20, 30)" },
    links: [{ action: "website", label: "Watch the shoot", destination: "https://www.instagram.com/p/GOFER/", featuredType: "auto" }],
    backgroundPng: "TkVXIEJBQ0tHUk9VTkQ=",
    stripPng: "TkVXIFNUUklQ",
    logoPng: "TE9HTw==",
    iconPng: "SUNPTg==",
    baseFingerprint: null,
    ...over,
  }) as WalletUpdatePass;

describe("copying the live pass", () => {
  it("captures every designer field of the campaign", () => {
    expect(campaignDesignFields(campaign)).toEqual({
      passStyle: "poster",
      headerText: null,
      organizationName: null,
      hideHeaderText: true,
      offerLabel: "POCARI SWEAT",
      offerValue: "Hydrate. Stay cool.",
      secondaryLabel: "ON CAMPUS",
      secondaryValue: "Tap below for Pocari updates",
      terms: null,
      textAlign: "left",
      fgColor: "rgb(255, 255, 255)",
      bgColor: "rgb(0, 84, 172)",
      labelColor: "rgb(190, 222, 255)",
      suppressHeaderDarkening: false,
      showBarcode: false,
    });
    expect(campaignDesignLinks(liveLinks)).toEqual([
      { action: "website", label: "Pocari Sweat on Instagram", destination: "https://www.instagram.com/pocarisweatusa", featuredType: "auto" },
      { action: "shop", label: "Get Pocari updates", destination: "https://www.campusrun.network/offer/{pass}", featuredType: "viewOffersRewards" },
    ]);
  });
});

describe("applying a staged pass", () => {
  it("with no staged pass, the campaign is returned as it is", () => {
    expect(applyStagedPass(campaign, null)).toBe(campaign);
  });

  it("builds from the staged design, artwork and wording, and leaves the campaign object alone", () => {
    const before = JSON.stringify(campaign);
    const effective = applyStagedPass(campaign, staged());
    expect(effective).not.toBe(campaign);
    expect(effective.offerValue).toBe("Finals week. Stay cool.");
    expect(effective.terms).toBe("While supplies last.");
    expect(effective.bgColor).toBe("rgb(10, 20, 30)");
    expect(effective.backgroundPng).toBe("TkVXIEJBQ0tHUk9VTkQ=");
    expect(effective.design).toEqual({ version: 1, staged: true });
    // Everything the designer doesn't control still comes from the campaign.
    expect(effective.id).toBe(campaign.id);
    expect(effective.brand).toBe("Pocari Sweat");
    expect(effective.placeLat).toBe("33.970000");
    expect(effective.updateMessage).toBeNull();
    expect(JSON.stringify(campaign)).toBe(before); // not mutated
  });

  it("gives the links the pass builder and the redirect use", () => {
    expect(stagedLinkRows(staged())).toEqual([
      { action: "website", label: "Watch the shoot", destination: "https://www.instagram.com/p/GOFER/", featuredType: null, featuredDirect: false },
    ]);
  });

  it("ignores a staged pass whose stored fields can't be read, rather than building a broken pass", () => {
    const broken = staged({ fields: { passStyle: "hologram" } });
    expect(stagedFields(broken)).toBeNull();
    expect(stagedCampaignColumns(broken)).toBeNull();
    expect(applyStagedPass(campaign, broken)).toBe(campaign);
    expect(stagedLinkRows(staged({ links: "nope" }))).toBeNull();
  });
});

describe("design fingerprint", () => {
  const base = () => ({
    fields: campaignDesignFields(campaign),
    links: campaignDesignLinks(liveLinks),
    design: campaign.design,
    backgroundPng: campaign.backgroundPng,
    stripPng: campaign.stripPng,
    logoPng: campaign.logoPng,
  });

  it("is the same for the same design, whatever order keys and links come back in", () => {
    const a = base();
    const b = base();
    b.fields = Object.fromEntries(Object.entries(b.fields).reverse()) as typeof b.fields;
    b.links = [...b.links].reverse();
    expect(designFingerprint(b)).toBe(designFingerprint(a));
    expect(liveFingerprint(campaign, liveLinks)).toBe(designFingerprint(a));
  });

  it("changes when the wording, a link, the layers or the artwork change", () => {
    const original = designFingerprint(base());
    expect(designFingerprint({ ...base(), fields: { ...base().fields, offerValue: "New" } })).not.toBe(original);
    expect(designFingerprint({ ...base(), links: base().links.slice(1) })).not.toBe(original);
    expect(designFingerprint({ ...base(), design: { version: 1, layers: [1] } })).not.toBe(original);
    expect(designFingerprint({ ...base(), backgroundPng: "T1RIRVI=" })).not.toBe(original);
  });
});
