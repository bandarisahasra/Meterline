-- Run this SQL in the Supabase SQL Editor before using report saving or sharing.
-- Only the server (using SUPABASE_SERVICE_ROLE_KEY) accesses these tables;
-- Row Level Security is enabled with no public policies so anon/authenticated
-- client keys cannot read or write either table.

create extension if not exists pgcrypto;

create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  workload jsonb not null,
  result jsonb not null,
  annual_savings numeric not null,
  monthly_savings numeric not null,
  created_at timestamptz not null default now()
);

create table if not exists public.leads (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.reports(id) on delete cascade,
  email text not null,
  company text,
  role text,
  spend_band text,
  price_alert boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_leads_report_id on public.leads(report_id);
create unique index if not exists idx_leads_report_email_unique
  on public.leads(report_id, lower(email));

alter table public.reports enable row level security;
alter table public.leads enable row level security;
