-- The first Companies House run matched brand names to unrelated UK
-- companies with the same name (e.g. "Bajaj", "Simple", "Rihanna"). The
-- lead-mining function now only trusts a brand-name match when the company
-- is in beauty. Clear the earlier matches so the next run checks them again.

update public.lead_notices
set company_number = null,
    company_name = null,
    company_status = null,
    company_type = null,
    legal_form = null,
    sic_codes = null,
    registered_office = null,
    ch_note = null,
    ch_checked_at = null,
    -- Anything matched was "To check" before; "No" ones were never matched.
    uk_based = 'To check'
where company_number is not null
  and review_status = 'pending';

update public.pipeline_leads
set company_number = null,
    company_name = null,
    legal_form = null,
    consent_basis = 'Unknown',
    uk_based = 'To check',
    ch_checked_at = null
where company_number is not null
  and source <> 'Companies House'
  and stage in ('1 Identified', '2 Qualified', '3 Contact found');
