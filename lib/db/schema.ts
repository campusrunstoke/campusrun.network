import { sql } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  timestamp,
  smallint,
  text,
  boolean,
  index,
  uniqueIndex,
  check,
  numeric,
  jsonb,
  integer,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * One row per NFC-tap submission.
 *
 * v1 stores the raw attribution params (e/b/c) denormalized on every row — this
 * keeps CSV export trivial forever and needs zero lookups at write time (the reason
 * the page is fast on bad LTE). `campaignId` is intentionally nullable now: when the
 * future card registry lands (campaigns + cards tables), it becomes an additive
 * migration + backfill, not a rewrite.
 */
export const submissions = pgTable(
  "submissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

    // Required. 1–5. Enforced in the app AND with a DB check constraint below.
    rating: smallint("rating").notNull(),

    // Optional — free stuff has no strings. Null when the tapper skips it.
    email: text("email"),

    // Attribution from the URL. All nullable: missing params must never break a write.
    eventId: text("event_id"), // ?e=  event / drop id
    brand: text("brand"), // ?b=  brand
    cardNumber: text("card_number"), // ?c=  physical card number

    userAgent: text("user_agent"),

    // Future card registry. Null in v1.
    campaignId: uuid("campaign_id"),
  },
  (t) => [
    index("submissions_created_at_idx").on(t.createdAt),
    index("submissions_brand_event_idx").on(t.brand, t.eventId),
    check("submissions_rating_range", sql`${t.rating} >= 1 AND ${t.rating} <= 5`),
  ],
);

export type Submission = typeof submissions.$inferSelect;
export type NewSubmission = typeof submissions.$inferInsert;

/** Admin accounts. Passwords are argon2id-hashed — never stored in plaintext. */
export const adminRoleEnum = pgEnum("admin_role", ["owner", "admin"]);

export const admins = pgTable("admins", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(), // stored lowercased
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: adminRoleEnum("role").notNull().default("admin"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
});

/**
 * Server-side sessions — the cookie holds a random token; we store only its
 * SHA-256 hash, so a DB leak can't be replayed. Rows are revocable (logout) and
 * expiring, which stateless JWTs can't do.
 */
export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    adminId: uuid("admin_id")
      .notNull()
      .references(() => admins.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    userAgent: text("user_agent"),
  },
  (t) => [
    index("admin_sessions_admin_id_idx").on(t.adminId),
    index("admin_sessions_expires_at_idx").on(t.expiresAt),
  ],
);

export type Admin = typeof admins.$inferSelect;
export type AdminSession = typeof adminSessions.$inferSelect;

/**
 * A campaign is a named (brand, event) pair — one physical drop for one client.
 * It generates the NFC link and groups submissions by matching brand+event, so the
 * capture page stays param-based and lookup-free. (The optional card registry, if we
 * ever add repointable cards, layers on top via submissions.campaign_id.)
 */
// "rating" → capture page (/stoked). "redirect" → log a tap, bounce to destinationUrl.
export const campaignTypeEnum = pgEnum("campaign_type", ["rating", "redirect"]);

export const campaigns = pgTable(
  "campaigns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(), // friendly, e.g. "ACME Fall 2025"
    type: campaignTypeEnum("type").notNull().default("rating"),
    destinationUrl: text("destination_url"), // required for type=redirect
    brand: text("brand").notNull(), // b
    eventId: text("event_id").notNull(), // e
    cardNumber: text("card_number"), // c — optional default card for the link
    active: boolean("active").notNull().default(true),
    createdBy: uuid("created_by").references(() => admins.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("campaigns_brand_event_uq").on(t.brand, t.eventId)],
);

export type Campaign = typeof campaigns.$inferSelect;
export type NewCampaign = typeof campaigns.$inferInsert;

/**
 * One row per tap on a redirect (smart-link) campaign — the click counter.
 * Rating campaigns count `submissions`; redirect campaigns count `taps`.
 */
export const taps = pgTable(
  "taps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    campaignId: uuid("campaign_id").references(() => campaigns.id, { onDelete: "set null" }),
    eventId: text("event_id"),
    brand: text("brand"),
    cardNumber: text("card_number"),
    clickId: text("click_id"), // cr_… — unique per tap, echoed to the client as ?cr_cid=
    referrer: text("referrer"), // Referer header (usually empty on NFC taps)
    city: text("city"), // x-vercel-ip-city, decoded — prod only
    region: text("region"), // x-vercel-ip-country-region
    country: text("country"), // x-vercel-ip-country (ISO 3166-1 alpha-2)
    userAgent: text("user_agent"),
  },
  (t) => [
    index("taps_created_at_idx").on(t.createdAt),
    index("taps_brand_event_idx").on(t.brand, t.eventId),
    // Non-unique on purpose: a unique-violation would be swallowed by /go's
    // catch and silently drop the tap. btree is enough for conversion joins.
    index("taps_click_id_idx").on(t.clickId),
  ],
);

export type Tap = typeof taps.$inferSelect;
export type NewTap = typeof taps.$inferInsert;

/**
 * Inbound intake — a brand filling in the "work with us" form. Deliberately its own
 * table: this is sales pipeline, not activation telemetry, and it has a different
 * lifecycle (a human works each row) than submissions/taps, which are append-only.
 */
export const leadStatusEnum = pgEnum("lead_status", [
  "new",
  "contacted",
  "qualified",
  "closed",
]);

export const leads = pgTable(
  "leads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

    // Required on the form.
    company: text("company").notNull(),
    contactName: text("contact_name").notNull(),
    email: text("email").notNull(), // stored lowercased

    // Optional.
    role: text("role"),
    phone: text("phone"),
    website: text("website"),
    interests: text("interests").array().notNull().default(sql`'{}'::text[]`),
    campuses: text("campuses"), // markets / schools they care about
    timeline: text("timeline"),
    budget: text("budget"),
    message: text("message"),
    heardFrom: text("heard_from"),

    // Pipeline state — the only field admins mutate after the fact.
    status: leadStatusEnum("status").notNull().default("new"),

    userAgent: text("user_agent"),
  },
  (t) => [
    index("leads_created_at_idx").on(t.createdAt),
    index("leads_status_idx").on(t.status),
  ],
);

export type Lead = typeof leads.$inferSelect;
export type NewLead = typeof leads.$inferInsert;

// ===========================================================================
// Wallet tracking (Deliverable 2)
//
// A student taps an NFC card → a coupon pass lands in Apple Wallet → they tap
// links on the pass → they redeem at a store. Every hop is one row in
// `wallet_events`, keyed to a campaign — that append-only log is the whole
// funnel + CSV. Alongside it, the Apple PassKit web-service protocol needs two
// small STATE tables (`passes`, `pass_registrations`) so we know a pass was
// added/removed and can push updates later. Kept entirely separate from the
// Deliverable-1 `campaigns`/`submissions`/`taps` tables — different product.
// ===========================================================================

/** Future hook (§7): v1 is always "none"; a per-campaign gate flips on later without a rebuild. */
export const gateModeEnum = pgEnum("gate_mode", ["none", "email", "phone"]);

/**
 * The five funnel hops, one row per hop in wallet_events — plus "update_sent", the
 * operator's own action (a Send update going out), so it shows in the Activity log.
 * Funnel maths filters by type, so an update never counts as a hop.
 */
export const walletEventTypeEnum = pgEnum("wallet_event_type", [
  "tap",
  "pass_added",
  "pass_removed",
  "click",
  "redemption",
  "update_sent",
]);

/**
 * A Send update's life: being written (draft) → locked and queued, ready to push on
 * demand (standby) → going out (sending) → sent. "sending" is the lock that makes a push
 * happen once. "ready" is an earlier name for standby and is no longer written.
 */
export const walletUpdateStatusEnum = pgEnum("wallet_update_status", [
  "draft",
  "ready",
  "sending",
  "sent",
  "discarded",
  "standby",
]);

export const deviceTypeEnum = pgEnum("device_type", ["ios", "android", "other"]);

/** Which link on the pass was tapped (§4 click.action_type). */
export const linkActionEnum = pgEnum("link_action", ["map", "website", "video", "shop", "giveaway"]);

/** How a redemption was captured (§5). staff_scan = option A, receipt = option B, etc. */
export const redemptionMethodEnum = pgEnum("redemption_method", [
  "staff_scan",
  "receipt",
  "shopify",
  "promo_code",
  "manual",
]);

export const passStatusEnum = pgEnum("pass_status", ["created", "added", "removed"]);

/** One brand activation (e.g. "Pocari · Fallapalooza LMU"). Scoped by brand from day one (§7 multi-brand). */
export const walletCampaigns = pgTable(
  "wallet_campaigns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    brand: text("brand").notNull(),
    name: text("name").notNull(),
    venue: text("venue"), // e.g. "LMU — Fallapalooza"
    active: boolean("active").notNull().default(true),
    gateMode: gateModeEnum("gate_mode").notNull().default("none"),
    // Per-campaign override of the global Pass Type ID (null → use the env default).
    passTypeIdentifier: text("pass_type_identifier"),

    // --- Pass design, per campaign (§ "every table scoped by campaign and brand") ---
    // Each brand's coupon should look like that brand, so every visible slot on the pass
    // is configurable here. All nullable: null falls back to the Campus Run defaults, so
    // a campaign created without design still produces a valid pass.
    // Visual style. "coupon" = classic layout (banner strip, works on every iOS).
    // "poster" = iOS 18+ full-bleed background event ticket. Switchable per campaign.
    passStyle: text("pass_style").notNull().default("coupon"),
    // "shared": a handful of cards on a table, scanned by many people — every phone gets
    // its own pass. "personal": one card handed to one person, one pass per card.
    // New campaigns are created shared; existing ones keep their behaviour.
    cardMode: text("card_mode").notNull().default("personal"),
    // Show a branded "your pass is loading" page on iPhone taps (then "added — open
    // Wallet"). Off = the tap downloads the pass directly, as before. A per-campaign
    // switch so it can be turned off instantly, no deploy.
    tapPage: boolean("tap_page").notNull().default(false),
    // Giveaway campaigns hide the barcode; flip back on to restore the scan-to-redeem flow.
    showBarcode: boolean("show_barcode").notNull().default(true),
    // Kill switch for the giveaway link — hides it from new passes instantly, no redeploy.
    giveawayEnabled: boolean("giveaway_enabled").notNull().default(false),
    headerText: text("header_text"), // top-right on the pass; falls back to `brand`
    // Who the pass says it is from (Apple's organizationName), so a client brand's pass
    // can carry the brand's name. Null → the site-wide default ("Campus Run"). A pass
    // already in a Wallet keeps the name it was issued with until it is next re-signed.
    organizationName: text("organization_name"),
    // The message from the last update that was pushed, and where it sits on the pass
    // ("back" | "front"). Part of the live pass from that push onward, for every holder
    // and every new tap. Null until an update has been pushed — drafts, tested and
    // standby updates never write here.
    updateMessage: text("update_message"),
    updatePlacement: text("update_placement"),
    // Layout controls. Apple allows no custom fonts in pass text, so brand typography
    // lives in the logo and artwork images; these only steer Apple's own fields.
    textAlign: text("text_align").notNull().default("left"), // left | center | right
    // Removes the shadow iOS 27 adds behind a poster's header, for bright artwork.
    suppressHeaderDarkening: boolean("suppress_header_darkening").notNull().default(false),
    // When the logo image already carries the brand wordmark, repeating it as header
    // text is what truncated ("Pocari Sweat x Campus…"). Hide it in that case.
    hideHeaderText: boolean("hide_header_text").notNull().default(false),
    // Poster event tickets REQUIRE these semantic tags — Apple silently falls back to the
    // blurred legacy layout if any is missing, which is not an error you can see.
    // Where the product is sold. Apple's "place" Featured Action and the lock-screen
    // location prompt both need real coordinates — a map URL alone isn't enough.
    placeLat: numeric("place_lat", { precision: 9, scale: 6 }),
    placeLon: numeric("place_lon", { precision: 9, scale: 6 }),
    placeLabel: text("place_label"),

    venueRegion: text("venue_region"), // city / hosting region
    venueRoom: text("venue_room"),
    eventStartsAt: timestamp("event_starts_at", { withTimezone: true }),
    eventEndsAt: timestamp("event_ends_at", { withTimezone: true }),
    backgroundPng: text("background_png"), // full-bleed artwork for the poster style
    // Which poster size the stored artwork is. "legacy" = the original 1125×1755 image.
    // "exact" = Apple's own poster size: background_png is then the @3x image (1074×1344)
    // and the two columns below hold the @2x and @1x renditions. Written together with
    // the artwork, never on its own, so the flag always describes the images beside it.
    posterBoard: text("poster_board").notNull().default("legacy"),
    artwork2xPng: text("artwork_2x_png"), // 716×896, "exact" board only
    artwork1xPng: text("artwork_1x_png"), // 358×448, "exact" board only
    // The logo as a poster shows it (Apple's primaryLogo, at most 126×30pt), derived from
    // the uploaded logo. Only ever put in a pass on the "exact" board.
    primaryLogoPng: text("primary_logo_png"), // @3x
    primaryLogo2xPng: text("primary_logo_2x_png"),
    primaryLogo1xPng: text("primary_logo_1x_png"),
    // Show the logo on the poster. Off keeps the uploaded logo saved (and on the
    // older-iPhone banner) and leaves it off the poster.
    posterLogo: boolean("poster_logo").notNull().default(true),

    offerLabel: text("offer_label"), // small caps above the big text, e.g. "COUPON"
    offerValue: text("offer_value"), // the big text, e.g. "$1 OFF"
    secondaryLabel: text("secondary_label"), // e.g. "WHERE TO BUY"
    secondaryValue: text("secondary_value"), // e.g. "Tap for the map"
    terms: text("terms"), // fine print on the back of the pass
    fgColor: text("fg_color"), // "rgb(0, 59, 92)" — text colour
    bgColor: text("bg_color"), // pass background
    labelColor: text("label_color"), // the small caps labels
    // Artwork, stored base64 so a campaign is self-contained and needs no blob storage
    // at this scale (logos are tens of KB).
    logoPng: text("logo_png"), // top-left on the pass
    iconPng: text("icon_png"), // notifications + pass list
    stripPng: text("strip_png"), // wide banner behind the coupon
    // The pass designer's editable source: artboard layers (images, text, glows) for the
    // poster and banner. The PNG columns above are what it exports — passes are built from
    // those, so a campaign designed by hand (no layers) works exactly the same.
    design: jsonb("design"),
    // The campaign's own offer page (/offer/{pass}) — e.g. a discount everyone who taps
    // gets, plus one optional question and an optional phone opt-in. Null = no page.
    offerPage: jsonb("offer_page"),
    createdBy: uuid("created_by").references(() => admins.id, { onDelete: "set null" }),
  },
  (t) => [index("wallet_campaigns_brand_idx").on(t.brand)],
);

export type WalletCampaign = typeof walletCampaigns.$inferSelect;
export type NewWalletCampaign = typeof walletCampaigns.$inferInsert;

/**
 * Card registry: maps a physical card's id (the {card_id} in /c/{card_id}) to its
 * campaign, so the tap landing resolves the campaign with one lookup and no params in
 * the URL. Cards are minted in a batch when a campaign is created. Repointable later
 * (§7): change campaignId to re-aim a printed card at a new activation.
 */
export const walletCards = pgTable(
  "wallet_cards",
  {
    id: text("id").primaryKey(), // the card_id encoded on the NFC card / QR
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    active: boolean("active").notNull().default(true),
    batchLabel: text("batch_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("wallet_cards_campaign_idx").on(t.campaignId)],
);

export type WalletCard = typeof walletCards.$inferSelect;

/**
 * Files uploaded in the pass designer — product shots, logos, brand fonts — referenced
 * by the campaign's design layers. Base64 in Postgres like the pass artwork: a few
 * hundred KB each (images are downscaled in the browser before upload), no blob store.
 */
export const walletAssets = pgTable(
  "wallet_assets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // image | font
    name: text("name"), // original filename, shown in the designer
    mime: text("mime").notNull(),
    data: text("data").notNull(), // base64
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("wallet_assets_campaign_idx").on(t.campaignId)],
);

export type WalletAsset = typeof walletAssets.$inferSelect;

/**
 * Pass-through link destinations (§4). Each link on the pass points at
 * /r/{serial}/{action} and 302s to the destination configured here. Destinations
 * are ALWAYS looked up server-side per (campaign, action) — never taken from a URL
 * param — so our domain can't be turned into an open redirect.
 */
export const walletLinks = pgTable(
  "wallet_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    action: linkActionEnum("action").notNull(),
    label: text("label"),
    // Which of Apple's preset Featured Action types this link uses on the front of a
    // pass. Apple writes the button wording from this — we don't control the words —
    // and some types (e.g. `place`) appear to require a matching URL or Wallet hides
    // the button entirely. Null = our default mapping.
    featuredType: text("featured_type"),
    // Normally a Featured Action points at our /r/ tracker so the tap is counted.
    // Set this only if a given Apple action type refuses to render unless the URL is
    // the real destination — it trades the click count for the button appearing.
    featuredDirect: boolean("featured_direct").notNull().default(false),
    destination: text("destination").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("wallet_links_campaign_action_uq").on(t.campaignId, t.action)],
);

export type WalletLink = typeof walletLinks.$inferSelect;

/**
 * The pass is the spine: one card = one pass = one serial (§4 note). The serial is a
 * random, non-guessable string so /r/ and /redeem/ can't be enumerated. We store only
 * a HASH of the per-pass authentication token — a DB leak can't be replayed against Apple.
 */
export const passes = pgTable(
  "passes",
  {
    serial: text("serial").primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    cardId: text("card_id").notNull(), // the {card_id} in /c/{card_id}
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    authTokenHash: text("auth_token_hash").notNull(),
    status: passStatusEnum("status").notNull().default("created"),
    addedAt: timestamp("added_at", { withTimezone: true }), // first device registration
    removedAt: timestamp("removed_at", { withTimezone: true }),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    // Minted for one phone on a shared card (many passes per card) rather than as the
    // card's single pass.
    shared: boolean("shared").notNull().default(false),
    // An operator's own test pass for "Send to my phone first": a real, registered pass
    // that is never counted in results and never part of an update's audience.
    isTest: boolean("is_test").notNull().default(false),
    // When this pass's content last changed because an update was sent to it. Null = it
    // still has exactly what it was issued with. Apple's "what changed since" call and
    // Last-Modified both read this.
    contentUpdatedAt: timestamp("content_updated_at", { withTimezone: true }),
    // Test passes only: the unsent update this pass is currently showing.
    testUpdateId: uuid("test_update_id").references((): AnyPgColumn => walletUpdates.id, { onDelete: "set null" }),
  },
  (t) => [
    // One pass per card — but only for personal cards; shared cards mint one per phone.
    uniqueIndex("passes_campaign_card_uq").on(t.campaignId, t.cardId).where(sql`${t.shared} = false`),
    index("passes_card_idx").on(t.cardId),
  ],
);

export type Pass = typeof passes.$inferSelect;
export type NewPass = typeof passes.$inferInsert;

/**
 * Apple PassKit web-service state: which device registered for which pass, and its
 * APNs push token (kept for future push updates §7). A device registering IS the
 * pass_added signal; unregistering is pass_removed.
 */
export const passRegistrations = pgTable(
  "pass_registrations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deviceLibraryId: text("device_library_id").notNull(),
    passSerial: text("pass_serial")
      .notNull()
      .references(() => passes.serial, { onDelete: "cascade" }),
    pushToken: text("push_token").notNull(),
    // Apple answered 410 for this token: stop pushing to it. Kept (not deleted) because a
    // dead token is not the same as the person removing the pass.
    pushDeadAt: timestamp("push_dead_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("pass_registrations_device_pass_uq").on(t.deviceLibraryId, t.passSerial),
    index("pass_registrations_pass_idx").on(t.passSerial),
    index("pass_registrations_device_idx").on(t.deviceLibraryId),
  ],
);

export type PassRegistration = typeof passRegistrations.$inferSelect;

/**
 * A "Send update": one lock-screen message (and optionally one link pointed somewhere
 * new) for everyone who still has a campaign's pass. Written and saved here first;
 * nothing reaches a phone until it is sent, and a sent update is never edited.
 */
export const walletUpdates = pgTable(
  "wallet_updates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    status: walletUpdateStatusEnum("status").notNull().default("draft"),
    // The operator's own name for it in the queue ("Finals week", "Instagram post").
    label: text("label"),
    // The banner text. Null = no banner: the update only changes the pass (a silent update).
    message: text("message"),
    // Where the message sits on the pass. "back": its own row at the top of the back,
    // nothing on the front changes. "front": it replaces the footer line on the front.
    placement: text("placement").notNull().default("back"),
    // Optional link swap: which pass link, and where it should go from the send onward.
    // The old destination is recorded at send time so the change can be shown and undone.
    linkAction: linkActionEnum("link_action"),
    linkDestination: text("link_destination"),
    linkPreviousDestination: text("link_previous_destination"),
    // Bumped on every edit. An update counts as phone-tested only while testedRevision
    // equals revision, so editing the wording clears the mark by itself.
    revision: integer("revision").notNull().default(1),
    testedRevision: integer("tested_revision"),
    testedAt: timestamp("tested_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => admins.id, { onDelete: "set null" }),
    // Filled in by the send.
    sentAt: timestamp("sent_at", { withTimezone: true }),
    sentBy: uuid("sent_by").references(() => admins.id, { onDelete: "set null" }),
    audienceAtSend: integer("audience_at_send"), // passes (people)
    devicesTargeted: integer("devices_targeted"), // push tokens
    pushOk: integer("push_ok"),
    pushFailed: integer("push_failed"),
    pushGone: integer("push_gone"), // Apple said 410: token no longer valid
  },
  // A campaign can queue any number of updates. What stops two going out at once is the
  // push itself: it locks the campaign row and refuses while another is "sending".
  (t) => [index("wallet_updates_campaign_created_idx").on(t.campaignId, t.createdAt)],
);

export type WalletUpdate = typeof walletUpdates.$inferSelect;
export type NewWalletUpdate = typeof walletUpdates.$inferInsert;

/**
 * An update's staged pass: a full copy of everything the designer controls — wording,
 * colours, artwork, links — edited on the update and nowhere else. The live campaign is
 * not touched while this exists; a test pass can be built from it; and pushing the update
 * is what copies it onto the campaign. No row = the update leaves the pass as it is.
 *
 * Kept in its own table because the artwork is large: listing updates never loads it.
 */
export const walletUpdatePasses = pgTable("wallet_update_passes", {
  updateId: uuid("update_id")
    .primaryKey()
    .references(() => walletUpdates.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  design: jsonb("design"), // the designer's editable layers
  fields: jsonb("fields").notNull(), // wording, colours, layout switches
  links: jsonb("links").notNull(), // every pass link: action, label, destination, button type
  backgroundPng: text("background_png"),
  stripPng: text("strip_png"),
  logoPng: text("logo_png"),
  iconPng: text("icon_png"),
  // The poster size these images are, and its extra renditions — as on wallet_campaigns.
  posterBoard: text("poster_board").notNull().default("legacy"),
  artwork2xPng: text("artwork_2x_png"),
  artwork1xPng: text("artwork_1x_png"),
  primaryLogoPng: text("primary_logo_png"),
  primaryLogo2xPng: text("primary_logo_2x_png"),
  primaryLogo1xPng: text("primary_logo_1x_png"),
  // What the live pass looked like when this copy was taken. If the live pass changes
  // afterwards, pushing this update would put the older version back — worth a warning.
  baseFingerprint: text("base_fingerprint"),
});

export type WalletUpdatePass = typeof walletUpdatePasses.$inferSelect;

/**
 * Who an update went to: one row per pass and device, frozen at the moment of sending,
 * with Apple's answer to the push. "Taps since send" and "removals since send" are
 * counted against exactly these passes, so later joiners never blur an update's result.
 */
export const walletUpdateDeliveries = pgTable(
  "wallet_update_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updateId: uuid("update_id")
      .notNull()
      .references(() => walletUpdates.id, { onDelete: "cascade" }),
    // No foreign key, like wallet_events: the record of a send outlives the pass.
    passSerial: text("pass_serial").notNull(),
    deviceLibraryId: text("device_library_id").notNull(),
    apnsStatus: smallint("apns_status"), // 200 delivered to Apple, 410 token gone, null = not attempted
    apnsReason: text("apns_reason"),
  },
  (t) => [
    uniqueIndex("wallet_update_deliveries_uq").on(t.updateId, t.passSerial, t.deviceLibraryId),
    index("wallet_update_deliveries_pass_idx").on(t.passSerial),
  ],
);

export type WalletUpdateDelivery = typeof walletUpdateDeliveries.$inferSelect;

/** Stores for redemption option A (§5). Store identity = a QR poster at the register; optional staff PIN. */
export const walletStores = pgTable(
  "wallet_stores",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    campaignId: uuid("campaign_id").references(() => walletCampaigns.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // A shared 4-digit code the whole shift uses, readable by signed-in admins so they
    // can tell staff what it is. Deliberately NOT hashed: it's an operational code, not
    // a credential, and a hashed one is unusable (you could never look it up again).
    pin: text("pin"),
    pinHash: text("pin_hash"), // legacy argon2 rows; verification still falls back to this
    active: boolean("active").notNull().default(true),
  },
  (t) => [index("wallet_stores_campaign_idx").on(t.campaignId)],
);

export type WalletStore = typeof walletStores.$inferSelect;

/**
 * The append-only funnel log — every hop is a row here (§3). This one table drives
 * the entire dashboard (funnel, conversion %, device split, per-store, time-series)
 * and the raw CSV export. Denormalized on purpose: zero lookups at write time and
 * trivial export forever, exactly like the Deliverable-1 submissions table.
 */
export const walletEvents = pgTable(
  "wallet_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    type: walletEventTypeEnum("type").notNull(),
    // Nullable: a tap on an unknown card is still logged rather than dropped.
    campaignId: uuid("campaign_id").references(() => walletCampaigns.id, { onDelete: "set null" }),
    cardId: text("card_id"),
    passSerial: text("pass_serial"),
    deviceType: deviceTypeEnum("device_type"),
    deviceLibraryId: text("device_library_id"),
    // click
    action: linkActionEnum("action"),
    destination: text("destination"),
    // redemption
    storeId: uuid("store_id").references(() => walletStores.id, { onDelete: "set null" }),
    storeName: text("store_name"),
    method: redemptionMethodEnum("method"),
    amount: numeric("amount", { precision: 10, scale: 2 }),
    userAgent: text("user_agent"),
    meta: jsonb("meta"),
  },
  (t) => [
    index("wallet_events_campaign_created_idx").on(t.campaignId, t.createdAt),
    index("wallet_events_type_idx").on(t.type),
    index("wallet_events_pass_idx").on(t.passSerial),
    index("wallet_events_card_idx").on(t.cardId),
  ],
);

export type WalletEvent = typeof walletEvents.$inferSelect;
export type NewWalletEvent = typeof walletEvents.$inferInsert;

/* ------------------------------------------------------------------------------
 * Text-to-enter giveaways (Twilio). A student texts a KEYWORD to our number; that
 * text is the entry. We reply once with a bonus question; any reply is the answer.
 * ---------------------------------------------------------------------------- */

/**
 * One giveaway = one keyword. Every message we send is stored here, not in code, so
 * final wording from the brand drops in from the portal without a deploy.
 */
export const smsPrograms = pgTable(
  "sms_programs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    name: text("name").notNull(), // "Pocari Sweat giveaway"
    keyword: text("keyword").notNull(), // stored uppercase, e.g. POCARI
    // Optional link to the wallet campaign whose pass sends people here (for reporting).
    walletCampaignId: uuid("wallet_campaign_id").references(() => walletCampaigns.id, { onDelete: "set null" }),
    open: boolean("open").notNull().default(true), // closed → "giveaway has ended" reply, no new entries
    question: text("question"), // the bonus question, as a CSV column header
    replyEntry: text("reply_entry").notNull(), // sent once, on a successful entry (carries the question)
    replyAnswer: text("reply_answer").notNull(), // sent once, after their first answer
    replyWrongKeyword: text("reply_wrong_keyword").notNull(), // first text that isn't the keyword
    replyHelp: text("reply_help").notNull(), // HELP / INFO
    replyClosed: text("reply_closed").notNull(), // keyword after entries close
    // A conversation: texts sent one at a time, each after any reply to the one before
    // (STOP aside). Set → replaces replyEntry/replyAnswer. Each step sends once per number.
    steps: jsonb("steps").$type<string[]>(),
    // Off until the number is verified: no outbound first texts are sent while false
    // (replies to people who text us still work once Twilio delivers them).
    liveSending: boolean("live_sending").notNull().default(false),
  },
  (t) => [uniqueIndex("sms_programs_keyword_uq").on(t.keyword)],
);

export type SmsProgram = typeof smsPrograms.$inferSelect;

/**
 * One row per phone number per giveaway — the unique index IS the "one entry per
 * person" rule, so a race of duplicate texts can't create two entries.
 */
export const smsEntries = pgTable(
  "sms_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    programId: uuid("program_id")
      .notNull()
      .references(() => smsPrograms.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(), // E.164 from Twilio; never shared with the brand
    enteredAt: timestamp("entered_at", { withTimezone: true }).notNull().defaultNow(),
    answer: text("answer"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    // From the "#CODE" the pass's giveaway button adds to the text: which pass, card and
    // campaign this entry came from. Null when someone types the keyword themselves.
    passSerial: text("pass_serial"),
    cardId: text("card_id"),
    // Conversation progress: how many steps have been sent, every reply in order, and
    // how they joined — "text" (texted the keyword) or "web" (ticked the box on the page;
    // step 0 = their first text hasn't gone out yet).
    step: smallint("step").notNull().default(0),
    answers: jsonb("answers").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    source: text("source").notNull().default("text"),
  },
  (t) => [
    uniqueIndex("sms_entries_program_phone_uq").on(t.programId, t.phone),
    index("sms_entries_phone_idx").on(t.phone),
  ],
);

export type SmsEntry = typeof smsEntries.$inferSelect;

/** Every text in and out — the audit trail, and what the spend guards count against. */
export const smsMessages = pgTable(
  "sms_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    direction: text("direction").notNull(), // in | out
    phone: text("phone").notNull(), // the student's number (From on in, To on out)
    body: text("body").notNull(),
    programId: uuid("program_id").references(() => smsPrograms.id, { onDelete: "set null" }),
    kind: text("kind"), // out: entry | answer | wrong_keyword | help | closed
    twilioSid: text("twilio_sid"),
  },
  (t) => [index("sms_messages_phone_idx").on(t.phone, t.createdAt), index("sms_messages_created_idx").on(t.createdAt)],
);

/** Numbers that texted STOP. Twilio blocks sends to them too; this keeps our side honest. */
export const smsOptOuts = pgTable("sms_opt_outs", {
  phone: text("phone").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Someone who opened a campaign's offer page and answered and/or left their number.
 * One per pass (so one per phone on shared cards); a later visit updates it.
 */
export const offerClaims = pgTable(
  "offer_claims",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => walletCampaigns.id, { onDelete: "cascade" }),
    passSerial: text("pass_serial").notNull(),
    cardId: text("card_id"),
    answer: text("answer"),
    phone: text("phone"), // optional; never shared with the brand
    // Separate, unticked-by-default consent to future texts — never required for the offer.
    smsOptIn: boolean("sms_opt_in").notNull().default(false),
    // Proof of consent: the exact wording they agreed to, and when (TCPA record-keeping).
    consentText: text("consent_text"),
    consentedAt: timestamp("consented_at", { withTimezone: true }),
    userAgent: text("user_agent"),
  },
  (t) => [uniqueIndex("offer_claims_campaign_pass_uq").on(t.campaignId, t.passSerial)],
);

export type OfferClaim = typeof offerClaims.$inferSelect;
