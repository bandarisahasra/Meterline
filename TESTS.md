# Automated Tests

All automated tests run with Vitest (`vitest.config.mts`) in a Node environment with no live network or LLM API calls.

## How to run

```bash
npm test
```

Current suite total: **59 tests across 5 files**.

---

## 1. Cost engine tests (`lib/engine.test.ts` — 25 tests)

Covers pricing catalog verification, benchmark-backed quality tiers, Stage 1 baseline spend, and Stage 2 sequential optimization levers.

- **Pricing & tier catalog integrity (3 tests):**
  - `matches verified flags, checkedAt dates, and model additions/removals from PRICING_SOURCES.md`
  - `matches every model score and tier band (50 / 30 / 20) from MODEL_TIERS.md`
  - `encodes the exact minimum tier table by task type and quality requirement`
- **Baseline monthly cost (9 tests):**
  - `calculates standard monthly cost for Claude Haiku 5.5`
  - `calculates standard monthly cost for Claude Sonnet 5.5 and Opus 5.5`
  - `keeps Haiku 5.5 on standard rates at exactly 100,000 input tokens`
  - `switches Haiku 5.5 to long-context rates above 100,000 input tokens`
  - `applies OpenAI long-context rates to the whole request above 272,000 input tokens`
  - `keeps Sonnet 5.5 and Opus 5.5 on standard rates above 100,000 input tokens`
  - `sums multiple workload lines and annualizes the baseline spend`
  - `handles empty workloads and zero-volume lines`
  - `rejects unknown models and negative or non-finite values`
- **Optimization levers, double-counting guard, and recommendations (13 tests):**
  - **`never double-counts savings across downgrade/routing, caching, batch, and committed discount`** — *proves levers are applied sequentially without double-counting* (downgrade OR routing -> prompt caching on the chosen model -> batch discount on post-caching cost -> flat 20% committed-capacity discount shown separately).
  - `picks routing over downgrade for chat/good_enough when a rated tier 3 model handles easy traffic`
  - `never downgrades or routes to tier 3 for code and agentic tasks`
  - `allows tier 3 downgrade for classification when quality is good_enough`
  - `never recommends not_recommended or unrated models as replacements, but allows them as current models`
  - `does not route away when qualityRequirement is must_stay_frontier`
  - `switches to the cheapest Tier 1 model when must_stay_frontier allows it`
  - `uses implicit caching (no write penalty) for Gemini Carbon and skips caching on Haiku >100K`
  - `skips missing batch discounts (DeepSeek) and missing cache pricing (Groq) without inventing prices`
  - `aggregates multi-line optimization results, separates the 20% committed discount, and states reasoning effort assumption`
  - `returns up to three eligible model options with price, tier, and trade-offs, and tracks unverified pricing`
  - `makes primary recommendation match topOptions[0] (<=20 index pts) and exposes maxSavingsOption (>20 pts weaker) with warnings`
  - `rejects out-of-range share inputs`

---

## 2. LLM output validation & intake tests (`lib/intake/intake.test.ts` — 16 tests)

Covers strict Zod validation of Gemini JSON output, deterministic provider inference, monthly-totals handling, rate/spend limits, and mocked `/api/intake` handler paths.

- **Intake schema & extraction validation (12 tests):**
  - `1. accepts valid structured output`
  - `2. rejects output with a missing required field`
  - `3. rejects bad enum values (provider, modelId, taskType, qualityRequirement)`
  - `4. rejects percentage over 100 and negative numbers`
  - `5. rejects extra unexpected fields (.strict())`
  - `6. rejects invalid JSON`
  - `enforces request input limits (non-empty and <= 1,500 chars)`
  - `leaves requestsPerMonth and per-request averages null when only monthly token totals are given`
  - `preserves originalModelText for unknown models and keeps missing fields null without inventing values`
  - `derives provider from recognisable model names (e.g. GPT-4o -> openai) and requires taskType`
  - `computes exact per-request averages from monthly token totals and request count`
  - `maps model-name patterns deterministically with inferProvider and keeps provider in form state for unsupported models`
- **Rate limiter & spend/call caps (`lib/limits.ts`, 2 tests):**
  - `enforces 5 requests per 10 minutes and 20 per day per IP`
  - `enforces global daily call cap (200) and daily spend cap using Gemini Helium rates ($1.50/$7.50)`
- **Mocked `POST /api/intake` handler (`lib/intake/handler.ts`, 2 tests):**
  - `returns extracted workload lines and records spend when mocked LLM succeeds`
  - `falls back cleanly when API key is missing, kill switch is off, LLM fails, times out, or returns invalid output`

---

## 3. Other tests (18 tests)

### Workload form schema & persistence (`lib/schema.test.ts` — 7 tests)

- `accepts a valid workload line and converts percentages to engine shares`
- `rejects negative numbers, decimals for counts, and NaN/Infinity`
- `enforces sensible maximums on requests, tokens, and line count`
- `enforces percentage bounds (0 to 100)`
- `rejects mismatched provider and model combinations`
- `safely handles empty, corrupted, or invalid localStorage payloads`
- `saves, loads, partially recovers, and clears workload lines via storage helpers`

### Report saving, public stripping, and share URLs (`lib/reports.test.ts` — 6 tests)

- `generates unguessable URL-safe slugs of at least 10 characters`
- `strips email, company, role, spend_band, and internal id from public reports`
- `degrades gracefully when Supabase env vars are missing`
- `validates payload, enforces size and rate limits, and recomputes savings on the server`
- `returns HTTP 500 and no link when mocked Supabase insert fails or returns no row, and rejects sb_publishable_ keys`
- `builds absolute share URLs preferring NEXT_PUBLIC_SITE_URL, then request origin, then VERCEL_URL`

### Lead capture & transactional email (`lib/leads.test.ts` — 5 tests)

- `validates lead fields, lengths, and spend band enum with Zod`
- `ignores submissions with the hidden honeypot field filled in`
- `prevents duplicate emails for the same address and report, and handles missing/failing Resend honestly`
- `creates a report first when reportSlug is omitted and strips lead fields from public payload`
- `rate limits excessive lead submissions per IP`
