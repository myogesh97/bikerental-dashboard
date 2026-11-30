# Resuming this project: read this first

1. **Working rules:** [`ENGINEERING_PERSONA_PROMPT.md`](ENGINEERING_PERSONA_PROMPT.md) (hard rules) and the "Development workflow" section of [`README.md`](README.md).
2. **Current status and prioritised backlog:** `NEXT_STEPS.md` in the repo root on the owner's machine.
   - It is **intentionally not committed**. This repo is public, and that file lists open weaknesses.
   - If you don't have it, ask the owner before starting work.
3. **History:** [`IMPLEMENTATION_STATUS.md`](IMPLEMENTATION_STATUS.md) (engineering log, older entries first written 2026-11-27/28).

## Snapshot (2026-11-30)

- Phases 1–5 are built and live. Phase 6 is partial (customer history + unpaid-hold cancel; paid-booking cancel with refund is next).
- Razorpay payments are live in test mode: webhook-confirmed, with automatic refund and retry for captures that can't be honoured.
- pgTAP suites 001–005 pass against the hosted project.
- Production is the single hosted Supabase project `oyaszdphawxklmunjinh`; there is no staging yet. Treat every migration, function deploy, config push or secret change as a production change: dry run, show the diff, get the owner's OK.
- Work one session at a time, on a branch with a PR. Never commit to `main` directly.
