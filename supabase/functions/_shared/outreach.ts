// Outreach email: the follow-up sequence, the message format, the sending
// window and reading replies. Pure functions (no Deno or network), shared by
// the lead-mining edge function and its tests.

import { prettyCompanyName } from "./lead-mining.ts";

// ---------------------------------------------------------------------------
// The sequence (Sequences tab of the Outreach Pipeline workbook)
// ---------------------------------------------------------------------------

/** Email one on day 0 (written on Today's list), Email two on day 5, Close out on day 12. */
export const SEQUENCE_DAYS: Record<number, number> = { 1: 0, 2: 5, 3: 12 };
export const STEP_NAMES: Record<number, string> = { 1: "Email one", 2: "Email two", 3: "Close out" };

const SIGN_OFF = ["Malvika", "Labelring Ltd (company no. 16816508)", "Not relevant? Reply STOP and I won't email again."];

const firstName = (contactName: string | null | undefined) => contactName?.trim().split(/\s+/)[0] || "there";

/** A follow-up (step 2 or 3), filled in. Step 2 replies in the same thread. */
export function followUpEmail(
  step: 2 | 3,
  brand: string,
  contactName: string | null | undefined,
  firstSubject: string,
): { subject: string; body: string } {
  const name = firstName(contactName);
  if (step === 2) {
    return {
      subject: /^re:/i.test(firstSubject) ? firstSubject : `Re: ${firstSubject}`,
      body: [
        `Hi ${name},`,
        "",
        "Just bumping this in case it got buried. The pilot is free and we'd only need one label and its ingredient list to start. Open to a quick chat this week?",
        "",
        ...SIGN_OFF,
      ].join("\n"),
    };
  }
  return {
    subject: "Closing the loop",
    body: [
      `Hi ${name},`,
      "",
      `I'll stop here so I don't clutter your inbox. If label checking ever becomes a headache, we're at labelring.co.uk. Wishing ${prettyCompanyName(brand)} a good launch season.`,
      "",
      ...SIGN_OFF,
    ].join("\n"),
  };
}

/** When a follow-up is due, counted from when Email one was sent. */
export function followUpDue(step: 2 | 3, firstSentAt: Date): Date {
  return new Date(firstSentAt.getTime() + SEQUENCE_DAYS[step] * 86_400_000);
}

/** Emails go out on weekdays, 8am to 6pm UK time. */
export function inSendingWindow(now: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "numeric", hour12: false })
    .formatToParts(now);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  return !["Sat", "Sun"].includes(weekday) && hour >= 8 && hour < 18;
}

/** The UK date (YYYY-MM-DD) of a moment, for the daily limit. */
export function ukDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
}

// ---------------------------------------------------------------------------
// The message (RFC 5322, plain text, quoted-printable)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** A header value, as an encoded word if it isn't plain ASCII. */
export function encodeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${b64(enc.encode(clean))}?=`;
}

/** Quoted-printable (RFC 2045), CRLF line ends, lines at most 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = enc.encode(line);
    let cur = "";
    bytes.forEach((b, i) => {
      const last = i === bytes.length - 1;
      const plain = (b >= 33 && b <= 126 && b !== 61) || (b === 32 && !last);
      // A dot at the start of a line is fine here: SMTP dot-stuffing handles it.
      const piece = plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      if (cur.length + piece.length > 75) {
        out.push(`${cur}=`);
        cur = "";
      }
      cur += piece;
    });
    out.push(cur);
  }
  return out.join("\r\n");
}

export interface OutgoingEmail {
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  body: string;
  messageId: string;
  inReplyTo?: string | null;
  date?: Date;
}

const angle = (id: string) => (id.startsWith("<") ? id : `<${id}>`);

/** The full message, ready for SMTP DATA (before dot-stuffing). */
export function buildMessage(m: OutgoingEmail): string {
  const date = (m.date ?? new Date()).toUTCString().replace(/GMT$/, "+0000");
  const fromName = m.fromName.replace(/["\\\r\n]/g, "");
  const headers = [
    `Date: ${date}`,
    `From: ${/^[\x20-\x7e]*$/.test(fromName) ? `"${fromName}"` : encodeHeader(fromName)} <${m.fromEmail}>`,
    `To: <${m.to}>`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Message-ID: ${angle(m.messageId)}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${angle(m.inReplyTo)}`, `References: ${angle(m.inReplyTo)}`] : []),
    `List-Unsubscribe: <mailto:${m.fromEmail}?subject=STOP>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${quotedPrintable(m.body)}\r\n`;
}

/** A Message-ID on the sender's domain. */
export function newMessageId(fromEmail: string, random: string = crypto.randomUUID()): string {
  return `<${random}@${fromEmail.split("@")[1] ?? "labelring.co.uk"}>`;
}

export const isEmailAddress = (s: string) => /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(s);

// ---------------------------------------------------------------------------
// Reading replies
// ---------------------------------------------------------------------------

/** Header fields from a raw header block (folded lines joined, names lower-cased). */
export function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unfolded = raw.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ");
  for (const line of unfolded.split("\n")) {
    const m = line.match(/^([!-9;-~]+):\s*(.*)$/);
    if (m && !(m[1].toLowerCase() in out)) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}

const dec = (bytes: Uint8Array, charset = "utf-8") => {
  try {
    return new TextDecoder(charset.toLowerCase()).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};

function fromB64(s: string): Uint8Array {
  let clean = s.replace(/[^A-Za-z0-9+/]/g, "");
  // Re-pad; a body cut short can leave one stray character, which is dropped.
  if (clean.length % 4 === 1) clean = clean.slice(0, -1);
  const bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function fromQp(s: string): Uint8Array {
  const joined = s.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const hex = joined.slice(i + 1, i + 3);
    if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(...enc.encode(joined[i]));
    }
  }
  return Uint8Array.from(bytes);
}

/** RFC 2047 encoded words (=?utf-8?B?...?= and =?utf-8?Q?...?=) to text. */
export function decodeHeader(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset: string, kind: string, text: string) =>
      dec(kind.toUpperCase() === "B" ? fromB64(text) : fromQp(text.replace(/_/g, " ")), charset)
    );
}

/** The email address in a From header. */
export function addressOf(from: string): string {
  const m = from.match(/<([^>]+)>/) ?? from.match(/([^\s<>"]+@[^\s<>"]+)/);
  return (m?.[1] ?? "").trim().toLowerCase();
}

const param = (contentType: string, name: string) =>
  contentType.match(new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, "i"))?.[1];

function decodePart(body: string, cte: string | undefined, charset: string | undefined): string {
  const kind = (cte ?? "").toLowerCase();
  if (kind === "base64") return dec(fromB64(body), charset);
  if (kind === "quoted-printable") return dec(fromQp(body), charset);
  return body;
}

const stripHtml = (html: string) =>
  html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/**
 * The readable text of a message body, given its Content-Type and
 * Content-Transfer-Encoding. Picks the plain-text part of a multipart
 * message (or the HTML part, stripped). Copes with a body cut short.
 */
export function bodyText(body: string, contentType = "text/plain", cte?: string, depth = 0): string {
  const type = contentType.toLowerCase();
  const boundary = param(contentType, "boundary");
  if (type.startsWith("multipart/") && boundary && depth < 3) {
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith("--"));
    const parsed = parts.map((p) => {
      const split = p.replace(/^\r?\n/, "").search(/\r?\n\r?\n/);
      const trimmed = p.replace(/^\r?\n/, "");
      const head = split >= 0 ? trimmed.slice(0, split) : trimmed;
      const rest = split >= 0 ? trimmed.slice(split).replace(/^\r?\n\r?\n/, "") : "";
      const h = parseHeaders(head);
      return { type: h["content-type"] ?? "text/plain", cte: h["content-transfer-encoding"], body: rest };
    });
    const pick =
      parsed.find((p) => p.type.toLowerCase().startsWith("text/plain")) ??
      parsed.find((p) => p.type.toLowerCase().startsWith("multipart/")) ??
      parsed.find((p) => p.type.toLowerCase().startsWith("text/html"));
    return pick ? bodyText(pick.body, pick.type, pick.cte, depth + 1) : "";
  }
  const text = decodePart(body, cte, param(contentType, "charset"));
  return type.startsWith("text/html") ? stripHtml(text) : text;
}

/** What the person wrote, without the quoted email underneath. */
export function newText(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const cut = lines.findIndex((l) =>
    /^\s*>/.test(l) || /^On .+wrote:\s*$/i.test(l.trim()) || /^-{2,}\s*Original Message/i.test(l.trim()) ||
    /^From:\s/i.test(l.trim()) || /^_{5,}/.test(l.trim())
  );
  return (cut >= 0 ? lines.slice(0, cut) : lines).join("\n").trim();
}

const STOP_WORDS = /\b(stop|unsubscribe|remove me|opt[ -]?out|do not (contact|email)|don'?t (contact|email))\b/i;
const AUTO_REPLY = /\b(out of (the )?office|automatic reply|auto(matic)?[- ]?reply|autoreply|away from (my|the) (desk|office)|on (annual )?leave)\b/i;
const BOUNCE_FROM = /^(mailer-daemon|postmaster|mail-daemon)@/i;
const BOUNCE_SUBJECT = /\b(undeliver(able|ed)|delivery (status notification|has failed|failure)|returned mail|failure notice|could not be delivered|mail delivery (failed|subsystem))\b/i;

/** Free mail domains: a reply from someone else on these isn't from the lead's company. */
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com", "live.co.uk", "yahoo.com",
  "yahoo.co.uk", "icloud.com", "me.com", "aol.com", "btinternet.com", "sky.com", "proton.me", "protonmail.com", "msn.com",
]);

export interface InboxMessage {
  from: string;
  subject: string;
  text: string;
}

export interface ContactedLead {
  id: string;
  email: string;
}

export type ReplyKind = "reply" | "opt_out" | "bounce" | "auto_reply";

/**
 * Which contacted lead an inbox message is about, and what it is: a reply,
 * an opt-out (STOP), a bounce, or an out-of-office. Null if it isn't about any.
 */
export function classifyMessage(msg: InboxMessage, leads: ContactedLead[]): { leadId: string; kind: ReplyKind } | null {
  const from = addressOf(msg.from);
  const subject = decodeHeader(msg.subject ?? "");
  if (BOUNCE_FROM.test(from) || BOUNCE_SUBJECT.test(subject)) {
    const body = msg.text.toLowerCase();
    const lead = leads.find((l) => l.email && body.includes(l.email.toLowerCase()));
    return lead ? { leadId: lead.id, kind: "bounce" } : null;
  }
  const domain = from.split("@")[1] ?? "";
  const lead =
    leads.find((l) => l.email.toLowerCase() === from) ??
    (domain && !FREEMAIL.has(domain) ? leads.find((l) => l.email.toLowerCase().split("@")[1] === domain) : undefined);
  if (!lead) return null;
  const said = newText(msg.text);
  if (STOP_WORDS.test(subject) || STOP_WORDS.test(said)) return { leadId: lead.id, kind: "opt_out" };
  if (AUTO_REPLY.test(subject)) return { leadId: lead.id, kind: "auto_reply" };
  return { leadId: lead.id, kind: "reply" };
}

/** IMAP SEARCH date, e.g. 09-Dec-2026. */
export function imapDate(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${String(d.getUTCDate()).padStart(2, "0")}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}
