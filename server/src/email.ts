import { config, devMode } from "./config.js";

export type OutgoingEmail = {
  from: string;
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  text: string;
};

/** Sends an email through Postmark, or prints it in development mode. Returns the provider message id. */
export async function sendEmail(mail: OutgoingEmail): Promise<string> {
  if (devMode) {
    console.log("\n=== [DEV] email not really sent ===");
    console.log(`From: ${mail.from}\nTo: ${mail.to}${mail.cc ? `\nCc: ${mail.cc}` : ""}\nSubject: ${mail.subject}\n\n${mail.text}\n===\n`);
    return "dev-" + Date.now();
  }
  const res = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Postmark-Server-Token": config.postmarkToken,
    },
    body: JSON.stringify({
      From: mail.from,
      To: mail.to,
      Cc: mail.cc,
      ReplyTo: mail.replyTo,
      Subject: mail.subject,
      TextBody: mail.text,
      MessageStream: "outbound",
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string; MessageID?: string };
  if (!res.ok || (data.ErrorCode && data.ErrorCode !== 0)) {
    throw new Error(`Email provider refused the message: ${data.Message || res.status}`);
  }
  return data.MessageID || "";
}

export function caseAddress(caseId: string) {
  return `case-${caseId}@${config.mailDomain}`;
}

/** Postmark inbound webhook payload (only the fields we use). */
export type InboundEmail = {
  From?: string;
  FromFull?: { Email?: string; Name?: string };
  To?: string;
  ToFull?: { Email?: string }[];
  CcFull?: { Email?: string }[];
  OriginalRecipient?: string;
  Subject?: string;
  TextBody?: string;
  StrippedTextReply?: string;
  HtmlBody?: string;
};

/** Finds which case an inbound email belongs to from its recipient address. */
export function caseIdFromInbound(m: InboundEmail): string | null {
  const addrs = [m.OriginalRecipient, ...(m.ToFull || []).map((t) => t.Email), ...(m.CcFull || []).map((t) => t.Email), m.To]
    .filter(Boolean)
    .join(" ");
  const match = addrs.match(/case-([a-z0-9]+)@/i);
  return match ? match[1].toLowerCase() : null;
}

export function inboundText(m: InboundEmail): string {
  const text = m.StrippedTextReply?.trim() || m.TextBody?.trim() || (m.HtmlBody || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 12000);
}
