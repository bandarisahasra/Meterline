import { TOKENS_PER_MILLION } from "./engine";
import { getModelPricing } from "./pricing";

export const DEFAULT_IP_WINDOW_LIMIT = 5;
export const DEFAULT_IP_WINDOW_MS = 10 * 60 * 1_000; // 10 minutes
export const DEFAULT_IP_DAILY_LIMIT = 20;
export const DEFAULT_GLOBAL_DAILY_CALL_CAP = 200;
export const DEFAULT_DAILY_SPEND_CAP_USD = 2;

export type LimitBlockReason =
  | "disabled"
  | "ip_window_rate_limit"
  | "ip_daily_rate_limit"
  | "global_daily_call_cap"
  | "daily_spend_cap";

export interface LimitCheckResult {
  allowed: boolean;
  reason?: LimitBlockReason;
  message?: string;
}

export interface IntakeLimitsConfig {
  ipWindowLimit: number;
  ipWindowMs: number;
  ipDailyLimit: number;
  globalDailyCallCap: number;
  dailySpendCapUsd: number;
}

export interface IntakeLimiterStore {
  checkAndReserve(ip: string, nowMs?: number): LimitCheckResult;
  recordCost(costUsd: number, nowMs?: number): void;
  getDailySpendUsd(nowMs?: number): number;
  getDailyCallCount(nowMs?: number): number;
}

function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Estimates USD cost for an intake call using paid Gemini Helium prices in
 * lib/pricing.ts ($1.50 / 1M input, $7.50 / 1M output), even when running on
 * the free tier, so the daily spend cap remains safe if switched to paid.
 */
export function estimateIntakeCostUsd(
  inputTokens: number,
  outputTokens: number
): number {
  const safeInput = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const safeOutput =
    Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const helium = getModelPricing("gemini-helium");
  const inputCost = (safeInput / TOKENS_PER_MILLION) * helium.standard.inputPerMillion;
  const outputCost =
    (safeOutput / TOKENS_PER_MILLION) * helium.standard.outputPerMillion;
  return inputCost + outputCost;
}

export function isIntakeEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.INTAKE_ENABLED?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "off" || raw === "no") {
    return false;
  }
  return true;
}

export function readLimitsConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): IntakeLimitsConfig {
  const parsedSpendCap = Number(env.DAILY_LLM_CAP_USD);
  const dailySpendCapUsd =
    Number.isFinite(parsedSpendCap) && parsedSpendCap >= 0
      ? parsedSpendCap
      : DEFAULT_DAILY_SPEND_CAP_USD;

  const parsedCallCap = Number(env.DAILY_LLM_CALL_CAP);
  const globalDailyCallCap =
    Number.isFinite(parsedCallCap) && parsedCallCap >= 0
      ? Math.floor(parsedCallCap)
      : DEFAULT_GLOBAL_DAILY_CALL_CAP;

  return {
    ipWindowLimit: DEFAULT_IP_WINDOW_LIMIT,
    ipWindowMs: DEFAULT_IP_WINDOW_MS,
    ipDailyLimit: DEFAULT_IP_DAILY_LIMIT,
    globalDailyCallCap,
    dailySpendCapUsd,
  };
}

/**
 * In-memory rate limiter and daily spend/call cap for /api/intake.
 *
 * IMPORTANT: This in-memory store resets on serverless cold starts and is not
 * shared across multiple instances. It is isolated behind IntakeLimiterStore
 * so it can be swapped for a database-backed store (e.g. Supabase/Redis) later.
 */
export class InMemoryIntakeLimiter implements IntakeLimiterStore {
  private readonly config: IntakeLimitsConfig;
  private currentDayKey: string;
  private globalDailyCalls = 0;
  private dailySpendUsd = 0;
  private readonly ipWindowTimestamps = new Map<string, number[]>();
  private readonly ipDailyCounts = new Map<string, number>();

  constructor(config: Partial<IntakeLimitsConfig> = {}, nowMs = Date.now()) {
    this.config = {
      ipWindowLimit: config.ipWindowLimit ?? DEFAULT_IP_WINDOW_LIMIT,
      ipWindowMs: config.ipWindowMs ?? DEFAULT_IP_WINDOW_MS,
      ipDailyLimit: config.ipDailyLimit ?? DEFAULT_IP_DAILY_LIMIT,
      globalDailyCallCap: config.globalDailyCallCap ?? DEFAULT_GLOBAL_DAILY_CALL_CAP,
      dailySpendCapUsd: config.dailySpendCapUsd ?? DEFAULT_DAILY_SPEND_CAP_USD,
    };
    this.currentDayKey = getUtcDayKey(nowMs);
  }

  private rolloverIfNewDay(nowMs: number): void {
    const dayKey = getUtcDayKey(nowMs);
    if (dayKey !== this.currentDayKey) {
      this.currentDayKey = dayKey;
      this.globalDailyCalls = 0;
      this.dailySpendUsd = 0;
      this.ipDailyCounts.clear();
    }
  }

  checkAndReserve(ip: string, nowMs = Date.now()): LimitCheckResult {
    this.rolloverIfNewDay(nowMs);

    if (this.dailySpendUsd >= this.config.dailySpendCapUsd) {
      return {
        allowed: false,
        reason: "daily_spend_cap",
        message: "Daily AI intake spend cap reached.",
      };
    }

    if (this.globalDailyCalls >= this.config.globalDailyCallCap) {
      return {
        allowed: false,
        reason: "global_daily_call_cap",
        message: "Daily AI intake call limit reached.",
      };
    }

    const normalizedIp = ip.trim() || "unknown";
    const ipDaily = this.ipDailyCounts.get(normalizedIp) ?? 0;
    if (ipDaily >= this.config.ipDailyLimit) {
      return {
        allowed: false,
        reason: "ip_daily_rate_limit",
        message: "Daily per-IP rate limit reached.",
      };
    }

    const windowStart = nowMs - this.config.ipWindowMs;
    const recent = (this.ipWindowTimestamps.get(normalizedIp) ?? []).filter(
      (ts) => ts > windowStart
    );
    if (recent.length >= this.config.ipWindowLimit) {
      this.ipWindowTimestamps.set(normalizedIp, recent);
      return {
        allowed: false,
        reason: "ip_window_rate_limit",
        message: "Too many requests. Please wait a few minutes and try again.",
      };
    }

    recent.push(nowMs);
    this.ipWindowTimestamps.set(normalizedIp, recent);
    this.ipDailyCounts.set(normalizedIp, ipDaily + 1);
    this.globalDailyCalls += 1;

    return { allowed: true };
  }

  recordCost(costUsd: number, nowMs = Date.now()): void {
    this.rolloverIfNewDay(nowMs);
    if (Number.isFinite(costUsd) && costUsd > 0) {
      this.dailySpendUsd += costUsd;
    }
  }

  getDailySpendUsd(nowMs = Date.now()): number {
    this.rolloverIfNewDay(nowMs);
    return this.dailySpendUsd;
  }

  getDailyCallCount(nowMs = Date.now()): number {
    this.rolloverIfNewDay(nowMs);
    return this.globalDailyCalls;
  }
}

let sharedLimiter: InMemoryIntakeLimiter | null = null;

export function getSharedIntakeLimiter(): InMemoryIntakeLimiter {
  if (!sharedLimiter) {
    sharedLimiter = new InMemoryIntakeLimiter(readLimitsConfigFromEnv());
  }
  return sharedLimiter;
}

export const DEFAULT_REPORTS_WINDOW_LIMIT = 10;
export const DEFAULT_REPORTS_WINDOW_MS = 10 * 60 * 1_000; // 10 minutes
export const DEFAULT_REPORTS_DAILY_LIMIT = 50;

/**
 * Per-IP in-memory rate limiter for report creation (POST /api/reports).
 * Resets on cold starts; shares the same LimitCheckResult shape as intake.
 */
export class InMemoryIpRateLimiter {
  private readonly inner: InMemoryIntakeLimiter;

  constructor(
    config: {
      windowLimit?: number;
      windowMs?: number;
      dailyLimit?: number;
    } = {},
    nowMs = Date.now()
  ) {
    this.inner = new InMemoryIntakeLimiter(
      {
        ipWindowLimit: config.windowLimit ?? DEFAULT_REPORTS_WINDOW_LIMIT,
        ipWindowMs: config.windowMs ?? DEFAULT_REPORTS_WINDOW_MS,
        ipDailyLimit: config.dailyLimit ?? DEFAULT_REPORTS_DAILY_LIMIT,
        globalDailyCallCap: Number.MAX_SAFE_INTEGER,
        dailySpendCapUsd: Number.MAX_SAFE_INTEGER,
      },
      nowMs
    );
  }

  check(ip: string, nowMs = Date.now()): LimitCheckResult {
    return this.inner.checkAndReserve(ip, nowMs);
  }
}

let sharedReportsLimiter: InMemoryIpRateLimiter | null = null;

export function getSharedReportsLimiter(): InMemoryIpRateLimiter {
  if (!sharedReportsLimiter) {
    sharedReportsLimiter = new InMemoryIpRateLimiter();
  }
  return sharedReportsLimiter;
}

export const DEFAULT_LEADS_WINDOW_LIMIT = 5;
export const DEFAULT_LEADS_WINDOW_MS = 10 * 60 * 1_000; // 10 minutes
export const DEFAULT_LEADS_DAILY_LIMIT = 20;

let sharedLeadsLimiter: InMemoryIpRateLimiter | null = null;

export function getSharedLeadsLimiter(): InMemoryIpRateLimiter {
  if (!sharedLeadsLimiter) {
    sharedLeadsLimiter = new InMemoryIpRateLimiter({
      windowLimit: DEFAULT_LEADS_WINDOW_LIMIT,
      windowMs: DEFAULT_LEADS_WINDOW_MS,
      dailyLimit: DEFAULT_LEADS_DAILY_LIMIT,
    });
  }
  return sharedLeadsLimiter;
}
