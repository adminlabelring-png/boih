// Edge function: lead mining for Labelring (CTO brief in the Outreach
// Pipeline workbook). Finds UK cosmetics brands with label gaps or about to
// launch and logs them for review. It emails a lead only after a person
// approves it on Today's list, and only while sending is turned on.
//
// Called by admins from /admin/leads (Lead mining tab) and weekly by pg_cron
// (see migration 20261128120000_lead_mining.sql), which sends x-cron-secret.
//
// Actions:
//   status          counts and whether the Companies House key is set
//   fetch           new OPSS cosmetics notices from GOV.UK, flagged for label gaps
//   match           check notice brands and leads on Companies House
//   incorporations  newly incorporated cosmetics companies
//   websites        company websites found with a web search (Serper, Tavily or Brave)
//   contacts        business emails from the websites of leads (companies and LLPs only)
//   today           Today's list: the best 10-20 leads with a draft email
//   decide          a person approves (queues Email one) or skips a lead on Today's list
//   send            read replies, then send due emails (Email one, Email two on day 5,
//                   Close out on day 12) within the daily limit, weekdays 8am-6pm UK
//   replies         read replies only (a reply, STOP or a bounce stops the sequence)
//   test_mail       a test email to the mailbox itself, and an inbox login
//   odoo_push       qualified leads (stage 2 or later) to Odoo CRM
//   odoo_pull       opt-outs from Odoo back to the suppression list
//   review          a person confirms or rejects a flagged notice
//   export          CSV in the Pipeline tab's column order, suppression applied
//   report          leads by source and stage, saved for the week
//
// Settings (Edge Function secrets):
//   COMPANIES_HOUSE_API_KEY  free key from developer.company-information.service.gov.uk.
//                            Without it the Companies House steps are skipped.
//   SERPER_API_KEY           key from serper.dev (used first). TAVILY_API_KEY or
//                            BRAVE_SEARCH_API_KEY also work. Without any, websites aren't looked up.
//   ODOO_URL, ODOO_DB, ODOO_USERNAME, ODOO_API_KEY  (shared with sync-odoo-lead)
//   IONOS_SMTP_USER, IONOS_SMTP_PASSWORD  the mailbox outreach is sent from (see sending.ts)

import { createClient } from "npm:@supabase/supabase-js@2";
import { odooCall, odooConfigured, odooConnect, tagId } from "./odoo.ts";
import { serviceClient } from "../_shared/quota.ts";
import { checkReplies, mailboxAddress, mailboxConfigured, queueFirstEmail, sendDue, settings, testMailbox } from "./sending.ts";
import {
  bestCompanyMatch,
  trustCompanyMatch,
  businessEmails,
  COSMETICS_NAME_WORDS,
  COSMETICS_SIC_CODES,
  consentBasisFor,
  flagGap,
  guessUkBased,
  madeAbroad,
  isSuppressed,
  firstEmailDraft,
  isEmailable,
  isServiceBusiness,
  candidateWebsites,
  looksLikeCompanySite,
  scoreLead,
  BEAUTY_SIC_CODES,
  legalFormOf,
  nameSimilarity,
  normaliseName,
  parseNotice,
  pipelineCsv,
  sourceReport,
  type ChSearchItem,
  type PipelineLead,
  type SearchResult,
  type SuppressionEntry,
} from "../_shared/lead-mining.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const UA = "Labelring lead mining (+https://www.labelring.co.uk)";
const GOVUK = "https://www.gov.uk";
const CH = "https://api.company-information.service.gov.uk";
const DAY = 86_400_000;

type Db = ReturnType<typeof serviceClient>;

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const nextWeekday = (days: number) => isoDate(new Date(Date.now() + days * DAY));

async function getJson(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<any> {
  const res = await fetch(url, { ...init, headers: { "User-Agent": UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// 1 and 2: OPSS notices, flagged
// ---------------------------------------------------------------------------

async function fetchNotices(db: Db, limit: number) {
  // Always the last 12 months (about 45 cosmetics notices a year), skipping
  // the ones already stored, so a run that stops at its limit is picked up
  // by the next one.
  const from = new Date(Date.now() - 365 * DAY);

  const links: { link: string; title: string; public_timestamp: string }[] = [];
  for (let start = 0; start < 1000; start += 100) {
    const url =
      `${GOVUK}/api/search.json?filter_format=product_safety_alert_report_recall&filter_product_category=cosmetics` +
      `&filter_public_timestamp=from:${isoDate(from)}&fields=title,link,public_timestamp&order=-public_timestamp&count=100&start=${start}`;
    const page = await getJson(url);
    links.push(...page.results);
    if (page.results.length < 100) break;
  }

  const { data: known } = await db.from("lead_notices").select("notice_url").in(
    "notice_url",
    links.map((l) => `${GOVUK}${l.link}`),
  );
  const seen = new Set((known ?? []).map((k) => k.notice_url));
  const fresh = links.filter((l) => !seen.has(`${GOVUK}${l.link}`));

  let added = 0;
  let flagged = 0;
  for (const item of fresh.slice(0, limit)) {
    const content = await getJson(`${GOVUK}/api/content${item.link}`);
    const md = content.details?.metadata ?? {};
    const n = parseNotice(item.title, content.details?.body ?? "");
    const flag = flagGap(n.hazardText);
    const measures: string[] = Array.isArray(md.product_measure_type) ? md.product_measure_type : [];
    const uk = guessUkBased(n.countryOfOrigin, measures, n.companyNames);
    const review_status = !flag ? "no_flag" : uk.ukBased === "No" ? "not_a_fit" : "pending";
    const { error } = await db.from("lead_notices").insert({
      notice_url: `${GOVUK}${item.link}`,
      ref: n.ref,
      title: item.title,
      published_at: item.public_timestamp,
      alert_date: md.product_recall_alert_date ?? null,
      alert_type: md.product_alert_type ?? null,
      risk_level: md.product_risk_level ?? null,
      measure_types: measures,
      product_type: n.productType,
      brand: n.brand,
      product_name: n.productName,
      sold_via: n.soldVia,
      country_of_origin: n.countryOfOrigin,
      company_names: n.companyNames,
      hazard_text: n.hazardText.slice(0, 8000),
      gap_type: flag?.gapType ?? null,
      matched_phrases: flag?.matchedPhrases ?? [],
      confidence: flag?.confidence ?? null,
      flag_note: flag?.note ?? null,
      uk_based: uk.ukBased,
      uk_reason: uk.reason,
      review_status,
    });
    if (error && error.code !== "23505") throw error;
    if (!error) {
      added++;
      if (review_status === "pending") flagged++;
    }
  }
  return { found: links.length, added, flagged, remaining: Math.max(0, fresh.length - limit) };
}

// ---------------------------------------------------------------------------
// 3: Companies House matching
// ---------------------------------------------------------------------------

const chKey = () => Deno.env.get("COMPANIES_HOUSE_API_KEY")?.trim() || null;
const NO_KEY = {
  skipped: true,
  reason: "Companies House key not set yet: add COMPANIES_HOUSE_API_KEY as an Edge Function secret in Supabase.",
};

const chGet = (path: string, key: string) =>
  getJson(`${CH}${path}`, { headers: { Authorization: `Basic ${btoa(`${key}:`)}` } });

// Companies House advanced search answers 404 when nothing matches.
const chSearch = async (path: string, key: string) => {
  try {
    return await chGet(path, key);
  } catch (e) {
    if (e instanceof Error && / answered 404$/.test(e.message)) return { items: [] };
    throw e;
  }
};

interface ChProfile {
  company_number: string;
  company_name: string;
  company_status?: string;
  type?: string;
  sic_codes?: string[];
  date_of_creation?: string;
  registered_office_address?: Record<string, string>;
}

const officeText = (a?: Record<string, string>) =>
  a
    ? [a.address_line_1, a.address_line_2, a.locality, a.region, a.postal_code, a.country].filter(Boolean).join(", ")
    : null;

type CompanyMatch = { item: ChSearchItem; profile: ChProfile; via: "named" | "brand" };

/**
 * Looks up company names named in a notice first, then brand names. A brand
 * match only counts when the company is in beauty (see trustCompanyMatch);
 * the rejected ones come back in `rejected` for the note.
 */
async function findCompany(
  named: string[],
  brands: string[],
  key: string,
): Promise<{ match: CompanyMatch | null; rejected: string[] }> {
  const rejected: string[] = [];
  const tries: [string, "named" | "brand"][] = [
    ...named.filter(Boolean).map((n): [string, "named"] => [n, "named"]),
    ...brands.filter(Boolean).map((n): [string, "brand"] => [n, "brand"]),
  ];
  for (const [name, via] of tries) {
    const res = await chGet(`/search/companies?q=${encodeURIComponent(name)}&items_per_page=20`, key);
    const item = bestCompanyMatch(name, res.items ?? []);
    if (!item) continue;
    const profile: ChProfile = await chGet(`/company/${item.company_number}`, key);
    if (trustCompanyMatch(via, profile.sic_codes)) return { match: { item, profile, via }, rejected };
    rejected.push(`${profile.company_name} (business codes ${(profile.sic_codes ?? []).join(", ") || "none"})`);
  }
  return { match: null, rejected };
}

async function matchCompanies(db: Db, limit: number) {
  const key = chKey();
  if (!key) return NO_KEY;

  const { data: notices } = await db
    .from("lead_notices")
    .select("id, brand, product_name, company_names, country_of_origin")
    .in("review_status", ["pending", "confirmed"])
    .is("ch_checked_at", null)
    .order("published_at", { ascending: false })
    .limit(limit);

  let matched = 0;
  let overseas = 0;
  for (const n of notices ?? []) {
    const { match: found, rejected } = await findCompany(n.company_names ?? [], [n.brand ?? ""], key);
    const unrelated = rejected.length ? ` Same-name companies not in beauty, so left out: ${rejected.join("; ")}.` : "";
    if (found) {
      matched++;
      const p = found.profile;
      await db.from("lead_notices").update({
        company_number: p.company_number,
        company_name: p.company_name,
        company_status: p.company_status ?? null,
        company_type: p.type ?? null,
        legal_form: legalFormOf(p.type),
        sic_codes: p.sic_codes ?? null,
        company_in_beauty: (p.sic_codes ?? []).some((c) => BEAUTY_SIC_CODES.includes(c)),
        registered_office: officeText(p.registered_office_address),
        uk_based: p.company_status === "active" ? "Yes" : "To check",
        ch_note: `Matched "${found.item.title}" (${p.company_status ?? "status unknown"}), ${
          found.via === "named" ? "named in the notice" : `in beauty (${(p.sic_codes ?? []).join(", ")})`
        }.${
          found.via === "named" && !(p.sic_codes ?? []).some((c) => BEAUTY_SIC_CODES.includes(c))
            ? ` Not a beauty company (business codes ${(p.sic_codes ?? []).join(", ") || "none"}): an importer, so a weak lead.`
            : ""
        }`,
        ch_checked_at: new Date().toISOString(),
      }).eq("id", n.id);
    } else {
      // No company or LLP: an overseas seller, or a UK sole trader. Only
      // goods made abroad are marked Not a fit; the rest stay for a person.
      const abroad = madeAbroad(n.country_of_origin) && (n.company_names ?? []).length === 0;
      if (abroad) overseas++;
      await db.from("lead_notices").update({
        ch_checked_at: new Date().toISOString(),
        ch_note: (abroad
          ? `No UK company found; made in ${n.country_of_origin}.`
          : "No UK company or LLP found: may be a sole trader (consent needed before email).") + unrelated,
        ...(abroad ? { uk_based: "No", review_status: "not_a_fit" } : {}),
      }).eq("id", n.id).eq("review_status", "pending");
    }
  }

  // Leads without a company number yet (early stages only).
  const { data: leads } = await db
    .from("pipeline_leads")
    .select("id, brand, company_name")
    .is("ch_checked_at", null)
    .in("stage", ["1 Identified", "2 Qualified", "3 Contact found"])
    .limit(limit);
  let leadsMatched = 0;
  for (const l of leads ?? []) {
    const plain = l.brand.replace(/\s*\(.*\)\s*$/, "");
    // A lead's names are brand names: only a beauty company counts.
    const { match: found } = await findCompany([], [l.company_name ?? "", plain], key);
    const update: Record<string, unknown> = { ch_checked_at: new Date().toISOString() };
    if (found) {
      leadsMatched++;
      const form = legalFormOf(found.profile.type);
      Object.assign(update, {
        company_number: found.profile.company_number,
        company_name: found.profile.company_name,
        legal_form: form,
        sic_codes: found.profile.sic_codes ?? null,
        consent_basis: consentBasisFor(form),
        uk_based: found.profile.company_status === "active" ? "Yes" : "To check",
      });
    }
    await db.from("pipeline_leads").update(update).eq("id", l.id);
  }

  return { noticesChecked: notices?.length ?? 0, matched, markedOverseas: overseas, leadsChecked: leads?.length ?? 0, leadsMatched };
}

// ---------------------------------------------------------------------------
// 4: New incorporations
// ---------------------------------------------------------------------------

async function existingKeys(db: Db) {
  const [{ data: leads }, { data: supp }] = await Promise.all([
    db.from("pipeline_leads").select("brand, company_number"),
    db.from("lead_suppression").select("brand, company_number"),
  ]);
  const rows = [...(leads ?? []), ...(supp ?? [])];
  return {
    numbers: new Set(rows.map((r) => r.company_number).filter(Boolean) as string[]),
    names: new Set(rows.map((r) => normaliseName(r.brand ?? "")).filter(Boolean)),
  };
}

async function watchIncorporations(db: Db, days: number) {
  const key = chKey();
  if (!key) return NO_KEY;

  const from = isoDate(new Date(Date.now() - days * DAY));
  const to = isoDate(new Date());
  const found = new Map<string, { item: any; matchedOn: string }>();
  const base = `/advanced-search/companies?incorporated_from=${from}&incorporated_to=${to}&company_status=active&size=500`;

  const bySic = await chSearch(`${base}&sic_codes=${COSMETICS_SIC_CODES.join(",")}`, key);
  for (const item of bySic.items ?? []) found.set(item.company_number, { item, matchedOn: `SIC ${(item.sic_codes ?? []).join(", ")}` });
  for (const word of COSMETICS_NAME_WORDS) {
    const byName = await chSearch(`${base}&company_name_includes=${encodeURIComponent(word)}`, key);
    for (const item of byName.items ?? []) {
      if (!found.has(item.company_number)) found.set(item.company_number, { item, matchedOn: `name has "${word}"` });
    }
  }

  const known = await existingKeys(db);
  let added = 0;
  let duplicates = 0;
  let services = 0;
  for (const [number, { item, matchedOn }] of found) {
    const form = legalFormOf(item.company_type);
    const office = officeText(item.registered_office_address);
    const service = isServiceBusiness(item.company_name, item.sic_codes);
    await db.from("lead_companies").upsert({
      company_number: number,
      company_name: item.company_name,
      incorporated_on: item.date_of_creation ?? null,
      company_type: item.company_type ?? null,
      legal_form: form,
      company_status: item.company_status ?? null,
      sic_codes: item.sic_codes ?? null,
      registered_office: office,
      matched_on: matchedOn,
      excluded_reason: service ? "Salon, clinic or other service business" : null,
    }, { onConflict: "company_number", ignoreDuplicates: true });

    if (service) {
      services++;
      continue;
    }
    if (known.numbers.has(number) || known.names.has(normaliseName(item.company_name))) {
      duplicates++;
      continue;
    }
    const { data: lead, error } = await db.from("pipeline_leads").insert({
      brand: item.company_name,
      stage: "1 Identified",
      channel: "Email",
      next_action: "Find the website and a business contact; check what they sell",
      next_action_date: nextWeekday(7),
      priority: "B",
      gap_type: "Not from notice (channel)",
      source_ref: number,
      source_url: `https://find-and-update.company-information.service.gov.uk/company/${number}`,
      uk_based: "Yes",
      business_type: "UK brand",
      consent_basis: consentBasisFor(form),
      notes: `Incorporated ${item.date_of_creation ?? "recently"} (${matchedOn}). Registered office: ${office ?? "not given"}.`,
      source: "Companies House",
      company_number: number,
      company_name: item.company_name,
      legal_form: form,
      sic_codes: item.sic_codes ?? null,
      ch_checked_at: new Date().toISOString(),
    }).select("id").single();
    if (error) throw error;
    await db.from("lead_companies").update({ lead_id: lead.id }).eq("company_number", number);
    known.numbers.add(number);
    added++;
  }
  return { from, found: found.size, added, duplicates, salonsAndClinicsLeftOut: services };
}

// ---------------------------------------------------------------------------
// 5: Business contacts from company websites
// ---------------------------------------------------------------------------

const CONTACT_PATHS = ["", "/contact", "/contact-us", "/pages/contact", "/pages/contact-us"];

function siteUrl(website: string): URL | null {
  try {
    const u = new URL(website.startsWith("http") ? website : `https://${website}`);
    const host = u.hostname;
    // Public websites only.
    if (!/^https?:$/.test(u.protocol) || !host.includes(".") || /^(localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/i.test(host)) return null;
    return new URL(u.origin);
  } catch {
    return null;
  }
}

const serperKey = () => Deno.env.get("SERPER_API_KEY")?.trim() || null;
const tavilyKey = () => Deno.env.get("TAVILY_API_KEY")?.trim() || null;
const braveKey = () => Deno.env.get("BRAVE_SEARCH_API_KEY")?.trim() || null;
const searchConfigured = () => !!(serperKey() || tavilyKey() || braveKey());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Sites that are never a company's own website, left out of Tavily results.
const SKIP_DOMAINS = [
  "find-and-update.company-information.service.gov.uk", "gov.uk", "opencorporates.com", "endole.co.uk",
  "companycheck.co.uk", "bizdb.co.uk", "companiesintheuk.co.uk", "yell.com", "linkedin.com", "facebook.com",
  "instagram.com", "tiktok.com", "amazon.co.uk", "ebay.co.uk", "etsy.com", "trustpilot.com",
];

/**
 * Web search for a company's website: Serper (Google results) when
 * SERPER_API_KEY is set, otherwise Tavily, otherwise Brave Search. Returns
 * the result URLs and titles.
 */
async function webSearch(query: string): Promise<{ results: SearchResult[]; engine: string }> {
  const serper = serperKey();
  if (serper) {
    const res = await getJson("https://google.serper.dev/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-KEY": serper },
      body: JSON.stringify({ q: query, gl: "uk", hl: "en", num: 10 }),
    });
    return { results: (res.organic ?? []).map((r: any) => ({ url: r.link, title: r.title })), engine: "Serper (Google)" };
  }
  const tavily = tavilyKey();
  if (tavily) {
    const res = await getJson("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tavily}` },
      body: JSON.stringify({
        query,
        search_depth: "basic",
        max_results: 10,
        country: "united kingdom",
        exclude_domains: SKIP_DOMAINS,
      }),
    });
    return { results: (res.results ?? []).map((r: any) => ({ url: r.url, title: r.title })), engine: "Tavily" };
  }
  const res = await getJson(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&country=gb&count=10`,
    { headers: { Accept: "application/json", "X-Subscription-Token": braveKey()! } },
  );
  return { results: (res.web?.results ?? []).map((r: any) => ({ url: r.url, title: r.title })), engine: "Brave Search" };
}

/**
 * Finds each lead's own website: a web search for "<company name>" in the
 * UK, keeping a result whose domain spells the company name. Directories and
 * social sites are ignored. About one search a second.
 */
async function findWebsites(db: Db, limit: number) {
  if (!searchConfigured()) {
    return { skipped: true, reason: "Search key not set yet: add SERPER_API_KEY as an Edge Function secret in Supabase." };
  }
  const { data: leads } = await db
    .from("pipeline_leads")
    .select("id, brand, company_name, company_number")
    .is("website", null)
    .is("website_checked_at", null)
    .in("stage", ["1 Identified", "2 Qualified"])
    .order("created_at", { ascending: false })
    .limit(limit);

  let found = 0;
  for (const [i, l] of (leads ?? []).entries()) {
    if (i > 0) await sleep(1100);
    const name = l.company_name || l.brand.replace(/\s*\(.*\)\s*$/, "");
    const query = `"${name.replace(/\s+(limited|ltd\.?|llp|plc)\s*$/i, "")}" UK`;
    const { results, engine } = await webSearch(query);
    // The home page has to name the company and look UK; first that does wins.
    let website: string | null = null;
    for (const candidate of candidateWebsites(name, results).slice(0, 3)) {
      try {
        const res = await fetch(candidate, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(8000) });
        if (res.ok && looksLikeCompanySite(await res.text(), name, l.company_number, res.url || candidate)) {
          website = candidate;
          break;
        }
      } catch {
        // Unreachable: try the next candidate.
      }
    }
    if (website) found++;
    await db.from("pipeline_leads").update({
      website_checked_at: new Date().toISOString(),
      ...(website ? { website, website_source: `${engine} for ${query}` } : {}),
    }).eq("id", l.id);
  }
  return { checked: leads?.length ?? 0, found };
}

/**
 * Business emails from each lead's own website, with the page they came
 * from. Companies and LLPs only: sole traders and unknowns need consent
 * first (PECR), so they are skipped.
 */
async function findContacts(db: Db, limit: number) {
  const { data: leads } = await db
    .from("pipeline_leads")
    .select("id, website, legal_form, stage, notes")
    .not("website", "is", null)
    .is("email", null)
    .is("contacts_checked_at", null)
    .in("stage", ["1 Identified", "2 Qualified"])
    .in("legal_form", ["Ltd", "LLP", "PLC"])
    .limit(limit);

  let found = 0;
  for (const l of leads ?? []) {
    const origin = siteUrl(l.website);
    let email: string | null = null;
    let source: string | null = null;
    if (origin) {
      for (const path of CONTACT_PATHS) {
        const pageUrl = new URL(path || "/", origin).toString();
        try {
          const res = await fetch(pageUrl, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(8000) });
          if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) continue;
          const emails = businessEmails(await res.text(), res.url || pageUrl);
          if (emails.length) {
            email = emails[0];
            source = res.url || pageUrl;
            break;
          }
        } catch {
          // Unreachable page: try the next one.
        }
      }
    }
    const update: Record<string, unknown> = { contacts_checked_at: new Date().toISOString() };
    if (email) {
      found++;
      Object.assign(update, {
        email,
        contact_source_url: source,
        consent_basis: consentBasisFor((l.legal_form as never) ?? null),
        stage: "3 Contact found",
      });
    }
    await db.from("pipeline_leads").update(update).eq("id", l.id);
  }
  return { checked: leads?.length ?? 0, found };
}

// ---------------------------------------------------------------------------
// Review, export, report
// ---------------------------------------------------------------------------

async function review(db: Db, body: any, reviewer: string) {
  const decision = body.decision as "confirmed" | "rejected" | "not_a_fit";
  if (!["confirmed", "rejected", "not_a_fit"].includes(decision) || typeof body.noticeId !== "string") {
    throw new Error("Send noticeId and a decision: confirmed, rejected or not_a_fit.");
  }
  const { data: n, error } = await db.from("lead_notices").select("*").eq("id", body.noticeId).single();
  if (error) throw error;

  let leadId: string | null = n.lead_id;
  if (decision === "confirmed" && !leadId) {
    const name = n.brand || n.product_name || n.title;
    const { data: supp } = await db.from("lead_suppression").select("email, domain, company_number, brand");
    if (isSuppressed({ brand: name, email: null, website: null, company_number: n.company_number, stage: "1 Identified" }, (supp ?? []) as SuppressionEntry[])) {
      throw new Error(`${name} is on the suppression list, so it can't become a lead.`);
    }
    const known = await existingKeys(db);
    if ((n.company_number && known.numbers.has(n.company_number)) || known.names.has(normaliseName(name))) {
      const { data: existing } = await db.from("pipeline_leads").select("id, brand, company_number");
      leadId = (existing ?? []).find(
        (l) => (n.company_number && l.company_number === n.company_number) || nameSimilarity(l.brand, name) >= 0.8,
      )?.id ?? null;
    }
    if (!leadId) {
      const { data: lead, error: insertError } = await db.from("pipeline_leads").insert({
        brand: name,
        stage: n.uk_based === "Yes" ? "2 Qualified" : "1 Identified",
        channel: "Email",
        next_action: n.uk_based === "Yes" ? "Find a business contact" : "Confirm the UK company on Companies House",
        next_action_date: nextWeekday(3),
        priority: n.company_number && n.company_in_beauty === false ? "C" : n.confidence === "high" ? "A" : "B",
        gap_type: n.gap_type,
        source_ref: n.ref,
        source_url: n.notice_url,
        notice_date: n.alert_date ?? (n.published_at ? n.published_at.slice(0, 10) : null),
        uk_based: n.uk_based,
        business_type: n.company_number ? (n.company_in_beauty === false ? "Importer" : "UK brand") : null,
        consent_basis: consentBasisFor(n.legal_form ?? null),
        notes: [n.flag_note, n.ch_note, n.sold_via ? `Sold via ${n.sold_via}.` : null].filter(Boolean).join(" "),
        source: "OPSS notice",
        company_number: n.company_number,
        company_name: n.company_name,
        legal_form: n.legal_form,
        sic_codes: n.sic_codes,
        ch_checked_at: n.ch_checked_at,
      }).select("id").single();
      if (insertError) throw insertError;
      leadId = lead.id;
    }
  }
  const { error: updateError } = await db.from("lead_notices").update({
    review_status: decision,
    reviewed_by: reviewer,
    reviewed_at: new Date().toISOString(),
    lead_id: leadId,
  }).eq("id", n.id);
  if (updateError) throw updateError;
  return { decision, leadId };
}

// ---------------------------------------------------------------------------
// Today's list: the best leads with a draft email, for Approve / Skip
// ---------------------------------------------------------------------------

const TODAY_SIZE = 15;

async function buildToday(db: Db) {
  const { count: pending } = await db
    .from("pipeline_leads")
    .select("id", { count: "exact", head: true })
    .eq("outreach_status", "proposed");
  const room = Math.max(0, TODAY_SIZE - (pending ?? 0));
  if (room === 0) return { proposed: 0, waiting: pending };

  const [{ data: leads, error }, { data: supp }] = await Promise.all([
    db
      .from("pipeline_leads")
      .select("id, brand, stage, email, website, company_number, consent_basis, contact_name, source, priority, gap_type, sic_codes, business_type, created_at")
      .is("outreach_status", null)
      .eq("stage", "3 Contact found")
      .not("email", "is", null)
      .limit(1000),
    db.from("lead_suppression").select("email, domain, company_number, brand"),
  ]);
  if (error) throw error;
  const candidates = (leads ?? [])
    .filter((l) => isEmailable(l.consent_basis) && !isSuppressed(l, (supp ?? []) as SuppressionEntry[]))
    .map((l) => ({ l, ...scoreLead(l) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, room);

  for (const { l, score, reasons } of candidates) {
    const draft = firstEmailDraft(l.brand, l.contact_name);
    await db.from("pipeline_leads").update({
      outreach_status: "proposed",
      outreach_picked_on: isoDate(new Date()),
      outreach_score: score,
      outreach_reasons: reasons,
      draft_subject: draft.subject,
      draft_body: draft.body,
    }).eq("id", l.id);
  }
  return { proposed: candidates.length, waiting: (pending ?? 0) + candidates.length, eligible: (leads ?? []).length };
}

/** Approve (queues Email one, sent now if sending is on) or skip. */
async function decide(db: Db, body: any, reviewer: string) {
  const decision = body.decision as "approved" | "skipped";
  if (!["approved", "skipped"].includes(decision) || typeof body.leadId !== "string") {
    throw new Error("Send leadId and a decision: approved or skipped.");
  }
  const update: Record<string, unknown> = {
    outreach_status: decision,
    outreach_decided_by: reviewer,
    outreach_decided_at: new Date().toISOString(),
  };
  if (decision === "approved") {
    if (typeof body.subject === "string" && body.subject.trim()) update.draft_subject = body.subject.trim().slice(0, 200);
    if (typeof body.body === "string" && body.body.trim()) update.draft_body = body.body.trim().slice(0, 5000);
  }
  const { data: changed, error } = await db
    .from("pipeline_leads")
    .update(update)
    .eq("id", body.leadId)
    .eq("outreach_status", "proposed")
    .select("id");
  if (error) throw error;
  if (decision !== "approved" || !changed?.length) return { decision };
  await queueFirstEmail(db, body.leadId, reviewer);
  // Send Email one straight away when sending is on (follow-ups wait for the
  // scheduled run, which reads replies first).
  const sending = mailboxConfigured() ? await sendDue(db, { checkReplies: false }) : null;
  return { decision, queued: true, sending };
}

// ---------------------------------------------------------------------------
// Odoo: push qualified leads, pull opt-outs
// ---------------------------------------------------------------------------

const ODOO_STAGES = ["2 Qualified", "3 Contact found", "4 Contacted", "5 Replied", "6 Call booked", "7 Pilot", "8 Customer"];
const NO_ODOO = { skipped: true, reason: "Odoo isn't set up for this function: the ODOO_* Edge Function secrets are missing." };

async function odooPush(db: Db, limit: number) {
  if (!odooConfigured()) return NO_ODOO;
  const [{ data: leads, error }, { data: supp }] = await Promise.all([
    db.from("pipeline_leads").select("*").in("stage", ODOO_STAGES).order("updated_at", { ascending: false }).limit(500),
    db.from("lead_suppression").select("email, domain, company_number, brand"),
  ]);
  if (error) throw error;
  // New, or changed since the last push (a few seconds' slack for the push itself).
  const due = (leads ?? [])
    .filter((l) => !l.odoo_lead_id || new Date(l.updated_at).getTime() - new Date(l.odoo_synced_at ?? 0).getTime() > 5000)
    .filter((l) => !isSuppressed(l, (supp ?? []) as SuppressionEntry[]))
    .slice(0, limit);
  if (!due.length) return { pushed: 0, created: 0, updated: 0 };

  const c = await odooConnect();
  const tag = await tagId(c, "Lead mining");
  let created = 0;
  let updated = 0;
  for (const l of due) {
    const description = [
      `Source: Lead mining (${l.source})`,
      l.gap_type ? `Gap type: ${l.gap_type}` : null,
      `Consent basis: ${l.consent_basis}`,
      l.contact_source_url ? `Contact source: ${l.contact_source_url}` : null,
      l.company_number ? `Company number: ${l.company_number}` : null,
      l.source_url ? `Source link: ${l.source_url}` : null,
      `Stage in Labelring: ${l.stage}`,
      l.notes ? `Notes: ${l.notes}` : null,
    ].filter(Boolean).join("\n");
    const values: Record<string, unknown> = {
      name: `Lead mining: ${l.brand}`,
      partner_name: l.company_name || l.brand,
      contact_name: l.contact_name || false,
      email_from: l.email || false,
      website: l.website || false,
      description,
      type: "lead",
      tag_ids: [[4, tag]],
    };

    let id: number | null = l.odoo_lead_id;
    if (!id) {
      // Already in Odoo? Match on email, then on company number.
      const domains: unknown[][] = [];
      if (l.email) domains.push([["email_from", "=ilike", l.email]]);
      if (l.company_number) domains.push([["description", "ilike", `Company number: ${l.company_number}`]]);
      for (const d of domains) {
        const ids: number[] = await odooCall(c, "crm.lead", "search", [d], { limit: 1, context: { active_test: false } });
        if (ids.length) {
          id = ids[0];
          break;
        }
      }
    }
    if (id) {
      await odooCall(c, "crm.lead", "write", [[id], values]);
      updated++;
    } else {
      id = await odooCall(c, "crm.lead", "create", [values]);
      created++;
    }
    await db.from("pipeline_leads").update({ odoo_lead_id: id, odoo_synced_at: new Date().toISOString() }).eq("id", l.id);
  }
  return { pushed: due.length, created, updated };
}

/**
 * Opt-outs from Odoo: leads tagged "Do not contact" move to that stage here
 * (which adds them to the suppression list), and blacklisted emails are
 * added to the suppression list.
 */
async function odooPull(db: Db) {
  if (!odooConfigured()) return NO_ODOO;
  const c = await odooConnect();
  const { data: linked } = await db
    .from("pipeline_leads")
    .select("id, odoo_lead_id, stage")
    .not("odoo_lead_id", "is", null)
    .neq("stage", "Do not contact");
  let optedOut = 0;
  const ids = (linked ?? []).map((l) => l.odoo_lead_id as number);
  if (ids.length) {
    const tagged: number[] = await odooCall(
      c,
      "crm.lead",
      "search",
      [[["id", "in", ids], ["tag_ids.name", "=ilike", "do not contact"]]],
      { context: { active_test: false } },
    );
    for (const l of (linked ?? []).filter((x) => tagged.includes(x.odoo_lead_id as number))) {
      await db.from("pipeline_leads").update({ stage: "Do not contact", outreach_status: null }).eq("id", l.id);
      optedOut++;
    }
  }

  let blacklisted = 0;
  try {
    const rows: { email: string }[] = await odooCall(c, "mail.blacklist", "search_read", [[["active", "=", true]]], { fields: ["email"] });
    const { data: existing } = await db.from("lead_suppression").select("email").not("email", "is", null);
    const have = new Set((existing ?? []).map((e) => (e.email as string).toLowerCase()));
    const fresh = rows.map((r) => r.email?.toLowerCase().trim()).filter((e): e is string => !!e && !have.has(e));
    if (fresh.length) {
      await db.from("lead_suppression").insert(
        fresh.map((email) => ({ email, reason: "opt_out", note: "Blacklisted in Odoo", added_by: "odoo" })),
      );
      blacklisted = fresh.length;
    }
  } catch (e) {
    console.error("Odoo blacklist not readable:", e instanceof Error ? e.message : e);
  }
  return { optedOut, blacklisted };
}

async function exportCsv(db: Db, onlyNew: boolean) {
  let q = db.from("pipeline_leads").select("*").order("created_at");
  if (onlyNew) q = q.is("exported_at", null);
  const [{ data: leads, error }, { data: supp, error: suppError }] = await Promise.all([
    q,
    db.from("lead_suppression").select("email, domain, company_number, brand"),
  ]);
  if (error) throw error;
  if (suppError) throw suppError;
  const { csv, included, skipped } = pipelineCsv((leads ?? []) as PipelineLead[], (supp ?? []) as SuppressionEntry[]);
  const ids = (included as (PipelineLead & { id: string })[]).map((l) => l.id);
  if (ids.length) await db.from("pipeline_leads").update({ exported_at: new Date().toISOString() }).in("id", ids);
  return { csv, rows: included.length, skipped };
}

async function buildReport(db: Db) {
  const { data: leads, error } = await db.from("pipeline_leads").select("source, stage, created_at");
  if (error) throw error;
  const weekAgo = Date.now() - 7 * DAY;
  const newThisWeek: Record<string, number> = {};
  for (const l of leads ?? []) {
    if (new Date(l.created_at).getTime() >= weekAgo) newThisWeek[l.source] = (newThisWeek[l.source] ?? 0) + 1;
  }
  const { count: flagsConfirmed } = await db.from("lead_notices").select("id", { count: "exact", head: true }).eq("review_status", "confirmed");
  const { count: flagsRejected } = await db.from("lead_notices").select("id", { count: "exact", head: true }).eq("review_status", "rejected");
  const report = {
    sources: sourceReport(leads ?? []),
    newThisWeek,
    totalLeads: leads?.length ?? 0,
    flagAgreement: { confirmed: flagsConfirmed ?? 0, rejected: flagsRejected ?? 0 },
  };
  const { data, error: insertError } = await db
    .from("lead_reports")
    .insert({ week_ending: isoDate(new Date()), report })
    .select("id, week_ending, report, created_at")
    .single();
  if (insertError) throw insertError;
  return data;
}

async function status(db: Db) {
  const count = async (table: string, col?: string, val?: string) => {
    let q = db.from(table).select("*", { count: "exact", head: true });
    if (col && val) q = q.eq(col, val);
    const { count: c } = await q;
    return c ?? 0;
  };
  const s = await settings(db);
  return {
    mailbox: mailboxConfigured(),
    mailboxAddress: mailboxConfigured() ? mailboxAddress() : null,
    sendingEnabled: !!s.sending_enabled,
    dailyLimit: s.daily_limit,
    queued: await count("lead_outreach_emails", "status", "queued"),
    companiesHouseKey: !!chKey(),
    searchKey: searchConfigured(),
    odoo: odooConfigured(),
    todayWaiting: await count("pipeline_leads", "outreach_status", "proposed"),
    notices: await count("lead_notices"),
    pendingReview: await count("lead_notices", "review_status", "pending"),
    leads: await count("pipeline_leads"),
    newCompanies: await count("lead_companies"),
    suppressed: await count("lead_suppression"),
  };
}

// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const db = serviceClient();

  // Who is calling: pg_cron with the vault secret, or a signed-in admin.
  let trigger = "admin";
  let reviewer = "cron";
  const cronSecret = req.headers.get("x-cron-secret");
  if (cronSecret) {
    const { data: ok } = await db.rpc("lead_mining_cron_ok", { p_secret: cronSecret });
    if (ok !== true) return json({ error: "Not allowed" }, 403);
    trigger = "cron";
  } else {
    const caller = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
      auth: { persistSession: false },
    });
    const { data: userData } = await caller.auth.getUser();
    const { data: isAdmin } = await caller.rpc("is_admin");
    if (!userData?.user || isAdmin !== true) return json({ error: "Admins only" }, 403);
    reviewer = userData.user.email ?? userData.user.id;
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    // No body: treated as status.
  }
  const action = String(body.action ?? "status");
  if (action === "status") return json(await status(db));
  if (trigger === "cron" && !["fetch", "match", "incorporations", "websites", "contacts", "odoo_pull", "odoo_push", "today", "report", "send"].includes(action)) {
    return json({ error: "Not allowed" }, 403);
  }

  const { data: run } = await db.from("lead_mining_runs").insert({ action, trigger }).select("id").single();
  const finish = (ok: boolean, summary: unknown, error?: string) =>
    run ? db.from("lead_mining_runs").update({ ok, summary, error: error ?? null, finished_at: new Date().toISOString() }).eq("id", run.id) : null;

  try {
    let result: unknown;
    switch (action) {
      case "fetch":
        result = await fetchNotices(db, Math.min(Number(body.limit) || 40, 60));
        break;
      case "match":
        result = await matchCompanies(db, Math.min(Number(body.limit) || 25, 50));
        break;
      case "incorporations":
        result = await watchIncorporations(db, Math.min(Number(body.days) || 7, 60));
        break;
      case "websites":
        result = await findWebsites(db, Math.min(Number(body.limit) || 25, 60));
        break;
      case "contacts":
        result = await findContacts(db, Math.min(Number(body.limit) || 25, 40));
        break;
      case "today":
        result = await buildToday(db);
        break;
      case "decide":
        result = await decide(db, body, reviewer);
        break;
      case "send":
        result = await sendDue(db, { checkReplies: true });
        break;
      case "replies":
        result = await checkReplies(db);
        break;
      case "test_mail":
        result = await testMailbox(db);
        break;
      case "odoo_push":
        result = await odooPush(db, Math.min(Number(body.limit) || 40, 100));
        break;
      case "odoo_pull":
        result = await odooPull(db);
        break;
      case "review":
        result = await review(db, body, reviewer);
        break;
      case "export": {
        const out = await exportCsv(db, body.onlyNew !== false);
        await finish(true, { rows: out.rows, skipped: out.skipped });
        return json(out);
      }
      case "report":
        result = await buildReport(db);
        break;
      default:
        await finish(false, null, "Unknown action");
        return json({ error: `Unknown action: ${action}` }, 400);
    }
    await finish(true, action === "report" ? { saved: true } : result);
    return json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`lead-mining ${action} failed:`, msg);
    await finish(false, null, msg);
    return json({ error: msg }, 500);
  }
});
