-- The first website run accepted domains that merely contained the company
-- name or were pages on other sites. Websites now have to start with the
-- name, be the company's own domain, and have a home page that names the
-- company and looks UK. Clear the earlier finds (no email yet) to check again.
update public.pipeline_leads
set website = null,
    website_source = null,
    website_checked_at = null
where website_source is not null
  and email is null;
