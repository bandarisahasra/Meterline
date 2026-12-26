# Architecture

## System diagram

```mermaid
flowchart LR
  Browser["Browser (Next.js App)<br/>/ Form & /results"] -->|"POST /api/intake<br/>(plain English)"| Intake["POST /api/intake<br/>Rate limit + Spend/Call cap"]
  Intake -->|"JSON mode + schema<br/>10s timeout"| Gemini["Google Gemini API<br/>(@google/genai)"]
  Gemini -->|"Zod validated"| Browser

  Browser -->|"Deterministic calc"| Engine["Cost Engine<br/>lib/engine.ts + pricing.ts + tiers.ts"]
  Browser -->|"POST /api/reports<br/>(recomputes on server)"| ReportsAPI["POST /api/reports"]
  Browser -->|"POST /api/leads<br/>(honeypot + rate limit)"| LeadsAPI["POST /api/leads"]

  ReportsAPI -->|"Insert & read back"| SupabaseReports[("Supabase: reports<br/>(RLS enabled)")]
  LeadsAPI -->|"Create report if needed"| SupabaseReports
  LeadsAPI -->|"Insert lead<br/>(deduped per report+email)"| SupabaseLeads[("Supabase: leads<br/>(RLS enabled)")]
  LeadsAPI -->|"Transactional email"| Resend["Resend API<br/>(report link + summary)"]

  SharePage["Public Share Page<br/>GET /r/[slug]"] -->|"Strip email & company"| SupabaseReports
  SharePage --> OG["Dynamic OG Image<br/>/r/[slug]/opengraph-image<br/>(next/og)"]
```

## Data flow: plain-English input to final report

1. **Plain-English intake (optional):** The visitor types a workload description on `/` (max `1,500` characters) and clicks **Fill in for me**. `POST /api/intake` checks the kill switch (`INTAKE_ENABLED`), per-IP rate limits, daily call cap, and daily USD spend cap, then calls Gemini with `responseMimeType: "application/json"` and `responseSchema`. The response is validated with `intakeOutputSchema` (`.strict()`), missing providers are deterministically inferred from model names (`inferProvider`), and fields are loaded into the review form with `"inferred"` badges.
2. **Review & persistence:** The visitor reviews, edits, or confirms any suggested models or monthly-total averages. Valid lines persist in `localStorage` (`meterline:workload-lines:v1`) across reloads.
3. **Deterministic calculation (`/results`):** On submit, `/results` runs `optimizeWorkload()` locally in TypeScript against `lib/pricing.ts` and `lib/tiers.ts`. No LLM is involved in cost math, tier selection, or recommendations.
4. **Save & share (`POST /api/reports`):** Clicking **Save and share this report** sends the workload lines to the server, which re-validates with Zod, **recomputes** `optimizeWorkload()` on the server, generates a 12-character `crypto.randomBytes` slug, inserts into `public.reports`, reads back the row, and returns the absolute `/r/[slug]` URL.
5. **Lead capture & email (`POST /api/leads`):** After results are shown, the visitor can submit their email (plus optional company, role, and spend band) to save and email the report. The route ignores filled honeypot submissions, ensures a report exists, deduplicates by `(report_id, lower(email))`, inserts into `public.leads`, and sends the summary + `/r/[slug]` link via Resend.
6. **Public share (`/r/[slug]` & `/r/[slug]/opengraph-image`):** Server-rendered from `public.reports` via `toPublicReport()`, which strips all private/lead fields (`email`, `company`, `role`, `spend_band`, `id`). `next/og` renders a `1200×630` PNG card with the annual savings figure.

## Why this stack

- **Next.js (App Router) + TypeScript:** Single repo for the interactive client form, server-only API routes (`/api/intake`, `/api/reports`, `/api/leads`), server-rendered `/r/[slug]`, and `next/og` image generation with end-to-end strict types.
- **Zod:** Shared runtime validation across browser form state, `localStorage` recovery, Gemini JSON output (`.strict()`), and API route request bodies.
- **Supabase (`@supabase/supabase-js`):** Managed Postgres for `reports` and `leads` with Row Level Security enabled and zero public policies — only server routes using `SUPABASE_SERVICE_ROLE_KEY` can read or write.
- **Vercel:** Zero-config deployment for Next.js App Router routes, `next/og`, and environment variables (`VERCEL_URL` fallback supported).

## How LLM cost and latency are bounded

- **AI is used only for extraction:** Cost math, tier matching, and recommendations are 100% deterministic TypeScript (`lib/engine.ts`).
- **Input limit:** Requests over `1,500` characters or empty strings are rejected before hitting the limiter or Gemini (`400 INVALID_INPUT`).
- **Per-IP rate limit:** `5` requests per `10` minutes and `20` requests per UTC day per IP (`lib/limits.ts`).
- **Hard daily caps:** `DAILY_LLM_CALL_CAP` (default `200` calls/day) and `DAILY_LLM_CAP_USD` (default `$2`/day), estimating cost from response tokens using paid Gemini Helium rates (`$1.50` / 1M input, `$7.50` / 1M output) even on the free tier.
- **Kill switch:** `INTAKE_ENABLED=false` disables `/api/intake` immediately without a deploy.
- **Timeout & no retries:** `AbortController` aborts upstream calls after `10` seconds (`504 TIMEOUT`), with `maxOutputTokens: 1,200`, `temperature: 0`, and zero retries.
- **Graceful fallback:** Any failure, timeout, cap, or missing `GEMINI_API_KEY` returns `"AI intake isn't available right now. Please fill in the form below."` while leaving the manual form fully functional.

## What I would change for 10,000 reports a day

1. **Database-backed rate limiting & spend caps:** Replace `InMemoryIntakeLimiter` / `InMemoryIpRateLimiter` (which reset on serverless cold starts and are per-instance) with a shared Redis (Upstash) or Supabase-backed atomic counter behind the existing `IntakeLimiterStore` interface.
2. **Queued email delivery:** Offload Resend calls from the synchronous `POST /api/leads` request path to a background queue with retries and dead-letter handling so email latency or transient provider errors never delay the user response.
3. **Cached public reports & OG images:** Add `Cache-Control` / ISR caching on `/r/[slug]` and `/r/[slug]/opengraph-image` since saved report snapshots are immutable.
4. **Database indexes & partitioning:** Add indexes on `reports(created_at)` and `leads(created_at)` for analytics queries and retention/archival jobs.
5. **Structured observability:** Emit structured JSON logs/metrics (route latency, `intake_error` rates, daily spend utilization, Supabase insert latency) to an external log drain and set alerts before caps are hit.
