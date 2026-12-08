-- Websites now also have to be about beauty products, and a city name alone
-- is no longer a UK sign. Clear the finds so far (no email yet) to check
-- them again.
update public.pipeline_leads
set website = null,
    website_source = null,
    website_checked_at = null
where website_source is not null
  and email is null;
