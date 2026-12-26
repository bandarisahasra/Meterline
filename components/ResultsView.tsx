"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import LeverChart from "@/components/LeverChart";
import {
  DEFAULT_ROUTING_EASY_SHARE,
  optimizeWorkload,
  type LineOptimizationBreakdown,
  type OptimizationResult,
} from "@/lib/engine";
import { formatNumber, formatPercent, formatUsd } from "@/lib/format";
import { MODEL_PRICING } from "@/lib/pricing";
import {
  SPEND_BANDS,
  SPEND_BAND_LABELS,
  type LeadErrorPayload,
  type LeadSuccessPayload,
  type SpendBand,
} from "@/lib/leads";
import type { CreateReportError, CreateReportSuccess, PublicReport } from "@/lib/reports";
import {
  PROVIDER_LABELS,
  QUALITY_REQUIREMENT_LABELS,
  TASK_TYPE_LABELS,
  loadWorkloadLines,
  toEngineWorkloadLine,
  type WorkloadLine,
} from "@/lib/schema";
import { REASONING_EFFORT_NOTE } from "@/lib/tiers";

const HIGH_SAVINGS_THRESHOLD = 1_000;
const LOW_SAVINGS_THRESHOLD = 50;

function getBrowserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function getRecommendedSummary(line: LineOptimizationBreakdown): string {
  if (line.modelStrategy === "routing" && line.routedModelId) {
    const routedName = MODEL_PRICING[line.routedModelId].displayName;
    return `Route ${formatPercent(line.easyRequestShare)} to ${routedName}, keep ${formatPercent(1 - line.easyRequestShare)} on ${line.currentModelName}`;
  }
  if (line.modelStrategy === "downgrade") {
    const targetName = MODEL_PRICING[line.primaryModelId].displayName;
    return `Switch to ${targetName}`;
  }
  return `Keep ${line.currentModelName}`;
}

interface ResultsViewProps {
  storageAvailable?: boolean;
  publicReport?: PublicReport;
}

export default function ResultsView({
  storageAvailable = false,
  publicReport,
}: ResultsViewProps) {
  const isPublicShare = Boolean(publicReport);
  const [loadedLines, setLoadedLines] = useState<WorkloadLine[] | null>(
    publicReport ? publicReport.workload : null
  );
  const [loadStatus, setLoadStatus] = useState<
    "loading" | "ready" | "empty" | "unavailable" | "error"
  >(publicReport ? "ready" : "loading");
  const [droppedCount, setDroppedCount] = useState(0);

  const [leadEmail, setLeadEmail] = useState("");
  const [leadCompany, setLeadCompany] = useState("");
  const [leadRole, setLeadRole] = useState("");
  const [leadSpendBand, setLeadSpendBand] = useState<SpendBand | "">("");
  const [leadHoneypot, setLeadHoneypot] = useState("");
  const [leadSubmitting, setLeadSubmitting] = useState(false);
  const [leadError, setLeadError] = useState<string | null>(null);
  const [leadEmailError, setLeadEmailError] = useState<string | null>(null);
  const [leadResult, setLeadResult] = useState<LeadSuccessPayload | null>(null);
  const [meterlineClicked, setMeterlineClicked] = useState(false);

  const [savingReport, setSavingReport] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [shareSlug, setShareSlug] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (publicReport) {
      return;
    }
    const loaded = loadWorkloadLines(getBrowserStorage());
    if (loaded.lines && loaded.lines.length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLoadedLines(loaded.lines);
      setDroppedCount(loaded.droppedCount);
      setLoadStatus("ready");
    } else if (loaded.status === "unavailable") {
      setLoadStatus("unavailable");
    } else if (loaded.status === "corrupted" || loaded.status === "invalid") {
      setLoadStatus("error");
    } else {
      setLoadStatus("empty");
    }
  }, [publicReport]);

  const result: OptimizationResult | null = useMemo(() => {
    if (publicReport) return publicReport.result;
    if (!loadedLines) return null;
    return optimizeWorkload(loadedLines.map(toEngineWorkloadLine));
  }, [publicReport, loadedLines]);

  async function handleSaveReport() {
    if (!loadedLines || savingReport) return;
    setSavingReport(true);
    setSaveError(null);
    setCopiedLink(false);

    try {
      const response = await fetch("/api/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lines: loadedLines }),
      });
      const json = (await response.json()) as CreateReportSuccess | CreateReportError;
      if (!response.ok || !json.ok || !json.url) {
        setSaveError(
          !json.ok && json.message
            ? json.message
            : "We couldn't save this report. Please try again."
        );
        return;
      }
      setShareSlug(json.slug);
      setShareUrl(json.url);
    } catch {
      setSaveError("We couldn't save this report. Please try again.");
    } finally {
      setSavingReport(false);
    }
  }

  async function handleCopyShareLink() {
    if (!shareUrl) return;
    let copied = false;

    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(shareUrl);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied && typeof document !== "undefined") {
      try {
        const textarea = document.createElement("textarea");
        textarea.value = shareUrl;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        copied = document.execCommand("copy");
        document.body.removeChild(textarea);
      } catch {
        copied = false;
      }
    }

    if (copied) {
      setCopiedLink(true);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedLink(false);
      }, 2_000);
    }
  }

  async function handleLeadSubmit(
    event: React.FormEvent<HTMLFormElement>,
    priceAlert: boolean
  ) {
    event.preventDefault();
    if (!loadedLines || leadSubmitting) return;

    const trimmedEmail = leadEmail.trim();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setLeadEmailError("Enter a valid email address.");
      return;
    }

    setLeadEmailError(null);
    setLeadError(null);
    setLeadSubmitting(true);

    try {
      const response = await fetch("/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: trimmedEmail,
          company: leadCompany.trim() || undefined,
          role: leadRole.trim() || undefined,
          spendBand: leadSpendBand || undefined,
          priceAlert,
          website: leadHoneypot,
          reportSlug: shareSlug ?? undefined,
          lines: shareSlug ? undefined : loadedLines,
        }),
      });
      const json = (await response.json()) as LeadSuccessPayload | LeadErrorPayload;
      if (!response.ok || !json.ok) {
        setLeadError(
          !json.ok ? json.message : "We couldn't save your details. Please try again."
        );
        return;
      }
      setLeadResult(json);
      if (json.reportSlug && json.reportUrl) {
        setShareSlug(json.reportSlug);
        setShareUrl(json.reportUrl);
      }
    } catch {
      setLeadError("We couldn't save your details. Please try again.");
    } finally {
      setLeadSubmitting(false);
    }
  }

  if (loadStatus === "loading") {
    return (
      <div
        role="status"
        className="rounded-xl border border-zinc-200 bg-white p-8 text-center text-sm text-zinc-600 shadow-xs"
      >
        Calculating savings from your saved workloads…
      </div>
    );
  }

  if (!result || !loadedLines) {
    return (
      <section className="rounded-xl border border-zinc-200 bg-white p-8 text-center shadow-xs">
        <h1 className="text-xl font-bold text-zinc-900">
          {loadStatus === "unavailable"
            ? "Browser storage is unavailable"
            : loadStatus === "error"
              ? "Saved workload data couldn't be read"
              : "No saved workloads yet"}
        </h1>
        <p className="mx-auto mt-2 max-w-md text-sm text-zinc-600">
          {loadStatus === "unavailable"
            ? "Enable browser storage or enter your workload on the form page to view results."
            : "Enter at least one workload line on the home page to calculate your savings breakdown."}
        </p>
        <Link
          href="/"
          className="mt-5 inline-flex items-center justify-center rounded-lg bg-emerald-700 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-600/40"
        >
          Go to workload form
        </Link>
      </section>
    );
  }

  const monthlySavings = result.listPriceMonthlySavings;
  const savingsPercent =
    result.baselineMonthlySpend > 0
      ? Math.round((monthlySavings / result.baselineMonthlySpend) * 100)
      : 0;
  const isHighSavings = monthlySavings > HIGH_SAVINGS_THRESHOLD;
  const isLowSavings = monthlySavings < LOW_SAVINGS_THRESHOLD;

  const taskTypesUsed = Array.from(new Set(result.lines.map((l) => l.taskType)));

  return (
    <div className="space-y-8">
      {/* Page title + back link */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase">
            {isPublicShare ? "Shared Haggle report" : "Savings breakdown"}
          </p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-zinc-900 sm:text-3xl">
            Your LLM bill is negotiable.
          </h1>
          <p className="mt-1 text-sm text-zinc-600">
            Based on {result.lines.length} workload{" "}
            {result.lines.length === 1 ? "line" : "lines"} using published list prices.
          </p>
        </div>
        <Link
          href="/"
          className="inline-flex items-center justify-center rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-800 transition hover:bg-zinc-50 focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
        >
          {isPublicShare ? "Create your own estimate" : "← Edit workloads"}
        </Link>
      </div>

      {/* Save and share section (local /results view only) */}
      {!isPublicShare && (
        <section
          aria-label="Save and share report"
          className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs sm:p-6"
        >
          {!storageAvailable ? (
            <p className="text-sm text-zinc-600">
              Saving and sharing reports isn&apos;t configured yet (Supabase environment
              variables are missing). Your results below still work locally.
            </p>
          ) : shareUrl ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-zinc-900">
                  Your report is saved and ready to share
                </p>
                <p className="mt-0.5 text-xs text-zinc-500">
                  Public links never include email or company details.
                </p>
                <a
                  href={shareUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-2 inline-block break-all font-mono text-sm font-semibold text-emerald-800 underline decoration-2 underline-offset-4 transition hover:text-emerald-950 focus:outline-none focus:ring-2 focus:ring-emerald-600/40 rounded-xs"
                >
                  {shareUrl}
                </a>
              </div>
              <div className="shrink-0">
                <button
                  type="button"
                  onClick={handleCopyShareLink}
                  aria-live="polite"
                  className="inline-flex items-center justify-center rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition hover:bg-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-600/40"
                >
                  {copiedLink ? "Copied" : "Copy link"}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-semibold text-zinc-900">
                  Share this cost breakdown
                </p>
                <p className="mt-0.5 text-xs text-zinc-500">
                  Creates a public URL with models, volumes, and savings (no email or
                  company).
                </p>
                {saveError && (
                  <p role="alert" className="mt-1.5 text-xs font-medium text-amber-800">
                    {saveError}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleSaveReport}
                disabled={savingReport}
                className="inline-flex shrink-0 items-center justify-center rounded-lg bg-zinc-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-zinc-800 focus:outline-none focus:ring-2 focus:ring-zinc-700/40 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {savingReport ? "Saving…" : "Save and share this report"}
              </button>
            </div>
          )}
        </section>
      )}

      {droppedCount > 0 && (
        <div
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          {droppedCount} invalid saved {droppedCount === 1 ? "line was" : "lines were"}{" "}
          skipped when loading your workloads.
        </div>
      )}

      {/* Three big headline numbers */}
      <section aria-label="Headline cost summary">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-zinc-200 bg-white p-6 shadow-xs">
            <p className="text-sm font-medium text-zinc-600">Current monthly spend</p>
            <p className="mt-2 text-3xl font-bold tracking-tight text-zinc-900 tabular-nums sm:text-4xl">
              {formatUsd(result.baselineMonthlySpend)}
            </p>
            <p className="mt-1 text-xs text-zinc-500">
              {formatUsd(result.baselineMonthlySpend * 12)} / year at list prices
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-6 shadow-xs">
            <p className="text-sm font-medium text-zinc-600">Optimised monthly spend</p>
            <p className="mt-2 text-3xl font-bold tracking-tight text-emerald-800 tabular-nums sm:text-4xl">
              {formatUsd(result.optimizedMonthlySpend)}
            </p>
            <p className="mt-1 text-xs text-zinc-500">
              {formatUsd(result.monthlySpendWithCommitted)}/mo with Meterline&apos;s{" "}
              {formatPercent(result.committedCapacityDiscountRate)} committed discount
            </p>
          </div>

          <div className="rounded-xl border-2 border-emerald-700 bg-emerald-50 p-6 shadow-xs">
            <p className="text-sm font-semibold text-emerald-900">Annual savings</p>
            <p className="mt-2 text-3xl font-bold tracking-tight text-emerald-900 tabular-nums sm:text-4xl">
              {formatUsd(result.annualSavings)}
            </p>
            <p className="mt-1 text-xs font-medium text-emerald-800">
              {formatUsd(monthlySavings)}/mo ({savingsPercent}% off list spend)
            </p>
          </div>
        </div>
      </section>

      {/* High-savings Meterline offer (> $1,000/month) */}
      {isHighSavings && (
        <section
          aria-labelledby="meterline-offer-heading"
          className="rounded-xl border border-emerald-800 bg-emerald-950 p-6 text-white shadow-sm sm:p-8"
        >
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold tracking-wider text-emerald-300 uppercase">
                Meterline Committed Capacity
              </p>
              <h2
                id="meterline-offer-heading"
                className="mt-1 text-xl font-bold tracking-tight sm:text-2xl"
              >
                Capture more with committed capacity
              </h2>
              <p className="mt-2 text-sm leading-6 text-emerald-100">
                You&apos;re already saving {formatUsd(monthlySavings)}/month from model
                changes, caching, and batching. Meterline&apos;s assumed{" "}
                {formatPercent(result.committedCapacityDiscountRate)} committed-capacity
                discount could save an extra{" "}
                <strong className="font-semibold text-white">
                  {formatUsd(result.committedCapacityMonthlySavings)}/month
                </strong>{" "}
                ({formatUsd(result.committedCapacityMonthlySavings * 12)}/year) on top —
                bringing total savings to{" "}
                <strong className="font-semibold text-white">
                  {formatUsd(result.totalMonthlySavingsWithCommitted)}/month
                </strong>
                .
              </p>
            </div>
            <div className="shrink-0">
              <button
                type="button"
                onClick={() => setMeterlineClicked(true)}
                className="inline-flex w-full items-center justify-center rounded-lg bg-emerald-400 px-5 py-3 text-sm font-semibold text-emerald-950 transition hover:bg-emerald-300 focus:outline-none focus:ring-2 focus:ring-emerald-300 sm:w-auto"
              >
                Talk to Meterline
              </button>
              {meterlineClicked && (
                <p
                  role="status"
                  className="mt-2 text-center text-xs text-emerald-200 sm:text-right"
                >
                  Booking isn&apos;t wired up yet (UI preview only).
                </p>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Low-savings honest message (< $50/month) */}
      {isLowSavings && (
        <section
          aria-labelledby="efficient-heading"
          className="rounded-xl border border-zinc-200 bg-white p-6 shadow-xs sm:p-7"
        >
          <div className="max-w-2xl">
            <h2
              id="efficient-heading"
              className="text-lg font-bold text-zinc-900 sm:text-xl"
            >
              You&apos;re already running efficiently
            </h2>
            <p className="mt-2 text-sm leading-6 text-zinc-600">
              Your estimated list-price savings are{" "}
              <strong className="font-semibold text-zinc-900">
                {formatUsd(monthlySavings)}/month
              </strong>
              . We won&apos;t invent savings that aren&apos;t there.
              {!isPublicShare &&
                " Leave your email and we'll let you know when providers cut prices for your stack."}
            </p>
          </div>
        </section>
      )}

      {/* Savings by lever chart */}
      <LeverChart
        savings={result.savingsByLever}
        committedDiscountRate={result.committedCapacityDiscountRate}
      />

      {/* Per-line breakdown */}
      <section aria-labelledby="breakdown-heading" className="space-y-5">
        <div>
          <h2 id="breakdown-heading" className="text-xl font-bold text-zinc-900">
            Per-workload breakdown
          </h2>
          <p className="mt-1 text-sm text-zinc-600">
            Current spend, recommended change, savings by lever, and top three eligible
            model options for each line.
          </p>
        </div>

        {result.lines.map((line, index) => {
          const sourceLine = loadedLines[index];
          const title = line.label?.trim() || `Workload ${index + 1}`;
          const modelLeverSaving = line.savings.downgrade + line.savings.routing;
          const modelLeverLabel =
            line.modelStrategy === "routing"
              ? "Routing"
              : line.modelStrategy === "downgrade"
                ? "Downgrade"
                : "Model change";

          return (
            <article
              key={line.lineId}
              className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs sm:p-6"
            >
              <div className="flex flex-col gap-3 border-b border-zinc-100 pb-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h3 className="text-base font-bold text-zinc-900">{title}</h3>
                  <p className="mt-0.5 text-xs text-zinc-500">
                    {formatNumber(sourceLine?.requestsPerMonth ?? 0)} req/mo ·{" "}
                    {formatNumber(sourceLine?.inputTokensPerRequest ?? 0)} in /{" "}
                    {formatNumber(sourceLine?.outputTokensPerRequest ?? 0)} out tokens ·{" "}
                    {TASK_TYPE_LABELS[line.taskType]} ·{" "}
                    {QUALITY_REQUIREMENT_LABELS[line.qualityRequirement]}
                  </p>
                </div>
                <div className="shrink-0 text-left sm:text-right">
                  <p className="text-xs font-medium text-zinc-500">List-price savings</p>
                  <p className="text-lg font-bold text-emerald-800 tabular-nums">
                    {formatUsd(line.listPriceMonthlySavings)}/mo
                  </p>
                </div>
              </div>

              {/* Current -> Recommended -> Savings summary */}
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-lg bg-zinc-50 p-3.5">
                  <p className="text-xs font-medium text-zinc-500">Current</p>
                  <p className="mt-1 text-sm font-semibold text-zinc-900">
                    {line.currentModelName}
                  </p>
                  <p className="mt-0.5 font-mono text-sm font-semibold text-zinc-800 tabular-nums">
                    {formatUsd(line.baselineMonthlyCost)}/mo
                  </p>
                </div>

                <div className="rounded-lg bg-emerald-50/70 p-3.5">
                  <p className="text-xs font-medium text-emerald-800">Recommended</p>
                  <p className="mt-1 text-sm font-semibold text-emerald-950">
                    {getRecommendedSummary(line)}
                  </p>
                  <p className="mt-0.5 font-mono text-sm font-semibold text-emerald-900 tabular-nums">
                    {formatUsd(line.optimizedMonthlyCost)}/mo
                  </p>
                </div>

                <div className="rounded-lg bg-zinc-50 p-3.5">
                  <p className="text-xs font-medium text-zinc-500">Savings by lever</p>
                  <dl className="mt-1 space-y-0.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-zinc-600">{modelLeverLabel}</dt>
                      <dd className="font-mono font-semibold text-zinc-900 tabular-nums">
                        {formatUsd(modelLeverSaving)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-zinc-600">Caching</dt>
                      <dd className="font-mono font-semibold text-zinc-900 tabular-nums">
                        {formatUsd(line.savings.caching)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-zinc-600">Batch</dt>
                      <dd className="font-mono font-semibold text-zinc-900 tabular-nums">
                        {formatUsd(line.savings.batch)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2 border-t border-zinc-200 pt-0.5">
                      <dt className="text-amber-800">
                        Committed ({formatPercent(result.committedCapacityDiscountRate)})
                      </dt>
                      <dd className="font-mono font-semibold text-amber-800 tabular-nums">
                        {formatUsd(line.savings.committedCapacity)}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              <div className="mt-4 space-y-2.5">
                <p className="text-sm text-zinc-700">
                  <span className="font-semibold text-zinc-900">Why:</span> {line.reason}
                  {line.qualityGap && (
                    <span className="ml-2 inline-flex flex-wrap items-center gap-1.5 align-middle text-xs font-medium text-zinc-800">
                      <span className="rounded bg-zinc-100 px-2 py-0.5">
                        {line.qualityGap.fromTier === 1 ||
                        line.qualityGap.fromTier === 2 ||
                        line.qualityGap.fromTier === 3
                          ? `Tier ${line.qualityGap.fromTier} → Tier ${line.qualityGap.toTier}`
                          : `Unrated → Tier ${line.qualityGap.toTier}`}
                      </span>
                      {line.qualityGap.label && (
                        <span className="rounded bg-zinc-100 px-2 py-0.5 font-mono text-zinc-900">
                          {line.qualityGap.label}
                        </span>
                      )}
                    </span>
                  )}
                </p>

                <p className="text-xs text-zinc-500">
                  Scores assume high reasoning effort.
                </p>

                {line.qualityGap?.warning && (
                  <div
                    role="note"
                    className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm font-medium text-amber-950"
                  >
                    {line.qualityGap.warning}
                  </div>
                )}

                {line.largeChangeNotice && (
                  <div
                    role="note"
                    className="rounded-lg border border-amber-400 bg-amber-100/70 px-3.5 py-2.5 text-sm font-medium text-amber-950"
                  >
                    {line.largeChangeNotice}
                  </div>
                )}

                {line.maxSavingsOption && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50/70 p-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="text-xs font-semibold tracking-wider text-amber-900 uppercase">
                        Maximum savings option (larger quality drop)
                      </p>
                      <span className="font-mono text-sm font-bold text-amber-950 tabular-nums">
                        {formatUsd(line.maxSavingsOption.monthlyCost)}/mo (saves{" "}
                        {formatUsd(line.maxSavingsOption.savingsVsCurrent)}/mo vs
                        current)
                      </span>
                    </div>
                    <p className="mt-1 text-sm font-semibold text-zinc-900">
                      {line.maxSavingsOption.modelName} (
                      {PROVIDER_LABELS[line.maxSavingsOption.provider]} · Tier{" "}
                      {line.maxSavingsOption.qualityTier}
                      {line.maxSavingsOption.qualityGap?.label
                        ? ` · ${line.maxSavingsOption.qualityGap.label}`
                        : ""}
                      )
                    </p>
                    {line.maxSavingsOption.qualityGap?.warning && (
                      <p className="mt-1.5 text-xs font-medium text-amber-950">
                        {line.maxSavingsOption.qualityGap.warning}
                      </p>
                    )}
                    {line.maxSavingsOption.largeChangeNotice && (
                      <p className="mt-1 text-xs font-medium text-amber-950">
                        {line.maxSavingsOption.largeChangeNotice}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Top 3 model options comparison */}
              {line.topOptions.length > 0 && (
                <div className="mt-5">
                  <h4 className="text-xs font-semibold tracking-wider text-zinc-500 uppercase">
                    Top {line.topOptions.length} eligible model{" "}
                    {line.topOptions.length === 1 ? "option" : "options"} (list price,
                    before caching &amp; batch)
                  </h4>
                  <p className="mt-0.5 mb-2 text-xs text-zinc-500">
                    {line.topOptionsRankingNote}
                  </p>
                  <div className="overflow-x-auto rounded-lg border border-zinc-200">
                    <table className="w-full min-w-[540px] border-collapse text-left text-sm">
                      <thead className="bg-zinc-50 text-xs font-semibold text-zinc-600">
                        <tr>
                          <th scope="col" className="px-3.5 py-2.5">
                            Model
                          </th>
                          <th scope="col" className="px-3.5 py-2.5">
                            Quality tier
                          </th>
                          <th scope="col" className="px-3.5 py-2.5 text-right">
                            Monthly cost
                          </th>
                          <th scope="col" className="px-3.5 py-2.5">
                            Trade-off
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-100 bg-white">
                        {line.topOptions.map((opt) => (
                          <tr
                            key={opt.modelId}
                            className={opt.isRecommended ? "bg-emerald-50/40" : undefined}
                          >
                            <td className="px-3.5 py-2.5 font-medium text-zinc-900">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span>{opt.modelName}</span>
                                {opt.isRecommended && (
                                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                                    Pick
                                  </span>
                                )}
                                {opt.isCurrent && (
                                  <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-[11px] font-semibold text-zinc-700">
                                    Current
                                  </span>
                                )}
                                {!opt.pricingVerified && (
                                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">
                                    To verify
                                  </span>
                                )}
                              </div>
                              <p className="text-xs font-normal text-zinc-500">
                                {PROVIDER_LABELS[opt.provider]}
                              </p>
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap text-zinc-700">
                              Tier {opt.qualityTier}
                              {opt.indexScore !== undefined && (
                                <span className="ml-1 text-xs text-zinc-500">
                                  (index {opt.indexScore})
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-mono font-semibold whitespace-nowrap text-zinc-900 tabular-nums">
                              {formatUsd(opt.monthlyCost)}
                            </td>
                            <td className="px-3.5 py-2.5 text-xs text-zinc-600">
                              {opt.tradeOff}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </section>

      {/* Save this report / Lead capture (shown only after results, never on public shares) */}
      {!isPublicShare && storageAvailable && (
        <section
          aria-labelledby="save-report-heading"
          className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs sm:p-6"
        >
          <div className="max-w-2xl">
            <h2
              id="save-report-heading"
              className="text-lg font-bold text-zinc-900 sm:text-xl"
            >
              {isLowSavings
                ? "Tell me when prices drop for my stack"
                : "Save this report"}
            </h2>
            <p className="mt-1 text-sm text-zinc-600">
              {isLowSavings
                ? "We'll save your workload and email you your link plus updates if providers drop prices."
                : "Email yourself a copy of this savings breakdown and keep a permanent link."}
            </p>
          </div>

          {leadResult ? (
            <div className="mt-4 space-y-4">
              <div
                role="status"
                className={`rounded-lg border px-4 py-3 text-sm font-medium ${
                  leadResult.emailStatus === "sent"
                    ? "border-emerald-300 bg-emerald-50 text-emerald-950"
                    : "border-amber-300 bg-amber-50 text-amber-950"
                }`}
              >
                {leadResult.message}
              </div>

              {isHighSavings && (
                <div className="rounded-xl border border-emerald-800 bg-emerald-950 p-5 text-white">
                  <p className="text-xs font-semibold tracking-wider text-emerald-300 uppercase">
                    Next step for high-volume teams
                  </p>
                  <h3 className="mt-1 text-lg font-bold">
                    Book a call with Meterline
                  </h3>
                  <p className="mt-1.5 text-sm text-emerald-100">
                    Capture an extra{" "}
                    <strong>
                      {formatUsd(result.committedCapacityMonthlySavings)}/month
                    </strong>{" "}
                    with Meterline&apos;s assumed{" "}
                    {formatPercent(result.committedCapacityDiscountRate)} committed-capacity
                    discount.
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <a
                      href={`mailto:hello@meterline.example?subject=${encodeURIComponent(
                        `Meterline committed capacity inquiry (${formatUsd(result.annualSavings, { whole: true })}/yr report)`
                      )}`}
                      className="inline-flex items-center justify-center rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-emerald-950 transition hover:bg-emerald-300 focus:outline-none focus:ring-2 focus:ring-emerald-300"
                    >
                      Book a call with Meterline
                    </a>
                    <span className="text-xs text-emerald-200">
                      Placeholder link (Meterline is a fictional company)
                    </span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <form
              onSubmit={(e) => handleLeadSubmit(e, isLowSavings)}
              noValidate
              className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2"
            >
              {/* Hidden honeypot field for bots */}
              <div className="sr-only" aria-hidden="true">
                <label htmlFor="lead-website">Website</label>
                <input
                  id="lead-website"
                  name="website"
                  type="text"
                  tabIndex={-1}
                  autoComplete="off"
                  value={leadHoneypot}
                  onChange={(e) => setLeadHoneypot(e.target.value)}
                />
              </div>

              <div>
                <label
                  htmlFor="lead-email"
                  className="block text-sm font-medium text-zinc-700"
                >
                  Work email <span className="text-red-600">*</span>
                </label>
                <input
                  id="lead-email"
                  type="email"
                  required
                  value={leadEmail}
                  onChange={(e) => {
                    setLeadEmail(e.target.value);
                    if (leadEmailError) setLeadEmailError(null);
                    if (leadError) setLeadError(null);
                  }}
                  placeholder="you@company.com"
                  aria-invalid={Boolean(leadEmailError)}
                  aria-describedby={leadEmailError ? "lead-email-error" : undefined}
                  className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
                />
                {leadEmailError && (
                  <p
                    id="lead-email-error"
                    role="alert"
                    className="mt-1 text-xs font-medium text-red-600"
                  >
                    {leadEmailError}
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="lead-company"
                  className="block text-sm font-medium text-zinc-700"
                >
                  Company <span className="font-normal text-zinc-400">(optional)</span>
                </label>
                <input
                  id="lead-company"
                  type="text"
                  maxLength={120}
                  value={leadCompany}
                  onChange={(e) => setLeadCompany(e.target.value)}
                  placeholder="Acme Inc"
                  className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
                />
              </div>

              <div>
                <label
                  htmlFor="lead-role"
                  className="block text-sm font-medium text-zinc-700"
                >
                  Role <span className="font-normal text-zinc-400">(optional)</span>
                </label>
                <input
                  id="lead-role"
                  type="text"
                  maxLength={80}
                  value={leadRole}
                  onChange={(e) => setLeadRole(e.target.value)}
                  placeholder="Engineering Lead, CTO, Founder"
                  className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
                />
              </div>

              <div>
                <label
                  htmlFor="lead-spend-band"
                  className="block text-sm font-medium text-zinc-700"
                >
                  Monthly LLM spend{" "}
                  <span className="font-normal text-zinc-400">(optional)</span>
                </label>
                <select
                  id="lead-spend-band"
                  value={leadSpendBand}
                  onChange={(e) => setLeadSpendBand(e.target.value as SpendBand | "")}
                  className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-600/30"
                >
                  <option value="">Prefer not to say</option>
                  {SPEND_BANDS.map((band) => (
                    <option key={band} value={band}>
                      {SPEND_BAND_LABELS[band]}
                    </option>
                  ))}
                </select>
              </div>

              {leadError && (
                <div
                  role="alert"
                  className="sm:col-span-2 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm font-medium text-amber-950"
                >
                  {leadError}
                </div>
              )}

              <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 pt-1">
                <p className="text-xs text-zinc-500">
                  Public share links never include your email or company name.
                </p>
                <button
                  type="submit"
                  disabled={leadSubmitting}
                  className="inline-flex items-center justify-center rounded-lg bg-emerald-700 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-800 focus:outline-none focus:ring-2 focus:ring-emerald-600/40 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {leadSubmitting
                    ? "Saving…"
                    : isLowSavings
                      ? "Notify me on price drops"
                      : "Save and email report"}
                </button>
              </div>
            </form>
          )}
        </section>
      )}

      {/* Assumptions & data caveats */}
      <section
        aria-labelledby="assumptions-heading"
        className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs sm:p-6"
      >
        <h2 id="assumptions-heading" className="text-base font-semibold text-zinc-900">
          Assumptions &amp; data notes
        </h2>
        <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-zinc-600">
          <li>
            <strong className="font-medium text-zinc-800">Lever order:</strong> Model
            downgrade <em>or</em> routing (whichever saves more per line, never both), then
            prompt caching on the chosen model(s), then batch pricing on the post-caching
            cost.
          </li>
          <li>
            <strong className="font-medium text-zinc-800">Routing split:</strong> Easy
            request shares assumed per task type:{" "}
            {taskTypesUsed
              .map(
                (t) =>
                  `${TASK_TYPE_LABELS[t]} ${formatPercent(DEFAULT_ROUTING_EASY_SHARE[t])}`
              )
              .join(", ")}
            .
          </li>
          <li>
            <strong className="font-medium text-zinc-800">Committed capacity:</strong>{" "}
            Assumes a flat {formatPercent(result.committedCapacityDiscountRate)} Meterline
            discount applied at the end and reported separately from list-price savings.
          </li>
          <li>
            <strong className="font-medium text-zinc-800">Reasoning effort:</strong>{" "}
            {REASONING_EFFORT_NOTE}
          </li>
          {result.unverifiedModelsUsed.length > 0 && (
            <li>
              <strong className="font-medium text-zinc-800">
                Prices not yet fully verified:
              </strong>{" "}
              {result.unverifiedModelsUsed
                .map((id) => MODEL_PRICING[id].displayName)
                .join(", ")}
              . Some batch discounts, long-context output rates, or third-party rates are
              still marked <code className="font-mono text-xs">TO VERIFY</code> in{" "}
              <code className="font-mono text-xs">PRICING_SOURCES.md</code>.
            </li>
          )}
          {result.lines.flatMap((line) =>
            line.assumptions.map((note, idx) => (
              <li key={`${line.lineId}-${idx}`}>
                <span className="font-medium text-zinc-800">
                  {line.label?.trim() || line.lineId}:
                </span>{" "}
                {note}
              </li>
            ))
          )}
        </ul>
      </section>
    </div>
  );
}
