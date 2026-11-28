-- Lead mining (CTO brief in the Labelring Outreach Pipeline workbook).
--
-- A weekly, mostly automatic list of UK cosmetics brands with label gaps or
-- about to launch. The lead-mining edge function fills these tables; people
-- review every flag in /admin/leads (Lead mining tab) before anything becomes
-- outreach. Nothing here sends email or messages.
--
--   lead_notices        OPSS product safety notices for cosmetics, flagged
--   lead_companies      newly incorporated cosmetics companies (Companies House)
--   pipeline_leads      the Pipeline tab, one row per brand
--   lead_suppression    opt-outs, Do not contact and customers; every export checks it
--   lead_mining_runs    what each run did
--   lead_reports        the Friday source report
--
-- Companies House needs an API key: set COMPANIES_HOUSE_API_KEY as an Edge
-- Function secret. Until then the Companies House steps are skipped.

create table public.pipeline_leads (
  id uuid primary key default gen_random_uuid(),
  -- The Pipeline tab's columns, in order.
  brand text not null,
  stage text not null default '1 Identified' check (stage in (
    '1 Identified', '2 Qualified', '3 Contact found', '4 Contacted', '5 Replied',
    '6 Call booked', '7 Pilot', '8 Customer', 'Not a fit', 'Do not contact')),
  channel text check (channel in ('Email', 'LinkedIn', 'Both', 'Referral or call')),
  next_action text,
  next_action_date date,
  priority text check (priority in ('A', 'B', 'C')),
  gap_type text,
  source_ref text,
  source_url text,
  notice_date date,
  uk_based text not null default 'To check' check (uk_based in ('Yes', 'No', 'To check')),
  business_type text,
  contact_name text,
  contact_role text,
  email text,
  linkedin_url text,
  consent_basis text not null default 'Unknown',
  last_touch date,
  notes text,
  source text not null default 'Other' check (source in (
    'OPSS notice', 'Trading Standards', 'Companies House', 'Marketplace', 'Expo list', 'Referral', 'Other')),
  -- Working fields, not exported.
  website text,
  contact_source_url text,
  contacts_checked_at timestamptz,
  company_number text,
  company_name text,
  legal_form text,
  ch_checked_at timestamptz,
  exported_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index pipeline_leads_stage_idx on public.pipeline_leads (stage);
create index pipeline_leads_company_number_idx on public.pipeline_leads (company_number);

create table public.lead_notices (
  id uuid primary key default gen_random_uuid(),
  notice_url text not null unique,
  ref text,
  title text not null,
  published_at timestamptz,
  alert_date date,
  alert_type text,
  risk_level text,
  measure_types text[] not null default '{}',
  product_type text,
  brand text,
  product_name text,
  sold_via text,
  country_of_origin text,
  company_names text[] not null default '{}',
  hazard_text text,
  -- Flag (OPSS Search Kit phrases). A person confirms every flag.
  gap_type text,
  matched_phrases text[] not null default '{}',
  confidence text check (confidence in ('high', 'medium', 'low')),
  flag_note text,
  uk_based text not null default 'To check' check (uk_based in ('Yes', 'No', 'To check')),
  uk_reason text,
  -- Companies House match.
  company_number text,
  company_name text,
  company_status text,
  company_type text,
  legal_form text,
  sic_codes text[],
  registered_office text,
  ch_checked_at timestamptz,
  ch_note text,
  -- pending: flagged, waiting for a person. no_flag: no label wording.
  -- not_a_fit: overseas-only seller. confirmed: a label gap, now a lead.
  -- rejected: a person said it isn't a label gap.
  review_status text not null default 'pending' check (review_status in (
    'pending', 'confirmed', 'rejected', 'not_a_fit', 'no_flag')),
  reviewed_by text,
  reviewed_at timestamptz,
  lead_id uuid references public.pipeline_leads (id) on delete set null,
  fetched_at timestamptz not null default now()
);

create index lead_notices_review_idx on public.lead_notices (review_status, published_at desc);

create table public.lead_companies (
  company_number text primary key,
  company_name text not null,
  incorporated_on date,
  company_type text,
  legal_form text,
  company_status text,
  sic_codes text[],
  registered_office text,
  matched_on text,
  lead_id uuid references public.pipeline_leads (id) on delete set null,
  fetched_at timestamptz not null default now()
);

create table public.lead_suppression (
  id uuid primary key default gen_random_uuid(),
  email text,
  domain text,
  company_number text,
  brand text,
  reason text not null check (reason in ('opt_out', 'do_not_contact', 'customer', 'other')),
  note text,
  added_by text,
  added_at timestamptz not null default now(),
  check (coalesce(email, domain, company_number, brand) is not null)
);

create table public.lead_mining_runs (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  trigger text not null default 'admin',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  ok boolean,
  summary jsonb,
  error text
);

create table public.lead_reports (
  id uuid primary key default gen_random_uuid(),
  week_ending date not null,
  report jsonb not null,
  created_at timestamptz not null default now()
);

-- ------------------------------------------------------------------
-- Admins only. The edge function uses the service role.
-- ------------------------------------------------------------------

alter table public.pipeline_leads enable row level security;
alter table public.lead_notices enable row level security;
alter table public.lead_companies enable row level security;
alter table public.lead_suppression enable row level security;
alter table public.lead_mining_runs enable row level security;
alter table public.lead_reports enable row level security;

create policy "Admins manage pipeline leads" on public.pipeline_leads
  for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Admins manage suppression" on public.lead_suppression
  for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Admins view notices" on public.lead_notices
  for select to authenticated using ((select public.is_admin()));
create policy "Admins review notices" on public.lead_notices
  for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Admins view new companies" on public.lead_companies
  for select to authenticated using ((select public.is_admin()));
create policy "Admins view runs" on public.lead_mining_runs
  for select to authenticated using ((select public.is_admin()));
create policy "Admins view reports" on public.lead_reports
  for select to authenticated using ((select public.is_admin()));

-- ------------------------------------------------------------------
-- Moving a lead to Do not contact (or Customer) adds it to the
-- suppression list, so it is never exported or re-added.
-- ------------------------------------------------------------------

create or replace function public.pipeline_leads_touch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  site_domain text;
begin
  new.updated_at := now();
  if new.stage in ('Do not contact', '8 Customer')
     and (tg_op = 'INSERT' or old.stage is distinct from new.stage) then
    site_domain := nullif(lower(regexp_replace(coalesce(new.website, ''), '^(https?://)?(www\.)?([^/:?#]+).*$', '\3')), '');
    insert into public.lead_suppression (email, domain, company_number, brand, reason, note, added_by)
    values (
      nullif(lower(trim(new.email)), ''),
      site_domain,
      new.company_number,
      new.brand,
      case when new.stage = '8 Customer' then 'customer' else 'do_not_contact' end,
      'Added when the lead moved to ' || new.stage,
      'pipeline'
    );
  end if;
  return new;
end;
$$;

create trigger pipeline_leads_touch
before insert or update on public.pipeline_leads
for each row execute function public.pipeline_leads_touch();

-- ------------------------------------------------------------------
-- Weekly schedule. pg_cron calls the edge function with a secret kept in
-- the vault; the function checks it with lead_mining_cron_ok().
-- ------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'lead_mining_cron_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'lead_mining_cron_secret',
      'Lets pg_cron call the lead-mining edge function'
    );
  end if;
end;
$$;

create or replace function public.lead_mining_cron_ok(p_secret text)
returns boolean
language sql
stable
security definer
set search_path = public, vault
as $$
  select coalesce(p_secret, '') <> '' and exists (
    select 1 from vault.decrypted_secrets
    where name = 'lead_mining_cron_secret' and decrypted_secret = p_secret
  );
$$;

revoke execute on function public.lead_mining_cron_ok(text) from public, anon, authenticated;
grant execute on function public.lead_mining_cron_ok(text) to service_role;

create or replace function public.lead_mining_request(p_action text)
returns void
language plpgsql
security definer
set search_path = public, vault, extensions
as $$
declare
  secret text;
begin
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'lead_mining_cron_secret' limit 1;
  perform net.http_post(
    url := 'https://iufpejjamjiuluuugkjn.supabase.co/functions/v1/lead-mining',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', coalesce(secret, '')),
    body := jsonb_build_object('action', p_action),
    timeout_milliseconds := 150000
  );
end;
$$;

revoke execute on function public.lead_mining_request(text) from public, anon, authenticated;

-- Monday morning: new notices, Companies House checks, new companies, then
-- contacts, ten minutes apart so each run has the function to itself.
-- Friday: the source report. Times are UTC.
select cron.schedule('lead-mining-notices', '17 5 * * 1', $$select public.lead_mining_request('fetch');$$);
select cron.schedule('lead-mining-match', '27 5 * * 1', $$select public.lead_mining_request('match');$$);
select cron.schedule('lead-mining-companies', '37 5 * * 1', $$select public.lead_mining_request('incorporations');$$);
select cron.schedule('lead-mining-contacts', '47 5 * * 1', $$select public.lead_mining_request('contacts');$$);
select cron.schedule('lead-mining-report', '13 6 * * 5', $$select public.lead_mining_request('report');$$);

-- ------------------------------------------------------------------
-- The leads already in the Pipeline tab (28 Nov 2026).
-- ------------------------------------------------------------------

insert into public.pipeline_leads
  (brand, stage, channel, next_action, next_action_date, priority, gap_type, source_ref, uk_based, business_type, consent_basis, notes, source)
values
  ('Ancient Wisdom (Bath Donut)', '1 Identified', 'Email',
   'Read notice, confirm exact labelling failure and UK entity on Companies House', '2026-11-30', 'B', 'To verify',
   '2610-0144', 'To check', null, 'Unknown',
   'Seeded from a notice you pasted. Confirm company details before any contact.', 'OPSS notice'),
  ('Cocopulp (Skin Lightening Cream)', '1 Identified', 'Email',
   'Check whether a UK importer or brand entity is named', '2026-11-30', 'C', 'Other',
   '2406-0124', 'To check', null, 'Unknown',
   'Classed as a chemical risk but the notice also lists label failures. Likely overseas, so may be a Not a fit.', 'OPSS notice'),
  ('Pretty White (skin product)', '1 Identified', 'Email',
   'Find the notice ref and confirm UK entity', '2026-11-30', 'C', 'Other',
   null, 'To check', null, 'Unknown',
   'Same pattern as Cocopulp: chemical class with label failures also noted.', 'OPSS notice'),
  ('You''re Gorgeous', '1 Identified', 'LinkedIn',
   'Draft first message (white label soap manufacturer)', '2026-11-27', 'A', 'Not from notice (channel)',
   'WhiteLabel Expo exhibitor list', 'To check', 'White label manufacturer', 'Unknown',
   'Channel play: one manufacturer can bring many brands into the pilot.', 'Expo list');
