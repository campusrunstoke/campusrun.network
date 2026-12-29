# Campus Run — What the software does

A plain-English inventory of everything built and live. Update this when we ship
something new. Companion doc: [TODO.md](TODO.md).

_Last updated: 2026-09-30 · everything below is live on www.campusrun.network_

---

## The two products

**1. Wallet tracking** (the Pocari product) — student taps an NFC card, gets a coupon
in Apple Wallet, taps links on it, and redeems. Every step is counted.

**2. Stoked rating + smart links** (the original product) — student taps a card and
either rates 1–5 or gets redirected to the brand's site. Taps counted either way.

Both run on the same site and the same admin console.

---

## Wallet tracking

### What a student experiences

| Step | What happens | What we record |
|---|---|---|
| Taps the NFC card or scans its QR | Lands on `/c/{card_id}` | **tap** — card, campaign, iPhone vs Android, time |
| iPhone | Gets a real Apple Wallet pass | — |
| Android / older iPhone | Gets a web coupon page with the same links | — |
| Adds the pass to Wallet | Apple's servers tell us | **pass_added** |
| Deletes the pass | Apple tells us | **pass_removed** |
| Taps a link on the pass | Counted, then sent to the real destination | **click** — which link |
| Redeems | Cashier scan or self-report | **redemption** — store, time, amount, method |

### Pass-through links (all tracked separately)

Every link goes through `campusrun.network/r/{pass}/{action}` — we count it, then
redirect. Five kinds:

- **giveaway** — enter-to-win (currently a placeholder; needs Twilio)
- **map** — where to buy
- **website** — brand's site
- **video**
- **shop**

**Speed.** The redirect answers from Next's data cache (`lib/wallet/link-cache.ts`):
which campaign a pass belongs to, and that campaign's link destinations. A pass is
cached when it is handed to a phone, so most taps — including the first, and including
the first after the site has sat idle and the database has gone to sleep — redirect
without reading the database. The click is still written to the database, after the
redirect has gone. Saving links in the designer, or pushing an update, clears that
campaign's cached links at once; test passes are never cached. Functions run in `pdx1`
(`vercel.json`), next to the database.

**Loading page** (per campaign, "iPhone loading screen"). It shows "Added to your
Wallet!" only when a phone registers the pass *after* the page was opened — a pass that
was already in a Wallet (the same phone tapping again, or another person's on a
one-per-card campaign) no longer reads as added. It stops checking after three minutes.

Destinations are set per campaign in the console. A link with no destination still
counts the tap and sends them to our homepage, so nothing breaks. An invalid link
redirects safely and is **not** counted.

### Pass design (per campaign)

Each brand gets its own look. Configurable: big offer text, both labels, second line,
terms, three colours, logo, icon, banner image, full background image.

Two layouts:
- **Poster** (iOS 27+) — full-bleed artwork, plus **two tappable buttons on the front**
- **Banner** (all iPhones) — classic layout with a banner strip; links on the back via ⓘ

Both ship inside the same pass; the phone picks. Apple caps front buttons at two.

**Pass designer** (Campaign → ✎ Design pass) — built in the portal, no code:
- Drag-and-drop artwork for both layouts: images, text in system or uploaded brand fonts
  (with neon glow), radial glows, solid/gradient backgrounds, layers, snapping, undo
- Overlay showing where Apple draws its own text; live mock of both iPhone layouts
- Wording & colours, and Buttons & links with the exact words Apple puts on each button
- **Test on my phone** — QR for a real pass from the saved design; test passes never count
- Save & publish applies to every new tap; passes already in a Wallet keep their old look
- New campaigns pick their layout (poster or classic banner) on the new-campaign form

**Poster sizes.** New passes draw the poster at Apple's own size, 358×448pt (1074×1344,
with 716×896 and 358×448 made from it), and get their own poster logo (`primaryLogo`,
at most 126×30pt, made from the uploaded logo; it can be switched off the poster while
staying saved and on the banner). Passes designed earlier stay on the original 1125×1755
image, byte for byte, until someone moves them: inside an update, **Move to the iOS 27
size** scales the artwork down as one piece and centres it (nothing is stretched), and
the live pass only changes when that update is pushed. A pass on the new size is roughly
a third of the download. The guides on the new board come from Apple's published sizes.

### Front-of-pass buttons (iOS 27 poster only)

Apple calls these **Featured Actions**. We choose the *type*; Apple writes the words.
We cannot set custom button text. Tested on a real iOS 27 device:

| Link | Apple action type | What the button says | Tracked |
|---|---|---|---|
| Giveaway | `viewOffersRewards` | **View Offers and Rewards** | ✅ |
| Map | `order` | **Order Delivery and Pickup** | ✅ |

Other types we confirmed render: `shop` → *Shop Online or In-App*,
`membershipBenefits` → *View Membership Benefits*.

**Apple's `place` ("Open in Maps") does not work on our pass type.** Tested six ways —
coordinates in both places Apple allows, Apple and Google map URLs, tracked and direct,
poster and classic style. Apple documents venue coordinates as event-ticket-only.
Don't re-test this.

The classic/banner style shows **no** front buttons at all — links live on the back (ⓘ).

### Typography

**Apple allows no custom fonts in pass text** — every field renders in Apple's own face
(on iOS 27 posters, the typewriter-style one). Brand typography therefore lives in the
images: the **logo** carries the wordmark and the **artwork** carries any headline.
That's how Apple's own museum example gets its serif "MUSEUM" — it's the logo image.

Controls we do have: text alignment, which field slots are used, hiding the header text
when the logo already carries the brand, colours, and removing iOS 27's header shadow.

### Classic layout rule

On the classic (pre-iOS-27) coupon, Apple draws the big offer text **on top of** the
banner, starting from the left. We can't change its size, so the banner keeps the left
~75% clear and the product sits small in the far-right corner. Classic designs are always
left-aligned — centred text runs straight into the product.

### Redemption — two ways, switchable per campaign

- **Cashier scan** — the pass barcode is the redeem link. Staff scan it with their own
  phone camera, pick their store, enter a store PIN, confirm. One redemption per pass,
  enforced in the database.
- **Self-report** — student says where they bought it. Tagged differently so verified
  and self-reported never get mixed in a client report.

Barcode can be switched off per campaign (giveaway mode) and back on without a deploy.

### Card management

Create a campaign in the console → it mints a batch of card IDs → each gets its URL and
a printable QR → hand the list to whoever encodes the cards. Mint more any time.

---

## Analytics

### Per campaign
- **Funnel** — people reached → passes added → clicked → redeemed, with conversion % at
  each step. Every rate uses *people reached* as the denominator so no number can exceed 100%.
- **Taps per hour** chart (to see the booth's peak)
- **iOS vs Android** split
- **Clicks by link type**
- **Redemptions** by store, by hour, by day of week, by method
- **Passes** still installed vs removed vs redeemed
- **Recent events** feed

### Across campaigns
- Comparison table with headline numbers for every activation

### Reporting
- **Brand report** — totals first, per-link people/taps, busiest hour, redemptions when used; Print / save as PDF
- **CSV exports** — raw wallet events (per campaign), ratings, redirect taps, inbound leads

---

## Stoked rating + smart links

- **Rating page** — 1–5 tap plus optional email. Works on bad festival signal: if the
  network fails, it saves locally and retries in the background, and the student always
  sees the thank-you.
- **Smart links** — NFC card sends people straight to the brand's site while still
  counting the tap. Captures click ID, referrer, and city/region/country.
- Admin table of every submission and tap, with filtered CSV export and per-row delete.

---

## Brand intake

- Public form at `/work-with-us`
- Inbound inquiries land in the console with a pipeline status (new → contacted →
  qualified → closed)
- Email notification on every new inquiry, sent from our own mailbox over plain SMTP
  (no paid service)

---

## Admin console

- Per-person accounts with real passwords (argon2-hashed, never stored in plain text)
- Sessions stored server-side, revocable on logout, expire after 7 days
- Light theme matching the main site. Campaigns (home) · Brand intake · Legacy (Ratings & taps, Link campaigns)
- Each campaign: setup checklist → results → cards (mint, download CSV for encoding, test) → links → activity log; times in Pacific

---

## Security

- Passwords argon2-hashed; session tokens stored only as a hash, so a database leak
  can't be replayed
- Every Apple Wallet callback authenticated with a per-pass token, compared in constant time
- Pass serial numbers are random and non-guessable — nobody can walk through them
- The link redirector can't be pointed at an arbitrary URL, so our domain can't be used
  to redirect people somewhere malicious
- One redemption per pass, enforced at the database level
- Rate limiting on every public endpoint; hidden honeypot fields against bots
- Signing certificate and all secrets in environment variables, never in the code
- Admin pages and all exports require a login

---

## Infrastructure

- Next.js on Vercel, Postgres on Neon
- Automated checks on every push: linting, type checking, 60 unit tests, build, browser tests
- Database changes go through versioned migrations
- Running cost at pilot scale: roughly $0–20/month
