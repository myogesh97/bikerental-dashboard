# Bike Rental Platform

A motorcycle rental website that started as a static marketing site and is now a booking platform. It has:
- public pages
- passwordless login
- conflict-proof date-range booking with server-side pricing
- Razorpay payments confirmed by webhook
- a customer "My Bookings" page and an admin dashboard

The frontend has no framework and no bundler: plain HTML, SCSS and ES modules.

**Live (test mode):** https://bikerental-dashboard.netlify.app

Business details (name, phone, address, deposit terms) are generic placeholders (`Your Company Name`) and must be replaced before real use. Payments run in **Razorpay test mode only**.

## Current status (2026-11-30)

| Area | Status |
|---|---|
| Public site (home, fleet with filters + pagination, bike detail, policies) | Done |
| Login: email magic link only, no passwords | Done |
| Booking holds: 15-minute hold, server-side price, no double booking, maintenance blocks shown in the calendar and as an "Under Maintenance" badge | Done |
| Payments: Razorpay Standard Checkout, confirmed only by a signature-verified webhook. One open order per booking, amount/currency checked, automatic refund when a capture can't be honoured (late, duplicate, wrong amount) and retried until it succeeds. Checkout closes when the hold expires. | Done (test mode) |
| My Bookings: history, cancel an unpaid hold | Done |
| Admin dashboard: bookings (pickup with ID-type + deposit record, return, no-show, cancel), bikes (price/active edit, add bike with photo upload), maintenance blocks | Done |
| Admin cancel of a **paid** booking with refund; DB-enforced booking state machine | In progress |
| Refund-status webhooks, scheduled jobs (hold expiry, no-shows, reconciliation), transactional emails | Not built yet |
| Custom email provider (built-in auth email is heavily rate-limited), staging environment, CI | Not built yet |

The detailed engineering history is in [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md). Deliberately deferred features are in [`FUTURE_ROADMAP.md`](FUTURE_ROADMAP.md).

## Pages

| Page | Purpose |
|---|---|
| `index.html` | Home: hero, bike showcase |
| `bike-shop.html` | Fleet listing with brand/category filters, pagination, maintenance badges |
| `bike.html?slug=…` | Bike detail + booking widget (flatpickr date range, live price preview, hold, Pay now, cancel) |
| `login.html` | Magic-link login / sign-up |
| `my-bookings.html` | Customer booking history |
| `admin.html` | Admin dashboard (bookings, bikes, maintenance blocks) |
| `aboutus.html`, `contact.html`, `blogs.html` | Marketing / info |
| `pricing-policy.html`, `delivery-policy.html`, `privacy-policy.html`, `terms-condition.html` | Policies |

## Architecture

- **Frontend:** static HTML + SCSS + vanilla JS modules in `assets/js/`.
  - Key modules: `supabase-client.js`, `auth.js`, `login.js`, `booking.js`, `bike-detail.js`, `bike-shop.js`, `my-bookings.js`, `admin.js`, `format.js`.
  - SCSS in `assets/css/` compiles to `main.css`. Never edit `main.css` by hand; it is overwritten on every build.
- **Backend:** [Supabase](https://supabase.com).
  - Postgres with row-level security on every table (default deny) **and** least-privilege table/function grants.
  - Auth: passwordless email.
  - Storage: `bike-images` bucket.
  - Edge Functions in Deno.
  - Every schema change is a migration in `supabase/migrations/`.
- **Booking integrity:**
  - Double booking is prevented by a Postgres `EXCLUDE USING gist` constraint on each bike's date ranges.
  - `create_booking_hold` serialises on a per-bike advisory lock to cover maintenance blocks too.
  - The client never sends a price; amounts are computed in SQL from `bikes.price_paise`.
- **Payments:**
  - Edge Function `create-payment-order` (requires a logged-in user) creates or reuses the booking's Razorpay order.
  - Edge Function `razorpay-webhook` verifies Razorpay's HMAC signature over the raw body, records the event in `payment_events`, then calls SECURITY DEFINER SQL (`confirm_payment_captured`, `record_refund_processed`, `mark_payment_failed`). Those SQL functions are callable only by `service_role`.
  - The browser's "payment succeeded" callback is only a UX hint. The page waits for the webhook to confirm the booking.
- **Hosting:** Netlify serves the repo root from `main`. `_redirects` returns 404 for non-web files (docs, migrations, SCSS source).

Design rationale: [`docs/data-model.md`](docs/data-model.md), [`docs/threat-model.md`](docs/threat-model.md), [`docs/privacy-data-inventory.md`](docs/privacy-data-inventory.md), [`docs/adr/`](docs/adr).

## Tests

pgTAP suites in `supabase/tests/database/`. Each runs in a transaction and rolls back its own data:

| Suite | Covers |
|---|---|
| `001_rls_and_constraints.sql` | RLS per role (anon / customer / admin), table grants, exclusion constraint |
| `002_booking_functions.sql` | Hold creation, date rules, pricing, conflicts, cancellation, availability RPC |
| `003_review_fixes.sql` | Admin maintenance-block function, schema-level privilege defaults |
| `004_function_acl.sql` | Exact EXECUTE permissions on every database function (fails on any new, unreviewed function) |
| `005_payment_confirmation.sql` | Order reuse, webhook confirmation, double payment, amount mismatch, late capture, refund retry |

There is no local Docker stack, so suites run against the hosted project:

```bash
supabase db query --remote --yes -f supabase/tests/database/001_rls_and_constraints.sql
```

## Setup

### Frontend

```bash
cd assets/css && npm install                # sass, pinned via package-lock.json
npx sass main.scss main.css                 # or: npx sass --watch main.scss:main.css
cd ../.. && python3 -m http.server 8080     # then open http://localhost:8080/index.html
```

The public Supabase URL and publishable key are in `assets/js/supabase-client.js`. They're safe in the browser by design; RLS and grants are the real boundary. The service-role key and DB password must never be in the repo or the frontend.

### Backend (Supabase CLI)

```bash
supabase db push --remote --dry-run          # always review first
supabase db push --remote
supabase functions deploy create-payment-order --use-api
supabase functions deploy razorpay-webhook --use-api --no-verify-jwt   # Razorpay signs requests; it has no Supabase login
supabase secrets set --env-file <file-outside-the-repo>   # RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET
deno check supabase/functions/*/index.ts
```

Run `supabase config diff --remote` before any `config push`. `config.jsonc` has drifted from the hosted project before, and a blind push can revert live settings.

## Development workflow

- Every change goes on a feature branch with a PR. Nothing is committed to `main` directly.
- Write a failing test first. Prove migrations inside `BEGIN … ROLLBACK` against the hosted DB before pushing them.
- Show the dry run / diff before anything changes production (migrations, function deploys, auth config, secrets).
- Only one AI or engineering session works on the repo at a time.
- This repo is public, so never commit secrets or exploit reproduction details.

## Technologies

- HTML5, SCSS (Dart Sass), vanilla JavaScript (ES modules)
- Bootstrap 5.3, Swiper 11, AOS, animate.css, ionicons 7, Choices.js 11, flatpickr 4 (all CDN-loaded with SRI)
- Supabase (Postgres, RLS, Auth, Storage, Edge Functions on Deno), pgTAP
- Razorpay Standard Checkout (test mode)
- Netlify (hosting)

## Project docs

- [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md): engineering log
- [`ENGINEERING_PERSONA_PROMPT.md`](ENGINEERING_PERSONA_PROMPT.md): working rules / system prompt for AI-assisted sessions
- [`NEXT_SESSION.md`](NEXT_SESSION.md): where to start when resuming work
- [`FUTURE_ROADMAP.md`](FUTURE_ROADMAP.md): deferred features
- `*_AUDIT.md`, [`QA_REPORT.md`](QA_REPORT.md), [`PRODUCTION_READINESS.md`](PRODUCTION_READINESS.md): point-in-time audits of the original static site (historical)
- `docs/`: data model, threat model, privacy inventory, ADRs

## License

Open for educational and non-commercial use. Attribution appreciated.
