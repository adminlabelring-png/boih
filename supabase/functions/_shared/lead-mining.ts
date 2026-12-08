// Pure helpers for lead mining (see supabase/functions/lead-mining): reading
// OPSS product safety notices, flagging label failures, matching companies,
// finding business emails, suppression and the Pipeline export. No Deno or
// network APIs here, so vitest can test it.
//
// The phrases, gap types, stages and column order follow the Labelring
// Outreach Pipeline workbook (OPSS Search Kit, Playbook and Pipeline tabs).

export type GapType =
  | "Missing RP name or address"
  | "Missing ingredient list"
  | "Wrong ingredient names"
  | "Missing batch or traceability"
  | "Missing warnings"
  | "Restricted ingredient or allergen on label"
  | "Label does not match contents"
  | "Other"
  | "To verify"
  | "Not from notice (channel)";

export type Confidence = "high" | "medium" | "low";

export interface GapPhrase {
  phrase: string;
  gapType: GapType;
  confidence: Confidence;
}

// The OPSS Search Kit phrases plus the Playbook's search words. Confidence
// says how surely the phrase points at a labelling failure rather than,
// say, a banned substance; a person confirms every flag either way.
export const GAP_PHRASES: GapPhrase[] = [
  { phrase: "responsible person", gapType: "Missing RP name or address", confidence: "high" },
  { phrase: "not labelled with the required", gapType: "Other", confidence: "high" },
  { phrase: "inadequate labelling", gapType: "Other", confidence: "high" },
  { phrase: "article 19", gapType: "Other", confidence: "high" },
  { phrase: "ingredients list", gapType: "Missing ingredient list", confidence: "high" },
  { phrase: "list of ingredients", gapType: "Missing ingredient list", confidence: "high" },
  { phrase: "inci", gapType: "Wrong ingredient names", confidence: "high" },
  { phrase: "ingredient names", gapType: "Wrong ingredient names", confidence: "high" },
  { phrase: "traceability", gapType: "Missing batch or traceability", confidence: "high" },
  { phrase: "batch code", gapType: "Missing batch or traceability", confidence: "medium" },
  { phrase: "does not match", gapType: "Label does not match contents", confidence: "high" },
  { phrase: "incorrect labelling", gapType: "Label does not match contents", confidence: "high" },
  { phrase: "fragrance allergen", gapType: "Restricted ingredient or allergen on label", confidence: "high" },
  { phrase: "warnings", gapType: "Missing warnings", confidence: "medium" },
  { phrase: "precautions", gapType: "Missing warnings", confidence: "medium" },
  { phrase: "cautionary", gapType: "Missing warnings", confidence: "medium" },
  { phrase: "labelling", gapType: "Other", confidence: "medium" },
  { phrase: "annex", gapType: "Restricted ingredient or allergen on label", confidence: "low" },
  { phrase: "prohibited", gapType: "Restricted ingredient or allergen on label", confidence: "low" },
];

const CONFIDENCE_RANK: Record<Confidence, number> = { high: 3, medium: 2, low: 1 };

export interface GapFlag {
  gapType: GapType;
  confidence: Confidence;
  matchedPhrases: string[];
  note: string;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Flags a notice's hazard text. Only the summary and hazard text should be
 * passed in, not the product information table: that table always has a
 * "Batch number" row and would match every notice.
 */
export function flagGap(text: string): GapFlag | null {
  const lower = ` ${text.toLowerCase().replace(/\s+/g, " ")} `;
  const hits = GAP_PHRASES.filter((p) => new RegExp(`\\b${escapeRegExp(p.phrase)}\\b`).test(lower));
  if (hits.length === 0) return null;
  // Strongest phrase wins; among equals, the more specific gap type (not "Other").
  const best = [...hits].sort(
    (a, b) =>
      CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
      Number(a.gapType === "Other") - Number(b.gapType === "Other"),
  )[0];
  const others = [...new Set(hits.map((h) => h.gapType))].filter((g) => g !== best.gapType);
  const note =
    `Matched "${hits.map((h) => h.phrase).join('", "')}".` +
    (others.length ? ` Also points to: ${others.join(", ")}.` : "") +
    (best.confidence === "low" ? " Likely a banned or restricted substance rather than a label gap." : "");
  return { gapType: best.gapType, confidence: best.confidence, matchedPhrases: hits.map((h) => h.phrase), note };
}

// ---------------------------------------------------------------------------
// Reading a notice
// ---------------------------------------------------------------------------

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&nbsp;/g, " ");

export const htmlToText = (html: string) =>
  decodeEntities(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

export interface NoticeFields {
  ref: string | null;
  brand: string | null;
  /** The product named in the title, e.g. "Balmonds Gentle Face Wash". */
  productName: string | null;
  /** "Amazon, eBay" from "... sold via Amazon, eBay", or a named seller. */
  soldVia: string | null;
  productType: string | null;
  countryOfOrigin: string | null;
  companyNames: string[];
  /** Summary and hazard text, without the product information table. */
  hazardText: string;
  fullText: string;
}

/** "(2610-0144)" or "(2508-0034a)" at the end of a notice title. */
export const noticeRefFromTitle = (title: string): string | null =>
  title.match(/\((\d{4}-\d{4}[a-z]?)\)\s*$/i)?.[1] ?? null;

/** "Product Recall: Balmonds Gentle Face Wash (2502-0081)" -> the product and where it was sold. */
export function productFromTitle(title: string): { productName: string | null; soldVia: string | null } {
  const name = title.replace(/^[^:]*:\s*/, "").replace(/\s*\([^()]*\)\s*$/, "").trim();
  const m = name.match(/^(.*?)\s+sold (?:via|by|on)\s+(.+)$/i);
  return { productName: (m ? m[1] : name) || null, soldVia: m ? m[2] : null };
}

const tableValue = (html: string, label: string): string | null => {
  const re = new RegExp(
    `<t[dh][^>]*>\\s*${escapeRegExp(label)}\\s*</t[dh]>\\s*<t[dh][^>]*>([\\s\\S]*?)</t[dh]>`,
    "i",
  );
  const v = html.match(re)?.[1];
  const text = v ? htmlToText(v) : "";
  return text || null;
};

const COMPANY_RE = /\b((?:[A-Z0-9][\w&'.-]*\s+){0,5}?[A-Z0-9][\w&'.-]*)\s+(Limited|Ltd\.?|LLP|PLC)(?=[\s,.;:)"”’]|$)/g;
const COMPANY_STOP = /^(the|a|an|by|from|of|and|wholesaler|retailer|importer|distributor|manufacturer|seller)$/i;

/** Company names such as "AW Aromatics Limited" mentioned in the text. */
export function companyNamesIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(COMPANY_RE)) {
    const words = m[1].split(/\s+/);
    while (words.length && COMPANY_STOP.test(words[0])) words.shift();
    if (!words.length) continue;
    const suffix = /^ltd/i.test(m[2]) ? "Ltd" : m[2] === "PLC" ? "PLC" : m[2];
    out.add(`${words.join(" ")} ${suffix}`);
  }
  return [...out];
}

export function parseNotice(title: string, bodyHtml: string): NoticeFields {
  const withoutTables = bodyHtml.replace(/<table[\s\S]*?<\/table>/gi, " ");
  const hazardText = htmlToText(withoutTables);
  const fullText = htmlToText(bodyHtml);
  return {
    ref: noticeRefFromTitle(title),
    brand: tableValue(bodyHtml, "Brand"),
    ...productFromTitle(title),
    productType: (() => {
      const m = bodyHtml.match(/<th[^>]*>\s*Type\s*<\/th>\s*<th[^>]*>([\s\S]*?)<\/th>/i);
      return m ? htmlToText(m[1]) : tableValue(bodyHtml, "Type");
    })(),
    countryOfOrigin: tableValue(bodyHtml, "Country of Origin") ?? tableValue(bodyHtml, "Country of origin"),
    companyNames: companyNamesIn(fullText),
    hazardText,
    fullText,
  };
}

export type UkBased = "Yes" | "No" | "To check";

const UK_RE = /\b(united kingdom|uk|great britain|gb|england|scotland|wales|northern ireland)\b/i;

/**
 * A first guess at whether there is a UK business behind a notice, before
 * Companies House is checked. Border rejections of goods made abroad, with no
 * UK company named, are overseas sellers: the Playbook marks those Not a fit.
 */
/** The country of origin, or null when the notice says "Unknown" or gives none. */
export const knownCountry = (country: string | null | undefined): string | null =>
  country && !/^\s*(unknown|not known|n\/?a|-)\s*$/i.test(country) ? country.trim() : null;

/** Made abroad: a known country of origin that isn't the UK. */
export const madeAbroad = (country: string | null | undefined): boolean => {
  const c = knownCountry(country);
  return !!c && !UK_RE.test(c);
};

export function guessUkBased(
  rawCountry: string | null,
  measureTypes: string[],
  companyNames: string[],
): { ukBased: UkBased; reason: string } {
  const country = knownCountry(rawCountry);
  const borderOnly = measureTypes.length > 0 && measureTypes.every((m) => /border|import-rejected/.test(m));
  const ukCountry = country ? UK_RE.test(country) : false;
  if (!ukCountry && country && borderOnly && companyNames.length === 0) {
    return { ukBased: "No", reason: `Made in ${country} and stopped at the border; no UK company named.` };
  }
  if (ukCountry) return { ukBased: "To check", reason: "Made in the UK; confirm the company on Companies House." };
  if (companyNames.length) {
    return { ukBased: "To check", reason: `Names ${companyNames.join(", ")}; confirm on Companies House.` };
  }
  return { ukBased: "To check", reason: country ? `Made in ${country}; check for a UK importer.` : "Origin not given." };
}

// ---------------------------------------------------------------------------
// Companies House
// ---------------------------------------------------------------------------

export const COSMETICS_SIC_CODES = ["20420", "46450", "47750"];

/**
 * Business codes that show a company sells beauty products: the brief's
 * three, making cosmetics (20420), wholesaling them (46450) and beauty
 * retail (47750). Beauty treatments (96020) are a service, so not here.
 */
export const BEAUTY_SIC_CODES = COSMETICS_SIC_CODES;

/** Service businesses (salons, clinics, training): they sell treatments, not labelled products. */
export const SERVICE_SIC_CODES = ["96020", "96040", "96090", "86220", "86230", "86900", "85590", "93130"];
const SERVICE_NAME_RE =
  /\b(salon|salons|clinic|clinics|nails?|lash(es)?|brows?|aesthetics?|barbers?|hair|hairdress\w*|spa|academy|training|tanning|wax(ing)?|massage|therapy|therapies|studio)\b/i;

/**
 * A salon, clinic or similar: its name says so, or it is registered only
 * for services and not for making or selling cosmetics.
 */
export function isServiceBusiness(name: string, sicCodes: string[] | null | undefined): boolean {
  const codes = sicCodes ?? [];
  if (SERVICE_NAME_RE.test(name)) return true;
  const sellsProducts = codes.some((c) => COSMETICS_SIC_CODES.includes(c));
  return !sellsProducts && codes.some((c) => SERVICE_SIC_CODES.includes(c));
}

/**
 * Whether a Companies House match can be trusted. A company named in the
 * notice itself is trusted. A match on the brand name alone is not, unless
 * the company is in beauty: brand names such as "Simple" or "Bajaj" match
 * unrelated UK companies.
 */
export const trustCompanyMatch = (via: "named" | "brand", sicCodes: string[] | null | undefined): boolean =>
  via === "named" || (sicCodes ?? []).some((c) => BEAUTY_SIC_CODES.includes(c));
export const COSMETICS_NAME_WORDS = ["beauty", "skincare", "skin care", "cosmetics", "cosmetic"];

const NAME_NOISE = /\b(limited|ltd|llp|plc|the|and|&|co|company|uk|group|holdings)\b/g;

export const normaliseName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[“”"'’.,()]/g, " ")
    .replace(NAME_NOISE, " ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Share of words in common (0 to 1), on normalised names. */
export function nameSimilarity(a: string, b: string): number {
  const wa = new Set(normaliseName(a).split(" ").filter(Boolean));
  const wb = new Set(normaliseName(b).split(" ").filter(Boolean));
  if (!wa.size || !wb.size) return 0;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.max(wa.size, wb.size);
}

export interface ChSearchItem {
  title: string;
  company_number: string;
  company_status?: string;
  company_type?: string;
  date_of_creation?: string;
  address_snippet?: string;
}

/** Best Companies House search result for a name, if it is close enough. */
export function bestCompanyMatch(name: string, items: ChSearchItem[], threshold = 0.6): ChSearchItem | null {
  let best: ChSearchItem | null = null;
  let bestScore = 0;
  for (const item of items) {
    const score = nameSimilarity(name, item.title) + (item.company_status === "active" ? 0.01 : 0);
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return bestScore >= threshold ? best : null;
}

export type LegalForm = "Ltd" | "LLP" | "PLC" | "Other";

export const legalFormOf = (companyType: string | undefined): LegalForm => {
  if (!companyType) return "Other";
  if (companyType === "llp") return "LLP";
  if (companyType === "plc") return "PLC";
  if (/^ltd$|private-limited|private-unlimited/.test(companyType)) return "Ltd";
  return "Other";
};

export type ConsentBasis =
  | "Ltd or LLP: B2B email with opt-out"
  | "Sole trader or partnership: consent only"
  | "Consent given"
  | "Unknown";

/**
 * PECR basis from the legal form. Only companies and LLPs are on Companies
 * House, so no match leaves it Unknown: it may be a sole trader, who needs
 * consent before any marketing email.
 */
export const consentBasisFor = (legalForm: LegalForm | null): ConsentBasis =>
  legalForm === "Ltd" || legalForm === "LLP" || legalForm === "PLC" ? "Ltd or LLP: B2B email with opt-out" : "Unknown";

// ---------------------------------------------------------------------------
// Business contacts from a company website
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_JUNK = /\.(png|jpe?g|gif|svg|webp)$|@(example|sentry|wixpress|domain|email)\.|^(noreply|no-reply|donotreply)@/i;
const GENERIC_INBOX = /^(hello|info|contact|enquiries|enquiry|sales|wholesale|trade|team|office|admin|support|hi)@/i;

export const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Business emails on a page, on the site's own domain, generic inboxes
 * (hello@, info@, sales@) first. Personal addresses on other domains (Gmail
 * and the like) are left out.
 */
export function businessEmails(html: string, pageUrl: string): string[] {
  const host = hostOf(pageUrl);
  const found = new Set<string>();
  for (const m of decodeEntities(html).matchAll(EMAIL_RE)) {
    const email = m[0].toLowerCase().replace(/\.$/, "");
    if (EMAIL_JUNK.test(email)) continue;
    const domain = email.split("@")[1];
    if (host && !(domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`))) continue;
    found.add(email);
  }
  return [...found].sort((a, b) => Number(GENERIC_INBOX.test(b)) - Number(GENERIC_INBOX.test(a)));
}

// ---------------------------------------------------------------------------
// Suppression, export and report
// ---------------------------------------------------------------------------

export interface SuppressionEntry {
  email?: string | null;
  domain?: string | null;
  company_number?: string | null;
  brand?: string | null;
}

export interface PipelineLead {
  brand: string;
  stage: string;
  channel: string | null;
  next_action: string | null;
  next_action_date: string | null;
  priority: string | null;
  gap_type: string | null;
  source_ref: string | null;
  source_url: string | null;
  notice_date: string | null;
  uk_based: string | null;
  business_type: string | null;
  contact_name: string | null;
  contact_role: string | null;
  email: string | null;
  linkedin_url: string | null;
  consent_basis: string | null;
  last_touch: string | null;
  notes: string | null;
  source: string | null;
  website?: string | null;
  company_number?: string | null;
}

export function isSuppressed(lead: Pick<PipelineLead, "brand" | "email" | "website" | "company_number" | "stage">, list: SuppressionEntry[]): boolean {
  if (lead.stage === "Do not contact") return true;
  const email = lead.email?.toLowerCase().trim() || null;
  const emailDomain = email?.split("@")[1] ?? null;
  const siteDomain = lead.website ? hostOf(lead.website.startsWith("http") ? lead.website : `https://${lead.website}`) : null;
  const brand = normaliseName(lead.brand);
  return list.some(
    (s) =>
      (s.email && email && s.email.toLowerCase().trim() === email) ||
      (s.domain && [emailDomain, siteDomain].includes(s.domain.toLowerCase().replace(/^www\./, ""))) ||
      (s.company_number && lead.company_number && s.company_number === lead.company_number) ||
      (s.brand && brand && normaliseName(s.brand) === brand),
  );
}

/** The Pipeline tab's columns, in order. */
export const PIPELINE_COLUMNS: [keyof PipelineLead, string][] = [
  ["brand", "Brand / company"],
  ["stage", "Stage"],
  ["channel", "Channel"],
  ["next_action", "Next action"],
  ["next_action_date", "Next action date"],
  ["priority", "Priority"],
  ["gap_type", "Gap type (from notice)"],
  ["source_ref", "OPSS / source ref"],
  ["source_url", "Source URL"],
  ["notice_date", "Notice date"],
  ["uk_based", "UK based?"],
  ["business_type", "Business type"],
  ["contact_name", "Contact name"],
  ["contact_role", "Contact role"],
  ["email", "Email"],
  ["linkedin_url", "LinkedIn URL"],
  ["consent_basis", "PECR / consent basis"],
  ["last_touch", "Last touch"],
  ["notes", "Notes"],
  ["source", "Source"],
];

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  // Spreadsheet formula injection: a cell starting with = + - @ is text.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** CSV in the Pipeline tab's column order, with suppressed leads left out. */
export function pipelineCsv(leads: PipelineLead[], suppression: SuppressionEntry[]): { csv: string; included: PipelineLead[]; skipped: number } {
  const included = leads.filter((l) => !isSuppressed(l, suppression));
  const lines = [PIPELINE_COLUMNS.map(([, h]) => csvCell(h)).join(",")];
  for (const l of included) lines.push(PIPELINE_COLUMNS.map(([k]) => csvCell(l[k])).join(","));
  return { csv: lines.join("\r\n") + "\r\n", included, skipped: leads.length - included.length };
}

export const STAGES = [
  "1 Identified",
  "2 Qualified",
  "3 Contact found",
  "4 Contacted",
  "5 Replied",
  "6 Call booked",
  "7 Pilot",
  "8 Customer",
  "Not a fit",
  "Do not contact",
] as const;

export const SOURCES = ["OPSS notice", "Trading Standards", "Companies House", "Marketplace", "Expo list", "Referral", "Other"] as const;

const stageNumber = (stage: string) => {
  const n = Number.parseInt(stage, 10);
  return Number.isFinite(n) ? n : null;
};

export interface SourceReport {
  source: string;
  total: number;
  byStage: Record<string, number>;
  contacted: number;
  replied: number;
  callBooked: number;
  pilot: number;
  replyRate: number | null;
  weak: boolean;
}

/**
 * Leads by source and stage, and how far they got: contacted (stage 4 or
 * later), replied (5+), call booked (6+), pilot (7+). A source is weak when
 * it has had 5 or more contacted leads and none replied, or when most of its
 * leads ended Not a fit.
 */
export function sourceReport(leads: Pick<PipelineLead, "source" | "stage">[]): SourceReport[] {
  const bySource = new Map<string, Pick<PipelineLead, "source" | "stage">[]>();
  for (const l of leads) {
    const key = l.source || "Unknown";
    bySource.set(key, [...(bySource.get(key) ?? []), l]);
  }
  return [...bySource.entries()]
    .map(([source, rows]) => {
      const byStage: Record<string, number> = {};
      for (const r of rows) byStage[r.stage] = (byStage[r.stage] ?? 0) + 1;
      const atLeast = (n: number) => rows.filter((r) => (stageNumber(r.stage) ?? 0) >= n).length;
      const contacted = atLeast(4);
      const replied = atLeast(5);
      const notAFit = byStage["Not a fit"] ?? 0;
      return {
        source,
        total: rows.length,
        byStage,
        contacted,
        replied,
        callBooked: atLeast(6),
        pilot: atLeast(7),
        replyRate: contacted ? replied / contacted : null,
        weak: (contacted >= 5 && replied === 0) || (rows.length >= 5 && notAFit / rows.length > 0.5),
      };
    })
    .sort((a, b) => b.total - a.total);
}

// ---------------------------------------------------------------------------
// Company websites (Brave Search)
// ---------------------------------------------------------------------------

export interface SearchResult {
  url: string;
  title?: string;
}

// Directories, marketplaces and social sites: never a company's own website.
const NOT_A_COMPANY_SITE =
  /(^|\.)(company-information\.service\.gov\.uk|gov\.uk|companieshouse\.gov\.uk|opencorporates\.com|endole\.co\.uk|companycheck\.co\.uk|bizdb\.co\.uk|find-and-update\.company-information\.service\.gov\.uk|companiesintheuk\.co\.uk|checkcompany\.co\.uk|ukbizdb\.com|yell\.com|192\.com|thegazette\.co\.uk|dnb\.com|zoominfo\.com|crunchbase\.com|linkedin\.com|facebook\.com|instagram\.com|tiktok\.com|twitter\.com|x\.com|youtube\.com|pinterest\.\w+|amazon\.\w+(\.\w+)?|ebay\.\w+(\.\w+)?|etsy\.com|wikipedia\.org|trustpilot\.com|google\.\w+|bing\.com|yelp\.\w+|treatwell\.co\.uk|fresha\.com|booksy\.com|bark\.com|indeed\.\w+|glassdoor\.\w+)$/i;

const domainLabel = (host: string) =>
  host.replace(/^www\./, "").replace(/\.(co|org|ltd|me|net)\.uk$|\.uk$|\.com$|\.co$|\.shop$|\.store$|\.beauty$|\.net$|\.org$|\.io$/i, "");

/**
 * The company's own website among search results: not a directory or social
 * site, and a domain that spells the company name (e.g. "Dr Candyfloss Ltd"
 * -> drcandyfloss.co.uk). Returns the site's home page, or null.
 */
/** A host on its own registrable domain (www. allowed), not a page on someone else's site. */
const isOwnDomain = (host: string) => {
  const h = host.replace(/^www\./, "");
  const parts = h.split(".");
  const secondLevel = /\.(co|org|ltd|me|net|plc|ac|gov)\.uk$/.test(h);
  return parts.length === (secondLevel ? 3 : 2);
};

/**
 * Candidate websites for a company among search results, best first: its
 * own domain (no subdomains of other sites), not a directory or social site,
 * and a domain that starts with the company name (e.g. "Dr Candyfloss Ltd" ->
 * drcandyfloss.co.uk or drcandyflossuk.com), or that the name starts with
 * ("Skinè Ltd" -> skine.co.uk). Each still has to pass looksLikeCompanySite.
 */
export function candidateWebsites(companyName: string, results: SearchResult[]): string[] {
  const wanted = normaliseName(companyName).replace(/ /g, "");
  if (wanted.length < 3) return [];
  const scored = new Map<string, number>();
  for (const r of results) {
    const host = hostOf(r.url);
    if (!host || NOT_A_COMPANY_SITE.test(host) || !isOwnDomain(host)) continue;
    const label = domainLabel(host).replace(/[^a-z0-9]/g, "");
    const domainScore =
      label === wanted ? 1 : label.startsWith(wanted) ? 0.9 : label.length >= 5 && wanted.startsWith(label) ? 0.8 : 0;
    if (!domainScore) continue;
    const url = `https://${host.replace(/^www\./, "")}`;
    const score = domainScore + 0.2 * (r.title ? nameSimilarity(companyName, r.title) : 0) + (/\.uk$/.test(host) ? 0.05 : 0);
    if (score > (scored.get(url) ?? 0)) scored.set(url, score);
  }
  return [...scored.entries()].sort((x, y) => y[1] - x[1]).map(([url]) => url);
}

/** The best candidate, if any (see candidateWebsites). */
export const pickCompanyWebsite = (companyName: string, results: SearchResult[]): string | null =>
  candidateWebsites(companyName, results)[0] ?? null;

// What a beauty company's site talks about (a study-abroad agency doesn't).
const BEAUTY_WORDS =
  /\b(beauty|cosmetics?|skin ?care|skin|serums?|moisturi[sz]er|creams?|lotions?|perfumes?|fragrances?|parfum|eau de|make-?up|lipsticks?|mascara|foundation|nails?|hair ?care|shampoo|conditioner|soaps?|bath|body care|fragrance|scent|aroma)\b/i;

const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/;

/**
 * Whether a home page is plausibly this UK beauty company's own site: it
 * names the company (every word of the name, or the name run together), is
 * about beauty products, and shows a UK sign (a .uk address, £ prices, a UK
 * postcode, the company number, or "United Kingdom" / a UK nation). City names
 * don't count: "Burberry London" is a perfume, not an address. A shop priced
 * mostly in dollars is not a UK shop.
 */
export function looksLikeCompanySite(html: string, companyName: string, companyNumber: string | null, siteUrl: string): boolean {
  const text = htmlToText(html);
  const lower = text.toLowerCase();
  const words = normaliseName(companyName).split(" ").filter((w) => w.length > 1);
  const joined = words.join("");
  const squashed = lower.replace(/[^a-z0-9]/g, "");
  const namesIt = words.length > 0 && (words.every((w) => new RegExp(`\\b${w}`).test(lower)) || (joined.length >= 5 && squashed.includes(joined)));
  const host = hostOf(siteUrl) ?? "";
  const hasNumber = !!companyNumber && text.includes(companyNumber);
  // A shop priced in dollars is a US (or other) store, even if its country
  // picker lists "United Kingdom (GBP £)".
  const dollars = (text.match(/\$\s?\d/g) ?? []).length;
  const pounds = (text.match(/£\s?\d/g) ?? []).length;
  if (dollars >= 3 && dollars > pounds && !/\.uk$/.test(host) && !hasNumber) return false;
  const uk =
    /\.uk$/.test(host) ||
    pounds > 0 ||
    UK_POSTCODE.test(text) ||
    hasNumber ||
    /\b(united kingdom|england|scotland|wales|northern ireland)\b/i.test(text);
  return namesIt && uk && BEAUTY_WORDS.test(text);
}

// ---------------------------------------------------------------------------
// Today's list: scoring and the first email
// ---------------------------------------------------------------------------

/** "DR CANDYFLOSS LTD" -> "Dr Candyfloss". */
export function prettyCompanyName(name: string): string {
  const plain = name.replace(/\s+(limited|ltd\.?|llp|plc)\s*$/i, "").replace(/\s*\(.*\)\s*$/, "").trim();
  if (plain !== plain.toUpperCase()) return plain;
  return plain.toLowerCase().replace(/(^|[\s\-&'(/])([a-z])/g, (_, p, c) => p + c.toUpperCase());
}

export const isEmailable = (consentBasis: string | null | undefined) =>
  consentBasis === "Ltd or LLP: B2B email with opt-out" || consentBasis === "Consent given";

export interface ScoreInput {
  source: string | null;
  priority: string | null;
  gap_type: string | null;
  sic_codes?: string[] | null;
  business_type?: string | null;
  created_at?: string | null;
}

/**
 * How good a lead is for Today's list, with the reasons shown next to it.
 * Brands with a confirmed label gap come first, then companies that make
 * cosmetics, then wholesalers, then retailers; newer leads edge ahead.
 */
export function scoreLead(l: ScoreInput, now = Date.now()): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  const codes = l.sic_codes ?? [];
  if (l.source === "OPSS notice" && l.gap_type && !/^(To verify|Not from notice)/.test(l.gap_type)) {
    score += 40;
    reasons.push(`Label gap: ${l.gap_type}`);
  }
  if (codes.includes("20420")) {
    score += 30;
    reasons.push("Makes cosmetics");
  } else if (codes.includes("46450")) {
    score += 20;
    reasons.push("Wholesales cosmetics");
  } else if (codes.includes("47750")) {
    score += 12;
    reasons.push("Beauty retail");
  }
  if (l.business_type === "White label manufacturer") {
    score += 25;
    reasons.push("White label: could bring many brands");
  }
  if (l.business_type === "Importer") score -= 15;
  score += l.priority === "A" ? 15 : l.priority === "C" ? -10 : 0;
  if (l.created_at) {
    const days = (now - new Date(l.created_at).getTime()) / 86_400_000;
    if (days <= 14) {
      score += 5;
      reasons.push("New this fortnight");
    }
  }
  return { score, reasons };
}

/** Step 2 of the Sequences tab ("Email one"), filled in. */
export function firstEmailDraft(brand: string, contactName: string | null | undefined): { subject: string; body: string } {
  const b = prettyCompanyName(brand);
  const name = contactName?.trim().split(/\s+/)[0] || "there";
  return {
    subject: `Free label check for ${b}?`,
    body: [
      `Hi ${name},`,
      "",
      `I'm Malvika from Labelring. We check cosmetics labels against UK rules before they go to print, things like RP name and address, INCI names, allergens, warnings and batch codes. We're starting a small pilot with a few UK brands and I'd love to run ${b}'s labels through it, free.`,
      "",
      "Worth a quick 15 minute look?",
      "",
      "Malvika",
      "Labelring Ltd (company no. 16816508)",
      "Not relevant? Reply STOP and I won't email again.",
    ].join("\n"),
  };
}
