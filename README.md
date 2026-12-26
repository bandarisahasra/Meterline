# Haggle

**Your LLM bill is negotiable.**

Haggle is a free LLM cost optimizer built for Meterline (a fictional company that sells committed-use API capacity at a discount). It helps engineering leads and founders enter their current LLM workloads—or extract them from plain English—and see a deterministic breakdown of monthly and annual savings across model tiering, prompt caching, batch pricing, routing, and committed capacity.

Live app: **[https://meterline-virid.vercel.app](https://meterline-virid.vercel.app)**

## Screenshots

- `[Placeholder: Home page — Plain-English intake and manual workload form]`
- `[Placeholder: Results page — Headline savings, lever chart, and per-workload breakdown]`
- `[Placeholder: Public share page (/r/[slug]) — Shared report with dynamic Open Graph preview]`

## Demo video

- `[Placeholder: 2-minute walkthrough video link]`

## Quick start

### 1. Install and run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The manual calculator works with zero environment variables configured; AI intake, report saving, and email delivery degrade gracefully when their keys are omitted.

### 2. Run checks

```bash
npm test
npm run typecheck
npm run lint
```

### 3. Deploy

1. Run [`supabase/schema.sql`](./supabase/schema.sql) in your Supabase SQL Editor to create `public.reports` and `public.leads` with Row Level Security enabled.
2. Deploy to Vercel (or any Next.js host) and set the environment variables below.

### Environment variables

See [`.env.example`](./.env.example).

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Server-only Google Gemini API key for `/api/intake` |
| `INTAKE_MODEL` | Gemini model ID for intake (defaults to `gemini-helium`) |
| `DAILY_LLM_CAP_USD` | Hard daily USD spend cap for `/api/intake` (defaults to `2`) |
| `INTAKE_ENABLED` | Kill switch for `/api/intake` (`false` disables AI intake) |
| `SUPABASE_URL` | Supabase project URL (server-only) |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase secret `service_role` key (never a `sb_publishable_` key) |
| `NEXT_PUBLIC_SITE_URL` | Canonical origin for share links and OG tags (falls back to request origin / `VERCEL_URL`) |
| `RESEND_API_KEY` | Server-only Resend API key for `/api/leads` emails |
| `EMAIL_FROM` | Optional sender address (defaults to `onboarding@resend.dev`) |

## Decisions

1. **AI only for intake; all math in tested deterministic code:** Gemini is used solely to extract structured workload fields from plain English (`POST /api/intake`). All cost calculations, tier filtering, lever sequencing, and top-three rankings run deterministically in `lib/engine.ts` so numbers are reproducible, auditable, and never hallucinated.
2. **Primary recommendation within 20 index points of the current model:** Instead of always auto-recommending the cheapest eligible model regardless of quality drop, each line's primary recommendation matches the first row of its top-three table (cheapest eligible model within 20 Artificial Analysis Intelligence Index points, falling back to the cheapest eligible model only if none exists). Any cheaper option more than 20 points weaker is surfaced separately as *"Maximum savings option (larger quality drop)"* with explicit prompt-testing warnings.
3. **Single benchmark version for tiers with judgment-based task minimums:** Models are placed into Tiers 1–3 (`50+`, `30–49`, `20–29`, `<20` not recommended) from Artificial Analysis Intelligence Index v5.1, while per-task minimums (`MINIMUM_TIER_BY_TASK`) are documented as explicit product judgment rather than pretending per-task benchmarks exist for every model.
4. **In-memory rate limiting and spend caps behind an interface:** `lib/limits.ts` uses an in-memory store (`InMemoryIntakeLimiter` / `InMemoryIpRateLimiter`) to ship without an extra Redis dependency, isolated behind `IntakeLimiterStore` so it can be swapped for a database-backed or Redis store in production (since in-memory counters reset on serverless cold starts).
5. **Server-only Supabase with RLS and stripped public payloads:** Both `reports` and `leads` enable Row Level Security with no public policies, accessed exclusively via server routes using `SUPABASE_SERVICE_ROLE_KEY`. Public `/r/[slug]` pages and `opengraph-image` read through `toPublicReport()`, which strips `email`, `company`, `role`, `spend_band`, and internal IDs.

## Limitations

- **Resend sandbox delivery:** Until a custom sending domain is verified in Resend, `onboarding@resend.dev` delivers emails only to the Resend account owner's verified email address.
- **Partially unverified pricing:** Some rates in [`PRICING_SOURCES.md`](./PRICING_SOURCES.md) (such as OpenAI Batch / long-context output snapshots, Mistral Batch view, and Groq open-weight candidates) are still marked `TO VERIFY` and are flagged in the UI's assumptions section.
- **High-reasoning-effort benchmark assumption:** Tier placements come from each model's highest published reasoning effort on the Artificial Analysis Intelligence Index v5.1; lower reasoning effort settings score substantially lower.
