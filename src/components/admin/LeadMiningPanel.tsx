import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { Download, ExternalLink, RefreshCw } from "lucide-react";

// Lead mining (CTO brief): OPSS notices flagged for label gaps, new
// cosmetics companies, the Pipeline, the suppression list and the weekly
// source report. Runs the lead-mining edge function. Email goes only to
// leads approved on Today's list, and only while sending is turned on.

const STAGES = [
  "1 Identified", "2 Qualified", "3 Contact found", "4 Contacted", "5 Replied",
  "6 Call booked", "7 Pilot", "8 Customer", "Not a fit", "Do not contact",
];

interface Status {
  mailbox: boolean;
  mailboxAddress: string | null;
  sendingEnabled: boolean;
  dailyLimit: number;
  queued: number;
  companiesHouseKey: boolean;
  searchKey: boolean;
  odoo: boolean;
  todayWaiting: number;
  notices: number;
  pendingReview: number;
  leads: number;
  newCompanies: number;
  suppressed: number;
}

interface Notice {
  id: string;
  notice_url: string;
  ref: string | null;
  title: string;
  published_at: string | null;
  brand: string | null;
  product_name: string | null;
  country_of_origin: string | null;
  gap_type: string | null;
  matched_phrases: string[];
  confidence: "high" | "medium" | "low" | null;
  flag_note: string | null;
  uk_based: string;
  uk_reason: string | null;
  company_name: string | null;
  ch_note: string | null;
  review_status: string;
}

interface Lead {
  id: string;
  brand: string;
  stage: string;
  source: string;
  gap_type: string | null;
  uk_based: string;
  website: string | null;
  email: string | null;
  contact_source_url: string | null;
  consent_basis: string;
  next_action: string | null;
  next_action_date: string | null;
  source_url: string | null;
  exported_at: string | null;
  contact_name: string | null;
  odoo_lead_id: number | null;
  outreach_status: "proposed" | "approved" | "skipped" | null;
  outreach_score: number | null;
  outreach_reasons: string[] | null;
  draft_subject: string | null;
  draft_body: string | null;
}

interface OutreachEmail {
  id: string;
  lead_id: string;
  step: number;
  to_email: string;
  subject: string;
  status: "queued" | "sent" | "failed" | "cancelled";
  due_at: string;
  sent_at: string | null;
  error: string | null;
  pipeline_leads: { brand: string } | null;
}

interface OutreachReply {
  id: string;
  kind: "reply" | "opt_out" | "bounce" | "auto_reply";
  from_address: string | null;
  subject: string | null;
  snippet: string | null;
  received_at: string;
  pipeline_leads: { brand: string } | null;
}

const STEP_NAMES: Record<number, string> = { 1: "Email one", 2: "Email two (day 5)", 3: "Close out (day 12)" };
const REPLY_NAMES: Record<OutreachReply["kind"], string> = {
  reply: "Replied",
  opt_out: "Opted out",
  bounce: "Bounced",
  auto_reply: "Out of office",
};
const emailStatusClass: Record<OutreachEmail["status"], string> = {
  queued: "",
  sent: "bg-risk-low-bg text-risk-low",
  failed: "bg-risk-high-bg text-risk-high",
  cancelled: "bg-muted text-muted-foreground",
};
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";

interface Suppression {
  id: string;
  email: string | null;
  domain: string | null;
  company_number: string | null;
  brand: string | null;
  reason: string;
  added_at: string;
}

interface Run {
  id: string;
  action: string;
  trigger: string;
  started_at: string;
  ok: boolean | null;
  summary: Record<string, unknown> | null;
  error: string | null;
}

interface SourceRow {
  source: string;
  total: number;
  contacted: number;
  replied: number;
  callBooked: number;
  pilot: number;
  replyRate: number | null;
  weak: boolean;
}

interface Report {
  week_ending: string;
  report: { sources: SourceRow[]; newThisWeek: Record<string, number>; totalLeads: number; flagAgreement: { confirmed: number; rejected: number } };
}

const call = async <T,>(action: string, extra: Record<string, unknown> = {}): Promise<T> => {
  const { data, error } = await supabase.functions.invoke("lead-mining", { body: { action, ...extra } });
  if (error) {
    let msg = error.message;
    try {
      const body = await (error as { context?: Response }).context?.json();
      if (body?.error) msg = body.error;
    } catch {
      // keep the generic message
    }
    throw new Error(msg);
  }
  return data as T;
};

const confidenceClass: Record<string, string> = {
  high: "bg-risk-high-bg text-risk-high",
  medium: "bg-risk-medium-bg text-risk-medium",
  low: "bg-muted text-muted-foreground",
};

const summaryText = (s: Record<string, unknown> | null) =>
  s ? Object.entries(s).filter(([, v]) => typeof v !== "object").map(([k, v]) => `${k}: ${v}`).join(" · ") : "";

const LeadMiningPanel = () => {
  const [status, setStatus] = useState<Status | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [suppression, setSuppression] = useState<Suppression[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showAllNotices, setShowAllNotices] = useState(false);
  // Notices that only mention banned ingredients ("prohibited") are low
  // confidence and hidden unless asked for.
  const [showLowConfidence, setShowLowConfidence] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, { subject: string; body: string }>>({});
  const [newSupp, setNewSupp] = useState({ email: "", domain: "", brand: "" });
  const [emails, setEmails] = useState<OutreachEmail[]>([]);
  const [replies, setReplies] = useState<OutreachReply[]>([]);
  const [limitInput, setLimitInput] = useState("");

  const load = useCallback(async () => {
    let noticeQuery = supabase
      .from("lead_notices" as never)
      .select("id, notice_url, ref, title, published_at, brand, product_name, country_of_origin, gap_type, matched_phrases, confidence, flag_note, uk_based, uk_reason, company_name, ch_note, review_status")
      .order("published_at", { ascending: false })
      .limit(200);
    if (!showLowConfidence) noticeQuery = noticeQuery.neq("confidence", "low");
    const [st, n, l, s, r, rep, em, rp] = await Promise.all([
      call<Status>("status").catch((e) => {
        toast.error(`Lead mining: ${e.message}`);
        return null;
      }),
      showAllNotices ? noticeQuery.neq("review_status", "no_flag") : noticeQuery.eq("review_status", "pending"),
      supabase.from("pipeline_leads" as never).select("*").order("created_at", { ascending: false }).limit(500),
      supabase.from("lead_suppression" as never).select("*").order("added_at", { ascending: false }),
      supabase.from("lead_mining_runs" as never).select("*").order("started_at", { ascending: false }).limit(10),
      supabase.from("lead_reports" as never).select("week_ending, report").order("created_at", { ascending: false }).limit(1).maybeSingle(),
      supabase.from("lead_outreach_emails" as never).select("id, lead_id, step, to_email, subject, status, due_at, sent_at, error, pipeline_leads(brand)")
        .order("created_at", { ascending: false }).limit(50),
      supabase.from("lead_outreach_replies" as never).select("id, kind, from_address, subject, snippet, received_at, pipeline_leads(brand)")
        .order("received_at", { ascending: false }).limit(20),
    ]);
    setStatus(st);
    setNotices((n.data ?? []) as Notice[]);
    setLeads((l.data ?? []) as Lead[]);
    setSuppression((s.data ?? []) as Suppression[]);
    setRuns((r.data ?? []) as Run[]);
    setReport((rep.data ?? null) as Report | null);
    setEmails((em.data ?? []) as OutreachEmail[]);
    setReplies((rp.data ?? []) as OutreachReply[]);
    if (st) setLimitInput(String(st.dailyLimit));
  }, [showAllNotices, showLowConfidence]);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    try {
      toast.success(await fn());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      load();
    }
  };

  const fetchAll = () =>
    run("fetch", async () => {
      let added = 0;
      let flagged = 0;
      for (let i = 0; i < 10; i++) {
        const r = await call<{ added: number; flagged: number; remaining: number }>("fetch");
        added += r.added;
        flagged += r.flagged;
        if (r.remaining === 0) break;
      }
      return `${added} new notices, ${flagged} flagged for review.`;
    });

  const simple = (action: string, label: string) =>
    run(action, async () => {
      const r = await call<Record<string, unknown>>(action);
      return r.skipped ? String(r.reason) : `${label}: ${summaryText(r)}`;
    });

  const download = (onlyNew: boolean) =>
    run(onlyNew ? "export-new" : "export-all", async () => {
      const r = await call<{ csv: string; rows: number; skipped: number }>("export", { onlyNew });
      const blob = new Blob([r.csv], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `labelring-pipeline-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
      return `${r.rows} leads exported${r.skipped ? `, ${r.skipped} left out (suppressed)` : ""}.`;
    });

  const decide = (n: Notice, decision: "confirmed" | "rejected" | "not_a_fit") =>
    run(`review-${n.id}`, async () => {
      await call("review", { noticeId: n.id, decision });
      return decision === "confirmed" ? `${n.brand ?? n.product_name} added to the Pipeline.` : "Saved.";
    });

  const today = leads
    .filter((l) => l.outreach_status === "proposed")
    .sort((a, b) => (b.outreach_score ?? 0) - (a.outreach_score ?? 0));

  const draftFor = (l: Lead) => drafts[l.id] ?? { subject: l.draft_subject ?? "", body: l.draft_body ?? "" };

  const decideOutreach = (l: Lead, decision: "approved" | "skipped") =>
    run(`outreach-${l.id}`, async () => {
      const d = draftFor(l);
      const r = await call<{ sending?: { sent?: number; reason?: string } | null }>("decide", {
        leadId: l.id,
        decision,
        subject: d.subject,
        body: d.body,
      });
      if (decision === "skipped") return `${l.brand} skipped.`;
      if (r?.sending?.sent) return `${l.brand} approved. Email one sent to ${l.email}.`;
      return `${l.brand} approved. Email one is queued${r?.sending?.reason ? `: ${r.sending.reason}` : "."}`;
    });

  const saveSettings = async (patch: { sending_enabled?: boolean; daily_limit?: number }) => {
    const { error } = await supabase
      .from("lead_outreach_settings" as never)
      .update({ ...patch, updated_at: new Date().toISOString() } as never)
      .eq("id", 1);
    if (error) toast.error(error.message);
    else if (patch.sending_enabled !== undefined) toast.success(patch.sending_enabled ? "Sending is on." : "Sending is off.");
    else toast.success("Saved.");
    load();
  };

  const saveLimit = () => {
    const n = Number(limitInput);
    if (!Number.isInteger(n) || n < 1 || n > 30) return toast.error("The daily limit is a whole number from 1 to 30.");
    saveSettings({ daily_limit: n });
  };

  const setEmailStatus = async (e: OutreachEmail, status: "queued" | "cancelled") => {
    const patch = status === "queued" ? { status, error: null, due_at: new Date().toISOString() } : { status, error: "Cancelled by hand" };
    const { error } = await supabase.from("lead_outreach_emails" as never).update(patch as never).eq("id", e.id);
    if (error) toast.error(error.message);
    load();
  };

  const testMail = () =>
    run("test_mail", async () => {
      const r = await call<{ skipped?: boolean; reason?: string; sentTo?: string }>("test_mail");
      return r.skipped ? String(r.reason) : `Test email sent to ${r.sentTo}, and the inbox can be read. Check the inbox.`;
    });

  const sendNow = () =>
    run("send", async () => {
      const r = await call<{ skipped?: boolean; reason?: string; sent?: number; cancelled?: number; failures?: string[]; replies?: Record<string, unknown> | null }>("send");
      if (r.skipped) return String(r.reason);
      const parts = [`${r.sent ?? 0} sent`];
      if (r.cancelled) parts.push(`${r.cancelled} cancelled`);
      if (r.failures?.length) parts.push(`failed: ${r.failures.join("; ")}`);
      if (r.replies) parts.push(`inbox: ${summaryText(r.replies)}`);
      if (r.reason) parts.push(r.reason);
      return parts.join(" · ");
    });

  const syncOdoo = () =>
    run("odoo", async () => {
      const pull = await call<Record<string, unknown>>("odoo_pull");
      if (pull.skipped) return String(pull.reason);
      const push = await call<Record<string, unknown>>("odoo_push");
      return `Odoo: ${summaryText(push)} · opt-outs: ${summaryText(pull)}`;
    });

  const updateLead = async (id: string, patch: Partial<Lead>) => {
    const { error } = await supabase.from("pipeline_leads" as never).update(patch as never).eq("id", id);
    if (error) toast.error(error.message);
    load();
  };

  const addSuppression = async () => {
    const row = {
      email: newSupp.email.trim().toLowerCase() || null,
      domain: newSupp.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "") || null,
      brand: newSupp.brand.trim() || null,
      reason: "opt_out",
      added_by: "admin",
    };
    if (!row.email && !row.domain && !row.brand) return toast.error("Enter an email, a domain or a brand.");
    const { error } = await supabase.from("lead_suppression" as never).insert(row as never);
    if (error) return toast.error(error.message);
    setNewSupp({ email: "", domain: "", brand: "" });
    toast.success("Added to the suppression list.");
    load();
  };

  const removeSuppression = async (id: string) => {
    const { error } = await supabase.from("lead_suppression" as never).delete().eq("id", id);
    if (error) toast.error(error.message);
    load();
  };

  const agreement = report?.report.flagAgreement;

  return (
    <div className="space-y-6">
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Lead mining</h2>
            <p className="text-sm text-muted-foreground">
              Runs automatically every morning; the source report every Friday. Email goes only to leads you approve, and only while sending is on.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4 mr-1.5" />Refresh</Button>
        </div>
        {status && (
          <div className="flex flex-wrap gap-2 text-sm">
            <Badge variant="outline">{status.notices} notices</Badge>
            <Badge variant="outline">{status.pendingReview} to review</Badge>
            <Badge variant="outline">{status.leads} leads</Badge>
            <Badge variant="outline">{status.newCompanies} new companies</Badge>
            <Badge variant="outline">{status.suppressed} suppressed</Badge>
            <Badge variant="outline">{status.queued} emails queued</Badge>
            {!status.searchKey && (
              <Badge variant="outline" className="bg-risk-medium-bg text-risk-medium">
                Serper key not set: websites aren't looked up
              </Badge>
            )}
            {!status.odoo && (
              <Badge variant="outline" className="bg-risk-medium-bg text-risk-medium">Odoo not set up for lead mining</Badge>
            )}
            {!status.companiesHouseKey && (
              <Badge variant="outline" className="bg-risk-medium-bg text-risk-medium">
                Companies House key not set: matching and new companies are skipped
              </Badge>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!!busy} onClick={fetchAll}>{busy === "fetch" ? "Fetching…" : "Fetch OPSS notices"}</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.companiesHouseKey} onClick={() => simple("match", "Companies House")}>Match on Companies House</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.companiesHouseKey} onClick={() => simple("incorporations", "New companies")}>Find new companies</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.searchKey} onClick={() => simple("websites", "Websites")}>Find websites</Button>
          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => simple("contacts", "Contacts")}>Find contacts</Button>
          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => simple("today", "Today's list")}>Build today's list</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.odoo} onClick={syncOdoo}>{busy === "odoo" ? "Syncing…" : "Sync with Odoo"}</Button>
          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => simple("report", "Report")}>Build report</Button>
          <Button size="sm" variant="outline" disabled={!!busy} onClick={() => download(true)}><Download className="h-4 w-4 mr-1.5" />New leads CSV</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => download(false)}>All leads CSV</Button>
        </div>
      </Card>

      {/* Today's list */}
      <Card className="p-4 space-y-3">
        <div>
          <h3 className="font-semibold">Today's list ({today.length})</h3>
          <p className="text-sm text-muted-foreground">
            The best leads with a business email, each with a draft of the first email. Edit if needed, then Approve or Skip.
            {status?.sendingEnabled
              ? " Approve sends Email one now (weekdays 8am to 6pm, within the daily limit; otherwise at the next chance)."
              : " Approve queues Email one; it is sent once sending is turned on below."}
          </p>
        </div>
        {today.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4 text-center">
            Nothing waiting. Leads appear here once a business email has been found for them.
          </p>
        ) : (
          <div className="space-y-3">
            {today.map((l) => {
              const d = draftFor(l);
              return (
                <div key={l.id} className="rounded-md border p-3 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium">
                        {l.website ? <a href={l.website} target="_blank" rel="noreferrer" className="hover:underline">{l.brand}</a> : l.brand}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {l.email}
                        {l.contact_source_url && (
                          <> · <a href={l.contact_source_url} target="_blank" rel="noreferrer" className="hover:underline">where the email came from</a></>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(l.outreach_reasons ?? []).map((r) => <Badge key={r} variant="outline">{r}</Badge>)}
                    </div>
                  </div>
                  <Input
                    value={d.subject}
                    aria-label={`Subject for ${l.brand}`}
                    onChange={(e) => setDrafts({ ...drafts, [l.id]: { ...d, subject: e.target.value } })}
                  />
                  <Textarea
                    value={d.body}
                    rows={9}
                    aria-label={`Email for ${l.brand}`}
                    onChange={(e) => setDrafts({ ...drafts, [l.id]: { ...d, body: e.target.value } })}
                  />
                  <div className="flex gap-2">
                    <Button size="sm" disabled={!!busy} onClick={() => decideOutreach(l, "approved")}>Approve</Button>
                    <Button size="sm" variant="outline" disabled={!!busy} onClick={() => decideOutreach(l, "skipped")}>Skip</Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Sending */}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="font-semibold">Sending</h3>
            <p className="text-sm text-muted-foreground">
              {status?.mailbox
                ? `From ${status.mailboxAddress}. `
                : "Mailbox not set up: add IONOS_SMTP_USER and IONOS_SMTP_PASSWORD as Edge Function secrets. "}
              Email one when you approve, Email two on day 5 and a close out on day 12. A reply, STOP or a bounce stops the
              rest. Weekdays 8am to 6pm UK time.
            </p>
          </div>
          <label className="flex items-center gap-2 text-sm font-medium">
            <Switch
              checked={!!status?.sendingEnabled}
              disabled={!status?.mailbox}
              onCheckedChange={(v) => saveSettings({ sending_enabled: v })}
              aria-label="Sending on"
            />
            {status?.sendingEnabled ? "Sending on" : "Sending off"}
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Daily limit</span>
          <Input className="w-20" type="number" min={1} max={30} value={limitInput} aria-label="Daily limit" onChange={(e) => setLimitInput(e.target.value)} />
          <Button size="sm" variant="outline" onClick={saveLimit}>Save</Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.mailbox} onClick={testMail}>
            {busy === "test_mail" ? "Sending…" : "Send test email to myself"}
          </Button>
          <Button size="sm" variant="outline" disabled={!!busy || !status?.mailbox} onClick={sendNow}>
            {busy === "send" ? "Working…" : "Check replies and send due emails"}
          </Button>
        </div>
        {emails.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">No emails yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr><th className="py-1 pr-2">Lead</th><th className="pr-2">Email</th><th className="pr-2">Status</th><th className="pr-2">When</th><th /></tr>
              </thead>
              <tbody>
                {emails.map((e) => (
                  <tr key={e.id} className="border-t align-top">
                    <td className="py-1.5 pr-2">{e.pipeline_leads?.brand ?? ""}<div className="text-xs text-muted-foreground">{e.to_email}</div></td>
                    <td className="pr-2">{STEP_NAMES[e.step]}<div className="text-xs text-muted-foreground">{e.subject}</div></td>
                    <td className="pr-2">
                      <Badge variant="outline" className={emailStatusClass[e.status]}>{e.status}</Badge>
                      {e.error && <div className="text-xs text-muted-foreground max-w-xs">{e.error}</div>}
                    </td>
                    <td className="pr-2 whitespace-nowrap">{e.status === "sent" ? when(e.sent_at) : e.status === "queued" ? `due ${when(e.due_at)}` : ""}</td>
                    <td className="text-right">
                      {e.status === "queued" && <Button size="sm" variant="ghost" onClick={() => setEmailStatus(e, "cancelled")}>Cancel</Button>}
                      {e.status === "failed" && <Button size="sm" variant="ghost" onClick={() => setEmailStatus(e, "queued")}>Retry</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {replies.length > 0 && (
          <div className="space-y-1.5">
            <h4 className="text-sm font-medium">Replies</h4>
            {replies.map((r) => (
              <div key={r.id} className="rounded-md border p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{REPLY_NAMES[r.kind]}</Badge>
                  <span className="font-medium">{r.pipeline_leads?.brand ?? r.from_address}</span>
                  <span className="text-xs text-muted-foreground">{when(r.received_at)} · {r.subject}</span>
                </div>
                {r.snippet && <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{r.snippet}</p>}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Review queue */}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-semibold">Flagged notices</h3>
            <p className="text-sm text-muted-foreground">
              Confirm only real label gaps. Confirmed notices become leads.
              {agreement && agreement.confirmed + agreement.rejected > 0 &&
                ` Flag agreement so far: ${agreement.confirmed} of ${agreement.confirmed + agreement.rejected} (${Math.round((100 * agreement.confirmed) / (agreement.confirmed + agreement.rejected))}%).`}
            </p>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="ghost" onClick={() => setShowLowConfidence((v) => !v)}>
              {showLowConfidence ? "Hide banned-ingredient notices" : "Show banned-ingredient notices"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setShowAllNotices((v) => !v)}>
              {showAllNotices ? "Show to review only" : "Show reviewed too"}
            </Button>
          </div>
        </div>
        {notices.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4 text-center">Nothing to review.</p>
        ) : (
          <div className="space-y-2">
            {notices.map((n) => (
              <div key={n.id} className="rounded-md border p-3 space-y-1.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <a href={n.notice_url} target="_blank" rel="noreferrer" className="font-medium hover:underline inline-flex items-center gap-1">
                      {n.brand ?? n.product_name ?? n.title} <ExternalLink className="h-3 w-3" />
                    </a>
                    <p className="text-xs text-muted-foreground">
                      {n.ref} · {n.published_at?.slice(0, 10)} · {n.country_of_origin ?? "origin not given"}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {n.confidence && <Badge variant="outline" className={confidenceClass[n.confidence]}>{n.confidence}</Badge>}
                    {n.gap_type && <Badge variant="outline">{n.gap_type}</Badge>}
                    <Badge variant="outline">UK: {n.uk_based}</Badge>
                    {n.review_status !== "pending" && <Badge variant="secondary">{n.review_status}</Badge>}
                  </div>
                </div>
                <p className="text-sm text-muted-foreground">{n.flag_note}</p>
                <p className="text-xs text-muted-foreground">{n.ch_note ?? n.uk_reason}</p>
                {n.review_status === "pending" && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button size="sm" disabled={!!busy} onClick={() => decide(n, "confirmed")}>Label gap: add lead</Button>
                    <Button size="sm" variant="outline" disabled={!!busy} onClick={() => decide(n, "rejected")}>Not a label gap</Button>
                    <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => decide(n, "not_a_fit")}>Not a fit (overseas)</Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Pipeline */}
      <Card className="p-4 space-y-3">
        <div>
          <h3 className="font-semibold">Pipeline ({leads.length})</h3>
          <p className="text-sm text-muted-foreground">
            Websites are found with a web search (or add one yourself); "Find contacts" then looks for a business email on it,
            for companies and LLPs only. Leads go to Odoo from Qualified onwards. Moving a lead to Do not contact suppresses it.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground border-b">
                <th className="py-2 pr-3">Brand</th>
                <th className="py-2 pr-3">Stage</th>
                <th className="py-2 pr-3">Source</th>
                <th className="py-2 pr-3">Gap</th>
                <th className="py-2 pr-3">UK</th>
                <th className="py-2 pr-3">Website</th>
                <th className="py-2 pr-3">Email</th>
                <th className="py-2 pr-3">Consent basis</th>
                <th className="py-2 pr-3">Next</th>
                <th className="py-2 pr-3">Odoo</th>
              </tr>
            </thead>
            <tbody>
              {leads.map((l) => (
                <tr key={l.id} className="border-b align-top">
                  <td className="py-2 pr-3 font-medium min-w-[10rem]">
                    {l.source_url ? <a href={l.source_url} target="_blank" rel="noreferrer" className="hover:underline">{l.brand}</a> : l.brand}
                    {l.exported_at && <span className="block text-[11px] font-normal text-muted-foreground">exported {l.exported_at.slice(0, 10)}</span>}
                  </td>
                  <td className="py-2 pr-3">
                    <select
                      className="rounded-md border bg-background px-2 py-1 text-sm"
                      value={l.stage}
                      onChange={(e) => updateLead(l.id, { stage: e.target.value })}
                      aria-label={`Stage for ${l.brand}`}
                    >
                      {STAGES.map((s) => <option key={s}>{s}</option>)}
                    </select>
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">{l.source}</td>
                  <td className="py-2 pr-3">{l.gap_type}</td>
                  <td className="py-2 pr-3">{l.uk_based}</td>
                  <td className="py-2 pr-3 min-w-[11rem]">
                    <Input
                      defaultValue={l.website ?? ""}
                      placeholder="brand.co.uk"
                      className="h-8"
                      aria-label={`Website for ${l.brand}`}
                      onBlur={(e) => {
                        const v = e.target.value.trim() || null;
                        if (v !== l.website) updateLead(l.id, { website: v });
                      }}
                    />
                  </td>
                  <td className="py-2 pr-3">
                    {l.email ?? "—"}
                    {l.contact_source_url && (
                      <a href={l.contact_source_url} target="_blank" rel="noreferrer" className="block text-[11px] text-muted-foreground hover:underline">source</a>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-xs">{l.consent_basis}</td>
                  <td className="py-2 pr-3 text-xs min-w-[10rem]">
                    {l.next_action}
                    {l.next_action_date && <span className="block text-muted-foreground">{l.next_action_date}</span>}
                  </td>
                  <td className="py-2 pr-3 text-xs">{l.odoo_lead_id ? `#${l.odoo_lead_id}` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Suppression */}
      <Card className="p-4 space-y-3">
        <div>
          <h3 className="font-semibold">Suppression list ({suppression.length})</h3>
          <p className="text-sm text-muted-foreground">Opt-outs, Do not contact and customers. Exports and new leads always check this list.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input className="h-8 w-56" placeholder="email" value={newSupp.email} onChange={(e) => setNewSupp({ ...newSupp, email: e.target.value })} />
          <Input className="h-8 w-44" placeholder="or domain" value={newSupp.domain} onChange={(e) => setNewSupp({ ...newSupp, domain: e.target.value })} />
          <Input className="h-8 w-44" placeholder="or brand" value={newSupp.brand} onChange={(e) => setNewSupp({ ...newSupp, brand: e.target.value })} />
          <Button size="sm" onClick={addSuppression}>Add opt-out</Button>
        </div>
        {suppression.length > 0 && (
          <ul className="divide-y text-sm">
            {suppression.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2 py-1.5">
                <span>
                  {[s.email, s.domain, s.brand, s.company_number].filter(Boolean).join(" · ")}
                  <span className="text-muted-foreground"> — {s.reason.replace(/_/g, " ")}, {s.added_at.slice(0, 10)}</span>
                </span>
                <Button size="sm" variant="ghost" onClick={() => removeSuppression(s.id)}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Report and runs */}
      <Card className="p-4 space-y-3">
        <h3 className="font-semibold">Source report{report ? ` (week ending ${report.week_ending})` : ""}</h3>
        {!report ? (
          <p className="text-sm text-muted-foreground">No report yet. It builds every Friday, or use "Build report".</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground border-b">
                  <th className="py-2 pr-3">Source</th>
                  <th className="py-2 pr-3">Leads</th>
                  <th className="py-2 pr-3">New this week</th>
                  <th className="py-2 pr-3">Contacted</th>
                  <th className="py-2 pr-3">Replied</th>
                  <th className="py-2 pr-3">Call booked</th>
                  <th className="py-2 pr-3">Pilot</th>
                  <th className="py-2 pr-3">Reply rate</th>
                </tr>
              </thead>
              <tbody>
                {report.report.sources.map((s) => (
                  <tr key={s.source} className={`border-b ${s.weak ? "bg-risk-medium-bg" : ""}`}>
                    <td className="py-2 pr-3 font-medium">{s.source}{s.weak && <span className="ml-2 text-xs text-risk-medium">weak source</span>}</td>
                    <td className="py-2 pr-3">{s.total}</td>
                    <td className="py-2 pr-3">{report.report.newThisWeek[s.source] ?? 0}</td>
                    <td className="py-2 pr-3">{s.contacted}</td>
                    <td className="py-2 pr-3">{s.replied}</td>
                    <td className="py-2 pr-3">{s.callBooked}</td>
                    <td className="py-2 pr-3">{s.pilot}</td>
                    <td className="py-2 pr-3">{s.replyRate === null ? "—" : `${Math.round(s.replyRate * 100)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {runs.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Recent runs</summary>
            <ul className="mt-2 space-y-1">
              {runs.map((r) => (
                <li key={r.id} className="text-xs">
                  <span className={r.ok === false ? "text-risk-high" : ""}>
                    {r.started_at.slice(0, 16).replace("T", " ")} · {r.action} ({r.trigger}) · {r.ok === null ? "running" : r.ok ? "ok" : `failed: ${r.error}`}
                  </span>
                  {r.summary && <span className="text-muted-foreground"> · {summaryText(r.summary)}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>
    </div>
  );
};

export default LeadMiningPanel;
