-- Notices whose country of origin is "Unknown" were treated as made abroad
-- and marked Not a fit automatically. Unknown now means "not given", so put
-- those back in the review queue (only ones no person has reviewed).

update public.lead_notices
set review_status = 'pending',
    uk_based = 'To check',
    uk_reason = 'Origin not given.',
    ch_note = null,
    ch_checked_at = null
where review_status = 'not_a_fit'
  and reviewed_by is null
  and gap_type is not null
  and (country_of_origin is null or country_of_origin ~* '^\s*(unknown|not known|n/?a|-)\s*$');
