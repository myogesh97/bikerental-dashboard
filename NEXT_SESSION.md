# Resuming this project — read this first

This is a quick-start pointer, not a replacement for `IMPLEMENTATION_STATUS.md`
(the full session-by-session log) or `ENGINEERING_PERSONA_PROMPT.md` (the
system prompt defining how to work on this project — hard rules, working
style). Paste `ENGINEERING_PERSONA_PROMPT.md` as a system prompt first, then
read `IMPLEMENTATION_STATUS.md`'s top entry for full context on everything
below.

## Where things stand (as of 2026-11-28)

Phases 1, 2, 3, 5, and 6 (partial) are built, merged to `main`, and verified
against the real hosted Supabase project (`oyaszdphawxklmunjinh`). Login
works (magic-link only, no typed code — see below). A multi-angle code
review already ran against all of it and every actionable finding was fixed
and pushed.

| Phase | Status |
|---|---|
| 1 — backend foundation, inventory | Done |
| 2 — login (email magic-link) | Done |
| 3 — booking-hold + conflict-proof availability | Done |
| 4 — Razorpay payment capture | **Not started — blocked on you** |
| 5 — admin dashboard | Done |
| 6 — booking history / cancellation-with-refund | **Partial** — history + held-booking cancel done; confirmed-booking refund math blocked on Phase 4 |

## The one real blocker: Phase 4 needs Razorpay test keys

Sign up free at razorpay.com, switch to **Test Mode**, grab `key_id` +
`key_secret` from Settings → API Keys, and hand them over (they'll be stored
as Supabase Edge Function secrets, never committed to the repo). This
unblocks:
- Payment capture + webhook verification, the `held → confirmed` transition
- Finishing Phase 6 (refund-percentage math on cancelling a *confirmed*
  booking — can't be built without a real payment to refund against)
- Admin's "Mark picked up" / "Mark no-show" buttons actually having
  bookings to act on (they're correctly inert today — no booking can reach
  `confirmed` without Phase 4)

## Deliberately deferred (revisit once Phase 4 lands, not forgotten)

- Admin booking-status writes have no DB-level transition guard beyond
  `is_admin()` — harmless today since nothing can reach `confirmed`, but
  worth tightening (e.g. small SECURITY DEFINER functions per transition)
  once it can.
- Minor efficiency nits: admin.js/my-bookings.js refetch whole tables after
  every single-row edit; the booking-hold countdown rebuilds its panel's
  full innerHTML every second. Both judged not worth the complexity at this
  project's traffic scale — revisit only if it actually matters.

## Not yet verified

The logged-in admin dashboard flow and the logged-in booking-hold flow were
never clicked through in a live browser session this session (no inbox
access to complete an OTP/magic-link login from here) — their correctness
rests on the pgTAP suites (`supabase/tests/database/00{1,2,3}_*.sql`, all
passing against the hosted project) plus code review, not a browser
click-through. Worth doing once yourself if you haven't already.

## Useful commands

```bash
# Push a new migration to the hosted project (always diff first)
supabase config diff --remote
supabase db push --remote --yes

# Run a pgTAP suite
supabase db query --remote --yes -f supabase/tests/database/002_booking_functions.sql

# Compile Sass after any .scss edit
npx sass assets/css/main.scss assets/css/main.css
```

Note: this environment has no Docker, so everything runs against the real
hosted project directly (`--remote`), never a local stack.
