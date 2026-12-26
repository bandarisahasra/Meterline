import { describe, expect, it } from "vitest";
import { optimizeWorkload } from "./engine";
import {
  handleLeadsPost,
  leadRequestSchema,
  type LeadErrorPayload,
  type LeadRowInsert,
  type LeadStore,
  type LeadSuccessPayload,
} from "./leads";
import { InMemoryIpRateLimiter } from "./limits";
import { toPublicReport, type ReportRow } from "./reports";
import { createDefaultWorkloadLine, toEngineWorkloadLine } from "./schema";

function createMemoryLeadStore(initialReport?: {
  id: string;
  slug: string;
  annualSavings: number;
  monthlySavings: number;
}): {
  store: LeadStore;
  insertedLeads: LeadRowInsert[];
} {
  const reports = new Map<
    string,
    { id: string; slug: string; annualSavings: number; monthlySavings: number }
  >();
  if (initialReport) {
    reports.set(initialReport.slug, initialReport);
  }
  const insertedLeads: LeadRowInsert[] = [];

  const store: LeadStore = {
    async findReportBySlug(slug) {
      return reports.get(slug) ?? null;
    },
    async findExistingLead(reportId, normalizedEmail) {
      return insertedLeads.some(
        (l) => l.report_id === reportId && l.email.toLowerCase() === normalizedEmail
      );
    },
    async insertLead(row) {
      insertedLeads.push(row);
      return { error: null };
    },
  };

  return { store, insertedLeads };
}

describe("lead capture validation, honeypot, duplicate prevention, and email handling (lib/leads.ts)", () => {
  it("validates lead fields, lengths, and spend band enum with Zod", () => {
    const line = createDefaultWorkloadLine("line-1");

    const valid = leadRequestSchema.safeParse({
      email: "  Founder@Acme.io ",
      company: "Acme Corp",
      role: "CTO",
      spendBand: "1000_10000",
      priceAlert: false,
      lines: [line],
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.email).toBe("founder@acme.io");
    }

    // Invalid email
    expect(
      leadRequestSchema.safeParse({ email: "not-an-email", lines: [line] }).success
    ).toBe(false);

    // Company too long
    expect(
      leadRequestSchema.safeParse({
        email: "ok@acme.io",
        company: "x".repeat(121),
        lines: [line],
      }).success
    ).toBe(false);

    // Bad spend band
    expect(
      leadRequestSchema.safeParse({
        email: "ok@acme.io",
        spendBand: "unlimited",
        lines: [line],
      }).success
    ).toBe(false);

    // Neither reportSlug nor lines provided
    expect(leadRequestSchema.safeParse({ email: "ok@acme.io" }).success).toBe(false);
  });

  it("ignores submissions with the hidden honeypot field filled in", async () => {
    const { store, insertedLeads } = createMemoryLeadStore({
      id: "rep-1",
      slug: "validSlug123",
      annualSavings: 12_000,
      monthlySavings: 1_000,
    });
    let emailCalled = false;

    const req = new Request("http://localhost/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "1.1.1.1" },
      body: JSON.stringify({
        email: "bot@spam.example",
        website: "https://spam.example",
        reportSlug: "validSlug123",
      }),
    });

    const res = await handleLeadsPost(req, {
      env: { NODE_ENV: "test", RESEND_API_KEY: "re_test" },
      limiter: new InMemoryIpRateLimiter(),
      leadStore: store,
      sendEmail: async () => {
        emailCalled = true;
        return { ok: true };
      },
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as LeadSuccessPayload;
    expect(json.emailStatus).toBe("ignored");
    expect(insertedLeads).toHaveLength(0);
    expect(emailCalled).toBe(false);
  });

  it("prevents duplicate emails for the same address and report, and handles missing/failing Resend honestly", async () => {
    const { store, insertedLeads } = createMemoryLeadStore({
      id: "rep-1",
      slug: "validSlug123",
      annualSavings: 24_000,
      monthlySavings: 2_000,
    });
    const limiter = new InMemoryIpRateLimiter({ windowLimit: 20, dailyLimit: 50 });
    let sendCount = 0;

    // 1. Missing RESEND_API_KEY -> still stores lead, returns honest not_configured message
    const noKeyRes = await handleLeadsPost(
      new Request("http://localhost/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "2.2.2.2" },
        body: JSON.stringify({
          email: "one@acme.io",
          company: "Acme",
          reportSlug: "validSlug123",
          priceAlert: true,
        }),
      }),
      {
        env: { NODE_ENV: "test" },
        limiter,
        leadStore: store,
      }
    );
    expect(noKeyRes.status).toBe(201);
    const noKeyJson = (await noKeyRes.json()) as LeadSuccessPayload;
    expect(noKeyJson.emailStatus).toBe("not_configured");
    expect(noKeyJson.message).toBe("Saved. Email is not set up on this server.");
    expect(insertedLeads).toHaveLength(1);
    expect(insertedLeads[0].price_alert).toBe(true);

    // 2. Resend fails -> still stores lead, returns "Saved, but the email could not be sent."
    const failEmailRes = await handleLeadsPost(
      new Request("http://localhost/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "2.2.2.2" },
        body: JSON.stringify({
          email: "two@acme.io",
          reportSlug: "validSlug123",
        }),
      }),
      {
        env: { NODE_ENV: "test", RESEND_API_KEY: "re_test" },
        limiter,
        leadStore: store,
        sendEmail: async () => ({ ok: false, errorMessage: "Resend 500" }),
      }
    );
    expect(failEmailRes.status).toBe(201);
    const failJson = (await failEmailRes.json()) as LeadSuccessPayload;
    expect(failJson.emailStatus).toBe("failed");
    expect(failJson.message).toBe("Saved, but the email could not be sent.");
    expect(insertedLeads).toHaveLength(2);

    // 3. Valid send + duplicate submission for same email/report -> sends only once
    const firstSend = await handleLeadsPost(
      new Request("http://localhost/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "2.2.2.2" },
        body: JSON.stringify({
          email: "three@acme.io",
          reportSlug: "validSlug123",
        }),
      }),
      {
        env: { NODE_ENV: "test", RESEND_API_KEY: "re_test" },
        limiter,
        leadStore: store,
        sendEmail: async () => {
          sendCount += 1;
          return { ok: true };
        },
      }
    );
    expect(firstSend.status).toBe(201);
    expect(((await firstSend.json()) as LeadSuccessPayload).emailStatus).toBe("sent");
    expect(sendCount).toBe(1);

    // Second call with same email (different case) & same report -> no duplicate insert or email
    const dupSend = await handleLeadsPost(
      new Request("http://localhost/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "2.2.2.2" },
        body: JSON.stringify({
          email: "THREE@acme.io",
          reportSlug: "validSlug123",
        }),
      }),
      {
        env: { NODE_ENV: "test", RESEND_API_KEY: "re_test" },
        limiter,
        leadStore: store,
        sendEmail: async () => {
          sendCount += 1;
          return { ok: true };
        },
      }
    );
    expect(dupSend.status).toBe(200);
    const dupJson = (await dupSend.json()) as LeadSuccessPayload;
    expect(dupJson.alreadySaved).toBe(true);
    expect(dupJson.emailStatus).toBe("already_sent");
    expect(sendCount).toBe(1);
    expect(insertedLeads).toHaveLength(3);
  });

  it("creates a report first when reportSlug is omitted and strips lead fields from public payload", async () => {
    const { store, insertedLeads } = createMemoryLeadStore();
    const line = createDefaultWorkloadLine("line-1");
    const result = optimizeWorkload([toEngineWorkloadLine(line)]);

    const res = await handleLeadsPost(
      new Request("http://localhost/api/leads", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "3.3.3.3" },
        body: JSON.stringify({
          email: "lead@company.com",
          company: "Secret Co",
          role: "VP Eng",
          spendBand: "over_10000",
          lines: [line],
        }),
      }),
      {
        env: { NODE_ENV: "test" },
        limiter: new InMemoryIpRateLimiter(),
        leadStore: store,
        reportDeps: {
          slugGenerator: () => "createdSlug99",
          insertReport: async (row) => ({
            data: { id: "rep-created", slug: row.slug },
            error: null,
          }),
        },
      }
    );

    expect(res.status).toBe(201);
    const json = (await res.json()) as LeadSuccessPayload;
    expect(json.reportSlug).toBe("createdSlug99");
    expect(json.reportUrl).toBe("http://localhost/r/createdSlug99");
    expect(insertedLeads[0].report_id).toBe("rep-created");

    // Verify public report payload never exposes email or company
    const publicRow = toPublicReport({
      id: "rep-created",
      slug: "createdSlug99",
      workload: [line],
      result,
      annual_savings: result.annualSavings,
      monthly_savings: result.listPriceMonthlySavings,
      created_at: "2026-12-26T00:00:00Z",
      email: "lead@company.com",
      company: "Secret Co",
      role: "VP Eng",
      spend_band: "over_10000",
    } as ReportRow);
    const serialized = JSON.stringify(publicRow);
    expect(serialized).not.toContain("lead@company.com");
    expect(serialized).not.toContain("Secret Co");
  });

  it("rate limits excessive lead submissions per IP", async () => {
    const { store } = createMemoryLeadStore({
      id: "rep-1",
      slug: "validSlug123",
      annualSavings: 1000,
      monthlySavings: 100,
    });
    const limiter = new InMemoryIpRateLimiter({ windowLimit: 1, dailyLimit: 5 });

    const req1 = new Request("http://localhost/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "4.4.4.4" },
      body: JSON.stringify({ email: "a@b.com", reportSlug: "validSlug123" }),
    });
    expect((await handleLeadsPost(req1, { limiter, leadStore: store })).status).toBe(201);

    const req2 = new Request("http://localhost/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "4.4.4.4" },
      body: JSON.stringify({ email: "c@d.com", reportSlug: "validSlug123" }),
    });
    const blocked = await handleLeadsPost(req2, { limiter, leadStore: store });
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as LeadErrorPayload).errorCode).toBe("RATE_LIMITED");
  });
});
