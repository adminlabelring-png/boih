import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const { rows, invoke, query } = vi.hoisted(() => {
  const rows: Record<string, unknown[]> = {
  lead_notices: [
    {
      id: "n1",
      notice_url: "https://www.gov.uk/product-safety-alerts-reports-recalls/x",
      ref: "2610-0144",
      title: "Product Recall: Rose Cream (2610-0144)",
      published_at: "2026-11-02T11:51:29Z",
      brand: "Rose Cream Co",
      product_name: "Rose Cream",
      country_of_origin: "United Kingdom",
      gap_type: "Missing ingredient list",
      matched_phrases: ["ingredients list"],
      confidence: "high",
      flag_note: 'Matched "ingredients list".',
      uk_based: "To check",
      uk_reason: "Made in the UK; confirm the company on Companies House.",
      company_name: null,
      ch_note: null,
      review_status: "pending",
    },
  ],
  pipeline_leads: [
    {
      id: "l1",
      brand: "You're Gorgeous",
      stage: "1 Identified",
      source: "Expo list",
      gap_type: "Not from notice (channel)",
      uk_based: "To check",
      website: null,
      email: null,
      contact_source_url: null,
      consent_basis: "Unknown",
      next_action: "Draft first message",
      next_action_date: "2026-11-27",
      source_url: null,
      exported_at: null,
    },
  ],
  lead_suppression: [],
  lead_mining_runs: [],
  lead_reports: [],
};

const invoke = vi.fn(async (_name: string, { body }: { body: { action: string } }) => {
  if (body.action === "status") {
    return { data: { companiesHouseKey: false, notices: 1, pendingReview: 1, leads: 1, newCompanies: 0, suppressed: 0 }, error: null };
  }
  return { data: { decision: "confirmed", leadId: "l2" }, error: null };
});

// A chainable stand-in for supabase.from(...).select().eq().order()...
const query = (table: string) => {
  const result = { data: rows[table] ?? [], error: null };
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "order", "limit", "eq", "neq", "in", "is", "update", "insert", "delete"]) chain[m] = () => chain;
  chain.maybeSingle = () => Promise.resolve({ data: (rows[table] ?? [])[0] ?? null, error: null });
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return chain;
};

  return { rows, invoke, query };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: (...a: unknown[]) => invoke(...(a as [string, { body: { action: string } }])) }, from: query },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import LeadMiningPanel from "./LeadMiningPanel";

describe("LeadMiningPanel", () => {
  beforeEach(() => {
    invoke.mockClear();
  });

  it("shows the review queue, the pipeline and the missing-key note", async () => {
    render(<LeadMiningPanel />);
    expect(await screen.findByText("Rose Cream Co")).toBeInTheDocument();
    expect(screen.getByText("Missing ingredient list")).toBeInTheDocument();
    expect(screen.getByText("You're Gorgeous")).toBeInTheDocument();
    expect(await screen.findByText(/Companies House key not set/)).toBeInTheDocument();
    // Companies House buttons wait for the key.
    expect(screen.getByRole("button", { name: "Match on Companies House" })).toBeDisabled();
  });

  it("confirms a flagged notice through the edge function", async () => {
    render(<LeadMiningPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Label gap: add lead" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("lead-mining", { body: { action: "review", noticeId: "n1", decision: "confirmed" } }),
    );
  });
});
