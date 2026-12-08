-- A shop priced mostly in dollars is no longer taken as a UK site, even if
-- its country picker lists the UK. Clear the finds so far (no email yet) to
-- check them again.
update public.pipeline_leads
set website = null,
    website_source = null,
    website_checked_at = null
where website_source is not null
  and email is null;
