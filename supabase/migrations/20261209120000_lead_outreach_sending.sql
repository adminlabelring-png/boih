-- Lead outreach, sending (co-founder's item 4).
--
-- Approving a lead on Today's list queues Email one. The lead-mining edge
-- function sends it from the IONOS mailbox (secrets IONOS_SMTP_USER and
-- IONOS_SMTP_PASSWORD), then Email two on day 5 and Close out on day 12.
-- It checks the inbox for replies first: a reply, an opt-out (STOP) or a
-- bounce stops the sequence. Out-of-office replies don't.
--
-- Nothing is sent until an admin turns sending on in the Lead mining tab.
-- Sending happens on weekdays, 8am to 6pm UK time, up to the daily limit.

create table public.lead_outreach_settings (
  id integer primary key default 1 check (id = 1),
  sending_enabled boolean not null default false,
  daily_limit integer not null default 5 check (daily_limit between 1 and 30),
  from_name text not null default 'Malvika at Labelring' check (length(from_name) between 1 and 80),
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into public.lead_outreach_settings (id) values (1) on conflict do nothing;

create table public.lead_outreach_emails (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references public.pipeline_leads (id) on delete cascade,
  step integer not null check (step between 1 and 3),
  to_email text not null,
  subject text not null,
  body text not null,
  status text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'cancelled')),
  due_at timestamptz not null default now(),
  sent_at timestamptz,
  message_id text,
  in_reply_to text,
  error text,
  created_by text,
  created_at timestamptz not null default now(),
  unique (lead_id, step)
);
create index lead_outreach_emails_due_idx on public.lead_outreach_emails (status, due_at);
create index lead_outreach_emails_sent_idx on public.lead_outreach_emails (sent_at desc);

-- Inbox messages already handled (so each is acted on once).
create table public.lead_outreach_replies (
  id uuid primary key default gen_random_uuid(),
  uid_validity text not null,
  uid bigint not null,
  lead_id uuid references public.pipeline_leads (id) on delete cascade,
  kind text not null check (kind in ('reply', 'opt_out', 'bounce', 'auto_reply')),
  from_address text,
  subject text,
  snippet text,
  received_at timestamptz not null default now(),
  unique (uid_validity, uid)
);

alter table public.pipeline_leads
  add column if not exists outreach_stopped text check (outreach_stopped in ('replied', 'opt_out', 'bounced', 'manual')),
  add column if not exists last_reply_at timestamptz;

alter table public.lead_outreach_settings enable row level security;
alter table public.lead_outreach_emails enable row level security;
alter table public.lead_outreach_replies enable row level security;

create policy "Admins manage outreach settings" on public.lead_outreach_settings
  for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Admins manage outreach emails" on public.lead_outreach_emails
  for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Admins read outreach replies" on public.lead_outreach_replies
  for select to authenticated using ((select public.is_admin()));

-- Every 20 minutes on weekdays; the function itself keeps to 8am-6pm UK time.
select cron.unschedule(jobname) from cron.job where jobname = 'lead-mining-send';
select cron.schedule('lead-mining-send', '*/20 7-18 * * 1-5', $$select public.lead_mining_request('send');$$);
