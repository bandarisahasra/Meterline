import { Resend } from "resend";
import { z } from "zod";
import { formatUsd } from "./format";
import { extractClientIp } from "./intake/handler";
import { getSharedLeadsLimiter, type InMemoryIpRateLimiter } from "./limits";
import {
  createAndStoreReport,
  getSupabaseAdmin,
  isSupabaseConfigured,
  type ReportsHandlerDeps,
} from "./reports";
import { workloadFormSchema } from "./schema";
import { buildReportShareUrl } from "./site-url";

export const DEFAULT_EMAIL_FROM = "onboarding@resend.dev";
export const MAX_LEAD_BODY_BYTES = 64 * 1024;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_COMPANY_LENGTH = 120;
export const MAX_ROLE_LENGTH = 80;

export const SPEND_BANDS = [
  "under_100",
  "100_1000",
  "1000_10000",
  "over_10000",
] as const;

export type SpendBand = (typeof SPEND_BANDS)[number];

export const SPEND_BAND_LABELS: Record<SpendBand, string> = {
  under_100: "Under $100 / month",
  "100_1000": "$100 – $1,000 / month",
  "1000_10000": "$1,000 – $10,000 / month",
  over_10000: "Over $10,000 / month",
};

export const leadRequestSchema = z
  .object({
    email: z
      .string("Enter your email address.")
      .trim()
      .min(1, "Email address is required.")
      .max(MAX_EMAIL_LENGTH, `Email must be ${MAX_EMAIL_LENGTH} characters or fewer.`)
      .email("Enter a valid email address.")
      .transform((v) => v.toLowerCase()),
    company: z
      .string()
      .trim()
      .max(MAX_COMPANY_LENGTH, `Company must be ${MAX_COMPANY_LENGTH} characters or fewer.`)
      .optional(),
    role: z
      .string()
      .trim()
      .max(MAX_ROLE_LENGTH, `Role must be ${MAX_ROLE_LENGTH} characters or fewer.`)
      .optional(),
    spendBand: z
      .union([z.enum(SPEND_BANDS), z.literal("")])
      .optional()
      .transform((v) => (v === "" ? undefined : v)),
    priceAlert: z.boolean().optional().default(false),
    /** Hidden honeypot field — bots fill this in; humans leave it empty. */
    website: z.string().max(500).optional(),
    reportSlug: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,64}$/, "Invalid report slug.")
      .optional(),
    lines: workloadFormSchema.shape.lines.optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.reportSlug && (!data.lines || data.lines.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["lines"],
        message: "Workload lines or a saved report slug are required.",
      });
    }
  });

export type LeadInput = z.infer<typeof leadRequestSchema>;

export type LeadEmailStatus =
  | "sent"
  | "not_configured"
  | "failed"
  | "already_sent"
  | "ignored";

export type LeadErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_INPUT"
  | "REPORT_NOT_FOUND"
  | "STORAGE_ERROR";

export interface LeadSuccessPayload {
  ok: true;
  emailStatus: LeadEmailStatus;
  alreadySaved: boolean;
  reportSlug: string;
  reportUrl: string;
  message: string;
}

export interface LeadErrorPayload {
  ok: false;
  errorCode: LeadErrorCode;
  message: string;
}

export interface LeadRowInsert {
  report_id: string;
  email: string;
  company: string | null;
  role: string | null;
  spend_band: SpendBand | null;
  price_alert: boolean;
}

export interface ReportSummaryForLead {
  id: string;
  slug: string;
  annualSavings: number;
  monthlySavings: number;
}

export interface LeadStore {
  findReportBySlug(slug: string): Promise<ReportSummaryForLead | null>;
  findExistingLead(reportId: string, normalizedEmail: string): Promise<boolean>;
  insertLead(row: LeadRowInsert): Promise<{ error: { code?: string; message: string } | null }>;
}

export type EmailSender = (params: {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}) => Promise<{ ok: boolean; errorMessage?: string }>;

export interface LeadsHandlerDeps {
  env?: NodeJS.ProcessEnv;
  limiter?: InMemoryIpRateLimiter;
  nowMs?: () => number;
  leadStore?: LeadStore;
  reportDeps?: ReportsHandlerDeps;
  sendEmail?: EmailSender;
}

function createSupabaseLeadStore(env: NodeJS.ProcessEnv): LeadStore {
  const supabase = getSupabaseAdmin(env);

  return {
    async findReportBySlug(slug: string) {
      const { data, error } = await supabase
        .from("reports")
        .select("id, slug, annual_savings, monthly_savings")
        .eq("slug", slug)
        .maybeSingle();

      if (error || !data) return null;
      return {
        id: String(data.id),
        slug: String(data.slug),
        annualSavings: Number(data.annual_savings),
        monthlySavings: Number(data.monthly_savings),
      };
    },

    async findExistingLead(reportId: string, normalizedEmail: string) {
      const { data, error } = await supabase
        .from("leads")
        .select("id")
        .eq("report_id", reportId)
        .ilike("email", normalizedEmail)
        .limit(1);

      if (error || !data) return false;
      return data.length > 0;
    },

    async insertLead(row: LeadRowInsert) {
      const { data, error } = await supabase
        .from("leads")
        .insert(row)
        .select("id")
        .single();

      if (error) {
        return { error: { code: error.code, message: error.message } };
      }
      if (!data) {
        return { error: { code: "NO_ROW_RETURNED", message: "Lead insert returned no row." } };
      }
      return { error: null };
    },
  };
}

export const defaultResendSender: EmailSender = async ({
  apiKey,
  from,
  to,
  subject,
  text,
  html,
}) => {
  const resend = new Resend(apiKey);
  const { error } = await resend.emails.send({
    from,
    to,
    subject,
    text,
    html,
  });
  if (error) {
    return { ok: false, errorMessage: error.message };
  }
  return { ok: true };
};

function leadError(
  status: number,
  errorCode: LeadErrorCode,
  message: string
): Response {
  const body: LeadErrorPayload = { ok: false, errorCode, message };
  return Response.json(body, { status });
}

function buildReportEmailContent(params: {
  annualSavings: number;
  monthlySavings: number;
  reportUrl: string;
  priceAlert: boolean;
}) {
  const annual = formatUsd(params.annualSavings, { whole: true });
  const monthly = formatUsd(params.monthlySavings);

  const subject = params.priceAlert
    ? "Your Haggle stack is saved — price-drop alerts enabled"
    : `Your Haggle report: save ${annual}/year (${monthly}/month)`;

  const intro = params.priceAlert
    ? `Your LLM workload is already running efficiently (${monthly}/month in estimated savings). We've saved your stack so you can revisit it or track future provider price drops.`
    : `Haggle found ${monthly}/month (${annual}/year) in deterministic LLM API savings across model tiering, caching, batch pricing, and routing.`;

  const text = `${intro}\n\nView your report:\n${params.reportUrl}\n\n— Haggle (Your LLM bill is negotiable.)`;

  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 560px; margin: 0 auto; color: #18181b; line-height: 1.6;">
      <p style="font-size: 13px; font-weight: 700; color: #047857; text-transform: uppercase; letter-spacing: 0.06em;">Haggle — Your LLM bill is negotiable</p>
      <h1 style="font-size: 22px; margin: 8px 0 12px;">${params.priceAlert ? "Your stack is saved" : `Estimated savings: ${annual}/year`}</h1>
      <p style="font-size: 15px; color: #3f3f46;">${intro}</p>
      <p style="margin: 24px 0;">
        <a href="${params.reportUrl}" style="display: inline-block; background: #047857; color: #ffffff; text-decoration: none; font-weight: 600; padding: 12px 20px; border-radius: 8px;">View your report</a>
      </p>
      <p style="font-size: 12px; color: #71717a;">Direct link: ${params.reportUrl}</p>
    </div>
  `.trim();

  return { subject, text, html };
}

export async function handleLeadsPost(
  request: Request,
  deps: LeadsHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const limiter = deps.limiter ?? getSharedLeadsLimiter();
  const nowMs = deps.nowMs ?? Date.now;
  const sendEmail = deps.sendEmail ?? defaultResendSender;

  const ip = extractClientIp(request.headers);
  const limitCheck = limiter.check(ip, nowMs());
  if (!limitCheck.allowed) {
    return leadError(
      429,
      "RATE_LIMITED",
      "Too many requests from this IP. Please wait a few minutes and try again."
    );
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return leadError(400, "INVALID_INPUT", "Could not read request body.");
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_LEAD_BODY_BYTES) {
    return leadError(413, "PAYLOAD_TOO_LARGE", "Request payload is too large.");
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return leadError(400, "INVALID_INPUT", "Invalid JSON request body.");
  }

  const parsed = leadRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return leadError(
      400,
      "INVALID_INPUT",
      first?.message ?? "Please check the form fields."
    );
  }

  // Silently ignore bot submissions that filled in the hidden honeypot field.
  if (parsed.data.website && parsed.data.website.trim().length > 0) {
    const ignoredPayload: LeadSuccessPayload = {
      ok: true,
      emailStatus: "ignored",
      alreadySaved: false,
      reportSlug: parsed.data.reportSlug ?? "",
      reportUrl: "",
      message: "Saved.",
    };
    return Response.json(ignoredPayload, { status: 200 });
  }

  if (!deps.leadStore && !isSupabaseConfigured(env)) {
    return leadError(
      503,
      "STORAGE_UNAVAILABLE",
      "Lead saving isn't configured yet."
    );
  }

  const store = deps.leadStore ?? createSupabaseLeadStore(env);

  // 1. Ensure a saved report exists (reuse existing slug or create one now).
  let report: ReportSummaryForLead | null = null;
  let reportUrl = "";

  if (parsed.data.reportSlug) {
    report = await store.findReportBySlug(parsed.data.reportSlug);
    if (report) {
      reportUrl = buildReportShareUrl(report.slug, env, request.url);
    }
  }

  if (!report) {
    if (!parsed.data.lines || parsed.data.lines.length === 0) {
      return leadError(
        404,
        "REPORT_NOT_FOUND",
        "Could not find that report to attach your email."
      );
    }

    const created = await createAndStoreReport({
      lines: parsed.data.lines,
      requestUrl: request.url,
      deps: { env, ...(deps.reportDeps ?? {}) },
    });

    if (!created.ok) {
      return leadError(created.status, "STORAGE_ERROR", created.message);
    }

    report = {
      id: created.report.id,
      slug: created.report.slug,
      annualSavings: created.report.annualSavings,
      monthlySavings: created.report.monthlySavings,
    };
    reportUrl = created.report.url;
  }

  // 2. Duplicate prevention: never send the email twice for the same address + report.
  const alreadyExists = await store.findExistingLead(report.id, parsed.data.email);
  if (alreadyExists) {
    const dupPayload: LeadSuccessPayload = {
      ok: true,
      emailStatus: "already_sent",
      alreadySaved: true,
      reportSlug: report.slug,
      reportUrl,
      message: "Already saved for this report. We won't send a duplicate email.",
    };
    return Response.json(dupPayload, { status: 200 });
  }

  // 3. Store the lead in Supabase.
  const insertResult = await store.insertLead({
    report_id: report.id,
    email: parsed.data.email,
    company: parsed.data.company?.trim() || null,
    role: parsed.data.role?.trim() || null,
    spend_band: parsed.data.spendBand ?? null,
    price_alert: parsed.data.priceAlert,
  });

  if (insertResult.error) {
    // Handle unique-index race gracefully without sending a duplicate email.
    if (insertResult.error.code === "23505") {
      const dupPayload: LeadSuccessPayload = {
        ok: true,
        emailStatus: "already_sent",
        alreadySaved: true,
        reportSlug: report.slug,
        reportUrl,
        message: "Already saved for this report. We won't send a duplicate email.",
      };
      return Response.json(dupPayload, { status: 200 });
    }

    console.error(
      `leads_insert_error: code=${insertResult.error.code ?? "UNKNOWN"} message=${insertResult.error.message}`
    );
    return leadError(
      500,
      "STORAGE_ERROR",
      "We couldn't save your details. Please try again."
    );
  }

  // 4. Send transactional email via Resend if configured.
  const resendApiKey = env.RESEND_API_KEY?.trim();
  if (!resendApiKey) {
    const noEmailPayload: LeadSuccessPayload = {
      ok: true,
      emailStatus: "not_configured",
      alreadySaved: false,
      reportSlug: report.slug,
      reportUrl,
      message: "Saved. Email is not set up on this server.",
    };
    return Response.json(noEmailPayload, { status: 201 });
  }

  const from = env.EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const emailContent = buildReportEmailContent({
    annualSavings: report.annualSavings,
    monthlySavings: report.monthlySavings,
    reportUrl,
    priceAlert: parsed.data.priceAlert,
  });

  try {
    const sent = await sendEmail({
      apiKey: resendApiKey,
      from,
      to: parsed.data.email,
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    });

    if (!sent.ok) {
      console.error(`leads_email_error: message=${sent.errorMessage ?? "send_failed"}`);
      const failedEmailPayload: LeadSuccessPayload = {
        ok: true,
        emailStatus: "failed",
        alreadySaved: false,
        reportSlug: report.slug,
        reportUrl,
        message: "Saved, but the email could not be sent.",
      };
      return Response.json(failedEmailPayload, { status: 201 });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown";
    console.error(`leads_email_error: message=${msg}`);
    const failedEmailPayload: LeadSuccessPayload = {
      ok: true,
      emailStatus: "failed",
      alreadySaved: false,
      reportSlug: report.slug,
      reportUrl,
      message: "Saved, but the email could not be sent.",
    };
    return Response.json(failedEmailPayload, { status: 201 });
  }

  const successPayload: LeadSuccessPayload = {
    ok: true,
    emailStatus: "sent",
    alreadySaved: false,
    reportSlug: report.slug,
    reportUrl,
    message: "Saved and emailed your report link.",
  };
  return Response.json(successPayload, { status: 201 });
}
