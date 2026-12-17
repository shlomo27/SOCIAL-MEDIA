// Sending WhatsApp messages through Meta's Cloud API, with Meta's 24-hour rule:
// free-form messages are allowed only within 24 hours of the customer's last message.
// Later than that, messages wait in an outbox, the customer gets one approved template
// message ("there's an update"), and the outbox is delivered when they reply.
import { config, waEnabled } from "./config.js";
import { db, q, updateUser, User } from "./db.js";

const WINDOW = 23.5 * 3600e3;
const MAX_LEN = 3800; // WhatsApp allows 4096 characters per text message

/** Messages "sent" while WhatsApp is not configured (development and tests). */
export const devSent: { to: string; text: string }[] = [];

async function callApi(body: Record<string, unknown>) {
  const w = config.whatsapp;
  const res = await fetch(`https://graph.facebook.com/${w.apiVersion}/${w.phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${w.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
  });
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** Splits long text at paragraph or line breaks so each part fits in one message. */
export function splitText(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_LEN) {
    let cut = rest.lastIndexOf("\n\n", MAX_LEN);
    if (cut < MAX_LEN / 2) cut = rest.lastIndexOf("\n", MAX_LEN);
    if (cut < MAX_LEN / 2) cut = MAX_LEN;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function sendText(to: string, text: string) {
  for (const part of splitText(text)) {
    if (!waEnabled) {
      devSent.push({ to, text: part });
      console.log(`\n=== [DEV] WhatsApp to ${to} ===\n${part}\n===`);
      continue;
    }
    await callApi({ to, type: "text", text: { body: part, preview_url: false } });
  }
}

async function sendTemplate(to: string, param: string) {
  const w = config.whatsapp;
  const template: Record<string, unknown> = { name: w.template, language: { code: w.templateLang } };
  if (w.templateHasParam) template.components = [{ type: "body", parameters: [{ type: "text", text: param.slice(0, 60) || "התיק שלך" }] }];
  if (!waEnabled) {
    devSent.push({ to, text: `[template ${w.template}] ${param}` });
    return;
  }
  await callApi({ to, type: "template", template });
}

/** Shows the customer's message as read (blue ticks). Failures don't matter. */
export async function markRead(messageId: string) {
  if (!waEnabled) return;
  await callApi({ status: "read", message_id: messageId }).catch(() => {});
}

const inWindow = (u: User) => !!u.wa_last_in && Date.now() - u.wa_last_in < WINDOW;

/** Sends text to a WhatsApp customer now if Meta allows it, otherwise queues it and nudges them with the template. */
export async function sendToCustomer(user: User, text: string, topic = "") {
  if (!user.wa_id) return;
  if (inWindow(user)) {
    try {
      await sendText(user.wa_id, text);
      return;
    } catch (e) {
      console.error("WhatsApp send failed, queued instead:", (e as Error).message);
    }
  }
  db.prepare("INSERT INTO wa_outbox (user_id, text, created_at) VALUES (?, ?, ?)").run(user.id, text, Date.now());
  const fresh = q.userById.get(user.id)!;
  const nudgedRecently = fresh.wa_template_at && Date.now() - fresh.wa_template_at < 12 * 3600e3;
  if (config.whatsapp.template && !nudgedRecently) {
    try {
      await sendTemplate(user.wa_id, topic);
      updateUser(user.id, { wa_template_at: Date.now() });
    } catch (e) {
      console.error("WhatsApp template failed:", (e as Error).message);
    }
  }
}

/** Replies to a message the customer just sent (always inside the 24-hour window). */
export async function reply(user: User, text: string) {
  if (user.wa_id) await sendText(user.wa_id, text);
}

/** Delivers queued messages once the customer writes again. */
export async function flushOutbox(user: User) {
  const rows = db.prepare("SELECT id, text FROM wa_outbox WHERE user_id = ? AND sent = 0 ORDER BY id").all(user.id) as { id: number; text: string }[];
  for (const r of rows) {
    try {
      await sendText(user.wa_id!, r.text);
    } catch (e) {
      console.error("WhatsApp outbox send failed:", (e as Error).message);
      return;
    }
    db.prepare("UPDATE wa_outbox SET sent = 1 WHERE id = ?").run(r.id);
  }
}
