import { describe, expect, it } from "vitest";
import {
  firstEmailDraft,
  isEmailable,
  isServiceBusiness,
  candidateWebsites,
  looksLikeCompanySite,
  pickCompanyWebsite,
  prettyCompanyName,
  scoreLead,
  bestCompanyMatch,
  businessEmails,
  companyNamesIn,
  consentBasisFor,
  flagGap,
  guessUkBased,
  isSuppressed,
  legalFormOf,
  madeAbroad,
  noticeRefFromTitle,
  parseNotice,
  pipelineCsv,
  productFromTitle,
  sourceReport,
  trustCompanyMatch,
  type PipelineLead,
} from "./lead-mining";

// Trimmed from a real notice (2610-0144) on GOV.UK.
const NOTICE_HTML = `
<h2 id="summary">Summary</h2>
<p>Product: Ancient Wisdom Bath Donut</p>
<p>Corrective action: The local authority has required that the product is withdrawn from the market and recalled by the wholesaler, AW Aromatics Limited (“Ancient Wisdom”).</p>
<h2 id="product-information">Product information</h2>
<table>
  <thead><tr><th scope="col">Type</th><th scope="col">Cosmetics, personal care and grooming – Bath Additives</th></tr></thead>
  <tbody>
    <tr><td>Brand</td><td>Ancient Wisdom </td></tr>
    <tr><td>Batch number</td><td>65</td></tr>
    <tr><td>Country of Origin</td><td>United Kingdom</td></tr>
  </tbody>
</table>
<h2 id="hazard">Hazard</h2>
<p>The product does not have an ingredients list and the Responsible Person is not named.</p>`;

const lead = (over: Partial<PipelineLead> = {}): PipelineLead => ({
  brand: "Rose & Co",
  stage: "3 Contact found",
  channel: "Email",
  next_action: null,
  next_action_date: null,
  priority: "B",
  gap_type: "Missing ingredient list",
  source_ref: "2610-0001",
  source_url: "https://www.gov.uk/x",
  notice_date: "2026-11-01",
  uk_based: "Yes",
  business_type: "UK brand",
  contact_name: null,
  contact_role: null,
  email: "hello@roseandco.co.uk",
  linkedin_url: null,
  consent_basis: "Ltd or LLP: B2B email with opt-out",
  last_touch: null,
  notes: null,
  source: "OPSS notice",
  website: "https://www.roseandco.co.uk",
  company_number: "12345678",
  ...over,
});

describe("reading a notice", () => {
  it("pulls the ref, brand, country, type and company names", () => {
    const n = parseNotice("Product Recall: Ancient Wisdom Bath Donut (2610-0144)", NOTICE_HTML);
    expect(n.ref).toBe("2610-0144");
    expect(n.brand).toBe("Ancient Wisdom");
    expect(n.productName).toBe("Ancient Wisdom Bath Donut");
    expect(n.countryOfOrigin).toBe("United Kingdom");
    expect(n.productType).toContain("Bath Additives");
    expect(n.companyNames).toEqual(["AW Aromatics Limited"]);
  });

  it("leaves the product table out of the hazard text", () => {
    const n = parseNotice("Product Recall: X (2610-0144)", NOTICE_HTML);
    expect(n.hazardText).not.toContain("Batch number");
    expect(n.fullText).toContain("Batch number");
  });

  it("reads refs with a letter suffix and the product from the title", () => {
    expect(noticeRefFromTitle("Product Safety Report: Even Tone Face Cream (2508-0200g)")).toBe("2508-0200g");
    expect(noticeRefFromTitle("No ref here")).toBeNull();
    expect(productFromTitle("Product Safety Report: Bare Anatomy Shampoo sold via Amazon, eBay (2607-0164)")).toEqual({
      productName: "Bare Anatomy Shampoo",
      soldVia: "Amazon, eBay",
    });
  });

  it("finds Ltd and LLP names without the words around them", () => {
    expect(companyNamesIn("imported by the distributor Glow Beauty Ltd. and sold by Rose LLP, London")).toEqual([
      "Glow Beauty Ltd",
      "Rose LLP",
    ]);
  });
});

describe("flagging label gaps", () => {
  it("prefers the strongest, most specific phrase", () => {
    const f = flagGap("The product does not have an ingredients list and the Responsible Person is not named.");
    expect(f?.confidence).toBe("high");
    expect(["Missing ingredient list", "Missing RP name or address"]).toContain(f?.gapType);
    expect(f?.matchedPhrases).toEqual(expect.arrayContaining(["ingredients list", "responsible person"]));
  });

  it("marks banned-substance notices low confidence", () => {
    const f = flagGap("It contains mercury, which is prohibited in cosmetic products.");
    expect(f?.confidence).toBe("low");
    expect(f?.gapType).toBe("Restricted ingredient or allergen on label");
    expect(f?.note).toMatch(/banned or restricted substance/);
  });

  it("does not flag notices with no label wording", () => {
    expect(flagGap("The product presents a serious risk of choking.")).toBeNull();
  });

  it("matches whole words only", () => {
    expect(flagGap("A principal hazard")).toBeNull(); // not "inci"
  });
});

describe("UK or overseas", () => {
  it("marks border rejections of foreign goods with no UK company as overseas", () => {
    expect(guessUkBased("Pakistan", ["import-rejected-at-border", "destruction-of-the-product"], []).ukBased).toBe("To check");
    expect(guessUkBased("Pakistan", ["import-rejected-at-border"], []).ukBased).toBe("No");
  });

  it("treats an Unknown origin as not given, not as abroad", () => {
    expect(guessUkBased("Unknown", ["import-rejected-at-border"], []).ukBased).toBe("To check");
    expect(madeAbroad("Unknown")).toBe(false);
    expect(madeAbroad(null)).toBe(false);
    expect(madeAbroad("United Kingdom")).toBe(false);
    expect(madeAbroad("India")).toBe(true);
  });

  it("leaves UK-made products and named companies to check", () => {
    expect(guessUkBased("United Kingdom", ["recall-of-product-from-end-users"], []).ukBased).toBe("To check");
    expect(guessUkBased("Ghana", ["import-rejected-at-border"], ["R&R Luxury Ltd"]).ukBased).toBe("To check");
  });
});

describe("Companies House", () => {
  const items = [
    { title: "AW AROMATICS LIMITED", company_number: "01", company_status: "active", company_type: "ltd" },
    { title: "AW ARCHITECTS LTD", company_number: "02", company_status: "dissolved", company_type: "ltd" },
  ];

  it("picks the closest name", () => {
    expect(bestCompanyMatch("AW Aromatics Limited", items)?.company_number).toBe("01");
    expect(bestCompanyMatch("Something Else Entirely", items)).toBeNull();
  });

  it("trusts a named company, but a brand-name match only if it is in beauty", () => {
    expect(trustCompanyMatch("named", ["56101"])).toBe(true);
    // "Bajaj" (Indian hair oil) vs an unrelated UK Bajaj Limited.
    expect(trustCompanyMatch("brand", ["70229"])).toBe(false);
    expect(trustCompanyMatch("brand", null)).toBe(false);
    expect(trustCompanyMatch("brand", ["47910", "20420"])).toBe(true);
    expect(trustCompanyMatch("brand", ["96020"])).toBe(false);
  });

  it("maps legal form to the PECR basis", () => {
    expect(legalFormOf("ltd")).toBe("Ltd");
    expect(legalFormOf("llp")).toBe("LLP");
    expect(consentBasisFor("Ltd")).toBe("Ltd or LLP: B2B email with opt-out");
    // No Companies House match may mean a sole trader: consent first.
    expect(consentBasisFor(null)).toBe("Unknown");
  });
});

describe("business emails", () => {
  it("keeps the site's own addresses, generic inboxes first", () => {
    const html = `<a href="mailto:jane@roseandco.co.uk">Jane</a> hello@roseandco.co.uk owner@gmail.com logo@2x.png noreply@roseandco.co.uk`;
    expect(businessEmails(html, "https://www.roseandco.co.uk/contact")).toEqual([
      "hello@roseandco.co.uk",
      "jane@roseandco.co.uk",
    ]);
  });
});

describe("suppression and export", () => {
  it("never exports a test opt-out", () => {
    const leads = [lead(), lead({ brand: "Other Brand", email: "hi@other.co.uk", website: null, company_number: null })];
    const { csv, included, skipped } = pipelineCsv(leads, [{ email: "HELLO@roseandco.co.uk" }]);
    expect(skipped).toBe(1);
    expect(included.map((l) => l.brand)).toEqual(["Other Brand"]);
    expect(csv).not.toContain("roseandco");
  });

  it("suppresses by domain, company number, brand and stage", () => {
    expect(isSuppressed(lead(), [{ domain: "roseandco.co.uk" }])).toBe(true);
    expect(isSuppressed(lead(), [{ company_number: "12345678" }])).toBe(true);
    expect(isSuppressed(lead(), [{ brand: "ROSE & CO LTD" }])).toBe(true);
    expect(isSuppressed(lead({ stage: "Do not contact" }), [])).toBe(true);
    expect(isSuppressed(lead(), [{ email: "someone@else.com" }])).toBe(false);
  });

  it("writes the Pipeline columns in order and defuses formulas", () => {
    const { csv } = pipelineCsv([lead({ notes: '=HYPERLINK("x")', brand: "A, B" })], []);
    const [header, row] = csv.trim().split("\r\n");
    expect(header.split(",")[0]).toBe("Brand / company");
    expect(header.split(",").at(-1)).toBe("Source");
    expect(row.startsWith('"A, B",3 Contact found,Email')).toBe(true);
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe("weekly source report", () => {
  it("counts conversion and flags weak sources", () => {
    const rows = [
      ...Array.from({ length: 5 }, () => ({ source: "OPSS notice", stage: "4 Contacted" })),
      { source: "Companies House", stage: "6 Call booked" },
      { source: "Companies House", stage: "4 Contacted" },
    ];
    const r = sourceReport(rows);
    const opss = r.find((x) => x.source === "OPSS notice")!;
    expect(opss.contacted).toBe(5);
    expect(opss.replied).toBe(0);
    expect(opss.weak).toBe(true);
    const ch = r.find((x) => x.source === "Companies House")!;
    expect(ch.replyRate).toBe(0.5);
    expect(ch.callBooked).toBe(1);
    expect(ch.weak).toBe(false);
  });
});

describe("salons and clinics", () => {
  it("leaves out service businesses but keeps product companies", () => {
    expect(isServiceBusiness("IVAR BEAUTY & SALON LTD", ["96020"])).toBe(true);
    expect(isServiceBusiness("CROSSWIND CLINICS LTD", ["46450", "86230", "96020"])).toBe(true); // name says clinic
    expect(isServiceBusiness("EVERGLOW BEAUTY LTD", ["96020"])).toBe(true); // services only
    expect(isServiceBusiness("DR CANDYFLOSS LTD", ["20420", "47750", "47910"])).toBe(false);
    expect(isServiceBusiness("URBAN COSMETICS LTD", ["47750", "96020"])).toBe(false); // sells products too
    expect(isServiceBusiness("NEW BRAND LTD", [])).toBe(false);
  });

  it("no longer trusts beauty treatments (96020) for a brand-name match", () => {
    expect(trustCompanyMatch("brand", ["96020"])).toBe(false);
  });
});

describe("company websites", () => {
  it("picks the site whose domain spells the company, skipping directories", () => {
    const results = [
      { url: "https://find-and-update.company-information.service.gov.uk/company/123", title: "DR CANDYFLOSS LTD" },
      { url: "https://www.instagram.com/drcandyfloss", title: "Dr Candyfloss" },
      { url: "https://drcandyfloss.co.uk/shop", title: "Dr Candyfloss | Skincare" },
    ];
    expect(pickCompanyWebsite("DR CANDYFLOSS LTD", results)).toBe("https://drcandyfloss.co.uk");
  });

  it("rejects names merely inside a domain, and pages on other sites", () => {
    // The first live run picked these wrongly.
    expect(pickCompanyWebsite("ZA BEAUTY LIMITED", [{ url: "https://aldizabeauty.uk" }])).toBeNull();
    expect(pickCompanyWebsite("BEAUTY ECOM LTD", [{ url: "https://beauty-ecom.intervivos.co.uk/" }])).toBeNull();
    expect(pickCompanyWebsite("ZAINGLOBAL LTD", [{ url: "https://www.zainglobal.co.uk/about" }])).toBe("https://zainglobal.co.uk");
    expect(candidateWebsites("SKINÈ LTD", [{ url: "https://skine.co.uk" }, { url: "https://skineuk.com" }])).toEqual([
      "https://skine.co.uk",
      "https://skineuk.com",
    ]);
  });

  it("checks the home page names the company and is UK", () => {
    const page = "<title>Zain Global | Cosmetics wholesale</title><p>Skincare from £4.99. Unit 3, Leeds LS1 4AB</p>";
    expect(looksLikeCompanySite(page, "ZAINGLOBAL LTD", null, "https://zainglobal.com")).toBe(true);
    expect(looksLikeCompanySite(page, "PERFUME OUTLET LIMITED", null, "https://perfumeoutlet.com")).toBe(false);
    // Names it, but nothing UK about it.
    expect(looksLikeCompanySite("<h1>Perfume Outlet</h1><p>Free shipping across the USA, $9.99</p>", "PERFUME OUTLET LIMITED", null, "https://perfumeoutlet.com")).toBe(false);
    expect(looksLikeCompanySite("<h1>Perfume Outlet</h1><footer>Company no. 16123456</footer>", "PERFUME OUTLET LIMITED", "16123456", "https://perfumeoutlet.com")).toBe(true);
    // The second live run: a London study-abroad agency with the same name.
    expect(
      looksLikeCompanySite(
        "<title>Zain Global | Study Abroad Consultant UK</title><p>251-253 Commercial Road London, E1 2BT. Study in UK, Europe, USA.</p>",
        "ZAINGLOBAL LTD",
        null,
        "https://zainglobal.co.uk",
      ),
    ).toBe(false);
    // "London" in a product name is not a UK address.
    expect(looksLikeCompanySite("<title>Roseveil Shop</title><p>Burberry London EDP $80. 19th Ave New York, NY, USA</p>", "ROSEVEIL SHOP LIMITED", null, "https://roseveilshop.com")).toBe(false);
    // The third live run: a US perfume store whose country picker lists the UK.
    const usStore =
      "<h1>Perfume Outlet</h1><p>Free standard shipping on orders over $59</p><select><option>United Kingdom (GBP £)</option></select><p>Eau de parfum $39.99 $24.50 $61.00</p>";
    expect(looksLikeCompanySite(usStore, "PERFUME OUTLET LIMITED", null, "https://perfumeoutlet.com")).toBe(false);
    // A UK shop that also shows one dollar price is still UK.
    expect(looksLikeCompanySite("<h1>Daniel Diyepriye Beauty</h1><p>Body cream £18.00 £22.00 ($30 abroad)</p>", "DANIEL DIYEPRIYE BEAUTY LTD", null, "https://danieldiyepriyebeauty.com")).toBe(true);
  });

  it("returns nothing when no result is the company's own site", () => {
    expect(pickCompanyWebsite("AMORIVE LTD", [{ url: "https://www.endole.co.uk/company/1/amorive-ltd" }, { url: "https://unrelated.com" }])).toBeNull();
  });
});

describe("today's list", () => {
  it("ranks a confirmed label gap above a maker, and makers above retail", () => {
    const gap = scoreLead({ source: "OPSS notice", priority: "A", gap_type: "Missing ingredient list" });
    const maker = scoreLead({ source: "Companies House", priority: "B", gap_type: "Not from notice (channel)", sic_codes: ["20420"] });
    const retail = scoreLead({ source: "Companies House", priority: "B", gap_type: "Not from notice (channel)", sic_codes: ["47750"] });
    expect(gap.score).toBeGreaterThan(maker.score);
    expect(maker.score).toBeGreaterThan(retail.score);
    expect(maker.reasons).toContain("Makes cosmetics");
  });

  it("drafts the first email from the Sequences tab", () => {
    const d = firstEmailDraft("DR CANDYFLOSS LTD", null);
    expect(d.subject).toBe("Free label check for Dr Candyfloss?");
    expect(d.body).toMatch(/^Hi there,/);
    expect(d.body).toContain("Reply STOP");
    expect(d.body).toContain("company no. 16816508");
    expect(prettyCompanyName("You're Gorgeous")).toBe("You're Gorgeous");
  });

  it("only emails companies and LLPs, never unknown or sole traders", () => {
    expect(isEmailable("Ltd or LLP: B2B email with opt-out")).toBe(true);
    expect(isEmailable("Unknown")).toBe(false);
    expect(isEmailable("Sole trader or partnership: consent only")).toBe(false);
  });
});
