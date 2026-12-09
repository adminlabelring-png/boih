// Sending outreach email from the IONOS mailbox, and reading replies.
// Secrets: IONOS_SMTP_USER (the mailbox address, e.g. malvika@labelring.co.uk)
// and IONOS_SMTP_PASSWORD. Optional: IONOS_SMTP_HOST (default
// smtp.ionos.co.uk) and IONOS_IMAP_HOST (default imap.ionos.co.uk).
// Ports 465 and 993 (TLS): Supabase blocks outgoing 25 and 587.

import { serviceClient } from "../_shared/quota.ts";
import { isSuppressed, type SuppressionEntry } from "../_shared/lead-mining.ts";
import { imapFetchSince, smtpSend, type SmtpLogin } from "../_shared/mailproto.ts";
import {
  bodyText,
  classifyMessage,
  decodeHeader,
  followUpDue,
  followUpEmail,
  imapDate,
  inSendingWindow,
  isEmailAddress,
  newMessageId,
  newText,
  parseHeaders,
  STEP_NAMES,
  ukDate,
  type ContactedLead,
  type ReplyKind,
} from "../_shared/outreach.ts";
import { odooCall, odooConfigured, odooConnect } from "./odoo.ts";

type Db = ReturnType<typeof serviceClient>;

export const mailboxConfigured = () => !!Deno.env.get("IONOS_SMTP_USER") && !!Deno.env.get("IONOS_SMTP_PASSWORD");
export const mailboxAddress = () => Deno.env.get("IONOS_SMTP_USER")?.trim().toLowerCase() ?? null;

const login = (): SmtpLogin => ({ user: Deno.env.get("IONOS_SMTP_USER")!.trim(), password: Deno.env.get("IONOS_SMTP_PASSWORD")! });
const connect = (host: string, port: number) => Deno.connectTls({ hostname: host, port });
const smtpHost = () => Deno.env.get("IONOS_SMTP_HOST") || "smtp.ionos.co.uk";
const imapHost = () => Deno.env.get("IONOS_IMAP_HOST") || "imap.ionos.co.uk";

const NO_MAILBOX = {
  skipped: true,
  reason: "The mailbox isn't set up: add IONOS_SMTP_USER and IONOS_SMTP_PASSWORD as Edge Function secrets.",
};

// Leads in these stages get no more email.
const STOP_STAGES = ["5 Replied", "6 Call booked", "7 Pilot", "8 Customer", "Not a fit", "Do not contact"];

export async function settings(db: Db) {
  const { data } = await db.from("lead_outreach_settings").select("*").eq("id", 1).maybeSingle();
  return data ?? { sending_enabled: false, daily_limit: 5, from_name: "Malvika at Labelring" };
}

async function sentToday(db: Db): Promise<number> {
  // Sent in the last 26 hours, then counted by UK date.
  const { data } = await db
    .from("lead_outreach_emails")
    .select("sent_at")
    .eq("status", "sent")
    .gte("sent_at", new Date(Date.now() - 26 * 3_600_000).toISOString());
  const today = ukDate(new Date());
  return (data ?? []).filter((r) => ukDate(new Date(r.sent_at)) === today).length;
}

/** Note on the lead in Odoo, if it is there. Never fails the caller. */
async function odooNote(odooLeadId: number | null, text: string) {
  if (!odooLeadId || !odooConfigured()) return;
  try {
    const c = await odooConnect();
    await odooCall(c, "crm.lead", "message_post", [[odooLeadId]], { body: text, message_type: "comment" });
  } catch (e) {
    console.error("Odoo note failed:", e instanceof Error ? e.message : e);
  }
}

/** Queue Email one for an approved lead (sent at the next run, or straight away). */
export async function queueFirstEmail(db: Db, leadId: string, by: string) {
  const { data: lead, error } = await db
    .from("pipeline_leads")
    .select("id, email, draft_subject, draft_body")
    .eq("id", leadId)
    .single();
  if (error) throw error;
  if (!lead.email || !isEmailAddress(lead.email)) throw new Error("This lead has no usable email address.");
  if (!lead.draft_subject || !lead.draft_body) throw new Error("This lead has no draft email.");
  const { error: insertError } = await db.from("lead_outreach_emails").upsert(
    { lead_id: lead.id, step: 1, to_email: lead.email.trim(), subject: lead.draft_subject, body: lead.draft_body, created_by: by },
    { onConflict: "lead_id,step", ignoreDuplicates: true },
  );
  if (insertError) throw insertError;
}

/** Stop a lead's sequence: cancel what is still queued. */
async function stopSequence(db: Db, leadId: string, reason: string) {
  await db.from("lead_outreach_emails").update({ status: "cancelled", error: reason }).eq("lead_id", leadId).eq("status", "queued");
}

// ---------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------

export async function checkReplies(db: Db) {
  if (!mailboxConfigured()) return NO_MAILBOX;
  // Leads emailed in the last 30 days.
  const since = new Date(Date.now() - 30 * 86_400_000);
  const { data: sent } = await db
    .from("lead_outreach_emails")
    .select("lead_id, to_email, sent_at")
    .eq("status", "sent")
    .gte("sent_at", since.toISOString());
  if (!sent?.length) return { checked: 0, replies: 0, optOuts: 0, bounces: 0 };
  const leads: ContactedLead[] = [...new Map(sent.map((s) => [s.lead_id, { id: s.lead_id, email: s.to_email }])).values()];
  const earliest = new Date(Math.min(...sent.map((s) => new Date(s.sent_at).getTime())));

  const { uidValidity, messages } = await imapFetchSince(await connect(imapHost(), 993), login(), imapDate(earliest));
  const { data: seen } = await db.from("lead_outreach_replies").select("uid").eq("uid_validity", uidValidity);
  const done = new Set((seen ?? []).map((s) => Number(s.uid)));
  const own = mailboxAddress();

  const counts: Record<ReplyKind, number> = { reply: 0, opt_out: 0, bounce: 0, auto_reply: 0 };
  for (const m of messages.filter((x) => !done.has(x.uid))) {
    const h = parseHeaders(m.header);
    const from = decodeHeader(h.from ?? "");
    const subject = decodeHeader(h.subject ?? "");
    if (own && from.toLowerCase().includes(own)) continue;
    const text = bodyText(m.body, h["content-type"], h["content-transfer-encoding"]);
    const hit = classifyMessage({ from, subject, text }, leads);
    if (!hit) continue;
    counts[hit.kind]++;
    await db.from("lead_outreach_replies").insert({
      uid_validity: uidValidity,
      uid: m.uid,
      lead_id: hit.leadId,
      kind: hit.kind,
      from_address: from.slice(0, 200),
      subject: subject.slice(0, 300),
      snippet: newText(text).slice(0, 500),
    });
    if (hit.kind === "auto_reply") continue;

    const { data: lead } = await db.from("pipeline_leads").select("id, stage, email, odoo_lead_id").eq("id", hit.leadId).single();
    if (!lead) continue;
    if (hit.kind === "opt_out") {
      // Moving to Do not contact adds the lead to the suppression list.
      await db.from("pipeline_leads")
        .update({ stage: "Do not contact", outreach_stopped: "opt_out", last_reply_at: new Date().toISOString() })
        .eq("id", lead.id);
      await db.from("lead_suppression").insert({ email: lead.email?.toLowerCase(), reason: "opt_out", note: "Replied STOP", added_by: "inbox" });
      await stopSequence(db, lead.id, "Opted out");
      await odooNote(lead.odoo_lead_id, `Opted out by email ("${subject}"). Do not contact.`);
    } else if (hit.kind === "bounce") {
      await db.from("pipeline_leads").update({ outreach_stopped: "bounced" }).eq("id", lead.id);
      await stopSequence(db, lead.id, "Email bounced");
      await odooNote(lead.odoo_lead_id, `Email to ${lead.email} bounced.`);
    } else {
      const update: Record<string, unknown> = { outreach_stopped: "replied", last_reply_at: new Date().toISOString() };
      if (!STOP_STAGES.includes(lead.stage)) update.stage = "5 Replied";
      await db.from("pipeline_leads").update(update).eq("id", lead.id);
      await stopSequence(db, lead.id, "They replied");
      await odooNote(lead.odoo_lead_id, `Replied by email: "${subject}".`);
    }
  }
  return { checked: messages.length, replies: counts.reply, optOuts: counts.opt_out, bounces: counts.bounce, autoReplies: counts.auto_reply };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/**
 * Check replies (unless told not to), then send what is due, up to the daily
 * limit, inside the sending window. Follow-ups go before new first emails.
 */
export async function sendDue(db: Db, opts: { checkReplies: boolean; now?: Date }) {
  if (!mailboxConfigured()) return NO_MAILBOX;
  const now = opts.now ?? new Date();
  let replies: unknown = null;
  if (opts.checkReplies) {
    try {
      replies = await checkReplies(db);
    } catch (e) {
      // Don't send follow-ups blind: a reply may be waiting.
      const msg = e instanceof Error ? e.message : String(e);
      return { sent: 0, reason: `Couldn't read the inbox, so nothing was sent: ${msg}` };
    }
  }
  const s = await settings(db);
  if (!s.sending_enabled) return { sent: 0, replies, reason: "Sending is off." };
  if (!inSendingWindow(now)) return { sent: 0, replies, reason: "Outside sending hours (weekdays 8am to 6pm UK time)." };
  const room = s.daily_limit - (await sentToday(db));
  if (room <= 0) return { sent: 0, replies, reason: `Daily limit of ${s.daily_limit} reached.` };

  let q = db
    .from("lead_outreach_emails")
    .select("*")
    .eq("status", "queued")
    .lte("due_at", now.toISOString());
  // Follow-ups only after the inbox has been read, so no one who replied gets one.
  if (!opts.checkReplies) q = q.eq("step", 1);
  const { data: due, error } = await q.order("step", { ascending: false }).order("due_at").limit(room);
  if (error) throw error;
  if (!due?.length) return { sent: 0, replies };

  const [{ data: leads }, { data: supp }] = await Promise.all([
    db.from("pipeline_leads").select("id, brand, stage, email, website, company_number, contact_name, outreach_stopped, odoo_lead_id")
      .in("id", due.map((d) => d.lead_id)),
    db.from("lead_suppression").select("email, domain, company_number, brand"),
  ]);
  const byId = new Map((leads ?? []).map((l) => [l.id, l]));
  const from = login().user;
  let sent = 0;
  let cancelled = 0;
  const failures: string[] = [];

  for (const e of due) {
    const lead = byId.get(e.lead_id);
    const why = !lead
      ? "Lead removed"
      : lead.outreach_stopped
      ? `Sequence stopped (${lead.outreach_stopped})`
      : STOP_STAGES.includes(lead.stage)
      ? `Lead is at ${lead.stage}`
      : isSuppressed({ ...lead, email: e.to_email }, (supp ?? []) as SuppressionEntry[])
      ? "On the suppression list"
      : null;
    if (why) {
      await db.from("lead_outreach_emails").update({ status: "cancelled", error: why }).eq("id", e.id);
      cancelled++;
      continue;
    }
    const messageId = newMessageId(from);
    try {
      await smtpSend(await connect(smtpHost(), 465), login(), {
        fromName: s.from_name,
        fromEmail: from,
        to: e.to_email,
        subject: e.subject,
        body: e.body,
        messageId,
        inReplyTo: e.in_reply_to,
        date: new Date(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db.from("lead_outreach_emails").update({ status: "failed", error: msg.slice(0, 500) }).eq("id", e.id);
      failures.push(`${lead!.brand}: ${msg}`);
      // A login or connection problem will fail every message: stop here.
      if (/login|connect|closed|refused the greeting|not ready/i.test(msg)) break;
      continue;
    }
    const sentAt = new Date();
    await db.from("lead_outreach_emails").update({ status: "sent", sent_at: sentAt.toISOString(), message_id: messageId, error: null })
      .eq("id", e.id);
    sent++;
    if (lead!.stage === "1 Identified" || lead!.stage === "2 Qualified" || lead!.stage === "3 Contact found") {
      await db.from("pipeline_leads").update({ stage: "4 Contacted" }).eq("id", lead!.id);
    }
    await odooNote(lead!.odoo_lead_id, `${STEP_NAMES[e.step]} sent to ${e.to_email}: "${e.subject}".`);

    // Queue the next step, timed from Email one.
    if (e.step < 3) {
      const next = (e.step + 1) as 2 | 3;
      const { data: first } = await db.from("lead_outreach_emails").select("subject, sent_at, message_id")
        .eq("lead_id", e.lead_id).eq("step", 1).maybeSingle();
      const firstSent = new Date(first?.sent_at ?? sentAt);
      const draft = followUpEmail(next, lead!.brand, lead!.contact_name, first?.subject ?? e.subject);
      await db.from("lead_outreach_emails").upsert({
        lead_id: e.lead_id,
        step: next,
        to_email: e.to_email,
        subject: draft.subject,
        body: draft.body,
        due_at: followUpDue(next, firstSent).toISOString(),
        in_reply_to: next === 2 ? first?.message_id ?? messageId : null,
        created_by: "sequence",
      }, { onConflict: "lead_id,step", ignoreDuplicates: true });
    }
  }
  return { sent, cancelled, failed: failures.length, failures, replies };
}

/** A test email to the mailbox itself, and an inbox login, to check the secrets. */
export async function testMailbox(db: Db) {
  if (!mailboxConfigured()) return NO_MAILBOX;
  const s = await settings(db);
  const address = login().user;
  await smtpSend(await connect(smtpHost(), 465), login(), {
    fromName: s.from_name,
    fromEmail: address,
    to: address,
    subject: "Labelring outreach: test email",
    body: "This is a test from the Lead mining tab. If you can read it, sending works.\n\nNo lead was emailed.",
    messageId: newMessageId(address),
  });
  const inbox = await imapFetchSince(await connect(imapHost(), 993), login(), imapDate(new Date(Date.now() - 86_400_000)), 5, 200);
  return { sentTo: address, inboxReadable: true, recentMessages: inbox.messages.length };
}
