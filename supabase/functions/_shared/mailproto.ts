// Minimal SMTP (send one message) and IMAP (read recent messages, read-only)
// clients over any byte stream. The edge function passes a Deno TLS
// connection; tests pass a scripted fake server.

import { buildMessage, type OutgoingEmail } from "./outreach.ts";

export interface Conn {
  read(p: Uint8Array): Promise<number | null>;
  write(p: Uint8Array): Promise<number>;
  close(): void;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Reads CRLF lines and fixed-size chunks from a connection. */
export class Reader {
  private buf = new Uint8Array(0);
  constructor(private conn: Conn) {}

  private async fill(): Promise<boolean> {
    const chunk = new Uint8Array(16 * 1024);
    const n = await this.conn.read(chunk);
    if (n === null || n === 0) return false;
    const next = new Uint8Array(this.buf.length + n);
    next.set(this.buf);
    next.set(chunk.subarray(0, n), this.buf.length);
    this.buf = next;
    return true;
  }

  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.findIndex((b, j) => b === 10 && j > 0 && this.buf[j - 1] === 13);
      if (i >= 0) {
        const out = dec.decode(this.buf.subarray(0, i - 1));
        this.buf = this.buf.subarray(i + 1);
        return out;
      }
      if (!(await this.fill())) throw new Error("The mail server closed the connection.");
    }
  }

  async bytes(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) {
      if (!(await this.fill())) throw new Error("The mail server closed the connection.");
    }
    const out = this.buf.slice(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
}

async function writeAll(conn: Conn, text: string) {
  const data = enc.encode(text);
  let off = 0;
  while (off < data.length) off += await conn.write(data.subarray(off));
}

// ---------------------------------------------------------------------------
// SMTP (implicit TLS, port 465)
// ---------------------------------------------------------------------------

async function smtpReply(r: Reader): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  for (;;) {
    const l = await r.line();
    lines.push(l);
    if (!/^\d{3}-/.test(l)) return { code: Number(l.slice(0, 3)), text: lines.map((x) => x.slice(4)).join(" ") };
  }
}

async function smtpCmd(conn: Conn, r: Reader, cmd: string, ok: number[], what: string) {
  await writeAll(conn, `${cmd}\r\n`);
  const res = await smtpReply(r);
  if (!ok.includes(res.code)) throw new Error(`Mail server refused ${what}: ${res.code} ${res.text}`.trim());
  return res;
}

/** Dot-stuffing (RFC 5321 4.5.2) and the end-of-data marker. */
export const smtpData = (message: string) => `${message.replace(/\r\n\./g, "\r\n..").replace(/^\./, "..")}\r\n.\r\n`;

export interface SmtpLogin {
  user: string;
  password: string;
}

/** Send one message over an open (already TLS) connection, then QUIT. */
export async function smtpSend(conn: Conn, login: SmtpLogin, email: OutgoingEmail): Promise<void> {
  const r = new Reader(conn);
  try {
    const greet = await smtpReply(r);
    if (greet.code !== 220) throw new Error(`Mail server not ready: ${greet.code} ${greet.text}`);
    const host = login.user.split("@")[1] ?? "localhost";
    await smtpCmd(conn, r, `EHLO ${host}`, [250], "the greeting");
    const plain = btoa(String.fromCharCode(...enc.encode(`\0${login.user}\0${login.password}`)));
    await smtpCmd(conn, r, `AUTH PLAIN ${plain}`, [235], "the login (check IONOS_SMTP_USER and IONOS_SMTP_PASSWORD)");
    await smtpCmd(conn, r, `MAIL FROM:<${email.fromEmail}>`, [250], "the sender");
    await smtpCmd(conn, r, `RCPT TO:<${email.to}>`, [250, 251], `the recipient ${email.to}`);
    await smtpCmd(conn, r, "DATA", [354], "the message");
    await writeAll(conn, smtpData(buildMessage(email).replace(/\r\n$/, "")));
    const done = await smtpReply(r);
    if (done.code !== 250) throw new Error(`Mail server rejected the message: ${done.code} ${done.text}`);
    try {
      await writeAll(conn, "QUIT\r\n");
      await smtpReply(r);
    } catch {
      // Sent already; a dropped QUIT doesn't matter.
    }
  } finally {
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------
// IMAP (implicit TLS, port 993), read-only
// ---------------------------------------------------------------------------

/** One IMAP response: its text with each literal replaced by a marker, and the literals. */
interface ImapResponse {
  text: string;
  literals: string[];
}

async function imapResponse(r: Reader): Promise<ImapResponse> {
  let text = "";
  const literals: string[] = [];
  for (;;) {
    const l = await r.line();
    const m = l.match(/\{(\d+)\}$/);
    if (!m) return { text: text + l, literals };
    text += `${l.slice(0, -m[0].length)}\u0000${literals.length}\u0000`;
    literals.push(dec.decode(await r.bytes(Number(m[1]))));
  }
}

const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

class Imap {
  private n = 0;
  private r: Reader;
  constructor(private conn: Conn) {
    this.r = new Reader(conn);
  }

  async greeting() {
    const g = await imapResponse(this.r);
    if (!/^\* (OK|PREAUTH)/i.test(g.text)) throw new Error(`Mail server not ready: ${g.text}`);
  }

  /** Run a command; returns the untagged responses. Throws unless it ends OK. */
  async cmd(command: string, what: string): Promise<ImapResponse[]> {
    const tag = `a${++this.n}`;
    await writeAll(this.conn, `${tag} ${command}\r\n`);
    const out: ImapResponse[] = [];
    for (;;) {
      const res = await imapResponse(this.r);
      if (res.text.startsWith(`${tag} `)) {
        if (!/^\S+ OK/i.test(res.text)) throw new Error(`Mail server refused ${what}: ${res.text.slice(tag.length + 1)}`);
        return out;
      }
      out.push(res);
    }
  }
}

export interface FetchedMessage {
  uid: number;
  header: string;
  body: string;
}

/**
 * Messages in INBOX since a date (newest `max`), opened read-only so nothing
 * is marked as read. Returns the mailbox's UIDVALIDITY with them.
 */
export async function imapFetchSince(
  conn: Conn,
  login: SmtpLogin,
  since: string,
  max = 200,
  bodyBytes = 20_000,
): Promise<{ uidValidity: string; messages: FetchedMessage[] }> {
  const imap = new Imap(conn);
  try {
    await imap.greeting();
    await imap.cmd(`LOGIN ${quote(login.user)} ${quote(login.password)}`, "the login (check IONOS_SMTP_USER and IONOS_SMTP_PASSWORD)");
    const sel = await imap.cmd("EXAMINE INBOX", "opening the inbox");
    const uidValidity = sel.map((x) => x.text.match(/UIDVALIDITY (\d+)/i)?.[1]).find(Boolean) ?? "0";
    const found = await imap.cmd(`UID SEARCH SINCE ${since}`, "the inbox search");
    const uids = found
      .filter((x) => /^\* SEARCH/i.test(x.text))
      .flatMap((x) => x.text.replace(/^\* SEARCH/i, "").trim().split(/\s+/).filter(Boolean).map(Number))
      .filter((u) => Number.isFinite(u) && u > 0)
      .sort((a, b) => a - b)
      .slice(-max);
    const messages: FetchedMessage[] = [];
    if (uids.length) {
      const rows = await imap.cmd(
        `UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.${bodyBytes}>)`,
        "reading messages",
      );
      for (const row of rows) {
        if (!/^\* \d+ FETCH/i.test(row.text)) continue;
        const uid = Number(row.text.match(/UID (\d+)/i)?.[1]);
        let header = "";
        let body = "";
        // Each literal follows the item name it belongs to.
        for (const m of row.text.matchAll(/(BODY\[[^\]]*\](?:<\d+>)?)\s*\u0000(\d+)\u0000/gi)) {
          const value = row.literals[Number(m[2])] ?? "";
          if (/HEADER/i.test(m[1])) header = value;
          else body = value;
        }
        // Small values may come as quoted strings instead of literals.
        if (!body) body = row.text.match(/BODY\[TEXT\](?:<\d+>)?\s+"((?:[^"\\]|\\.)*)"/i)?.[1] ?? "";
        if (uid) messages.push({ uid, header, body });
      }
    }
    try {
      await imap.cmd("LOGOUT", "logging out");
    } catch {
      // fine
    }
    return { uidValidity, messages };
  } finally {
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
}
