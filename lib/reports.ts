import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { optimizeWorkload, type OptimizationResult } from "./engine";
import { extractClientIp } from "./intake/handler";
import {
  getSharedReportsLimiter,
  type InMemoryIpRateLimiter,
} from "./limits";
import { toEngineWorkloadLine, workloadFormSchema, type WorkloadLine } from "./schema";
import { buildReportShareUrl } from "./site-url";

export const MAX_REPORT_BODY_BYTES = 64 * 1024;
export const REPORT_SLUG_BYTES = 9; // 12 URL-safe base64url chars (>= 10)
const SLUG_PATTERN = /^[A-Za-z0-9_-]{10,64}$/;

export interface ReportRow {
  id?: string;
  slug: string;
  workload: WorkloadLine[];
  result: OptimizationResult;
  annual_savings: number;
  monthly_savings: number;
  created_at: string;
  // Private fields that may exist on joined rows — always stripped by toPublicReport.
  email?: unknown;
  company?: unknown;
  role?: unknown;
  spend_band?: unknown;
}

export interface PublicReport {
  slug: string;
  workload: WorkloadLine[];
  result: OptimizationResult;
  annualSavings: number;
  monthlySavings: number;
  createdAt: string;
}

export type ReportErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_INPUT"
  | "STORAGE_ERROR";

export interface CreateReportSuccess {
  ok: true;
  slug: string;
  url: string;
}

export interface CreateReportError {
  ok: false;
  errorCode: ReportErrorCode;
  message: string;
}

export function isSupabaseConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  );
}

export function assertValidSupabaseServiceKey(key: string): void {
  if (key.startsWith("sb_publishable_")) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY looks like a publishable key (starts with sb_publishable_). Use your Supabase secret service_role key on the server."
    );
  }
}

export function normalizeSupabaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("SUPABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("SUPABASE_URL must use http or https.");
  }
  return parsed.origin;
}

export function getSupabaseAdmin(env: NodeJS.ProcessEnv = process.env) {
  const rawUrl = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !key) {
    throw new Error("Supabase environment variables are not configured.");
  }
  assertValidSupabaseServiceKey(key);
  const url = normalizeSupabaseUrl(rawUrl);
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

/**
 * Generates an unguessable URL-safe slug (12 characters from crypto.randomBytes).
 */
export function generateReportSlug(byteCount = REPORT_SLUG_BYTES): string {
  return randomBytes(byteCount).toString("base64url");
}

/**
 * Strips any internal IDs or lead/private fields (email, company, role, spend_band)
 * so public pages and payloads never expose them.
 */
export function toPublicReport(row: ReportRow): PublicReport {
  return {
    slug: row.slug,
    workload: row.workload,
    result: row.result,
    annualSavings: Number(row.annual_savings),
    monthlySavings: Number(row.monthly_savings),
    createdAt: row.created_at,
  };
}

export interface SupabaseInsertResult {
  data: { id?: string; slug: string } | null;
  error: { code?: string; message: string } | null;
}

export interface ReportsSupabaseClientLike {
  from(table: string): {
    insert(row: {
      slug: string;
      workload: WorkloadLine[];
      result: OptimizationResult;
      annual_savings: number;
      monthly_savings: number;
    }): {
      select(columns: string): {
        single(): PromiseLike<SupabaseInsertResult>;
      };
    };
  };
}

export interface ReportsHandlerDeps {
  env?: NodeJS.ProcessEnv;
  limiter?: InMemoryIpRateLimiter;
  nowMs?: () => number;
  slugGenerator?: () => string;
  supabaseClient?: ReportsSupabaseClientLike;
  insertReport?: (row: {
    slug: string;
    workload: WorkloadLine[];
    result: OptimizationResult;
    annual_savings: number;
    monthly_savings: number;
  }) => Promise<SupabaseInsertResult>;
}

function reportError(
  status: number,
  errorCode: ReportErrorCode,
  message: string
): Response {
  const body: CreateReportError = { ok: false, errorCode, message };
  return Response.json(body, { status });
}

export interface StoredReportRecord {
  id: string;
  slug: string;
  url: string;
  annualSavings: number;
  monthlySavings: number;
  baselineMonthlySpend: number;
  optimizedMonthlySpend: number;
}

export type CreateReportCoreResult =
  | { ok: true; report: StoredReportRecord }
  | { ok: false; status: number; errorCode: ReportErrorCode; message: string };

/**
 * Validates/recomputes the workload on the server, generates an unguessable slug,
 * inserts into Supabase `reports`, and reads back id + slug.
 */
export async function createAndStoreReport(params: {
  lines: WorkloadLine[];
  requestUrl?: string;
  deps?: ReportsHandlerDeps;
}): Promise<CreateReportCoreResult> {
  const { lines, requestUrl, deps = {} } = params;
  const env = deps.env ?? process.env;
  const slugGenerator = deps.slugGenerator ?? generateReportSlug;

  if (!deps.insertReport && !deps.supabaseClient && !isSupabaseConfigured(env)) {
    return {
      ok: false,
      status: 503,
      errorCode: "STORAGE_UNAVAILABLE",
      message: "Report saving isn't configured yet.",
    };
  }

  // Always recompute on the server; never trust client-supplied totals.
  const serverResult = optimizeWorkload(lines.map(toEngineWorkloadLine));
  const slug = slugGenerator();

  const rowToInsert = {
    slug,
    workload: lines,
    result: serverResult,
    annual_savings: serverResult.annualSavings,
    monthly_savings: serverResult.listPriceMonthlySavings,
  };

  try {
    let insertResult: SupabaseInsertResult;
    if (deps.insertReport) {
      insertResult = await deps.insertReport(rowToInsert);
    } else {
      const supabase =
        deps.supabaseClient ??
        (getSupabaseAdmin(env) as unknown as ReportsSupabaseClientLike);
      insertResult = await supabase
        .from("reports")
        .insert(rowToInsert)
        .select("id, slug")
        .single();
    }

    if (insertResult.error || !insertResult.data || insertResult.data.slug !== slug) {
      const code = insertResult.error?.code ?? "NO_ROW_RETURNED";
      const message =
        insertResult.error?.message ?? "Inserted row was not returned by Supabase.";
      console.error(`reports_insert_error: code=${code} message=${message}`);
      return {
        ok: false,
        status: 500,
        errorCode: "STORAGE_ERROR",
        message: "We couldn't save this report. Please try again.",
      };
    }

    return {
      ok: true,
      report: {
        id: insertResult.data.id ?? slug,
        slug,
        url: buildReportShareUrl(slug, env, requestUrl),
        annualSavings: serverResult.annualSavings,
        monthlySavings: serverResult.listPriceMonthlySavings,
        baselineMonthlySpend: serverResult.baselineMonthlySpend,
        optimizedMonthlySpend: serverResult.optimizedMonthlySpend,
      },
    };
  } catch (err) {
    const code =
      err instanceof Error && err.message.includes("sb_publishable_")
        ? "INVALID_SERVICE_KEY"
        : "STORAGE_EXCEPTION";
    const message = err instanceof Error ? err.message : "Unknown storage error";
    console.error(`reports_insert_error: code=${code} message=${message}`);
    return {
      ok: false,
      status: 500,
      errorCode: "STORAGE_ERROR",
      message: "We couldn't save this report. Please try again.",
    };
  }
}

export async function handleReportsPost(
  request: Request,
  deps: ReportsHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const limiter = deps.limiter ?? getSharedReportsLimiter();
  const nowMs = deps.nowMs ?? Date.now;

  if (!deps.insertReport && !deps.supabaseClient && !isSupabaseConfigured(env)) {
    return reportError(
      503,
      "STORAGE_UNAVAILABLE",
      "Report saving isn't configured yet."
    );
  }

  const ip = extractClientIp(request.headers);
  const limitCheck = limiter.check(ip, nowMs());
  if (!limitCheck.allowed) {
    return reportError(
      429,
      "RATE_LIMITED",
      "Too many saved reports from this IP. Please wait a few minutes and try again."
    );
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return reportError(400, "INVALID_INPUT", "Could not read request body.");
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_REPORT_BODY_BYTES) {
    return reportError(
      413,
      "PAYLOAD_TOO_LARGE",
      "Workload payload exceeds the maximum allowed size."
    );
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return reportError(400, "INVALID_INPUT", "Invalid JSON request body.");
  }

  const parsed = workloadFormSchema.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return reportError(
      400,
      "INVALID_INPUT",
      first?.message ?? "Workload lines failed validation."
    );
  }

  const created = await createAndStoreReport({
    lines: parsed.data.lines,
    requestUrl: request.url,
    deps,
  });

  if (!created.ok) {
    return reportError(created.status, created.errorCode, created.message);
  }

  const payload: CreateReportSuccess = {
    ok: true,
    slug: created.report.slug,
    url: created.report.url,
  };
  return Response.json(payload, { status: 201 });
}

export async function getPublicReportBySlug(
  slug: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<PublicReport | null> {
  if (!SLUG_PATTERN.test(slug) || !isSupabaseConfigured(env)) {
    return null;
  }

  try {
    const supabase = getSupabaseAdmin(env);
    const { data, error } = await supabase
      .from("reports")
      .select("slug, workload, result, annual_savings, monthly_savings, created_at")
      .eq("slug", slug)
      .maybeSingle();

    if (error || !data) {
      return null;
    }

    return toPublicReport(data as ReportRow);
  } catch {
    return null;
  }
}
