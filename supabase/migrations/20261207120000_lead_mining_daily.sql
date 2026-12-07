-- Lead mining, round 2:
--   * websites found with Brave Search, then business emails from them
--   * salons and clinics left out of the new-company list
--   * named importers that aren't beauty companies marked as such
--   * a daily run and "Today's list" (10-20 leads with a draft email,
--     Approve / Skip; nothing is sent)
--   * qualified leads pushed to Odoo, opt-outs read back

alter table public.pipeline_leads
  add column if not exists sic_codes text[],
  add column if not exists website_source text,
  add column if not exists website_checked_at timestamptz,
  add column if not exists odoo_lead_id integer,
  add column if not exists odoo_synced_at timestamptz,
  add column if not exists outreach_status text check (outreach_status in ('proposed', 'approved', 'skipped')),
  add column if not exists outreach_picked_on date,
  add column if not exists outreach_score integer,
  add column if not exists outreach_reasons text[],
  add column if not exists draft_subject text,
  add column if not exists draft_body text,
  add column if not exists outreach_decided_by text,
  add column if not exists outreach_decided_at timestamptz;

create index if not exists pipeline_leads_outreach_idx on public.pipeline_leads (outreach_status, outreach_score desc);

-- A UK company named in a notice may not be a beauty company at all (e.g. a
-- food importer): it is still the company responsible, but a weak lead.
alter table public.lead_notices add column if not exists company_in_beauty boolean;
update public.lead_notices
set company_in_beauty = coalesce(sic_codes, '{}') && array['20420', '46450', '47750']
where company_number is not null;

alter table public.lead_companies add column if not exists excluded_reason text;

update public.pipeline_leads p
set sic_codes = c.sic_codes
from public.lead_companies c
where c.lead_id = p.id and p.sic_codes is null;

-- Salons, clinics and other service businesses sell treatments, not labelled
-- products. Remove the ones already added (untouched leads only) and keep a
-- note on the company row so they aren't re-added.
with service_companies as (
  select company_number, lead_id
  from public.lead_companies
  where company_name ~* '\m(salons?|clinics?|nails?|lash(es)?|brows?|aesthetics?|barbers?|hair|hairdress\w*|spa|academy|training|tanning|wax(ing)?|massage|therapy|therapies|studio)\M'
     or (not (coalesce(sic_codes, '{}') && array['20420', '46450', '47750'])
         and coalesce(sic_codes, '{}') && array['96020', '96040', '96090', '86220', '86230', '86900', '85590', '93130'])
),
removed as (
  delete from public.pipeline_leads
  where id in (select lead_id from service_companies where lead_id is not null)
    and stage = '1 Identified'
    and exported_at is null
    and odoo_lead_id is null
  returning id
)
update public.lead_companies
set excluded_reason = 'Salon, clinic or other service business'
where company_number in (select company_number from service_companies);

-- Daily, in order, a few minutes apart (UTC). The report stays weekly.
select cron.unschedule(jobname) from cron.job where jobname like 'lead-mining-%';
select cron.schedule('lead-mining-notices', '17 5 * * *', $$select public.lead_mining_request('fetch');$$);
select cron.schedule('lead-mining-match', '22 5 * * *', $$select public.lead_mining_request('match');$$);
select cron.schedule('lead-mining-companies', '27 5 * * *', $$select public.lead_mining_request('incorporations');$$);
select cron.schedule('lead-mining-websites', '32 5 * * *', $$select public.lead_mining_request('websites');$$);
select cron.schedule('lead-mining-contacts', '42 5 * * *', $$select public.lead_mining_request('contacts');$$);
select cron.schedule('lead-mining-odoo-pull', '52 5 * * *', $$select public.lead_mining_request('odoo_pull');$$);
select cron.schedule('lead-mining-odoo-push', '57 5 * * *', $$select public.lead_mining_request('odoo_push');$$);
select cron.schedule('lead-mining-today', '7 6 * * *', $$select public.lead_mining_request('today');$$);
select cron.schedule('lead-mining-report', '13 6 * * 5', $$select public.lead_mining_request('report');$$);
