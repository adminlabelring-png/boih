import { describe, expect, it } from "vitest";
import {
  addressOf,
  bodyText,
  buildMessage,
  classifyMessage,
  decodeHeader,
  followUpDue,
  followUpEmail,
  imapDate,
  inSendingWindow,
  newText,
  parseHeaders,
  quotedPrintable,
  ukDate,
} from "./outreach";
import { imapFetchSince, smtpData, smtpSend, type Conn } from "./mailproto";

/** A scripted mail server: answers each line the client sends. */
class FakeServer implements Conn {
  sent = "";
  private out: Uint8Array[] = [];
  private waiting: (() => void) | null = null;
  private pending = "";
  closed = false;
  constructor(greeting: string, private answer: (line: string) => string | null) {
    this.push(greeting);
  }
  private push(s: string) {
    this.out.push(new TextEncoder().encode(s));
    this.waiting?.();
  }
  async read(p: Uint8Array): Promise<number | null> {
    while (!this.out.length) {
      if (this.closed) return null;
      await new Promise<void>((r) => (this.waiting = r));
    }
    const chunk = this.out.shift()!;
    // Hand data over in small pieces to exercise the reader.
    const n = Math.min(chunk.length, p.length, 7);
    p.set(chunk.subarray(0, n));
    if (n < chunk.length) this.out.unshift(chunk.subarray(n));
    return n;
  }
  async write(p: Uint8Array): Promise<number> {
    const text = new TextDecoder().decode(p);
    this.sent += text;
    this.pending += text;
    let i: number;
    while ((i = this.pending.indexOf("\r\n")) >= 0) {
      const line = this.pending.slice(0, i);
      this.pending = this.pending.slice(i + 2);
      const reply = this.answer(line);
      if (reply) this.push(reply);
    }
    return p.length;
  }
  close() {
    this.closed = true;
    this.waiting?.();
  }
}

const email = {
  fromName: "Malvika at Labelring",
  fromEmail: "malvika@labelring.co.uk",
  to: "hello@brand.co.uk",
  subject: "Free label check for Brand?",
  body: "Hi there,\n\n.this line starts with a dot\nMalvika",
  messageId: "<abc@labelring.co.uk>",
  date: new Date("2026-12-09T10:00:00Z"),
};

describe("the sequence", () => {
  it("writes Email two as a reply in the thread, and the close out", () => {
    const two = followUpEmail(2, "DR CANDYFLOSS LTD", "Jane Smith", "Free label check for Dr Candyfloss?");
    expect(two.subject).toBe("Re: Free label check for Dr Candyfloss?");
    expect(two.body).toMatch(/^Hi Jane,/);
    expect(two.body).toContain("Reply STOP");
    const three = followUpEmail(3, "DR CANDYFLOSS LTD", null, "Free label check for Dr Candyfloss?");
    expect(three.subject).toBe("Closing the loop");
    expect(three.body).toContain("Wishing Dr Candyfloss a good launch season.");
    expect(three.body).toContain("Reply STOP");
  });

  it("times follow-ups from Email one: day 5 and day 12", () => {
    const sent = new Date("2026-12-01T10:00:00Z");
    expect(followUpDue(2, sent).toISOString()).toBe("2026-12-06T10:00:00.000Z");
    expect(followUpDue(3, sent).toISOString()).toBe("2026-12-13T10:00:00.000Z");
  });

  it("sends on weekdays 8am to 6pm UK time only", () => {
    expect(inSendingWindow(new Date("2026-12-09T10:00:00Z"))).toBe(true); // Wednesday 10am
    expect(inSendingWindow(new Date("2026-12-09T07:59:00Z"))).toBe(false);
    expect(inSendingWindow(new Date("2026-12-09T18:00:00Z"))).toBe(false);
    expect(inSendingWindow(new Date("2026-12-12T10:00:00Z"))).toBe(false); // Saturday
    expect(inSendingWindow(new Date("2026-07-08T07:30:00Z"))).toBe(true); // 8:30am BST
    expect(ukDate(new Date("2026-07-08T23:30:00Z"))).toBe("2026-07-09");
  });
});

describe("the message", () => {
  it("is plain text with threading and an unsubscribe header", () => {
    const m = buildMessage({ ...email, inReplyTo: "<first@labelring.co.uk>" });
    expect(m).toContain('From: "Malvika at Labelring" <malvika@labelring.co.uk>');
    expect(m).toContain("To: <hello@brand.co.uk>");
    expect(m).toContain("Date: Wed, 09 Dec 2026 10:00:00 +0000");
    expect(m).toContain("In-Reply-To: <first@labelring.co.uk>\r\nReferences: <first@labelring.co.uk>");
    expect(m).toContain("List-Unsubscribe: <mailto:malvika@labelring.co.uk?subject=STOP>");
    expect(m).toContain("Content-Transfer-Encoding: quoted-printable");
    expect(m.split("\r\n\r\n")[0]).not.toMatch(/[^\r]\n/);
  });

  it("encodes non-ASCII text and keeps lines short", () => {
    expect(quotedPrintable("Skinè costs £5")).toBe("Skin=C3=A8 costs =C2=A35");
    expect(quotedPrintable("ends with space ")).toBe("ends with space=20");
    const long = quotedPrintable("a".repeat(200));
    expect(long.split("\r\n").every((l) => l.length <= 76)).toBe(true);
    expect(long.replace(/=\r\n/g, "")).toBe("a".repeat(200));
    expect(buildMessage({ ...email, subject: "Skinè" })).toContain("Subject: =?UTF-8?B?U2tpbsOo?=");
  });

  it("dot-stuffs lines that start with a dot", () => {
    expect(smtpData("a\r\n.b\r\nc")).toBe("a\r\n..b\r\nc\r\n.\r\n");
  });
});

describe("SMTP", () => {
  it("logs in, sends and quits", async () => {
    let inData = false;
    const server = new FakeServer("220 smtp.ionos.co.uk ready\r\n", (line) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          return "250 queued\r\n";
        }
        return null;
      }
      if (line.startsWith("EHLO")) return "250-smtp.ionos.co.uk\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000\r\n";
      if (line.startsWith("AUTH PLAIN")) return "235 ok\r\n";
      if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) return "250 ok\r\n";
      if (line === "DATA") {
        inData = true;
        return "354 go\r\n";
      }
      if (line === "QUIT") return "221 bye\r\n";
      return "500 what\r\n";
    });
    await smtpSend(server, { user: "malvika@labelring.co.uk", password: "pw" }, email);
    expect(server.sent).toContain(`AUTH PLAIN ${btoa("\0malvika@labelring.co.uk\0pw")}\r\n`);
    expect(server.sent).toContain("RCPT TO:<hello@brand.co.uk>\r\n");
    expect(server.sent).toContain("\r\n..this line starts with a dot\r\n");
    expect(server.sent).toMatch(/\r\n\.\r\nQUIT\r\n$/);
    expect(server.closed).toBe(true);
  });

  it("explains a refused login", async () => {
    const server = new FakeServer("220 ready\r\n", (line) =>
      line.startsWith("EHLO") ? "250 ok\r\n" : line.startsWith("AUTH") ? "535 5.7.8 Authentication failed\r\n" : "250 ok\r\n"
    );
    await expect(smtpSend(server, { user: "malvika@labelring.co.uk", password: "bad" }, email)).rejects.toThrow(
      /login .*IONOS_SMTP_PASSWORD.*535/,
    );
  });
});

describe("IMAP", () => {
  it("reads recent messages read-only, literals included", async () => {
    const header = "From: Jane <jane@brand.co.uk>\r\nSubject: Re: Free label check for Brand?\r\n\r\n";
    const body = "Yes please!\r\n\r\nOn Tue, Malvika wrote:\r\n> Hi there\r\n";
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const server = new FakeServer("* OK IMAP ready\r\n", (line) => {
      const [tag, ...rest] = line.split(" ");
      const cmd = rest.join(" ");
      if (cmd.startsWith("LOGIN")) return `${tag} OK logged in\r\n`;
      if (cmd === "EXAMINE INBOX") return `* 3 EXISTS\r\n* OK [UIDVALIDITY 1700] ok\r\n${tag} OK [READ-ONLY] done\r\n`;
      if (cmd.startsWith("UID SEARCH")) return `* SEARCH 41 42\r\n${tag} OK done\r\n`;
      if (cmd.startsWith("UID FETCH 41,42")) {
        return [
          `* 1 FETCH (UID 41 BODY[HEADER.FIELDS (FROM SUBJECT CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${bytes(header)}}\r\n${header} BODY[TEXT]<0> {${bytes(body)}}\r\n${body})\r\n`,
          `* 2 FETCH (UID 42 BODY[HEADER.FIELDS (FROM SUBJECT CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${bytes(header)}}\r\n${header} BODY[TEXT]<0> "")\r\n`,
          `${tag} OK done\r\n`,
        ].join("");
      }
      if (cmd === "LOGOUT") return `* BYE\r\n${tag} OK bye\r\n`;
      return `${tag} BAD unknown\r\n`;
    });
    const out = await imapFetchSince(server, { user: "malvika@labelring.co.uk", password: 'p"w' }, "01-Dec-2026");
    expect(server.sent).toContain('a1 LOGIN "malvika@labelring.co.uk" "p\\"w"\r\n');
    expect(server.sent).toContain("a2 EXAMINE INBOX\r\n");
    expect(server.sent).not.toMatch(/\bSELECT\b|\\Seen/);
    expect(out.uidValidity).toBe("1700");
    expect(out.messages).toHaveLength(2);
    expect(out.messages[0]).toEqual({ uid: 41, header, body });
    expect(parseHeaders(out.messages[0].header).from).toBe("Jane <jane@brand.co.uk>");
    expect(out.messages[1].body).toBe("");
  });

  it("reports a refused login", async () => {
    const server = new FakeServer("* OK ready\r\n", (line) => `${line.split(" ")[0]} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
    await expect(imapFetchSince(server, { user: "x@y.co.uk", password: "bad" }, "01-Dec-2026")).rejects.toThrow(
      /Invalid credentials/,
    );
  });

  it("formats search dates", () => {
    expect(imapDate(new Date("2026-12-09T10:00:00Z"))).toBe("09-Dec-2026");
  });
});

describe("reading replies", () => {
  const leads = [
    { id: "l1", email: "hello@brand.co.uk" },
    { id: "l2", email: "shop@gmail.com" },
  ];
  const msg = (from: string, subject: string, text: string) => ({ from, subject, text });

  it("matches a reply by address, or by company domain", () => {
    expect(classifyMessage(msg("Jane <hello@brand.co.uk>", "Re: Free label check", "Sounds good"), leads)).toEqual({ leadId: "l1", kind: "reply" });
    expect(classifyMessage(msg("jane@brand.co.uk", "Re: Free label check", "Sounds good"), leads)).toEqual({ leadId: "l1", kind: "reply" });
    // Someone else on Gmail isn't the lead.
    expect(classifyMessage(msg("other@gmail.com", "Hi", "Hello"), leads)).toBeNull();
    expect(classifyMessage(msg("news@unrelated.com", "Offer", "Hello"), leads)).toBeNull();
  });

  it("treats STOP as an opt-out, but not the STOP line in the quoted email", () => {
    expect(classifyMessage(msg("hello@brand.co.uk", "Re: Free label check", "STOP"), leads)?.kind).toBe("opt_out");
    expect(classifyMessage(msg("hello@brand.co.uk", "Unsubscribe", ""), leads)?.kind).toBe("opt_out");
    expect(classifyMessage(msg("hello@brand.co.uk", "Re: x", "Please remove me from your list"), leads)?.kind).toBe("opt_out");
    const quoted = "Happy to chat Thursday.\n\nOn Tue, 8 Dec 2026, Malvika wrote:\n> Not relevant? Reply STOP and I won't email again.";
    expect(classifyMessage(msg("hello@brand.co.uk", "Re: Free label check", quoted), leads)?.kind).toBe("reply");
    const outlook = "Yes please\r\n\r\nFrom: Malvika <malvika@labelring.co.uk>\r\nNot relevant? Reply STOP";
    expect(classifyMessage(msg("hello@brand.co.uk", "RE: Free label check", outlook), leads)?.kind).toBe("reply");
  });

  it("spots bounces and out-of-office replies", () => {
    expect(
      classifyMessage(msg("MAILER-DAEMON@ionos.co.uk", "Mail delivery failed", "Delivery to hello@brand.co.uk failed: no such user"), leads),
    ).toEqual({ leadId: "l1", kind: "bounce" });
    expect(classifyMessage(msg("hello@brand.co.uk", "Automatic reply: Free label check", "I'm away"), leads)?.kind).toBe("auto_reply");
    expect(classifyMessage(msg("hello@brand.co.uk", "Out of Office", "Back Monday"), leads)?.kind).toBe("auto_reply");
  });

  it("decodes headers and bodies", () => {
    expect(decodeHeader("=?UTF-8?B?U2tpbsOo?= =?UTF-8?Q?_ltd?=")).toBe("Skinè ltd");
    expect(addressOf('"Jane" <Jane@Brand.co.uk>')).toBe("jane@brand.co.uk");
    expect(bodyText("Hi =C2=A35=\r\nmore", "text/plain; charset=utf-8", "quoted-printable")).toBe("Hi £5more");
    const multi = [
      "--b1",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      btoa("STOP please"),
      "--b1",
      "Content-Type: text/html",
      "",
      "<p>STOP please</p>",
      "--b1--",
    ].join("\r\n");
    expect(bodyText(multi, 'multipart/alternative; boundary="b1"').trim()).toBe("STOP please");
    expect(bodyText("<p>Hi<br>there</p>", "text/html").replace(/\s+/g, " ").trim()).toBe("Hi there");
    expect(newText("Thanks\n> quoted")).toBe("Thanks");
  });
});
